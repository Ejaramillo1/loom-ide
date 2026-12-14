//! The local Loom backend (`looms serve`) as a Desktop-managed process.
//!
//! On startup Desktop probes the configured gateway address. A healthy Loom
//! that is already running is *attached* to and never stopped by Desktop. If
//! nothing answers on a loopback address, Desktop starts `looms serve` as a
//! child process, watches it, restarts it on a crash (capped, with backoff)
//! and stops it on exit. The UI reads the state through the
//! `loom_backend_status` command and the `loom-backend-status` event.
//!
//! Desktop never tells the backend where its database is: `looms` owns
//! `$LOOM_DATA_DIR/loom.db` (default `~/.loom`) through its own config.
//! See docs/backend-lifecycle.md.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

/// Event the UI listens to; its payload is a [`BackendStatus`].
pub(crate) const STATUS_EVENT: &str = "loom-backend-status";

/// Restarts of a crashed managed backend before Desktop gives up.
pub(crate) const MAX_RESTARTS: u32 = 5;
/// How long a freshly started backend has to answer its health check. The
/// first start loads every agent and provider, which can take a while.
const START_TIMEOUT: Duration = Duration::from_secs(90);
/// Health poll interval once the backend is ready.
const READY_POLL: Duration = Duration::from_secs(5);
/// Consecutive failed probes after which a running managed child is treated
/// as hung and restarted.
const HUNG_AFTER_FAILURES: u32 = 6;
/// Consecutive "nothing listens" probes after which an attached (external)
/// backend counts as gone, so Desktop may start its own.
const GONE_AFTER_FAILURES: u32 = 3;
/// A managed backend that stays ready this long earns its restart budget back.
const STABLE_AFTER: Duration = Duration::from_secs(120);
/// Re-check interval while Desktop is not running a backend (refused, gave up).
const IDLE_POLL: Duration = Duration::from_secs(10);

// ---------------------------------------------------------------------------
// Status and its transitions (pure)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Phase {
    Starting,
    Ready,
    Degraded,
    Stopped,
}

/// Who runs the backend Desktop talks to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Owner {
    /// Desktop started it and will stop it on exit.
    Desktop,
    /// It was already running; Desktop never stops it.
    External,
    /// No backend.
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct BackendStatus {
    pub phase: Phase,
    pub owner: Owner,
    /// The gateway address (`host:port`) Desktop talks to.
    pub addr: String,
    /// The managed child's process id.
    pub pid: Option<u32>,
    /// The `looms` binary Desktop started, when it started one.
    pub binary: Option<String>,
    /// Restarts since the managed backend last ran stably.
    pub restarts: u32,
    pub last_error: Option<String>,
    /// One sentence for the UI.
    pub detail: String,
}

