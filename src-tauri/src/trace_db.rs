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
        Err(e)
            if e.starts_with("TRACE_DB_NOT_MIGRATED")
                || e.starts_with("TRACE_DB_UNAVAILABLE")
                || e.starts_with("TRACE_DB_INIT_FAILED")
                || e.starts_with("TRACE_DB_TIMEOUT") =>
        {
            log::warn!("Trace database cannot answer; reading the archive: {e}");
            note_read(false);
            Ok(None)
        }
        Err(e) => Err(e),
    }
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
