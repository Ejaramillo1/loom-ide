//! Client for the persistent trace database sidecar (`loom-trace-db`).
//!
//! The sidecar owns an installation-scoped database under
//! `<app-data>/loom-ide/trace-db` and is driven over stdin/stdout, one JSON
//! request and one JSON response per line. It opens no network listener.
//! This module starts it on first use, restarts it after it exits, and turns
//! each failure into a coded error the UI and Loom agents can read.
//!
//! The sidecar is optional. Without it (no binary configured or found),
//! imported traces keep being read from the saved JSONL archive, exactly as
//! before. Once the active archive has a committed import in the database,
//! the database is authoritative for that archive's traces; the archive stays
//! on disk as the migration and recovery source and is never modified.

use serde::Serialize;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const START_TIMEOUT: Duration = Duration::from_secs(60);
const READ_TIMEOUT: Duration = Duration::from_secs(60);
const IMPORT_TIMEOUT: Duration = Duration::from_secs(30 * 60);

pub(crate) fn db_root(app_data: &Path) -> PathBuf {
    app_data.join("loom-ide").join("trace-db")
}

fn installation_file(app_data: &Path) -> PathBuf {
    app_data.join("loom-ide").join("installation.json")
}

/// This installation's stable identity, created once and never rewritten.
/// It scopes every database row, so traces imported by different
/// installations cannot collide even when their trace IDs are equal.
pub(crate) fn installation_id(app_data: &Path) -> Result<String, String> {
    let path = installation_file(app_data);
    let read = |p: &Path| -> Result<Option<String>, String> {
        match std::fs::read_to_string(p) {
            Ok(text) => {
                let v: Value = serde_json::from_str(&text)
                    .map_err(|e| format!("TRACE_DB_INSTALLATION_CORRUPT: {}: {e}", p.display()))?;
                let id = v
                    .get("install_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                    return Err(format!(
                        "TRACE_DB_INSTALLATION_CORRUPT: {} has no valid install_id",
                        p.display()
                    ));
                }
                Ok(Some(id.to_string()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("Cannot read {}: {e}", p.display())),
        }
    };
    if let Some(id) = read(&path)? {
        return Ok(id);
    }
    std::fs::create_dir_all(path.parent().ok_or("Invalid app data directory.")?)
        .map_err(|e| e.to_string())?;
    let id = uuid::Uuid::new_v4().to_string();
    let body = serde_json::to_string_pretty(&json!({
        "install_id": id,
        "created_at_unix": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    }))
    .map_err(|e| e.to_string())?;
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(mut f) => {
            f.write_all(body.as_bytes())
                .and_then(|_| f.sync_all())
                .map_err(|e| e.to_string())?;
            Ok(id)
        }
        // Another instance created it first: use theirs.
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            read(&path)?.ok_or("TRACE_DB_INSTALLATION_CORRUPT".into())
        }
        Err(e) => Err(format!("Cannot create {}: {e}", path.display())),
    }
}

/// Where the sidecar binary is: `LOOM_TRACE_DB_BIN`, else next to this
/// executable. None means the database is not installed.
pub(crate) fn sidecar_binary() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("LOOM_TRACE_DB_BIN")
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
    {
        return Some(p);
    }
    let exe = std::env::current_exe().ok()?;
    let name = if cfg!(windows) {
        "loom-trace-db.exe"
    } else {
        "loom-trace-db"
    };
    let p = exe.parent()?.join(name);
    p.is_file().then_some(p)
}

struct Process {
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<String>,
    root: PathBuf,
    binary: PathBuf,
    started: Instant,
    next_id: u64,
}

#[derive(Default)]
struct State {
    proc: Option<Process>,
    restarts: u64,
    last_error: Option<String>,
    last_progress: Option<Value>,
    /// Imported-trace reads answered by the database / by the archive.
    db_reads: u64,
    archive_reads: u64,
    /// Listing/overview requests answered by the database / by the index.
    db_listings: u64,
    index_listings: u64,
    /// Live traces stored, failed to store, and served from the database
    /// because Loom could not.
    live_captures: u64,
    live_capture_failures: u64,
    live_fallback_reads: u64,
    last_capture: Option<Value>,
}

fn bump(f: impl FnOnce(&mut State)) {
    if let Ok(mut st) = state().lock() {
        f(&mut st);
    }
}

/// Database errors after which the caller should use the archive/index.
fn db_cannot_answer(e: &str) -> bool {
    [
        "TRACE_DB_NOT_MIGRATED",
        "TRACE_DB_UNAVAILABLE",
        "TRACE_DB_INIT_FAILED",
        "TRACE_DB_TIMEOUT",
        "TRACE_DB_NOT_INSTALLED",
    ]
    .iter()
    .any(|c| e.starts_with(c))
}