impl BackendStatus {
    pub(crate) fn initial(addr: &str) -> Self {
        Self {
            phase: Phase::Starting,
            owner: Owner::None,
            addr: addr.to_string(),
            pid: None,
            binary: None,
            restarts: 0,
            last_error: None,
            detail: format!("Looking for a Loom backend at {addr}."),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Event {
    /// A healthy Loom was already running.
    Attached,
    /// Desktop started `looms serve`.
    Spawned { pid: u32, binary: String },
    /// A health probe succeeded.
    Healthy,
    /// A health probe failed.
    Unhealthy(String),
    /// Desktop could not start `looms`.
    SpawnFailed(String),
    /// The managed child exited (or was killed as hung).
    ChildExited { error: String, will_restart: bool },
    /// Desktop will not start a backend (see [`decide`]).
    Refused(String),
    /// The managed backend has been ready long enough to reset the budget.
    Stable,
    /// The attached backend stopped answering; Desktop re-decides.
    ExternalGone(String),
    /// Desktop is exiting.
    ShutDown,
}

pub(crate) fn next(s: &BackendStatus, ev: Event) -> BackendStatus {
    let mut n = s.clone();
    match ev {
        Event::Attached => {
            n.phase = Phase::Ready;
            n.owner = Owner::External;
            n.pid = None;
            n.binary = None;
            n.detail = format!("Using the Loom backend already running at {}.", s.addr);
        }
        Event::Spawned { pid, binary } => {
            n.phase = Phase::Starting;
            n.owner = Owner::Desktop;
            n.pid = Some(pid);
            n.binary = Some(binary);
            n.detail = format!("Starting the local Loom backend (pid {pid}).");
        }
        Event::Healthy => {
            n.phase = Phase::Ready;
            n.detail = match s.owner {
                Owner::Desktop => format!(
                    "Loom Desktop is running the local backend at {} (pid {}).",
                    s.addr,
                    s.pid.map(|p| p.to_string()).unwrap_or_else(|| "?".into())
                ),
                _ => format!("Using the Loom backend already running at {}.", s.addr),
            };
        }
        Event::Unhealthy(e) => match s.phase {
            Phase::Ready | Phase::Degraded => {
                n.phase = Phase::Degraded;
                n.detail = "The Loom backend is not answering its health check.".into();
                n.last_error = Some(e);
            }
            // Still starting: failures are expected until it binds the port.
            Phase::Starting | Phase::Stopped => {}
        },
        Event::SpawnFailed(e) => {
            n.phase = Phase::Stopped;
            n.owner = Owner::None;
            n.pid = None;
            n.detail = "Loom Desktop could not start the local backend.".into();
            n.last_error = Some(e);
        }
        Event::ChildExited {
            error,
            will_restart,
        } => {
            n.pid = None;
            n.last_error = Some(error);
            if will_restart {
                n.phase = Phase::Degraded;
                n.restarts = s.restarts + 1;
                n.detail = format!(
                    "The local Loom backend stopped; restarting ({} of {MAX_RESTARTS}).",
                    n.restarts
                );
            } else {
                n.phase = Phase::Stopped;
                n.owner = Owner::None;
                n.detail = format!(
                    "The local Loom backend kept stopping; gave up after {} restarts.",
                    s.restarts
                );
            }
        }
        Event::Refused(reason) => {
            n.phase = Phase::Stopped;
            n.owner = Owner::None;
            n.pid = None;
            n.detail = "No Loom backend is running.".into();
            n.last_error = Some(reason);
        }
        Event::Stable => n.restarts = 0,
        Event::ExternalGone(e) => {
            n.phase = Phase::Degraded;
            n.owner = Owner::None;
            n.detail = "The Loom backend Desktop was using has gone away.".into();
            n.last_error = Some(e);
        }
        Event::ShutDown => {
            n.phase = Phase::Stopped;
            n.owner = Owner::None;
            n.pid = None;
            n.detail = "Loom Desktop stopped the local backend.".into();
        }
    }
    n
}

/// Backoff before restart number `restarts + 1`, or None to give up.
pub(crate) fn restart_delay(restarts: u32) -> Option<Duration> {
    (restarts < MAX_RESTARTS).then(|| Duration::from_secs((1u64 << restarts.min(5)).min(30)))
}

/// Health-poll interval while a backend is starting or degraded: 250 ms
/// doubling to a 5 s cap.
pub(crate) fn probe_backoff(attempt: u32) -> Duration {
    Duration::from_millis((250u64 << attempt.min(5)).min(5_000))
}

// ---------------------------------------------------------------------------
// Attach versus spawn (pure)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Probe {
    /// `/health` answered 2xx.
    Healthy,
    /// The server answered 401/403: a Loom with auth on. Desktop attaches and
    /// the UI reports the auth problem.
    AuthRequired,
    /// Something answered on the port, but not as a healthy Loom.
    Occupied(String),
    /// Nothing listens there.
    Unreachable(String),
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Decision {
    Attach,
    Spawn(PathBuf),
    Refuse(String),
}

pub(crate) fn decide(
    probe: &Probe,
    addr: &str,
    manage_enabled: bool,
    binary: &Result<PathBuf, String>,
) -> Decision {
    match probe {
        Probe::Healthy | Probe::AuthRequired => Decision::Attach,
        Probe::Occupied(e) => Decision::Refuse(format!(
            "Something other than a healthy Loom answers at {addr} ({e}); Desktop will not start a second backend on that port."
        )),
        Probe::Unreachable(_) if !manage_enabled => Decision::Refuse(format!(
            "No Loom backend answers at {addr}, and LOOM_MANAGE_BACKEND=0 tells Desktop not to start one."
        )),
        Probe::Unreachable(_) if !is_loopback(addr) => Decision::Refuse(format!(
            "No Loom backend answers at {addr}. Desktop only starts a backend on this machine (127.0.0.1)."
        )),
        Probe::Unreachable(_) => match binary {
            Ok(path) => Decision::Spawn(path.clone()),
            Err(e) => Decision::Refuse(e.clone()),
        },
    }
}

pub(crate) fn is_loopback(addr: &str) -> bool {
    match addr.parse::<SocketAddr>() {
        Ok(sa) => sa.ip().is_loopback(),
        Err(_) => addr
            .rsplit_once(':')
            .is_some_and(|(h, _)| h.eq_ignore_ascii_case("localhost")),
    }
}

/// `LOOM_MANAGE_BACKEND=0|false|no|off` turns the supervisor into attach-only.
pub(crate) fn manage_enabled(v: Option<&str>) -> bool {
    !matches!(
        v.map(|s| s.trim().to_ascii_lowercase()).as_deref(),
        Some("0" | "false" | "no" | "off")
    )
}

// ---------------------------------------------------------------------------
// Binary and address resolution
// ---------------------------------------------------------------------------

pub(crate) fn binary_name() -> &'static str {
    if cfg!(windows) { "looms.exe" } else { "looms" }
}

/// Where `looms` is: `LOOM_SERVER_BIN`, else next to this executable, else
/// on PATH. A set `LOOM_SERVER_BIN` that names no file is an error, never a
/// silent fall-through to some other binary.
pub(crate) fn resolve_binary(
    env_bin: Option<OsString>,
    exe_dir: Option<&Path>,
    path_var: Option<OsString>,
    name: &str,
) -> Result<PathBuf, String> {
    if let Some(p) = env_bin.filter(|p| !p.is_empty()).map(PathBuf::from) {
        return if p.is_file() {
            Ok(p)
        } else {
            Err(format!(
                "LOOM_SERVER_BIN points to {}, which is not a file.",
                p.display()
            ))
        };
    }
    if let Some(p) = exe_dir.map(|d| d.join(name)).filter(|p| p.is_file()) {
        return Ok(p);
    }
    if let Some(path) = path_var {
        for dir in std::env::split_paths(&path) {
            let p = dir.join(name);
            if p.is_file() {
                return Ok(p);
            }
        }
    }
    Err(format!(
        "Cannot find {name}: set LOOM_SERVER_BIN, put it next to Loom Desktop, or add it to PATH."
    ))
}

fn find_binary() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().ok();
    resolve_binary(
        std::env::var_os("LOOM_SERVER_BIN"),
        exe.as_deref().and_then(Path::parent),
        std::env::var_os("PATH"),
        binary_name(),
    )
}

/// The backend's data directory: `LOOM_DATA_DIR`, else `~/.loom` — the same
/// rule `looms` uses. Desktop only reads `looms.yaml` from it.
pub(crate) fn data_dir() -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("LOOM_DATA_DIR").filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(d));
    }
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .filter(|h| !h.is_empty())
        .map(|h| PathBuf::from(h).join(".loom"))
}

