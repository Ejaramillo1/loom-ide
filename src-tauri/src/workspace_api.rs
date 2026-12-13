//! Loom Desktop's data in the backend's loom.db, through `WorkspaceService`
//! (`proto/loom/v1/workspace.proto` in the backend repo).
//!
//! Projects, intents, work items and experiments are workspace *records*
//! whose `data_json` is the entity exactly as Desktop defines it. Active
//! selections, the workspace folder, the Knowledge canvas layout and the
//! webview's durable localStorage keys are *UI state*. The scopes and keys
//! match the backend's Desktop importer (`pkg/workspace/desktop_import.go`).
//!
//! Lifecycle: the stores start *pending* (they read and write nothing). The
//! webview calls `workspace_connect` first thing; Desktop sends its old
//! JSON files and localStorage to `importDesktopState` the first time the
//! backend holds no records, then loads every store from the backend and
//! switches them to write-through. On later startups the import is
//! skipped when the legacy files are unchanged: the backend keys its
//! import dedup on the files AND localStorage, so re-submitting after a
//! preference or chat-draft change would re-import the stale files over
//! newer records (and un-delete removed ones). The import is also skipped
//! when the backend already holds any record (live or deleted): an
//! earlier Desktop always imported on connect, so records present means
//! the files were already imported once — including on the first upgraded
//! startup, where no marker exists yet. The legacy files are a one-time
//! seed; once the backend holds records it is the source of truth, so a
//! hand-edited legacy file with genuinely new items does not import. The
//! old JSON files are only ever read after that.
//!
//! TODO(remove-local-files): once the import is verified on every machine,
//! delete the legacy files (work.json, intents.json, experiments.json,
//! projects.json, workspace.json, canvas-layout.json under
//! <app-data>/loom-ide) and drop `legacy_files`. Not done in code yet on
//! purpose: the files are the only copy until the import is verified.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use crate::percent_encode;

pub(crate) const KIND_PROJECT: &str = "project";
pub(crate) const KIND_INTENT: &str = "intent";
pub(crate) const KIND_WORK_ITEM: &str = "work_item";
pub(crate) const KIND_EXPERIMENT: &str = "experiment";

pub(crate) const SCOPE_PROJECTS: &str = "projects";
pub(crate) const SCOPE_INTENTS: &str = "intents";
pub(crate) const SCOPE_WORKSPACE: &str = "workspace";
pub(crate) const SCOPE_KNOWLEDGE: &str = "knowledge";
pub(crate) const SCOPE_LOCAL_STORAGE: &str = "desktop.localStorage";
/// Desktop-only: the display order of each record kind (the backend lists
/// records by last update).
pub(crate) const SCOPE_ORDER: &str = "desktop.order";
/// UI-state scope holding Desktop's own import bookkeeping. Deliberately NOT
/// `desktop.localStorage`: that scope is mirrored into the webview, and the
/// backend importer writes it. Nothing else reads or writes this scope.
/// The marker lives in the backend's UI state, so it is scoped to this
/// backend database: a fresh/disposable database has no marker and the
/// import runs. A marker stored on Desktop would skip the import after
/// the database was replaced and lose the legacy data. The marker is
/// written after a successful import, or after a skip because the backend
/// already holds records; in both cases it records the fingerprint of the
/// files that are accounted for.
pub(crate) const SCOPE_IMPORT: &str = "desktop.import";
/// Key of the legacy-files fingerprint recorded after a successful import
/// or after a skip because the backend already holds records.
pub(crate) const KEY_LEGACY_FILES_SHA256: &str = "legacy_files_sha256";

/// Who Desktop records as the author of a change.
const CHANGED_BY: &str = "loom-desktop";

pub(crate) const NOT_CONNECTED: &str = "WORKSPACE_NOT_CONNECTED: Loom Desktop is not connected to its Loom backend yet; nothing was saved.";

static CONNECTED: AtomicBool = AtomicBool::new(false);

pub(crate) fn connected() -> bool {
    CONNECTED.load(Ordering::SeqCst)
}

// ---------------------------------------------------------------------------
// Wire types (protojson: camelCase, zero values omitted, int64 as strings)
// ---------------------------------------------------------------------------

fn de_i64<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum N {
        I(i64),
        S(String),
    }
    Ok(match Option::<N>::deserialize(d)? {
        None => 0,
        Some(N::I(i)) => i,
        Some(N::S(s)) => s.trim().parse().map_err(serde::de::Error::custom)?,
    })
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct Record {
    pub kind: String,
    pub id: String,
    #[serde(rename = "dataJson", alias = "data_json")]
    pub data_json: String,
    #[serde(deserialize_with = "de_i64")]
    pub version: i64,
    #[serde(
        rename = "createdAtMs",
        alias = "created_at_ms",
        deserialize_with = "de_i64"
    )]
    pub created_at_ms: i64,
    #[serde(
        rename = "deletedAtMs",
        alias = "deleted_at_ms",
        deserialize_with = "de_i64"
    )]
    pub deleted_at_ms: i64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct UiValue {
    key: String,
    #[serde(rename = "valueJson", alias = "value_json")]
    value_json: String,
}