fn note_read(from_db: bool) {
    if let Ok(mut st) = state().lock() {
        if from_db {
            st.db_reads += 1
        } else {
            st.archive_reads += 1
        }
    }
}

fn state() -> &'static Mutex<State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(Default::default)
}

fn spawn(binary: &Path, root: &Path) -> Result<Process, String> {
    std::fs::create_dir_all(root).map_err(|e| format!("TRACE_DB_INIT_FAILED: {e}"))?;
    let mut cmd = Command::new(binary);
    cmd.arg("--root")
        .arg(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "TRACE_DB_UNAVAILABLE: cannot start {}: {e}",
            binary.display()
        )
    })?;
    let stdin = child.stdin.take().ok_or("TRACE_DB_UNAVAILABLE: no stdin")?;
    let stdout = child
        .stdout
        .take()
        .ok_or("TRACE_DB_UNAVAILABLE: no stdout")?;
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            match line {
                Ok(l) => {
                    if tx.send(l).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });
    let deadline = Instant::now() + START_TIMEOUT;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(left) {
            Ok(line) => {
                let v: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
                match v.get("event").and_then(Value::as_str) {
                    Some("ready") => break,
                    Some("fatal") => {
                        let _ = child.kill();
                        return Err(format!("TRACE_DB_INIT_FAILED: {}", v["error"]));
                    }
                    _ => {}
                }
            }
            Err(_) => {
                let _ = child.kill();
                return Err("TRACE_DB_UNAVAILABLE: sidecar did not become ready".into());
            }
        }
    }
    Ok(Process {
        child,
        stdin,
        lines: rx,
        root: root.to_path_buf(),
        binary: binary.to_path_buf(),
        started: Instant::now(),
        next_id: 1,
    })
}

/// Sends one request and waits for its response. Restarts the sidecar if it
/// has exited. Errors are `CODE: message` strings.
pub(crate) fn request(app_data: &Path, mut req: Value, timeout: Duration) -> Result<Value, String> {
    let binary = sidecar_binary()
        .ok_or("TRACE_DB_NOT_INSTALLED: no loom-trace-db binary configured or found")?;
    let root = db_root(app_data);
    let mut st = state()
        .lock()
        .map_err(|_| "TRACE_DB_UNAVAILABLE: state lock poisoned")?;
    let alive = st.proc.as_mut().is_some_and(|p| {
        p.root == root && p.binary == binary && matches!(p.child.try_wait(), Ok(None))
    });
    if !alive {
        if let Some(mut old) = st.proc.take() {
            let _ = old.child.kill();
            st.restarts += 1;
        }
        match spawn(&binary, &root) {
            Ok(p) => st.proc = Some(p),
            Err(e) => {
                st.last_error = Some(e.clone());
                return Err(e);
            }
        }
    }
    let p = st.proc.as_mut().expect("process started above");
    let id = p.next_id;
    p.next_id += 1;
    req["id"] = json!(id);
    let line = format!("{req}\n");
    if let Err(e) = p
        .stdin
        .write_all(line.as_bytes())
        .and_then(|_| p.stdin.flush())
    {
        let msg = format!("TRACE_DB_UNAVAILABLE: write failed: {e}");
        st.last_error = Some(msg.clone());
        st.proc = None;
        return Err(msg);
    }
    let deadline = Instant::now() + timeout;
    loop {
        let p = st.proc.as_mut().expect("process present");
        match p
            .lines
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            Ok(line) => {
                let v: Value = match serde_json::from_str(&line) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                if v.get("id").and_then(Value::as_u64) != Some(id) {
                    continue;
                }
                if v.get("event").and_then(Value::as_str) == Some("progress") {
                    st.last_progress = v.get("progress").cloned();
                    continue;
                }
                if v.get("ok").and_then(Value::as_bool) == Some(true) {
                    return Ok(v.get("result").cloned().unwrap_or(Value::Null));
                }
                let code = v["error"]["code"].as_str().unwrap_or("TRACE_DB_ERROR");
                let msg = format!(
                    "{code}: {}",
                    v["error"]["message"].as_str().unwrap_or_default()
                );
                st.last_error = Some(msg.clone());
                return Err(msg);
            }
            Err(RecvTimeoutError::Timeout) => {
                // The request may still finish; the process is replaced so
                // the next request does not read this one's late response.
                if let Some(mut p) = st.proc.take() {
                    let _ = p.child.kill();
                }
                let msg = "TRACE_DB_TIMEOUT: sidecar did not answer in time; it was restarted"
                    .to_string();
                st.last_error = Some(msg.clone());
                return Err(msg);
            }
            Err(RecvTimeoutError::Disconnected) => {
                st.proc = None;
                let msg = "TRACE_DB_UNAVAILABLE: sidecar exited".to_string();
                st.last_error = Some(msg.clone());
                return Err(msg);
            }
        }
    }
}