/// `server.host` and `server.http_port` from a `looms.yaml`. A deliberately
/// small reader: only those two scalar keys of the top-level `server:` block.
pub(crate) fn yaml_server_keys(yaml: &str) -> (Option<String>, Option<String>) {
    let (mut host, mut port) = (None, None);
    let mut in_server = false;
    let mut child_indent: Option<usize> = None;
    for raw in yaml.lines() {
        let line = raw.split(" #").next().unwrap_or("").trim_end();
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        if indent == 0 {
            in_server = line.trim() == "server:";
            child_indent = None;
            continue;
        }
        if !in_server {
            continue;
        }
        let ci = *child_indent.get_or_insert(indent);
        if indent != ci {
            continue; // nested deeper (tls:, cors:, …)
        }
        if let Some((k, v)) = line.trim().split_once(':') {
            let v = v.trim().trim_matches(|c| c == '"' || c == '\'').to_string();
            match k.trim() {
                "host" if !v.is_empty() => host = Some(v),
                "http_port" if !v.is_empty() => port = Some(v),
                _ => {}
            }
        }
    }
    (host, port)
}

/// The gateway address Desktop talks to. `LOOM_ADDR` wins. Otherwise the
/// backend's own settings, in its precedence: `LOOM_SERVER_HOST` /
/// `LOOM_SERVER_HTTP_PORT`, then `looms.yaml`, then 127.0.0.1:5006. A
/// wildcard bind host (0.0.0.0, ::) is reached on loopback.
pub(crate) fn resolve_addr(
    env_addr: Option<String>,
    env_host: Option<String>,
    env_port: Option<String>,
    yaml: Option<&str>,
) -> String {
    let clean = |v: Option<String>| v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if let Some(a) = clean(env_addr) {
        return a;
    }
    let (yaml_host, yaml_port) = yaml.map(yaml_server_keys).unwrap_or((None, None));
    let host = clean(env_host).or(yaml_host).unwrap_or_default();
    let host = match host.as_str() {
        "" | "0.0.0.0" | "::" | "[::]" | "localhost" => "127.0.0.1".to_string(),
        h if h.contains(':') && !h.starts_with('[') => format!("[{h}]"),
        h => h.to_string(),
    };
    let port = clean(env_port)
        .or(yaml_port)
        .and_then(|p| p.parse::<u16>().ok())
        .filter(|p| *p > 0)
        .unwrap_or(5006);
    format!("{host}:{port}")
}

/// The gateway address, resolved once per process (see [`resolve_addr`]).
pub(crate) fn configured_addr() -> String {
    static ADDR: OnceLock<String> = OnceLock::new();
    ADDR.get_or_init(|| {
        let yaml = data_dir().and_then(|d| std::fs::read_to_string(d.join("looms.yaml")).ok());
        resolve_addr(
            None,
            std::env::var("LOOM_SERVER_HOST").ok(),
            std::env::var("LOOM_SERVER_HTTP_PORT").ok(),
            yaml.as_deref(),
        )
    })
    .clone()
}

fn port_of(addr: &str) -> Option<u16> {
    addr.rsplit_once(':').and_then(|(_, p)| p.parse().ok())
}

// ---------------------------------------------------------------------------
// Health probe
// ---------------------------------------------------------------------------

pub(crate) fn probe(addr: &str) -> Probe {
    let sa = match addr.to_socket_addrs().ok().and_then(|mut it| it.next()) {
        Some(sa) => sa,
        None => return Probe::Unreachable(format!("{addr} is not a valid address")),
    };
    if let Err(e) = TcpStream::connect_timeout(&sa, Duration::from_secs(1)) {
        return Probe::Unreachable(format!("nothing listens at {addr}: {e}"));
    }
    // /health is the backend's cheap liveness route (no provider pings).
    match crate::loom_http_raw_at(
        &sa.to_string(),
        "GET",
        "/health",
        None,
        Duration::from_secs(5),
        &[],
    ) {
        Ok((status, _)) if (200..300).contains(&status) => Probe::Healthy,
        Ok((401 | 403, _)) => Probe::AuthRequired,
        Ok((status, _)) => Probe::Occupied(format!("/health answered HTTP {status}")),
        Err(e) => Probe::Occupied(e),
    }
}

// ---------------------------------------------------------------------------
// Crash containment (Windows Job Object)
// ---------------------------------------------------------------------------

/// On Windows a managed backend runs in a Job Object with
/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. Desktop holds the only handle to
/// it, so when Desktop exits for any reason (crash, Task Manager, power
/// button logout) Windows closes the handle and ends the backend and every
/// process it started. Only children Desktop spawns are ever assigned: an
/// attached (external) backend is never in the job and is never touched.
#[cfg(windows)]
pub(crate) mod job {
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject,
    };

    pub(crate) struct Job(HANDLE);
    // The handle is an opaque kernel reference, safe to use from any thread.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        pub(crate) fn new() -> Result<Job, String> {
            // SAFETY: plain Win32 calls on a handle this struct owns.
            unsafe {
                let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if h.is_null() {
                    return Err(format!(
                        "CreateJobObjectW: {}",
                        std::io::Error::last_os_error()
                    ));
                }
                let job = Job(h);
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    h,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const core::ffi::c_void,
                    std::mem::size_of_val(&info) as u32,
                );
                if ok == 0 {
                    return Err(format!(
                        "SetInformationJobObject: {}",
                        std::io::Error::last_os_error()
                    ));
                }
                Ok(job)
            }
        }

        pub(crate) fn assign(&self, child: &Child) -> Result<(), String> {
            // SAFETY: the child's handle is valid while `child` is borrowed.
            let ok = unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as HANDLE) };
            if ok == 0 {
                return Err(format!(
                    "AssignProcessToJobObject: {}",
                    std::io::Error::last_os_error()
                ));
            }
            Ok(())
        }

        /// End every process in the job (the backend and its descendants).
        pub(crate) fn terminate(&self) {
            // SAFETY: valid owned handle.
            unsafe { TerminateJobObject(self.0, 1) };
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: closes the handle this struct owns; with
            // KILL_ON_JOB_CLOSE this ends every process still in the job.
            unsafe { CloseHandle(self.0) };
        }
    }

    /// Desktop's one job, created on first use and never closed before the
    /// process ends: its lifetime *is* Desktop's lifetime.
    pub(crate) fn desktop() -> Option<&'static Job> {
        static JOB: std::sync::OnceLock<Option<Job>> = std::sync::OnceLock::new();
        JOB.get_or_init(|| match Job::new() {
            Ok(j) => Some(j),
            Err(e) => {
                log::warn!("loom backend: no crash containment: {e}");
                None
            }
        })
        .as_ref()
    }

    /// Put a just-spawned managed child into Desktop's job.
    pub(crate) fn contain(child: &Child) -> bool {
        match desktop().map(|j| j.assign(child)) {
            Some(Ok(())) => true,
            Some(Err(e)) => {
                log::warn!("loom backend: pid {} not contained: {e}", child.id());
                false
            }
            None => false,
        }
    }
}