/// Relationship and display columns lifted out of an entity, as the
/// backend importer does.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Columns {
    pub title: String,
    pub status: String,
    pub project_id: String,
    pub intent_id: String,
    pub work_item_id: String,
    pub session_id: String,
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

fn request(method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
    crate::loom_request(method, path, body.map(|b| b.to_string())).map_err(|e| {
        if e.contains("HTTP 409") {
            format!("WORKSPACE_CONFLICT: This changed elsewhere since it was loaded; refresh and try again. ({e})")
        } else {
            e
        }
    })
}

pub(crate) fn list_records(kind: &str) -> Result<Vec<Record>, String> {
    let v = request(
        "GET",
        &format!("/v1/workspace/records?kind={}", percent_encode(kind)),
        None,
    )?;
    let records: Vec<Record> =
        serde_json::from_value(v.get("records").cloned().unwrap_or(json!([])))
            .map_err(|e| format!("Unexpected workspace records response: {e}"))?;
    Ok(records
        .into_iter()
        .filter(|r| r.deleted_at_ms == 0)
        .collect())
}

fn put_record(
    kind: &str,
    id: &str,
    data: &str,
    cols: &Columns,
    expected: i64,
) -> Result<Record, String> {
    let body = json!({
        "record": {
            "kind": kind, "id": id, "dataJson": data,
            "title": cols.title, "status": cols.status, "projectId": cols.project_id,
            "intentId": cols.intent_id, "workItemId": cols.work_item_id, "sessionId": cols.session_id,
        },
        "expectedVersion": expected,
        "changedBy": CHANGED_BY,
    });
    let v = request(
        "PUT",
        &format!(
            "/v1/workspace/records/{}/{}",
            percent_encode(kind),
            percent_encode(id)
        ),
        Some(body),
    )?;
    serde_json::from_value(v.get("record").cloned().unwrap_or(Value::Null))
        .map_err(|e| format!("Unexpected workspace record response: {e}"))
}

fn delete_record(kind: &str, id: &str) -> Result<(), String> {
    request(
        "DELETE",
        &format!(
            "/v1/workspace/records/{}/{}?changedBy={CHANGED_BY}",
            percent_encode(kind),
            percent_encode(id)
        ),
        None,
    )
    .map(|_| ())
}

/// Every value in a UI state scope, key to parsed JSON.
pub(crate) fn list_ui(scope: &str) -> Result<HashMap<String, Value>, String> {
    let v = request(
        "GET",
        &format!("/v1/workspace/ui-state?scope={}", percent_encode(scope)),
        None,
    )?;
    let states: Vec<UiValue> =
        serde_json::from_value(v.get("states").cloned().unwrap_or(json!([])))
            .map_err(|e| format!("Unexpected UI state response: {e}"))?;
    Ok(states
        .into_iter()
        .map(|s| {
            let value = serde_json::from_str(&s.value_json).unwrap_or(Value::String(s.value_json));
            (s.key, value)
        })
        .collect())
}

pub(crate) fn put_ui(scope: &str, key: &str, value: &Value) -> Result<(), String> {
    let body = json!({ "state": { "scope": scope, "key": key, "valueJson": value.to_string() } });
    request(
        "PUT",
        &format!(
            "/v1/workspace/ui-state/{}/{}",
            percent_encode(scope),
            percent_encode(key)
        ),
        Some(body),
    )
    .map(|_| ())
}

pub(crate) fn delete_ui(scope: &str, key: &str) -> Result<(), String> {
    request(
        "DELETE",
        &format!(
            "/v1/workspace/ui-state/{}/{}",
            percent_encode(scope),
            percent_encode(key)
        ),
        None,
    )
    .map(|_| ())
}

/// One UI state value as stored (compact JSON text) and when it changed.
pub(crate) fn get_ui_raw(scope: &str, key: &str) -> Result<Option<(String, i64)>, String> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Raw {
        key: String,
        #[serde(rename = "valueJson", alias = "value_json")]
        value_json: String,
        #[serde(
            rename = "updatedAtMs",
            alias = "updated_at_ms",
            deserialize_with = "de_i64"
        )]
        updated_at_ms: i64,
    }
    let v = request(
        "GET",
        &format!("/v1/workspace/ui-state?scope={}", percent_encode(scope)),
        None,
    )?;
    let states: Vec<Raw> = serde_json::from_value(v.get("states").cloned().unwrap_or(json!([])))
        .map_err(|e| format!("Unexpected UI state response: {e}"))?;
    Ok(states
        .into_iter()
        .find(|s| s.key == key)
        .map(|s| (s.value_json, s.updated_at_ms)))
}

// ---------------------------------------------------------------------------
// Notes (NotesService)
// ---------------------------------------------------------------------------

/// The project Desktop's Knowledge vault lives under in NotesService.
pub(crate) const VAULT_PROJECT: &str = "loom-desktop-vault";

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct WireNote {
    pub id: String,
    pub path: String,
    pub markdown: String,
    #[serde(deserialize_with = "de_i64")]
    pub version: i64,
    #[serde(
        rename = "updatedAtMs",
        alias = "updated_at_ms",
        deserialize_with = "de_i64"
    )]
    pub updated_at_ms: i64,
}