/// Imports a saved archive's `traces.jsonl` (idempotent: an already
/// committed source is reported, not imported again).
pub(crate) fn import_archive(app_data: &Path, archive: &Path) -> Result<Value, String> {
    let install_id = installation_id(app_data)?;
    request(
        app_data,
        json!({ "op": "import", "install_id": install_id, "archive_path": archive.to_string_lossy() }),
        IMPORT_TIMEOUT,
    )
}

/// The trace from the database when the active archive has been migrated.
/// `Ok(None)` means the database cannot answer for this archive (not
/// installed, unavailable, or the archive not yet imported) and the caller
/// should read the archive. A migrated archive's answer, including
/// "not found", is final.
pub(crate) fn migrated_trace(
    app_data: &Path,
    archive: &Path,
    trace_id: &str,
) -> Result<Option<crate::Trace>, String> {
    if sidecar_binary().is_none() {
        note_read(false);
        return Ok(None);
    }
    let install_id = installation_id(app_data)?;
    let req = json!({
        "op": "get_trace",
        "install_id": install_id,
        "trace_id": trace_id,
        "archive_path": archive.to_string_lossy(),
    });
    match request(app_data, req, READ_TIMEOUT) {
        Ok(v) => {
            note_read(true);
            serde_json::from_value(v["trace"].clone())
                .map(Some)
                .map_err(|e| format!("TRACE_DB_CORRUPT: unexpected trace shape: {e}"))
        }
        Err(e) if db_cannot_answer(&e) => {
            log::warn!("Trace database cannot answer; reading the archive: {e}");
            note_read(false);
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

/// A listing op (`list`, `groups`) for the active archive. `Ok(None)` when
/// the database cannot answer for it, so the JSONL index answers.
pub(crate) fn listing(
    app_data: &Path,
    archive: &Path,
    mut req: Value,
) -> Result<Option<Value>, String> {
    if sidecar_binary().is_none() {
        bump(|s| s.index_listings += 1);
        return Ok(None);
    }
    req["install_id"] = json!(installation_id(app_data)?);
    req["archive_path"] = json!(archive.to_string_lossy());
    match request(app_data, req, READ_TIMEOUT) {
        Ok(v) => {
            bump(|s| s.db_listings += 1);
            Ok(Some(v))
        }
        Err(e) if db_cannot_answer(&e) => {
            bump(|s| s.index_listings += 1);
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

/// The stored live source for a Loom address and the identity this app
/// presents to it. Loom only serves a trace to the caller that produced it,
/// so captures are kept per identity: a copy captured under one
/// LOOM_SERVER_TOKEN is never served under another. Only a short SHA-256
/// fingerprint of the token is stored, never the token.
fn live_source(addr: &str) -> String {
    use sha2::{Digest, Sha256};
    let token = std::env::var("LOOM_SERVER_TOKEN")
        .ok()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty());
    let digest = Sha256::digest(token.as_deref().unwrap_or("anonymous").as_bytes());
    let fp: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("live:{addr}:u{fp}")
}

/// Stores a trace Loom just served, off the caller's path. A capture
/// replaces the stored copy of that trace, so re-reading a growing trace
/// keeps one row per span.
pub(crate) fn capture_live_in_background(app_data: PathBuf, addr: String, trace: Value) {
    if sidecar_binary().is_none() {
        return;
    }
    std::thread::spawn(move || {
        let _ = capture_live(&app_data, &addr, trace);
    });
}

fn capture_live(app_data: &Path, addr: &str, trace: Value) -> Result<Value, String> {
    let install_id = installation_id(app_data)?;
    let r = request(
        app_data,
        json!({ "op": "capture", "install_id": install_id, "source_id": live_source(addr), "trace": trace }),
        READ_TIMEOUT,
    );
    match &r {
        Ok(v) => bump(|s| {
            s.live_captures += 1;
            s.last_capture = Some(v.clone());
        }),
        Err(e) => {
            log::warn!("Live trace capture failed: {e}");
            bump(|s| {
                s.live_capture_failures += 1;
                s.last_capture = Some(json!({ "error": e }));
            })
        }
    }
    r
}

/// Whether a failed Loom trace read may be answered from a stored capture:
/// yes when Loom is unreachable or no longer holds the trace; never when it
/// refused the caller (401/403) or rejected the request.
pub(crate) fn live_fallback_allowed(err: &str) -> bool {
    match err
        .split("Loom returned HTTP ")
        .nth(1)
        .and_then(|r| r.split(|c: char| !c.is_ascii_digit()).next())
        .and_then(|d| d.parse::<u16>().ok())
    {
        Some(status) => matches!(status, 404 | 502 | 503 | 504),
        None => true,
    }
}

/// A previously captured copy of a live trace, read from the database.
pub(crate) fn live_trace(
    app_data: &Path,
    addr: &str,
    trace_id: &str,
) -> Result<Option<crate::Trace>, String> {
    if sidecar_binary().is_none() {
        return Ok(None);
    }
    let install_id = installation_id(app_data)?;
    let req = json!({ "op": "get_trace", "install_id": install_id, "trace_id": trace_id, "source_id": live_source(addr) });
    match request(app_data, req, READ_TIMEOUT) {
        Ok(v) => {
            let mut t: crate::Trace = serde_json::from_value(v["trace"].clone())
                .map_err(|e| format!("TRACE_DB_CORRUPT: unexpected trace shape: {e}"))?;
            t.read_from = Some(format!(
                "trace database (live capture from {addr}; Loom could not serve it)"
            ));
            bump(|s| s.live_fallback_reads += 1);
            Ok(Some(t))
        }
        Err(e) if db_cannot_answer(&e) || e.starts_with("TRACE_DB_NOT_FOUND") => Ok(None),
        Err(e) => Err(e),
    }
}

/// Starts the sidecar in the background so the first trace read does not
/// wait for it (the first launch of a newly installed binary can take tens
/// of seconds while Windows scans it).
pub(crate) fn prewarm(app_data: PathBuf) {
    if sidecar_binary().is_none() {
        return;
    }
    std::thread::spawn(move || {
        let t = Instant::now();
        match request(&app_data, json!({ "op": "ping" }), START_TIMEOUT) {
            Ok(_) => log::info!("Trace database ready in {} ms", t.elapsed().as_millis()),
            Err(e) => log::warn!("Trace database did not start: {e}"),
        }
    });
}

#[derive(Serialize)]
pub struct TraceDbStatus {
    installed: bool,
    binary: Option<String>,
    root: String,
    install_id: Option<String>,
    running: bool,
    pid: Option<u32>,
    uptime_s: Option<u64>,
    restarts: u64,
    last_error: Option<String>,
    last_progress: Option<Value>,
    db_reads: u64,
    archive_reads: u64,
    db_listings: u64,
    index_listings: u64,
    live_captures: u64,
    live_capture_failures: u64,
    live_fallback_reads: u64,
    last_capture: Option<Value>,
    database: Option<Value>,
}

fn app_data(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// Diagnostics: installation, sidecar lifecycle, schema and ledger. Asking
/// for the status starts the sidecar when it is installed.
#[tauri::command]
pub async fn trace_db_status(app: tauri::AppHandle) -> Result<TraceDbStatus, String> {
    let data = app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let binary = sidecar_binary();
        let install_id = installation_id(&data).ok();
        let database = binary
            .as_ref()
            .map(|_| request(&data, json!({ "op": "status" }), READ_TIMEOUT));
        let st = state().lock().map_err(|_| "state lock poisoned")?;
        let (running, pid, uptime) = match st.proc.as_ref() {
            Some(p) => (
                true,
                Some(p.child.id()),
                Some(p.started.elapsed().as_secs()),
            ),
            None => (false, None, None),
        };
        let (database, last_error) = match database {
            Some(Ok(v)) => (Some(v), st.last_error.clone()),
            Some(Err(e)) => (None, Some(e)),
            None => (None, st.last_error.clone()),
        };
        Ok(TraceDbStatus {
            installed: binary.is_some(),
            binary: binary.map(|b| b.display().to_string()),
            root: db_root(&data).display().to_string(),
            install_id,
            running,
            pid,
            uptime_s: uptime,
            restarts: st.restarts,
            last_error,
            last_progress: st.last_progress.clone(),
            db_reads: st.db_reads,
            archive_reads: st.archive_reads,
            db_listings: st.db_listings,
            index_listings: st.index_listings,
            live_captures: st.live_captures,
            live_capture_failures: st.live_capture_failures,
            live_fallback_reads: st.live_fallback_reads,
            last_capture: st.last_capture.clone(),
            database,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Imports (or resumes importing) the active saved archive.
#[tauri::command]
pub async fn trace_db_import(app: tauri::AppHandle) -> Result<Value, String> {
    let data = app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let archive = crate::trace_index::installed_traces_path(&data)?
            .ok_or("TRACE_ARCHIVE_NOT_INSTALLED: No complete saved trace archive is installed.")?;
        import_archive(&data, &archive)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Fetches a live trace from the connected Loom and stores it, for the
/// chat path once a reply names its trace.
#[tauri::command]
pub async fn capture_live_trace(app: tauri::AppHandle, trace_id: String) -> Result<Value, String> {
    let data = app_data(&app)?;
    if trace_id.trim().is_empty() {
        return Err("No trace ID provided.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        if sidecar_binary().is_none() {
            return Err(
                "TRACE_DB_NOT_INSTALLED: no loom-trace-db binary configured or found".to_string(),
            );
        }
        let addr = crate::loom_addr();
        let path = format!("/v1/traces/{}", crate::percent_encode(&trace_id));
        let value = crate::loom_request_at(&addr, "GET", &path, None, &[])?;
        capture_live(&data, &addr, value)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Integrity check of every committed import.
#[tauri::command]
pub async fn trace_db_verify(app: tauri::AppHandle) -> Result<Value, String> {
    let data = app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        request(&data, json!({ "op": "verify" }), IMPORT_TIMEOUT)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Fixed aggregate queries over this installation's imported traces.
#[tauri::command]
pub async fn trace_db_stats(app: tauri::AppHandle) -> Result<Value, String> {
    let data = app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let install_id = installation_id(&data)?;
        request(
            &data,
            json!({ "op": "stats", "install_id": install_id }),
            READ_TIMEOUT,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "loom-trace-db-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn installation_id_is_created_once_and_kept() {
        let d = temp("install");
        let a = installation_id(&d).unwrap();
        let b = installation_id(&d).unwrap();
        assert_eq!(a, b);
        assert_eq!(a.len(), 36);
        let other = temp("install-other");
        assert_ne!(
            a,
            installation_id(&other).unwrap(),
            "installations get distinct identities"
        );
    }

    #[test]
    fn corrupt_installation_file_is_reported_not_replaced() {
        let d = temp("corrupt");
        let f = installation_file(&d);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(&f, "{not json").unwrap();
        let e = installation_id(&d).unwrap_err();
        assert!(e.starts_with("TRACE_DB_INSTALLATION_CORRUPT"), "{e}");
        assert_eq!(
            std::fs::read_to_string(&f).unwrap(),
            "{not json",
            "evidence is never rewritten"
        );
    }

    #[test]
    fn live_sources_are_scoped_by_caller_identity() {
        // SAFETY: tests in this module do not read the variable concurrently.
        unsafe { std::env::remove_var("LOOM_SERVER_TOKEN") };
        let anon = live_source("127.0.0.1:5006");
        unsafe { std::env::set_var("LOOM_SERVER_TOKEN", "token-a") };
        let a = live_source("127.0.0.1:5006");
        unsafe { std::env::set_var("LOOM_SERVER_TOKEN", "token-b") };
        let b = live_source("127.0.0.1:5006");
        unsafe { std::env::remove_var("LOOM_SERVER_TOKEN") };
        assert!(
            anon.starts_with("live:127.0.0.1:5006:u")
                && anon.len() == "live:127.0.0.1:5006:u".len() + 16
        );
        assert!(anon != a && a != b, "each identity gets its own source");
        assert!(!a.contains("token-a"), "the token is never stored");
    }

    #[test]
    fn live_fallback_only_when_loom_cannot_serve() {
        assert!(live_fallback_allowed(
            "Loom is unavailable at 127.0.0.1:5006. connection timed out"
        ));
        assert!(live_fallback_allowed(
            "Loom returned HTTP 404: trace not found"
        ));
        assert!(live_fallback_allowed("Loom returned HTTP 503: unavailable"));
        assert!(!live_fallback_allowed(
            "Loom returned HTTP 403: not the trace owner"
        ));
        assert!(!live_fallback_allowed(
            "Loom returned HTTP 401: not authorized"
        ));
        assert!(!live_fallback_allowed("Loom returned HTTP 400: bad id"));
    }

    #[test]
    fn without_a_sidecar_the_archive_stays_the_reader() {
        // SAFETY: tests in this module do not read the variable concurrently.
        unsafe { std::env::set_var("LOOM_TRACE_DB_BIN", "") };
        let d = temp("nosidecar");
        if sidecar_binary().is_none() {
            assert!(matches!(
                migrated_trace(&d, &d.join("traces.jsonl"), "abc"),
                Ok(None)
            ));
        }
    }
}