// ---------------------------------------------------------------------------
// Supervisor (runtime)
// ---------------------------------------------------------------------------

struct Managed {
    child: Child,
    tail: Arc<Mutex<VecDeque<String>>>,
    /// In Desktop's Job Object (Windows): dies with Desktop.
    #[cfg_attr(not(windows), allow(dead_code))]
    contained: bool,
}

struct Supervisor {
    status: Mutex<BackendStatus>,
    child: Mutex<Option<Managed>>,
    stopping: AtomicBool,
    /// Set by a restart request; the loop clears it.
    restart_requested: AtomicBool,
    wake: (Mutex<()>, Condvar),
    app: OnceLock<AppHandle>,
    started: AtomicBool,
}

fn sup() -> &'static Supervisor {
    static S: OnceLock<Supervisor> = OnceLock::new();
    S.get_or_init(|| Supervisor {
        status: Mutex::new(BackendStatus::initial(&crate::loom_addr())),
        child: Mutex::new(None),
        stopping: AtomicBool::new(false),
        restart_requested: AtomicBool::new(false),
        wake: (Mutex::new(()), Condvar::new()),
        app: OnceLock::new(),
        started: AtomicBool::new(false),
    })
}

fn apply(ev: Event) -> BackendStatus {
    let s = sup();
    let (changed, now) = {
        let mut st = s.status.lock().unwrap_or_else(|e| e.into_inner());
        let n = next(&st, ev);
        let changed = n != *st;
        *st = n.clone();
        (changed, n)
    };
    if changed {
        log::info!("loom backend: {:?} {}", now.phase, now.detail);
        if let Some(app) = s.app.get() {
            let _ = app.emit(STATUS_EVENT, &now);
        }
    }
    now
}

fn current() -> BackendStatus {
    sup()
        .status
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// Sleep up to `d`; returns early (true) on shutdown or a restart request.
fn nap(d: Duration) -> bool {
    let s = sup();
    let (lock, cv) = &s.wake;
    let deadline = Instant::now() + d;
    let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        if s.stopping.load(Ordering::SeqCst) || s.restart_requested.load(Ordering::SeqCst) {
            return true;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return false;
        }
        g = cv
            .wait_timeout(g, left)
            .unwrap_or_else(|e| e.into_inner())
            .0;
    }
}

fn poke() {
    let (lock, cv) = &sup().wake;
    let _g = lock.lock().unwrap_or_else(|e| e.into_inner());
    cv.notify_all();
}

/// Start supervising. Called once from the Tauri setup hook.
pub(crate) fn start(app: AppHandle) {
    let _ = sup().app.set(app);
    start_loop(crate::loom_addr());
}

pub(crate) fn start_loop(addr: String) {
    if sup().started.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("loom-backend".into())
        .spawn(move || run_loop(&addr));
}

fn run_loop(addr: &str) {
    let s = sup();
    let manage = manage_enabled(std::env::var("LOOM_MANAGE_BACKEND").ok().as_deref());
    // After the restart budget is spent Desktop only re-checks for an
    // external backend until the user asks to retry.
    let mut gave_up = false;
    while !s.stopping.load(Ordering::SeqCst) {
        if s.restart_requested.swap(false, Ordering::SeqCst) {
            gave_up = false;
            apply(Event::Stable); // a manual retry gets a fresh budget
        }
        let p = probe(addr);
        let decision = decide(&p, addr, manage, &find_binary());
        match decision {
            Decision::Attach => {
                apply(Event::Attached);
                watch_external(addr);
            }
            Decision::Spawn(_) if gave_up => {
                nap(IDLE_POLL);
            }
            Decision::Spawn(bin) => match spawn_child(&bin, addr) {
                Ok(m) => {
                    let pid = m.child.id();
                    *s.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(m);
                    if s.stopping.load(Ordering::SeqCst) {
                        stop_child();
                        return;
                    }
                    apply(Event::Spawned {
                        pid,
                        binary: bin.display().to_string(),
                    });
                    let Some(error) = watch_child(addr) else {
                        return;
                    };
                    let restarts = current().restarts;
                    match restart_delay(restarts) {
                        Some(d) => {
                            apply(Event::ChildExited {
                                error,
                                will_restart: true,
                            });
                            nap(d);
                        }
                        None => {
                            apply(Event::ChildExited {
                                error,
                                will_restart: false,
                            });
                            gave_up = true;
                            nap(IDLE_POLL);
                        }
                    }
                }
                Err(e) => {
                    apply(Event::SpawnFailed(e));
                    gave_up = true;
                    nap(IDLE_POLL);
                }
            },
            Decision::Refuse(reason) => {
                // Keep re-checking: a backend started by hand is attached.
                apply(Event::Refused(reason));
                nap(IDLE_POLL);
            }
        }
    }
}