pub(crate) fn list_notes(project: &str) -> Result<Vec<WireNote>, String> {
    let v = request(
        "GET",
        &format!("/v1/notes?projectId={}", percent_encode(project)),
        None,
    )?;
    serde_json::from_value(v.get("notes").cloned().unwrap_or(json!([])))
        .map_err(|e| format!("Unexpected notes response: {e}"))
}

/// Create or update the note at `path`; `expected` > 0 guards the version.
pub(crate) fn save_note(
    project: &str,
    path: &str,
    markdown: &str,
    expected: i64,
) -> Result<WireNote, String> {
    let v = request(
        "POST",
        "/v1/notes",
        Some(json!({
            "projectId": project, "path": path, "markdown": markdown,
            "author": CHANGED_BY, "expectedVersion": expected,
        })),
    )?;
    serde_json::from_value(v.get("note").cloned().unwrap_or(Value::Null))
        .map_err(|e| format!("Unexpected note response: {e}"))
}

/// Every version of a note, oldest first: (version, markdown).
pub(crate) fn note_history(id: &str) -> Result<Vec<(i64, String)>, String> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Version {
        #[serde(deserialize_with = "de_i64")]
        version: i64,
        markdown: String,
    }
    let v = request(
        "GET",
        &format!("/v1/notes/{}/history", percent_encode(id)),
        None,
    )?;
    let versions: Vec<Version> =
        serde_json::from_value(v.get("versions").cloned().unwrap_or(json!([])))
            .map_err(|e| format!("Unexpected note history response: {e}"))?;
    Ok(versions
        .into_iter()
        .map(|v| (v.version, v.markdown))
        .collect())
}

/// Import Markdown files with their earlier versions (idempotent).
pub(crate) fn import_markdown(project: &str, files: &[Value]) -> Result<Value, String> {
    request(
        "POST",
        "/v1/notes:importMarkdown",
        Some(json!({ "projectId": project, "files": files, "author": CHANGED_BY })),
    )
}

// ---------------------------------------------------------------------------
// Record mirror: what the backend holds for one kind, and the writes that
// bring it in line with a store's items
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Op {
    Put {
        id: String,
        data: String,
        cols: Columns,
        expected: i64,
    },
    Delete {
        id: String,
    },
    Order(Vec<String>),
}

#[derive(Debug, Default)]
pub(crate) struct Mirror {
    kind: &'static str,
    /// id -> (version, data_json) as last read from or written to the backend.
    known: HashMap<String, (i64, String)>,
    order: Vec<String>,
}

impl Mirror {
    pub(crate) fn new(kind: &'static str) -> Self {
        Self {
            kind,
            ..Default::default()
        }
    }