/// Watch an external backend until it is gone (or Desktop exits).
fn watch_external(addr: &str) {
    let mut unreachable = 0;
    let mut attempt = 0;
    loop {
        let wait = if current().phase == Phase::Ready {
            READY_POLL
        } else {
            probe_backoff(attempt)
        };
        if nap(wait) {
            return;
        }
        match probe(addr) {
            Probe::Healthy | Probe::AuthRequired => {
                unreachable = 0;
                attempt = 0;
                apply(Event::Healthy);
            }
            Probe::Unreachable(e) => {
                unreachable += 1;
                attempt += 1;
                if unreachable >= GONE_AFTER_FAILURES {
                    apply(Event::ExternalGone(e));
                    return;
                }
                apply(Event::Unhealthy(e));
            }
            Probe::Occupied(e) => {
                attempt += 1;
                apply(Event::Unhealthy(e));
            }
        }
    }
}

/// Watch the managed child. Returns why it stopped, or None when Desktop
/// itself is stopping it.
fn watch_child(addr: &str) -> Option<String> {
    let s = sup();
    let spawned = Instant::now();
    let mut ready_since: Option<Instant> = None;
    let mut failures = 0u32;
    let mut attempt = 0u32;
    loop {
        let wait = if current().phase == Phase::Ready {
            READY_POLL
        } else {
            probe_backoff(attempt)
        };
        let interrupted = nap(wait);
        if s.stopping.load(Ordering::SeqCst) {
            return None;
        }
        if interrupted && s.restart_requested.load(Ordering::SeqCst) {
            stop_child();
            return Some("restarted on request".into());
        }
        if let Some(exit) = child_exit() {
            return Some(exit);
        }
        match probe(addr) {
            Probe::Healthy | Probe::AuthRequired => {
                failures = 0;
                attempt = 0;
                apply(Event::Healthy);
                let since = *ready_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= STABLE_AFTER && current().restarts > 0 {
                    apply(Event::Stable);
                }
            }
            Probe::Unreachable(e) | Probe::Occupied(e) => {
                ready_since = None;
                attempt += 1;
                let starting = current().phase == Phase::Starting;
                if starting && spawned.elapsed() >= START_TIMEOUT {
                    stop_child();
                    return Some(format!(
                        "looms did not answer its health check within {}s ({e}){}",
                        START_TIMEOUT.as_secs(),
                        tail_suffix()
                    ));
                }
                if !starting {
                    failures += 1;
                    if failures >= HUNG_AFTER_FAILURES {
                        stop_child();
                        return Some(format!("looms stopped answering its health check ({e})"));
                    }
                }
                apply(Event::Unhealthy(e));
            }
        }
    }
}

/// The managed child's exit, if it has exited.
fn child_exit() -> Option<String> {
    let mut g = sup().child.lock().unwrap_or_else(|e| e.into_inner());
    let m = g.as_mut()?;
    match m.child.try_wait() {
        Ok(Some(status)) => {
            let tail = last_line(&m.tail);
            *g = None;
            Some(match tail {
                Some(t) => format!("looms exited ({status}): {t}"),
                None => format!("looms exited ({status})"),
            })
        }
        Ok(None) => None,
        Err(e) => Some(format!("cannot watch looms: {e}")),
    }
}

fn last_line(tail: &Mutex<VecDeque<String>>) -> Option<String> {
    tail.lock().ok()?.back().cloned()
}

fn tail_suffix() -> String {
    let g = sup().child.lock().unwrap_or_else(|e| e.into_inner());
    g.as_ref()
        .and_then(|m| last_line(&m.tail))
        .map(|t| format!("; last output: {t}"))
        .unwrap_or_default()
}