    /// Load every live record of `kind`, in Desktop's saved order (else the
    /// `fallback_order`, else creation time).
    pub(crate) fn load<T: DeserializeOwned>(
        kind: &'static str,
        fallback_order: &[String],
    ) -> Result<(Self, Vec<T>), String> {
        let records = list_records(kind)?;
        let saved = list_ui(SCOPE_ORDER)?
            .remove(kind)
            .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok());
        Self::from_records(kind, records, saved.as_deref().unwrap_or(fallback_order))
    }

    pub(crate) fn from_records<T: DeserializeOwned>(
        kind: &'static str,
        mut records: Vec<Record>,
        order: &[String],
    ) -> Result<(Self, Vec<T>), String> {
        let pos: HashMap<&str, usize> = order
            .iter()
            .enumerate()
            .map(|(i, id)| (id.as_str(), i))
            .collect();
        records.sort_by(|a, b| {
            let pa = pos.get(a.id.as_str()).copied().unwrap_or(usize::MAX);
            let pb = pos.get(b.id.as_str()).copied().unwrap_or(usize::MAX);
            pa.cmp(&pb)
                .then(a.created_at_ms.cmp(&b.created_at_ms))
                .then(a.id.cmp(&b.id))
        });
        let mut mirror = Self::new(kind);
        let mut items = Vec::with_capacity(records.len());
        for r in records {
            let item: T = serde_json::from_str(&r.data_json)
                .map_err(|e| format!("Stored {kind} {} is unreadable: {e}", r.id))?;
            mirror.order.push(r.id.clone());
            mirror.known.insert(r.id, (r.version, r.data_json));
            items.push(item);
        }
        Ok((mirror, items))
    }

    /// The writes that make the backend match `items` (pure).
    pub(crate) fn plan<T: Serialize>(
        &self,
        items: &[T],
        id: impl Fn(&T) -> &str,
        cols: impl Fn(&T) -> Columns,
    ) -> Result<Vec<Op>, String> {
        let mut ops = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut order = Vec::with_capacity(items.len());
        for item in items {
            let key = id(item).to_string();
            let data = serde_json::to_string(item).map_err(|e| e.to_string())?;
            match self.known.get(&key) {
                Some((_, old)) if *old == data => {}
                Some((version, _)) => ops.push(Op::Put {
                    id: key.clone(),
                    data,
                    cols: cols(item),
                    expected: *version,
                }),
                None => ops.push(Op::Put {
                    id: key.clone(),
                    data,
                    cols: cols(item),
                    expected: 0,
                }),
            }
            seen.insert(key.clone());
            order.push(key);
        }
        let mut gone: Vec<&String> = self.known.keys().filter(|k| !seen.contains(*k)).collect();
        gone.sort();
        ops.extend(gone.into_iter().map(|k| Op::Delete { id: k.clone() }));
        if order != self.order {
            ops.push(Op::Order(order));
        }
        Ok(ops)
    }

    /// Apply `plan` to the backend. Stops at the first failure; what was
    /// written before it stays recorded, so a retry only sends the rest.
    pub(crate) fn sync<T: Serialize>(
        &mut self,
        items: &[T],
        id: impl Fn(&T) -> &str,
        cols: impl Fn(&T) -> Columns,
    ) -> Result<(), String> {
        for op in self.plan(items, id, cols)? {
            match op {
                Op::Put {
                    id,
                    data,
                    cols,
                    expected,
                } => {
                    let r = put_record(self.kind, &id, &data, &cols, expected)?;
                    self.known.insert(id, (r.version, data));
                }
                Op::Delete { id } => {
                    delete_record(self.kind, &id)?;
                    self.known.remove(&id);
                }
                Op::Order(order) => {
                    put_ui(SCOPE_ORDER, self.kind, &json!(order))?;
                    self.order = order;
                }
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Connect: import the legacy files once, then load every store
// ---------------------------------------------------------------------------

/// Legacy Desktop files under <app-data>/loom-ide, by the file names the
/// backend importer knows. Read only; missing files are skipped.
pub(crate) fn legacy_files(dir: &Path) -> HashMap<String, String> {
    [
        "projects.json",
        "intents.json",
        "work.json",
        "experiments.json",
        "workspace.json",
        "canvas-layout.json",
    ]
    .into_iter()
    .filter_map(|name| {
        std::fs::read_to_string(dir.join(name))
            .ok()
            .filter(|t| !t.trim().is_empty())
            .map(|t| (name.to_string(), t))
    })
    .collect()
}

/// The ids in a legacy file, in file order: the first display order.
pub(crate) fn file_order(
    files: &HashMap<String, String>,
    name: &str,
    list_key: Option<&str>,
) -> Vec<String> {
    let Some(v) = files
        .get(name)
        .and_then(|t| serde_json::from_str::<Value>(t).ok())
    else {
        return Vec::new();
    };
    let list = match list_key {
        Some(k) => v.get(k).cloned().unwrap_or(Value::Null),
        None => v,
    };
    list.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|i| i.get("id").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// SHA-256 of the legacy files only, as lowercase hex. Names are sorted and
/// each file contributes `file\0<name>\0<len>\0` + raw bytes — the same
/// framing the backend's `desktopStateSHA` uses for its file section
/// (`pkg/storage/sqlite/workspace_store.go`), so the two fingerprints are
/// comparable. localStorage is deliberately NOT an input: a preference or
/// chat-draft change must never change this fingerprint, because the
/// backend keys its import dedup on files AND localStorage and a
/// re-submission would overwrite newer records (and un-delete removed
/// ones) with the stale files.
pub(crate) fn legacy_files_fingerprint(files: &HashMap<String, String>) -> String {
    use sha2::{Digest, Sha256};
    let mut names: Vec<&String> = files.keys().collect();
    names.sort();
    let mut h = Sha256::new();
    for name in names {
        let bytes = files[name].as_bytes();
        h.update(format!("file\0{name}\0{}\0", bytes.len()));
        h.update(bytes);
    }
    let mut out = String::with_capacity(64);
    for b in h.finalize() {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Whether the legacy files must be (re-)submitted to the backend: only when
/// no import of these exact files is recorded, or the files changed since
/// the recorded import. A matching marker means "already imported", even
/// though the webview's localStorage has changed since — localStorage is
/// mirrored write-through after connect, so the backend already holds it.
pub(crate) fn legacy_import_needed(marker: Option<&str>, fingerprint: &str) -> bool {
    marker != Some(fingerprint)
}

/// What one startup does about the legacy import.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImportDecision {
    /// The recorded fingerprint matches these exact files: nothing to do,
    /// and no records probe is needed.
    AlreadyImported,
    /// The backend already holds records, so the files were imported once
    /// by an earlier Desktop: skip the import and record the marker.
    BackendHasRecords,
    /// No marker and no records: run the full import.
    Import,
}

/// Decide the legacy import for one startup. The records probe is only
/// consulted when the marker does not match — a matching marker skips
/// without any records call. A probe failure is an error: the connect
/// fails safe with the stores pending rather than importing on an
/// ambiguous signal.
pub(crate) fn decide_import(
    marker: Option<&str>,
    fingerprint: &str,
    backend_has_records: impl FnOnce() -> Result<bool, String>,
) -> Result<ImportDecision, String> {
    if !legacy_import_needed(marker, fingerprint) {
        return Ok(ImportDecision::AlreadyImported);
    }
    if backend_has_records()? {
        Ok(ImportDecision::BackendHasRecords)
    } else {
        Ok(ImportDecision::Import)
    }
}

/// The records-existence probe: one kind-less list, deleted rows included,
/// one row at most — the answer is existence, not content. `includeDeleted`
/// is required: a workspace whose records were all deleted still holds
/// rows, and must not look empty, or the import would resurrect them.
fn records_existence_path() -> String {
    "/v1/workspace/records?includeDeleted=true&limit=1".to_string()
}

/// Whether the backend holds any workspace record at all, live or deleted,
/// from a ListRecords response. A missing or malformed `records` array is
/// an error, never "empty": the guard must not import on an ambiguous
/// signal.
fn has_records_response(v: &Value) -> Result<bool, String> {
    let records = v
        .get("records")
        .and_then(Value::as_array)
        .ok_or_else(|| "Unexpected workspace records response: missing records".to_string())?;
    Ok(!records.is_empty())
}

/// Whether the backend holds any workspace record at all, live or deleted.
/// Asks for deleted rows too (see `records_existence_path`): the old
/// Desktop always imported on connect, so any row — live or deleted —
/// proves the legacy files were already imported once.
pub(crate) fn backend_has_records() -> Result<bool, String> {
    let v = request("GET", &records_existence_path(), None)?;
    has_records_response(&v)
}

/// Record the files fingerprint as imported, with a bounded retry. Returns
/// whether it stuck. The two callers treat failure differently on purpose:
/// after an import the marker is the only thing standing between the next
/// startup and a re-import, so a lost marker fails the connect and the
/// next startup retries; after a records-present skip the records check
/// itself will skip again next startup, so a lost marker is harmless and
/// the connect proceeds.
fn try_record_import_marker(fingerprint: &str) -> bool {
    for _ in 0..3 {
        if put_ui(SCOPE_IMPORT, KEY_LEGACY_FILES_SHA256, &json!(fingerprint)).is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    false
}

#[derive(Debug, Serialize)]
pub(crate) struct ConnectReport {
    /// True when the backend reported the import as already done, when
    /// Desktop skipped the import because the legacy files were already
    /// imported (the recorded files fingerprint still matches), or when
    /// Desktop skipped it because the backend already holds records (the
    /// files were imported once by an earlier Desktop). False only when an
    /// import ran and the backend reported it as new.
    pub already_imported: bool,
    /// Counts from the import that ran, or `{}` when Desktop skipped the
    /// import and the backend ran nothing to count.
    pub counts: Value,
    /// Knowledge vault import: counts, or the error that stopped it (the
    /// rest of the workspace still connects).
    pub notes: Value,
    pub notes_error: Option<String>,
    /// The durable localStorage values the backend holds (backend wins).
    pub local_storage: HashMap<String, String>,
}

fn wait_for_backend(timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        let addr = crate::loom_addr();
        match crate::backend::probe(&addr) {
            crate::backend::Probe::Healthy => return Ok(()),
            crate::backend::Probe::AuthRequired => {
                return Err("The Loom backend requires a token: set LOOM_SERVER_TOKEN.".into());
            }
            p if Instant::now() >= deadline => {
                return Err(format!("The Loom backend at {addr} is not ready: {p:?}"));
            }
            _ => std::thread::sleep(Duration::from_millis(500)),
        }
    }
}

pub(crate) fn import(
    files: &HashMap<String, String>,
    local_storage: &HashMap<String, String>,
) -> Result<Value, String> {
    request(
        "POST",
        "/v1/workspace:importDesktopState",
        Some(json!({ "files": files, "localStorage": local_storage })),
    )
}

/// Connect the stores: wait for the backend, import the legacy data only
/// when the backend holds no records yet, load every store. The import
/// POST is skipped entirely when the legacy files are unchanged since the
/// last successful import, or when the backend already holds any record:
/// the backend would otherwise treat a localStorage change as new content
/// and re-import the stale files over newer records.
#[tauri::command]
pub(crate) async fn workspace_connect(
    app: tauri::AppHandle,
    local_storage: HashMap<String, String>,
) -> Result<ConnectReport, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data dir: {e}"))?
        .join("loom-ide");
    let documents = app.path().document_dir().map_err(|e| e.to_string())?;
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        wait_for_backend(Duration::from_secs(90))?;
        let files = legacy_files(&dir);
        let fingerprint = legacy_files_fingerprint(&files);
        // Skip the import when these exact files were already imported.
        // The backend keys its import dedup on the files AND localStorage,
        // so re-submitting after a preference or chat-draft change would
        // re-import the stale files over newer records (and un-delete
        // removed ones). The marker is the files fingerprint recorded in
        // the backend's UI state after a successful import, so it is
        // scoped to this backend database: a fresh/disposable database
        // has no marker and the import runs.
        let marker = list_ui(SCOPE_IMPORT)?
            .remove(KEY_LEGACY_FILES_SHA256)
            .and_then(|v| v.as_str().map(str::to_string));
        // The marker alone cannot protect the first upgraded startup:
        // there is no marker yet, and the backend keys its import dedup
        // on the files AND localStorage, so the first re-submission would
        // re-import the stale files over newer records (and un-delete
        // removed ones). When the marker does not match, ask the backend
        // whether it already holds any record: an earlier Desktop always
        // imported on connect, so records present — live or deleted —
        // means the files were already imported once.
        let (already_imported, counts) = match decide_import(
            marker.as_deref(),
            &fingerprint,
            backend_has_records,
        )? {
            ImportDecision::AlreadyImported => {
                // The legacy files are unchanged since the last successful
                // import: do not re-submit them. The stores load from the
                // backend below, and localStorage is backend-wins as before.
                // No import ran, so there are no counts to report.
                (true, json!({}))
            }
            ImportDecision::BackendHasRecords => {
                // The backend already holds records: skip the import and
                // record the marker so later startups skip on the marker
                // alone. The legacy files are a one-time seed; once the
                // backend holds records it is the source of truth, so a
                // hand-edited legacy file with genuinely new items does
                // not import (the files stay on disk for manual recovery).
                // A lost marker here is harmless — the records check will
                // skip again next startup — so this write is best-effort.
                try_record_import_marker(&fingerprint);
                (true, json!({}))
            }
            ImportDecision::Import => {
                let result = import(&files, &local_storage)?;
                // Record the import only after it succeeded: a failed
                // import must not leave a marker claiming the files are
                // in the backend. A lost marker would let the next startup
                // re-import, so failing the connect makes the next startup
                // retry while the files are still the same.
                if !try_record_import_marker(&fingerprint) {
                    return Err("Imported the legacy files but could not record the import; not connecting so the next startup retries.".into());
                }
                (
                    result
                        .get("alreadyImported")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    result.get("counts").cloned().unwrap_or(Value::Null),
                )
            }
        };
        let state = handle.state::<crate::AppState>();
        crate::connect_stores(&state, &files, documents.join("Loom"))?;
        CONNECTED.store(true, Ordering::SeqCst);
        let (notes, notes_error) = match crate::knowledge::import_vault() {
            Ok(v) => (v, None),
            Err(e) => (Value::Null, Some(e)),
        };
        let local_storage = list_ui(SCOPE_LOCAL_STORAGE)?
            .into_iter()
            .map(|(k, v)| {
                (
                    k,
                    v.as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| v.to_string()),
                )
            })
            .collect();
        Ok(ConnectReport {
            already_imported,
            counts,
            notes,
            notes_error,
            local_storage,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn workspace_connected() -> bool {
    connected()
}

/// Mirror one durable localStorage write (the webview keeps a local cache).
#[tauri::command]
pub(crate) async fn workspace_local_storage_set(
    key: String,
    value: Option<String>,
) -> Result<(), String> {
    if !connected() {
        return Err(NOT_CONNECTED.into());
    }
    tauri::async_runtime::spawn_blocking(move || match value {
        Some(v) => put_ui(SCOPE_LOCAL_STORAGE, &key, &Value::String(v)),
        None => delete_ui(SCOPE_LOCAL_STORAGE, &key),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Serialize, Deserialize, Debug, PartialEq, Clone)]
    struct Item {
        id: String,
        title: String,
    }

    fn item(id: &str, title: &str) -> Item {
        Item {
            id: id.into(),
            title: title.into(),
        }
    }

    fn rec(id: &str, title: &str, version: i64, created: i64) -> Record {
        Record {
            kind: "work_item".into(),
            id: id.into(),
            data_json: serde_json::to_string(&item(id, title)).unwrap(),
            version,
            created_at_ms: created,
            deleted_at_ms: 0,
        }
    }

    fn cols(i: &Item) -> Columns {
        Columns {
            title: i.title.clone(),
            ..Default::default()
        }
    }

    #[test]
    fn load_orders_by_saved_order_then_creation() {
        let records = vec![
            rec("c", "C", 1, 3),
            rec("a", "A", 1, 9),
            rec("b", "B", 1, 1),
        ];
        let (m, items) = Mirror::from_records::<Item>("work_item", records, &["a".into()]).unwrap();
        assert_eq!(
            items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
            ["a", "b", "c"]
        );
        assert_eq!(m.order, ["a", "b", "c"]);
    }

    #[test]
    fn unchanged_items_plan_no_writes() {
        let (m, items) = Mirror::from_records::<Item>(
            "work_item",
            vec![rec("a", "A", 2, 1), rec("b", "B", 5, 2)],
            &[],
        )
        .unwrap();
        assert!(m.plan(&items, |i| &i.id, cols).unwrap().is_empty());
    }

    #[test]
    fn plan_puts_changed_with_expected_version_creates_new_and_deletes_removed() {
        let (m, mut items) = Mirror::from_records::<Item>(
            "work_item",
            vec![rec("a", "A", 2, 1), rec("b", "B", 5, 2)],
            &[],
        )
        .unwrap();
        items[0].title = "A2".into();
        items.remove(1);
        items.push(item("n", "New"));
        let ops = m.plan(&items, |i| &i.id, cols).unwrap();
        assert_eq!(
            ops[0],
            Op::Put {
                id: "a".into(),
                data: serde_json::to_string(&item("a", "A2")).unwrap(),
                cols: Columns {
                    title: "A2".into(),
                    ..Default::default()
                },
                expected: 2,
            }
        );
        assert!(matches!(&ops[1], Op::Put { id, expected: 0, .. } if id == "n"));
        assert_eq!(ops[2], Op::Delete { id: "b".into() });
        assert_eq!(ops[3], Op::Order(vec!["a".into(), "n".into()]));
        assert_eq!(ops.len(), 4);
    }

    #[test]
    fn reorder_alone_writes_only_the_order() {
        let (m, mut items) = Mirror::from_records::<Item>(
            "work_item",
            vec![rec("a", "A", 1, 1), rec("b", "B", 1, 2)],
            &[],
        )
        .unwrap();
        items.swap(0, 1);
        assert_eq!(
            m.plan(&items, |i| &i.id, cols).unwrap(),
            vec![Op::Order(vec!["b".into(), "a".into()])]
        );
    }

    #[test]
    fn unreadable_record_is_an_error_not_dropped() {
        let mut bad = rec("a", "A", 1, 1);
        bad.data_json = "{".into();
        assert!(Mirror::from_records::<Item>("work_item", vec![bad], &[]).is_err());
    }

    #[test]
    fn pending_stores_refuse_writes_until_connected() {
        let mut work = crate::store::WorkStore::pending();
        assert!(
            work.add("x".into(), None)
                .unwrap_err()
                .starts_with("WORKSPACE_NOT_CONNECTED")
        );
        let mut projects = crate::project::ProjectStore::pending();
        assert!(
            projects
                .create("p".into(), "".into())
                .unwrap_err()
                .starts_with("WORKSPACE_NOT_CONNECTED")
        );
        assert!(
            projects.list().projects.is_empty(),
            "a refused project write is not kept"
        );
        let intents = crate::store::IntentStore::pending();
        assert!(
            intents
                .save()
                .unwrap_err()
                .starts_with("WORKSPACE_NOT_CONNECTED")
        );
        let experiments = crate::experiment::ExperimentStore::pending();
        assert!(
            experiments
                .save()
                .unwrap_err()
                .starts_with("WORKSPACE_NOT_CONNECTED")
        );
        let mut ws = crate::workspace::WorkspaceStore::pending();
        let here = std::env::current_dir().unwrap();
        assert!(
            ws.open(&here.display().to_string())
                .unwrap_err()
                .starts_with("WORKSPACE_NOT_CONNECTED")
        );
    }

    #[test]
    fn record_wire_accepts_string_int64() {
        let r: Record = serde_json::from_value(json!({
            "kind": "intent", "id": "i", "dataJson": "{}", "version": "3", "createdAtMs": "17"
        }))
        .unwrap();
        assert_eq!((r.version, r.created_at_ms, r.deleted_at_ms), (3, 17, 0));
    }

    #[test]
    fn file_order_reads_ids_from_lists_and_containers() {
        let mut files = HashMap::new();
        files.insert(
            "work.json".to_string(),
            r#"[{"id":"w1"},{"id":"w2"},{"x":1}]"#.to_string(),
        );
        files.insert(
            "intents.json".to_string(),
            r#"{"active_intent_id":null,"intents":[{"id":"i1"}]}"#.to_string(),
        );
        assert_eq!(file_order(&files, "work.json", None), ["w1", "w2"]);
        assert_eq!(file_order(&files, "intents.json", Some("intents")), ["i1"]);
        assert!(file_order(&files, "missing.json", None).is_empty());
    }

    fn files(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn legacy_files_fingerprint_matches_backend_framing() {
        // Pinned against the backend's desktopStateSHA file section
        // (verified with an independent SHA-256 implementation).
        assert_eq!(
            legacy_files_fingerprint(&files(&[("work.json", "[]")])),
            "1467084b00c7f52c29519a848a47830c5940d4d0cb30c472aa1d07d6d977a250"
        );
        assert_eq!(
            legacy_files_fingerprint(&files(&[("work.json", "[]"), ("intents.json", "[]")])),
            "e2caef4c937eb7d774f54f5f9b1fb617ce539de1974b0e025121e641ea827413"
        );
        assert_eq!(
            legacy_files_fingerprint(&HashMap::new()),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn legacy_files_fingerprint_is_order_independent_and_hex() {
        let a = legacy_files_fingerprint(&files(&[("work.json", "[]"), ("projects.json", "{}")]));
        let b = legacy_files_fingerprint(&files(&[("projects.json", "{}"), ("work.json", "[]")]));
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
        assert!(
            a.chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        );
    }

    #[test]
    fn local_storage_change_alone_does_not_require_reimport() {
        // The fingerprint takes the files only, so a preference or chat-draft
        // change (localStorage) cannot change it: with the recorded marker
        // still matching, the import is skipped and the stale files are
        // never re-submitted over newer records. This is the F01 regression.
        let fp = legacy_files_fingerprint(&files(&[("work.json", "[{\"id\":\"w1\"}]")]));
        assert!(!legacy_import_needed(Some(&fp), &fp));
    }

    #[test]
    fn changed_legacy_file_requires_reimport() {
        let old = legacy_files_fingerprint(&files(&[("work.json", "[{\"id\":\"w1\"}]")]));
        let new = legacy_files_fingerprint(&files(&[(
            "work.json",
            "[{\"id\":\"w1\",\"title\":\"B\"}]",
        )]));
        assert_ne!(old, new);
        assert!(legacy_import_needed(Some(&old), &new));
    }

    #[test]
    fn added_or_removed_legacy_file_requires_reimport() {
        let one = legacy_files_fingerprint(&files(&[("work.json", "[]")]));
        let two = legacy_files_fingerprint(&files(&[("work.json", "[]"), ("intents.json", "[]")]));
        assert_ne!(one, two);
        assert!(legacy_import_needed(Some(&one), &two));
        assert!(legacy_import_needed(Some(&two), &one));
    }

    #[test]
    fn no_marker_means_first_import_runs() {
        // Fresh/disposable backend database: no marker is recorded, so the
        // import runs and seeds the records and UI state.
        let fp = legacy_files_fingerprint(&files(&[("work.json", "[]")]));
        assert!(legacy_import_needed(None, &fp));
    }

    #[test]
    fn marker_match_skips_without_any_records_probe() {
        // The marker match is the fast path: the records probe must not
        // even be consulted. The probe panics if called, so this fails
        // if the decision ever reaches it on a matching marker.
        let fp = legacy_files_fingerprint(&files(&[("work.json", "[]")]));
        let decision = decide_import(Some(&fp), &fp, || {
            panic!("records probe must not run on a matching marker")
        });
        assert_eq!(decision.unwrap(), ImportDecision::AlreadyImported);
    }

    #[test]
    fn records_present_skips_import_without_marker() {
        // First upgraded startup: no marker exists yet, but the backend
        // already holds records, so the files were imported once by an
        // earlier Desktop — skip instead of re-importing (concern 1).
        let fp = legacy_files_fingerprint(&files(&[("work.json", "[]")]));
        let decision = decide_import(None, &fp, || Ok(true));
        assert_eq!(decision.unwrap(), ImportDecision::BackendHasRecords);
    }

    #[test]
    fn changed_files_still_skip_when_backend_has_records() {
        // A genuinely changed legacy file with records in the backend:
        // the backend is the source of truth once connected, so the
        // files do not re-import (concern 2's Desktop-side exposure).
        let old = legacy_files_fingerprint(&files(&[("work.json", "[]")]));
        let new = legacy_files_fingerprint(&files(&[("work.json", "[{\"id\":\"w1\"}]")]));
        let decision = decide_import(Some(&old), &new, || Ok(true));
        assert_eq!(decision.unwrap(), ImportDecision::BackendHasRecords);
    }

    #[test]
    fn deleted_rows_count_as_backend_records() {
        // The records probe asks for deleted rows too
        // (`includeDeleted=true`): a workspace whose records were all
        // deleted still holds rows, and must not look empty — otherwise
        // the import would resurrect them. The probe returning true
        // stands for "a deleted row is present"; the live backend
        // behavior behind it is verified against the real server, not
        // here.
        let fp = legacy_files_fingerprint(&files(&[("work.json", "[]")]));
        let decision = decide_import(None, &fp, || Ok(true));
        assert_eq!(decision.unwrap(), ImportDecision::BackendHasRecords);
    }

    #[test]
    fn no_records_no_marker_runs_import() {
        // Fresh backend: no marker and no records at all, so the full
        // import runs and seeds the records and UI state.
        let fp = legacy_files_fingerprint(&files(&[("work.json", "[]")]));
        let decision = decide_import(None, &fp, || Ok(false));
        assert_eq!(decision.unwrap(), ImportDecision::Import);
    }

    #[test]
    fn records_probe_failure_fails_safe() {
        // The probe cannot tell whether the backend holds records, so
        // the connect must fail with the stores pending rather than
        // importing on an ambiguous signal.
        let fp = legacy_files_fingerprint(&files(&[("work.json", "[]")]));
        let decision = decide_import(None, &fp, || Err("backend unreachable".to_string()));
        assert!(decision.is_err());
    }

    #[test]
    fn records_existence_probe_includes_deleted_rows() {
        // Pinned: the probe must ask for deleted rows and cap the
        // answer at one row. Dropping `includeDeleted` would let an
        // all-deleted workspace look empty and resurrect its records.
        assert_eq!(
            records_existence_path(),
            "/v1/workspace/records?includeDeleted=true&limit=1"
        );
    }

    #[test]
    fn has_records_response_counts_deleted_rows() {
        // A row with a deleted timestamp is still a row: the guard
        // answers on array presence, not on live rows.
        let live = json!({"records": [{"kind": "work_item", "id": "w1", "deletedAtMs": 0}]});
        assert!(has_records_response(&live).unwrap());
        let deleted = json!({"records": [{"kind": "work_item", "id": "w1", "deletedAtMs": 1765570000000i64}]});
        assert!(has_records_response(&deleted).unwrap());
        let empty = json!({"records": []});
        assert!(!has_records_response(&empty).unwrap());
        let missing = json!({});
        assert!(has_records_response(&missing).is_err());
        let malformed = json!({"records": "nope"});
        assert!(has_records_response(&malformed).is_err());
    }
}