fn spawn_child(binary: &Path, addr: &str) -> Result<Managed, String> {
    let mut cmd = Command::new(binary);
    cmd.arg("serve");
    // Make the child listen where Desktop will look. No database path: the
    // backend owns loom.db through its own config.
    if let Some(port) = port_of(addr) {
        cmd.arg("--http-port").arg(port.to_string());
    }
    // Run from the data directory so the backend's "./looms.yaml" lookup
    // cannot pick up a stray file from wherever Desktop was launched.
    if let Some(d) = data_dir().filter(|d| d.is_dir()) {
        cmd.current_dir(d);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Cannot start {}: {e}", binary.display()))?;
    // Before anything else: a Desktop crash from here on takes it down.
    #[cfg(windows)]
    let contained = job::contain(&child);
    #[cfg(not(windows))]
    let contained = false;
    let tail = Arc::new(Mutex::new(VecDeque::new()));
    if let Some(out) = child.stdout.take() {
        drain(out, tail.clone());
    }
    if let Some(err) = child.stderr.take() {
        drain(err, tail.clone());
    }
    Ok(Managed {
        child,
        tail,
        contained,
    })
}

/// Keep the last lines of the child's output (for the error message) and
/// keep its pipes drained so it never blocks on a full buffer.
fn drain(r: impl Read + Send + 'static, tail: Arc<Mutex<VecDeque<String>>>) {
    std::thread::spawn(move || {
        for line in BufReader::new(r).lines() {
            let Ok(line) = line else { break };
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if let Ok(mut t) = tail.lock() {
                if t.len() >= 20 {
                    t.pop_front();
                }
                t.push_back(line.chars().take(300).collect());
            }
        }
    });
}

/// Stop the managed child, if any. Never touches an external backend.
fn stop_child() {
    let taken = sup().child.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(mut m) = taken {
        #[cfg(unix)]
        {
            // Ask politely first so the backend can checkpoint its database.
            let _ = Command::new("kill")
                .arg("-TERM")
                .arg(m.child.id().to_string())
                .status();
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if let Ok(Some(_)) = m.child.try_wait() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        // Windows: end the whole job, so tools the backend started go too.
        // Only Desktop-spawned children are ever in it.
        #[cfg(windows)]
        if m.contained {
            if let Some(j) = job::desktop() {
                j.terminate();
            }
        }
        let _ = m.child.kill();
        let _ = m.child.wait();
    }
}

/// Stop supervising and stop the backend if — and only if — Desktop
/// started it. Called on app exit.
pub(crate) fn shutdown() {
    let s = sup();
    s.stopping.store(true, Ordering::SeqCst);
    poke();
    let owned = s.child.lock().map(|g| g.is_some()).unwrap_or(false);
    if owned {
        stop_child();
        apply(Event::ShutDown);
    }
}

#[tauri::command]
pub(crate) fn loom_backend_status() -> BackendStatus {
    current()
}

/// Retry after Desktop gave up, or restart a managed backend. An external
/// backend is left alone (the loop simply re-checks it).
#[tauri::command]
pub(crate) fn loom_backend_restart() -> BackendStatus {
    let s = sup();
    s.restart_requested.store(true, Ordering::SeqCst);
    poke();
    current()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn status(phase: Phase, owner: Owner) -> BackendStatus {
        BackendStatus {
            phase,
            owner,
            ..BackendStatus::initial("127.0.0.1:5006")
        }
    }

    fn this_exe() -> PathBuf {
        std::env::current_exe().unwrap()
    }

    // --- binary resolution ---

    #[test]
    fn binary_env_var_wins_when_it_names_a_file() {
        let exe = this_exe();
        let got = resolve_binary(Some(exe.clone().into()), None, None, "nope").unwrap();
        assert_eq!(got, exe);
    }

    #[test]
    fn binary_env_var_naming_no_file_is_an_error_not_a_fallthrough() {
        let exe = this_exe();
        let name = exe.file_name().unwrap().to_str().unwrap().to_string();
        // Even though the exe dir would match, a bad LOOM_SERVER_BIN is reported.
        let err = resolve_binary(
            Some(OsString::from("Z:/definitely/missing/looms.exe")),
            exe.parent(),
            None,
            &name,
        )
        .unwrap_err();
        assert!(err.contains("LOOM_SERVER_BIN"), "{err}");
    }

    #[test]
    fn binary_empty_env_var_is_ignored() {
        let exe = this_exe();
        let name = exe.file_name().unwrap().to_str().unwrap().to_string();
        let got = resolve_binary(Some(OsString::new()), exe.parent(), None, &name).unwrap();
        assert_eq!(got, exe);
    }

    #[test]
    fn binary_next_to_exe_beats_path() {
        let exe = this_exe();
        let name = exe.file_name().unwrap().to_str().unwrap().to_string();
        let path = std::env::join_paths([exe.parent().unwrap()]).unwrap();
        let got = resolve_binary(None, exe.parent(), Some(path), &name).unwrap();
        assert_eq!(got, exe.parent().unwrap().join(&name));
    }

    #[test]
    fn binary_found_on_path() {
        let exe = this_exe();
        let name = exe.file_name().unwrap().to_str().unwrap().to_string();
        // A directory that does not exist, without ':' (the PATH separator on
        // Unix, where join_paths rejects it).
        let missing = exe.parent().unwrap().join("no-such-dir-for-loom-test");
        let path = std::env::join_paths([missing.as_path(), exe.parent().unwrap()]).unwrap();
        let got = resolve_binary(None, Some(&missing), Some(path), &name).unwrap();
        assert_eq!(got, exe.parent().unwrap().join(&name));
    }

    #[test]
    fn binary_not_found_says_how_to_fix() {
        let err = resolve_binary(None, None, None, "looms.exe").unwrap_err();
        assert!(
            err.contains("LOOM_SERVER_BIN") && err.contains("PATH"),
            "{err}"
        );
    }

    // --- address resolution ---

    #[test]
    fn addr_env_wins() {
        assert_eq!(
            resolve_addr(
                Some(" 10.0.0.5:7000 ".into()),
                Some("h".into()),
                Some("1".into()),
                None
            ),
            "10.0.0.5:7000"
        );
    }

    #[test]
    fn addr_defaults_to_loopback_5006() {
        assert_eq!(resolve_addr(None, None, None, None), "127.0.0.1:5006");
    }

    #[test]
    fn addr_reads_looms_yaml_server_block_and_maps_wildcard_host() {
        let yaml = "storage:\n    http_port: 1\nserver:\n    host: 0.0.0.0\n    port: 60051\n    http_port: 5106  # rest\n    tls:\n        http_port: 9\nagents: {}\n";
        assert_eq!(
            yaml_server_keys(yaml),
            (Some("0.0.0.0".into()), Some("5106".into()))
        );
        assert_eq!(resolve_addr(None, None, None, Some(yaml)), "127.0.0.1:5106");
    }

    #[test]
    fn addr_env_server_keys_beat_yaml() {
        let yaml = "server:\n  host: 127.0.0.1\n  http_port: 5106\n";
        assert_eq!(
            resolve_addr(None, None, Some("5206".into()), Some(yaml)),
            "127.0.0.1:5206"
        );
    }

    #[test]
    fn addr_zero_or_bad_port_falls_back_to_5006() {
        let yaml = "server:\n  http_port: 0\n";
        assert_eq!(resolve_addr(None, None, None, Some(yaml)), "127.0.0.1:5006");
        assert_eq!(
            resolve_addr(None, None, Some("abc".into()), None),
            "127.0.0.1:5006"
        );
    }

    #[test]
    fn loopback_detection() {
        assert!(is_loopback("127.0.0.1:5006"));
        assert!(is_loopback("[::1]:5006"));
        assert!(is_loopback("localhost:5006"));
        assert!(!is_loopback("10.1.2.3:5006"));
        assert!(!is_loopback("loom.example.com:5006"));
    }

    #[test]
    fn manage_flag_parsing() {
        assert!(manage_enabled(None));
        assert!(manage_enabled(Some("1")));
        for off in ["0", "false", "NO", " off "] {
            assert!(!manage_enabled(Some(off)), "{off}");
        }
    }

    // --- attach versus spawn ---

    const A: &str = "127.0.0.1:5006";

    fn bin() -> Result<PathBuf, String> {
        Ok(PathBuf::from("looms.exe"))
    }

    #[test]
    fn healthy_backend_is_attached_never_spawned() {
        assert_eq!(decide(&Probe::Healthy, A, true, &bin()), Decision::Attach);
        assert_eq!(
            decide(&Probe::AuthRequired, A, true, &bin()),
            Decision::Attach
        );
    }

    #[test]
    fn unreachable_loopback_spawns() {
        let p = Probe::Unreachable("refused".into());
        assert_eq!(
            decide(&p, A, true, &bin()),
            Decision::Spawn(PathBuf::from("looms.exe"))
        );
    }

    #[test]
    fn occupied_port_is_refused() {
        let p = Probe::Occupied("HTTP 404".into());
        assert!(
            matches!(decide(&p, A, true, &bin()), Decision::Refuse(r) if r.contains("HTTP 404"))
        );
    }

    #[test]
    fn remote_address_is_never_spawned() {
        let p = Probe::Unreachable("refused".into());
        assert!(matches!(
            decide(&p, "10.0.0.5:5006", true, &bin()),
            Decision::Refuse(_)
        ));
    }

    #[test]
    fn opt_out_and_missing_binary_refuse() {
        let p = Probe::Unreachable("refused".into());
        assert!(
            matches!(decide(&p, A, false, &bin()), Decision::Refuse(r) if r.contains("LOOM_MANAGE_BACKEND"))
        );
        let missing = Err("Cannot find looms.exe".to_string());
        assert!(
            matches!(decide(&p, A, true, &missing), Decision::Refuse(r) if r.contains("Cannot find"))
        );
    }

    // --- state transitions ---

    #[test]
    fn spawn_then_healthy_is_ready_and_owned() {
        let s = BackendStatus::initial(A);
        let s = next(
            &s,
            Event::Spawned {
                pid: 42,
                binary: "looms.exe".into(),
            },
        );
        assert_eq!(
            (s.phase, s.owner, s.pid),
            (Phase::Starting, Owner::Desktop, Some(42))
        );
        let s = next(&s, Event::Healthy);
        assert_eq!(s.phase, Phase::Ready);
        assert!(s.detail.contains("pid 42"), "{}", s.detail);
    }

    #[test]
    fn attach_is_external() {
        let s = next(&BackendStatus::initial(A), Event::Attached);
        assert_eq!(
            (s.phase, s.owner, s.pid),
            (Phase::Ready, Owner::External, None)
        );
    }

    #[test]
    fn failed_probe_while_starting_stays_starting() {
        let s = status(Phase::Starting, Owner::Desktop);
        assert_eq!(
            next(&s, Event::Unhealthy("refused".into())).phase,
            Phase::Starting
        );
    }

    #[test]
    fn failed_probe_when_ready_degrades_and_recovers() {
        let s = status(Phase::Ready, Owner::External);
        let s = next(&s, Event::Unhealthy("timeout".into()));
        assert_eq!(s.phase, Phase::Degraded);
        assert_eq!(s.last_error.as_deref(), Some("timeout"));
        assert_eq!(next(&s, Event::Healthy).phase, Phase::Ready);
    }

    #[test]
    fn crash_with_budget_restarts_then_gives_up() {
        let mut s = status(Phase::Ready, Owner::Desktop);
        s.pid = Some(7);
        let s = next(
            &s,
            Event::ChildExited {
                error: "exit 1".into(),
                will_restart: true,
            },
        );
        assert_eq!((s.phase, s.restarts, s.pid), (Phase::Degraded, 1, None));
        let s = next(
            &s,
            Event::ChildExited {
                error: "exit 2".into(),
                will_restart: false,
            },
        );
        assert_eq!((s.phase, s.owner), (Phase::Stopped, Owner::None));
        assert_eq!(s.last_error.as_deref(), Some("exit 2"));
    }

    #[test]
    fn stable_resets_restart_budget() {
        let mut s = status(Phase::Ready, Owner::Desktop);
        s.restarts = 3;
        assert_eq!(next(&s, Event::Stable).restarts, 0);
    }

    #[test]
    fn spawn_failure_and_refusal_stop_with_error() {
        let s = next(
            &BackendStatus::initial(A),
            Event::SpawnFailed("no such file".into()),
        );
        assert_eq!(
            (s.phase, s.last_error.as_deref()),
            (Phase::Stopped, Some("no such file"))
        );
        let s = next(&BackendStatus::initial(A), Event::Refused("remote".into()));
        assert_eq!((s.phase, s.owner), (Phase::Stopped, Owner::None));
    }

    #[test]
    fn external_gone_degrades_and_drops_ownership() {
        let s = next(
            &status(Phase::Ready, Owner::External),
            Event::ExternalGone("refused".into()),
        );
        assert_eq!((s.phase, s.owner), (Phase::Degraded, Owner::None));
    }

    #[test]
    fn shutdown_stops() {
        let mut s = status(Phase::Ready, Owner::Desktop);
        s.pid = Some(9);
        let s = next(&s, Event::ShutDown);
        assert_eq!(
            (s.phase, s.owner, s.pid),
            (Phase::Stopped, Owner::None, None)
        );
    }

    #[test]
    fn restart_backoff_is_capped_and_bounded() {
        assert_eq!(restart_delay(0), Some(Duration::from_secs(1)));
        assert_eq!(restart_delay(1), Some(Duration::from_secs(2)));
        assert_eq!(restart_delay(4), Some(Duration::from_secs(16)));
        assert_eq!(restart_delay(MAX_RESTARTS), None);
        assert_eq!(probe_backoff(0), Duration::from_millis(250));
        assert_eq!(probe_backoff(50), Duration::from_millis(5_000));
    }

    #[test]
    fn status_serializes_snake_case_for_the_ui() {
        let v = serde_json::to_value(status(Phase::Degraded, Owner::Desktop)).unwrap();
        assert_eq!(v["phase"], "degraded");
        assert_eq!(v["owner"], "desktop");
        assert!(v.get("last_error").is_some());
    }

    /// The real code path end to end: nothing listens, so the supervisor
    /// starts `looms serve`, sees it healthy, and stops it on shutdown.
    /// Opt-in because it runs a real backend against the real data dir:
    ///   LOOM_SERVER_BIN=…/looms.exe LOOM_ADDR=127.0.0.1:5096 \
    ///   cargo test --lib backend::tests::real_looms -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_looms_is_started_supervised_and_stopped() {
        let addr = crate::loom_addr();
        assert!(
            matches!(probe(&addr), Probe::Unreachable(_)),
            "something already answers at {addr}; pick a free LOOM_ADDR"
        );
        start_loop(addr.clone());
        let deadline = Instant::now() + START_TIMEOUT + Duration::from_secs(10);
        let ready = loop {
            let s = current();
            if s.phase == Phase::Ready || Instant::now() > deadline || s.phase == Phase::Stopped {
                break s;
            }
            std::thread::sleep(Duration::from_millis(250));
        };
        eprintln!("ready status: {ready:?}");
        assert_eq!(
            (ready.phase, ready.owner),
            (Phase::Ready, Owner::Desktop),
            "{ready:?}"
        );
        let pid = ready.pid.expect("managed pid");
        assert_eq!(probe(&addr), Probe::Healthy);
        shutdown();
        let stopped = current();
        eprintln!("after shutdown: {stopped:?}");
        assert_eq!(
            (stopped.phase, stopped.owner, stopped.pid),
            (Phase::Stopped, Owner::None, None)
        );
        assert!(sup().child.lock().unwrap().is_none());
        std::thread::sleep(Duration::from_millis(500));
        assert!(
            matches!(probe(&addr), Probe::Unreachable(_)),
            "pid {pid} still answers"
        );
    }

    // --- crash containment (Windows) ---

    /// A long-lived stand-in process (no backend, no install): `ping` waits
    /// about a minute and touches nothing.
    #[cfg(windows)]
    fn sleeper() -> Child {
        Command::new("ping")
            .args(["-n", "60", "127.0.0.1"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }

    #[cfg(windows)]
    fn alive(pid: u32) -> bool {
        let out = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
    }

    #[cfg(windows)]
    fn wait_gone(pid: u32) -> bool {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if !alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        false
    }

    /// Closing the job's last handle — what Windows does when Desktop dies —
    /// ends the contained child and leaves an independent process alone.
    #[cfg(windows)]
    #[test]
    fn job_close_kills_contained_child_only() {
        let job = job::Job::new().unwrap();
        let mut contained = sleeper();
        job.assign(&contained).unwrap();
        let mut independent = sleeper();
        drop(job);
        let deadline = Instant::now() + Duration::from_secs(10);
        while contained.try_wait().unwrap().is_none() {
            assert!(
                Instant::now() < deadline,
                "contained child survived job close"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(
            independent.try_wait().unwrap().is_none(),
            "independent process was killed"
        );
        let _ = independent.kill();
        let _ = independent.wait();
    }

    /// Stopping the managed backend ends the job's processes only.
    #[cfg(windows)]
    #[test]
    fn job_terminate_spares_independent_processes() {
        let job = job::Job::new().unwrap();
        let mut contained = sleeper();
        job.assign(&contained).unwrap();
        let mut independent = sleeper();
        job.terminate();
        let _ = contained.wait();
        assert!(
            independent.try_wait().unwrap().is_none(),
            "independent process was killed"
        );
        let _ = independent.kill();
        let _ = independent.wait();
    }

    /// Stand-in "Desktop" for the crash test below: contains a child the way
    /// `spawn_child` does, reports its pid, then waits to be killed.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn crash_helper_desktop() {
        if std::env::var_os("LOOM_JOB_CRASH_HELPER").is_none() {
            return;
        }
        let child = sleeper();
        assert!(job::contain(&child));
        println!("CONTAINED_PID={}", child.id());
        use std::io::Write;
        std::io::stdout().flush().unwrap();
        std::thread::sleep(Duration::from_secs(120));
    }

    /// The crash path end to end: a separate "Desktop" process contains a
    /// child through `job::contain`, then is killed outright (no shutdown
    /// hook runs). Windows must end the contained child, and a process
    /// started independently — like an external backend — must survive.
    #[cfg(windows)]
    #[test]
    fn desktop_crash_takes_managed_child_but_not_independent_one() {
        let mut independent = sleeper();
        let mut desktop = Command::new(std::env::current_exe().unwrap())
            .args([
                "backend::tests::crash_helper_desktop",
                "--exact",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env("LOOM_JOB_CRASH_HELPER", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let out = desktop.stdout.take().unwrap();
        let pid: u32 = BufReader::new(out)
            .lines()
            .map_while(Result::ok)
            // libtest prints "test … " on the same line first.
            .find_map(|l| {
                l.split_once("CONTAINED_PID=")
                    .and_then(|(_, p)| p.trim().parse().ok())
            })
            .expect("helper reported no pid");
        assert!(alive(pid), "contained child not running before the crash");
        desktop.kill().unwrap(); // TerminateProcess: a crash, not a shutdown
        let _ = desktop.wait();
        assert!(
            wait_gone(pid),
            "contained child {pid} outlived the crashed Desktop"
        );
        assert!(
            independent.try_wait().unwrap().is_none(),
            "independent process was killed"
        );
        let _ = independent.kill();
        let _ = independent.wait();
    }

    #[test]
    fn probe_of_a_closed_port_is_unreachable() {
        // Bind then drop to get a port nothing listens on.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        assert!(matches!(
            probe(&format!("127.0.0.1:{port}")),
            Probe::Unreachable(_)
        ));
    }
}
