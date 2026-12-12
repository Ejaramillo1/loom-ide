//! Index of locally imported or explicitly installed traces.
//!
//! Loom has no list-traces RPC, so the Executions view browses traces from
//! the import export (`traces.jsonl`, one span per line) that seeded a local
//! Loom. The index lives in memory and is rebuilt when the file changes.

use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime};
use tauri::Manager;

const DEFAULT_PAGE: usize = 50;
const MAX_PAGE: usize = 200;
const MAX_REFERENCE_FILE: u64 = 8 * 1024 * 1024;
const MAX_AGENT_FACETS: usize = 25;
const MAX_SESSION_FACETS: usize = 500;

/// Resolve an in-app trace source to a loopback `ip:port`, or refuse. Only
/// loopback is accepted so a typed address can never send requests off the
/// machine.
pub(crate) fn trace_source_addr(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    let raw = raw
        .strip_prefix("http://")
        .unwrap_or(raw)
        .trim_end_matches('/');
    let parsed = raw.parse::<SocketAddr>().ok().or_else(|| {
        let (host, port) = raw.rsplit_once(':')?;
        if host.eq_ignore_ascii_case("localhost") {
            Some(SocketAddr::from(([127, 0, 0, 1], port.parse().ok()?)))
        } else {
            None
        }
    });
    match parsed {
        Some(addr) if addr.ip().is_loopback() && addr.port() != 0 => Ok(addr.to_string()),
        _ => Err(format!(
            "TRACE_SOURCE_NOT_LOOPBACK: A trace source must be a loopback address \
             such as 127.0.0.1:15306 (got {raw})."
        )),
    }
}

fn env_dir(key: &str) -> Option<PathBuf> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn import_dir() -> Option<PathBuf> {
    env_dir("LOOM_TRACE_IMPORT_DIR")
        .or_else(|| env_dir("LOCALAPPDATA").map(|d| d.join("loom-trace-import")))
}

fn references_dir() -> Option<PathBuf> {
    env_dir("LOOM_TRACE_REFERENCES_DIR").or_else(|| {
        ["USERPROFILE", "HOME"]
            .iter()
            .find_map(|k| env_dir(k))
            .map(|h| h.join("Documents").join("loom-experiments"))
    })
}

#[derive(Deserialize)]
struct Line {
    trace_id: String,
    #[serde(default, alias = "sessionId")]
    session_id: String,
    span: LineSpan,
}

#[derive(Deserialize)]
struct LineSpan {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default, rename = "parentId", alias = "parent_id")]
    parent_id: Option<serde_json::Value>,
    #[serde(default, rename = "startTimeUs", alias = "start_time_us")]
    start: Option<serde_json::Value>,
    #[serde(default, rename = "endTimeUs", alias = "end_time_us")]
    end: Option<serde_json::Value>,
    #[serde(default)]
    status: String,
    #[serde(default)]
    attributes: LineAttrs,
}

#[derive(Deserialize, Default)]
struct LineAttrs {
    #[serde(default, rename = "phoenix.project")]
    project: Option<serde_json::Value>,
    #[serde(default, rename = "gen_ai.agent.id")]
    agent: Option<serde_json::Value>,
    #[serde(default, rename = "session.id")]
    session: Option<serde_json::Value>,
    #[serde(default, rename = "loom.session_id")]
    loom_session: Option<serde_json::Value>,
}

fn as_i64(v: &Option<serde_json::Value>) -> Option<i64> {
    match v.as_ref()? {
        serde_json::Value::String(s) => s.parse().ok(),
        serde_json::Value::Number(n) => n.as_i64(),
        _ => None,
    }
}

fn as_text(v: &Option<serde_json::Value>) -> Option<&str> {
    v.as_ref()?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn canonical_trace_id(id: &str) -> Cow<'_, str> {
    if id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
        Cow::Owned(id.to_ascii_lowercase())
    } else {
        Cow::Borrowed(id)
    }
}

/// Interned strings: project and agent repeat across ~300k rows.
#[derive(Default)]
struct Strings {
    values: Vec<String>,
    ids: HashMap<String, u32>,
}

impl Strings {
    fn id(&mut self, s: &str) -> u32 {
        if let Some(&id) = self.ids.get(s) {
            return id;
        }
        let id = self.values.len() as u32;
        self.values.push(s.to_string());
        self.ids.insert(s.to_string(), id);
        id
    }
    fn get(&self, id: u32) -> &str {
        &self.values[id as usize]
    }
}

struct Entry {
    trace_id: String,
    root_name: String,
    root_start: Option<i64>,
    start_us: i64,
    end_us: i64,
    span_count: u32,
    project: u32,
    agent: u32,
    session: Option<String>,
    has_error: bool,
    referenced: bool,
}

#[derive(Clone, Serialize, Debug, PartialEq, Deserialize)]
pub struct Facet {
    pub value: String,
    pub count: usize,
}

struct Index {
    source_path: String,
    references_dir: Option<String>,
    entries: Vec<Entry>,
    strings: Strings,
    total_spans: usize,
    skipped_lines: usize,
    referenced_count: usize,
    projects: Vec<Facet>,
    agents: Vec<Facet>,
    sessions: Vec<Facet>,
    indexed_ms: u64,
    offsets: HashMap<String, Vec<u64>>,
    invalid_archive_lines: usize,
    file_version: (u64, Option<SystemTime>),
}

fn build_index(path: &Path, references: Option<&Path>) -> Result<Index, String> {
    let started = Instant::now();
    let file = std::fs::File::open(path).map_err(|e| {
        format!(
            "TRACE_INDEX_MISSING: No imported traces at {}. {e}",
            path.display()
        )
    })?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    let file_version = (meta.len(), meta.modified().ok());
    let mut strings = Strings::default();
    let empty = strings.id("");
    let mut by_id: HashMap<String, usize> = HashMap::new();
    let mut entries: Vec<Entry> = Vec::new();
    let mut session_aliases: HashMap<usize, Option<String>> = HashMap::new();
    let (mut total_spans, mut skipped_lines) = (0usize, 0usize);
    let mut reader = BufReader::with_capacity(1 << 20, file);
    let mut offset = 0u64;
    let mut offsets: HashMap<String, Vec<u64>> = HashMap::new();
    let mut seen = HashSet::new();
    let mut invalid_archive_lines = 0;
    loop {
        let mut line = String::new();
        let size = reader
            .read_line(&mut line)
            .map_err(|e| format!("Could not read {}: {e}", path.display()))?;
        if size == 0 {
            break;
        }
        let line_offset = offset;
        offset += size as u64;
        if line.trim().is_empty() {
            invalid_archive_lines += 1;
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Line>(&line) else {
            skipped_lines += 1;
            invalid_archive_lines += 1;
            continue;
        };
        let trace_id = canonical_trace_id(&parsed.trace_id).into_owned();
        if trace_id.is_empty()
            || parsed.span.id.is_empty()
            || serde_json::from_str::<ArchiveRecord>(&line).is_err()
        {
            invalid_archive_lines += 1;
        } else if seen.insert((trace_id.clone(), parsed.span.id.clone())) {
            offsets
                .entry(trace_id.clone())
                .or_default()
                .push(line_offset);
        } else {
            continue;
        }
        total_spans += 1;
        let span = parsed.span;
        let start = as_i64(&span.start);
        let end = as_i64(&span.end).or(start);
        let idx = *by_id.entry(trace_id.to_string()).or_insert_with(|| {
            entries.push(Entry {
                trace_id: trace_id.to_string(),
                root_name: String::new(),
                root_start: None,
                start_us: i64::MAX,
                end_us: i64::MIN,
                span_count: 0,
                project: empty,
                agent: empty,
                session: None,
                has_error: false,
                referenced: false,
            });
            entries.len() - 1
        });
        let e = &mut entries[idx];
        e.span_count += 1;
        if let Some(s) = start {
            e.start_us = e.start_us.min(s);
        }
        if let Some(t) = end {
            e.end_us = e.end_us.max(t);
        }
        let is_root = as_text(&span.parent_id).is_none();
        // The root is the parentless span; among several, the earliest.
        if is_root {
            let at = start.unwrap_or(i64::MAX);
            if e.root_start.map_or(true, |r| at < r) {
                e.root_name = span.name.clone();
                e.root_start = Some(at);
            }
        } else if e.root_start.is_none() && e.root_name.is_empty() {
            e.root_name = span.name.clone();
        }
        if e.project == empty {
            if let Some(p) = as_text(&span.attributes.project) {
                e.project = strings.id(p);
            }
        }
        if e.agent == empty {
            if let Some(a) = as_text(&span.attributes.agent) {
                e.agent = strings.id(a);
            }
        }
        if e.session.is_none() {
            e.session = as_text(&span.attributes.session)
                .map(str::to_string)
                .or_else(|| (!parsed.session_id.is_empty()).then_some(parsed.session_id));
        }
        if let Some(session) = as_text(&span.attributes.loom_session) {
            session_aliases
                .entry(idx)
                .and_modify(|candidate| {
                    if candidate.as_deref() != Some(session) {
                        *candidate = None;
                    }
                })
                .or_insert_with(|| Some(session.to_string()));
        }
        e.has_error |= span.status.eq_ignore_ascii_case("error");
    }
    for (idx, session) in session_aliases {
        if entries[idx].session.is_none() {
            entries[idx].session = session;
        }
    }
    for e in &mut entries {
        if e.start_us == i64::MAX {
            e.start_us = 0;
        }
        if e.end_us == i64::MIN {
            e.end_us = e.start_us;
        }
    }

    let mut referenced_count = 0;
    if let Some(dir) = references {
        let found = scan_references(dir, &by_id);
        for i in found {
            entries[i].referenced = true;
            referenced_count += 1;
        }
    }

    let count_by = |key: &dyn Fn(&Entry) -> Option<String>| -> Vec<Facet> {
        let mut counts: HashMap<String, usize> = HashMap::new();
        for e in &entries {
            if let Some(k) = key(e) {
                *counts.entry(k).or_default() += 1;
            }
        }
        let mut out: Vec<Facet> = counts
            .into_iter()
            .map(|(value, count)| Facet { value, count })
            .collect();
        out.sort_by(|a, b| b.count.cmp(&a.count).then(a.value.cmp(&b.value)));
        out
    };
    let projects =
        count_by(&|e| Some(strings.get(e.project).to_string()).filter(|s| !s.is_empty()));
    let mut agents =
        count_by(&|e| Some(strings.get(e.agent).to_string()).filter(|s| !s.is_empty()));
    agents.truncate(MAX_AGENT_FACETS);
    let mut sessions = count_by(&|e| e.session.clone());
    sessions.truncate(MAX_SESSION_FACETS);

    // Rare projects first, so small imported projects are not buried under
    // the bulk project; then referenced traces, richer traces, newest first.
    let rarity: HashMap<&str, usize> = projects
        .iter()
        .map(|f| (f.value.as_str(), f.count))
        .collect();
    let rank = |e: &Entry| {
        rarity
            .get(strings.get(e.project))
            .copied()
            .unwrap_or(usize::MAX)
    };
    let mut order: Vec<usize> = (0..entries.len()).collect();
    order.sort_by(|&a, &b| {
        let (x, y) = (&entries[a], &entries[b]);
        y.referenced
            .cmp(&x.referenced)
            .then(rank(x).cmp(&rank(y)))
            .then(y.span_count.cmp(&x.span_count))
            .then(y.start_us.cmp(&x.start_us))
            .then(x.trace_id.cmp(&y.trace_id))
    });
    let mut slots: Vec<Option<Entry>> = entries.into_iter().map(Some).collect();
    let entries: Vec<Entry> = order
        .into_iter()
        .map(|i| slots[i].take().unwrap())
        .collect();

    Ok(Index {
        source_path: path.display().to_string(),
        references_dir: references.map(|d| d.display().to_string()),
        entries,
        strings,
        total_spans,
        skipped_lines,
        referenced_count,
        projects,
        agents,
        sessions,
        indexed_ms: started.elapsed().as_millis() as u64,
        offsets,
        invalid_archive_lines,
        file_version,
    })
}

/// Indices of indexed traces whose 32-hex ID appears in any readable file
/// under `dir` (experiment notes and results). Read-only.
fn scan_references(dir: &Path, by_id: &HashMap<String, usize>) -> HashSet<usize> {
    let mut found = HashSet::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&d) else {
            continue;
        };
        for item in read.flatten() {
            let path = item.path();
            let Ok(meta) = item.metadata() else { continue };
            if meta.is_dir() {
                let name = item.file_name();
                let name = name.to_string_lossy();
                if !matches!(name.as_ref(), ".git" | "node_modules" | "target" | ".venv") {
                    stack.push(path);
                }
                continue;
            }
            if meta.len() > MAX_REFERENCE_FILE {
                continue;
            }
            let mut bytes = Vec::new();
            if std::fs::File::open(&path)
                .and_then(|mut f| f.read_to_end(&mut bytes))
                .is_err()
            {
                continue;
            }
            for token in hex_tokens(&bytes) {
                if let Some(&i) = by_id.get(canonical_trace_id(token).as_ref()) {
                    found.insert(i);
                }
            }
        }
    }
    found
}

/// Exactly-32-character hex runs (trace IDs).
/// Every 32-hex token in the reference files (experiment notes and
/// results), canonicalised. The database listing marks traces referenced
/// with these, as `scan_references` does for the JSONL index. Cached for a
/// minute so paging does not rescan the directory.
fn reference_tokens() -> Vec<String> {
    static CACHE: Mutex<Option<(PathBuf, Instant, Vec<String>)>> = Mutex::new(None);
    let Some(dir) = references_dir() else {
        return Vec::new();
    };
    if let Ok(c) = CACHE.lock() {
        if let Some((d, at, tokens)) = c.as_ref() {
            if *d == dir && at.elapsed() < std::time::Duration::from_secs(60) {
                return tokens.clone();
            }
        }
    }
    let mut out = HashSet::new();
    let mut stack = vec![dir.clone()];
    while let Some(d) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&d) else {
            continue;
        };
        for item in read.flatten() {
            let path = item.path();
            let Ok(meta) = item.metadata() else { continue };
            if meta.is_dir() {
                let name = item.file_name();
                if !matches!(
                    name.to_string_lossy().as_ref(),
                    ".git" | "node_modules" | "target" | ".venv"
                ) {
                    stack.push(path);
                }
                continue;
            }
            if meta.len() > MAX_REFERENCE_FILE {
                continue;
            }
            let mut bytes = Vec::new();
            if std::fs::File::open(&path)
                .and_then(|mut f| f.read_to_end(&mut bytes))
                .is_ok()
            {
                for token in hex_tokens(&bytes) {
                    out.insert(canonical_trace_id(token).into_owned());
                }
            }
        }
    }
    let tokens: Vec<String> = out.into_iter().collect();
    if let Ok(mut c) = CACHE.lock() {
        *c = Some((dir, Instant::now(), tokens.clone()));
    }
    tokens
}

/// Read layers (trace-db integration decision): the database is the durable
/// store and the source of truth for listing once the active archive is
/// migrated, with the JSONL index's exact semantics. The in-memory index is
/// retained as the interactive read layer: it is the sole reader while the
/// archive is unmigrated, while the sidecar is absent, or when the database
/// cannot answer — and it stays cached (path + length + mtime) for the
/// interactive views that need it. The two layers are alternatives selected
/// by capability, not a stack: the index is never fed from the database and
/// the database is never fed through the index. Live traces never pass
/// through the index; see `get_trace` in lib.rs.
/// Runs a listing op against the trace database for the active archive.
/// None: the database cannot answer for it (not installed, unavailable, or
/// the archive not migrated), and the JSONL index answers instead.
fn db_listing(
    app_data: &Path,
    mut req: serde_json::Value,
) -> Result<Option<(PathBuf, serde_json::Value)>, String> {
    let Some(path) = installed_path(app_data)? else {
        return Ok(None);
    };
    req["referenced"] = serde_json::json!(reference_tokens());
    Ok(crate::trace_db::listing(app_data, &path, req)?.map(|v| (path, v)))
}

fn hex_tokens(bytes: &[u8]) -> Vec<&str> {
    let is_hex = |b: u8| b.is_ascii_hexdigit();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if is_hex(bytes[i]) {
            let start = i;
            while i < bytes.len() && is_hex(bytes[i]) {
                i += 1;
            }
            let bounded = !bytes.get(i).is_some_and(|b| b.is_ascii_alphanumeric())
                && !(start > 0 && bytes[start - 1].is_ascii_alphanumeric());
            if i - start == 32 && bounded {
                out.push(std::str::from_utf8(&bytes[start..i]).unwrap_or_default());
            }
        } else {
            i += 1;
        }
    }
    out
}

type CacheKey = (PathBuf, u64, Option<SystemTime>);
static CACHE: Mutex<Option<(CacheKey, Arc<Index>)>> = Mutex::new(None);

#[derive(Deserialize)]
struct ArchiveRecord {
    trace_id: String,
    #[serde(default, alias = "sessionId")]
    session_id: String,
    span: crate::TraceSpan,
}

fn installed_dir(app_data: &Path) -> PathBuf {
    app_data.join("loom-ide").join("trace-archive")
}

#[derive(Serialize, Deserialize)]
struct ArchiveSelection {
    attempt: String,
    trace_len: u64,
    manifest_len: Option<u64>,
}

fn file_length(path: &Path) -> Result<Option<u64>, String> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some(meta.len())),
        Ok(_) => Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Cannot inspect {}: {e}", path.display())),
    }
}

fn installed_archive_dir(app_data: &Path) -> Result<Option<PathBuf>, String> {
    let root = installed_dir(app_data);
    let entries = match std::fs::read_dir(&root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Cannot inspect archive directory: {e}")),
    };
    let mut markers = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("Cannot inspect archive directory: {e}"))?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if let Some(number) = name
            .strip_prefix("active-")
            .and_then(|s| s.strip_suffix(".json"))
            .and_then(|s| s.parse::<u64>().ok())
        {
            markers.push((number, entry.path()));
        }
    }
    markers.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    for (number, marker) in markers {
        let contents = match std::fs::read_to_string(&marker) {
            Ok(contents) => contents,
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::InvalidData
                ) =>
            {
                log::warn!(
                    "Incomplete archive selection preserved at {}",
                    marker.display()
                );
                continue;
            }
            Err(e) => {
                return Err(format!(
                    "Cannot read archive selection {}: {e}",
                    marker.display()
                ));
            }
        };
        let expected = format!("attempt-{number}");
        let selection = serde_json::from_str::<ArchiveSelection>(&contents).ok();
        let dir = root.join(&expected);
        if let Some(selection) = selection {
            if selection.attempt == expected
                && selection.trace_len > 0
                && file_length(&dir.join("traces.jsonl"))? == Some(selection.trace_len)
                && file_length(&dir.join("manifest.json"))? == selection.manifest_len
            {
                return Ok(Some(dir));
            }
        }
        log::warn!(
            "Incomplete archive selection preserved at {}",
            marker.display()
        );
    }
    let path = root.join("traces.jsonl");
    match std::fs::metadata(&path) {
        Ok(meta) if meta.is_file() => Ok(Some(root)),
        Ok(_) => Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Cannot inspect installed trace archive: {e}")),
    }
}

/// The active saved archive's `traces.jsonl`, if one is installed.
pub(crate) fn installed_traces_path(app_data: &Path) -> Result<Option<PathBuf>, String> {
    installed_path(app_data)
}

fn installed_path(app_data: &Path) -> Result<Option<PathBuf>, String> {
    Ok(installed_archive_dir(app_data)?.map(|dir| dir.join("traces.jsonl")))
}

fn selected_path_with_import(app_data: &Path, import: Option<PathBuf>) -> Result<PathBuf, String> {
    if let Some(path) = installed_path(app_data)? {
        return Ok(path);
    }
    Ok(import
        .ok_or("TRACE_INDEX_MISSING: LOOM_TRACE_IMPORT_DIR and LOCALAPPDATA are not set.")?
        .join("traces.jsonl"))
}

fn selected_path(app_data: &Path) -> Result<PathBuf, String> {
    selected_path_with_import(app_data, import_dir())
}

fn load_index(app_data: &Path) -> Result<Arc<Index>, String> {
    load_index_path(selected_path(app_data)?)
}

fn load_index_path(path: PathBuf) -> Result<Arc<Index>, String> {
    let meta = std::fs::metadata(&path).map_err(|e| {
        format!(
            "TRACE_INDEX_MISSING: No imported traces at {}. {e}",
            path.display()
        )
    })?;
    let key: CacheKey = (path.clone(), meta.len(), meta.modified().ok());
    let mut cache = CACHE.lock().map_err(|_| "Trace index lock poisoned.")?;
    if let Some((k, index)) = cache.as_ref() {
        if *k == key {
            return Ok(index.clone());
        }
    }
    let refs = references_dir().filter(|d| d.is_dir());
    let index = Arc::new(build_index(&path, refs.as_deref())?);
    let after = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if (after.len(), after.modified().ok()) != (key.1, key.2) {
        return Err("TRACE_ARCHIVE_CHANGED: Archive changed while indexing; retry.".into());
    }
    *cache = Some((key, index.clone()));
    Ok(index)
}

fn app_data(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("Cannot locate app data: {e}"))
}

fn same_file(a: &Path, b: &Path) -> Result<bool, String> {
    let mut a = BufReader::new(std::fs::File::open(a).map_err(|e| e.to_string())?);
    let mut b = BufReader::new(std::fs::File::open(b).map_err(|e| e.to_string())?);
    let (mut x, mut y) = ([0u8; 65536], [0u8; 65536]);
    loop {
        let n = a.read(&mut x).map_err(|e| e.to_string())?;
        let m = b.read(&mut y).map_err(|e| e.to_string())?;
        if n != m || x[..n] != y[..m] {
            return Ok(false);
        }
        if n == 0 {
            return Ok(true);
        }
    }
}

fn manifest_matches(source: &Path, dest: &Path) -> Result<bool, String> {
    let a = source.join("manifest.json");
    let b = dest.join("manifest.json");
    match (
        a.try_exists().map_err(|e| e.to_string())?,
        b.try_exists().map_err(|e| e.to_string())?,
    ) {
        (false, false) => Ok(true),
        (true, true) => same_file(&a, &b),
        _ => Ok(false),
    }
}

fn copy_new(source: &Path, dest: &Path) -> Result<(), String> {
    let mut input = std::fs::File::open(source).map_err(|e| e.to_string())?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x80000000); // FILE_FLAG_WRITE_THROUGH
    }
    let mut output = options.open(dest).map_err(|e| e.to_string())?;
    std::io::copy(&mut input, &mut output).map_err(|e| e.to_string())?;
    output
        .flush()
        .and_then(|_| output.sync_all())
        .map_err(|e| e.to_string())?;
    if !same_file(source, dest)? {
        return Err("TRACE_ARCHIVE_CHANGED: Source changed during copying.".into());
    }
    Ok(())
}

#[cfg(unix)]
fn sync_directory(path: &Path) -> Result<(), String> {
    std::fs::File::open(path)
        .and_then(|f| f.sync_all())
        .map_err(|e| format!("Could not sync {}: {e}", path.display()))
}

#[cfg(not(unix))]
fn sync_directory(_path: &Path) -> Result<(), String> {
    // Rust does not expose directory fsync on Windows.
    Ok(())
}

fn saved_archive_matches(source: &Path, app_data: &Path) -> Result<Option<bool>, String> {
    let Some(dir) = installed_archive_dir(app_data)? else {
        return Ok(None);
    };
    Ok(Some(
        same_file(&source.join("traces.jsonl"), &dir.join("traces.jsonl"))?
            && manifest_matches(source, &dir)?,
    ))
}

fn archive_conflict(dest: &Path) -> String {
    format!(
        "TRACE_ARCHIVE_CONFLICT: Existing saved archive at {} differs; nothing was overwritten.",
        dest.display()
    )
}

fn persist_archive(source: &Path, app_data: &Path) -> Result<String, String> {
    let src = source.join("traces.jsonl");
    let dest = installed_dir(app_data);
    let index = build_index(&src, None)?;
    if index.invalid_archive_lines != 0 {
        return Err(format!(
            "TRACE_ARCHIVE_INVALID: {} invalid archive records; nothing installed.",
            index.invalid_archive_lines
        ));
    }
    if index.total_spans == 0 {
        return Err(
            "TRACE_ARCHIVE_EMPTY: The imported archive contains no trace records; nothing installed."
                .into(),
        );
    }
    let parent = dest.parent().ok_or("Invalid archive destination.")?;
    std::fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dest.join("archive.lock"))
        .map_err(|e| format!("Cannot open archive lock: {e}"))?;
    lock.try_lock().map_err(|e| {
        format!("TRACE_ARCHIVE_BUSY: Archive is being saved by another instance: {e}")
    })?;
    match saved_archive_matches(source, app_data)? {
        Some(true) => {
            return Ok(format!(
                "Archive already saved: {} (source: {}).",
                dest.display(),
                source.display()
            ));
        }
        Some(false) => return Err(archive_conflict(&dest)),
        None => {}
    }
    let (name, attempt) = (0u64..)
        .find_map(|number| {
            let name = format!("attempt-{number}");
            let path = dest.join(&name);
            match dest.join(format!("active-{number}.json")).try_exists() {
                Ok(true) => return None,
                Ok(false) => {}
                Err(e) => return Some(Err(e.to_string())),
            }
            match std::fs::create_dir(&path) {
                Ok(()) => Some(Ok((name, path))),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => None,
                Err(e) => Some(Err(e.to_string())),
            }
        })
        .ok_or("Could not allocate an archive attempt.")??;
    let write = || -> Result<(), String> {
        sync_directory(parent)?;
        sync_directory(&dest)?;
        let pending = attempt.join("traces.jsonl");
        copy_new(&src, &pending)?;
        let manifest = source.join("manifest.json");
        if manifest.try_exists().map_err(|e| e.to_string())? {
            copy_new(&manifest, &attempt.join("manifest.json"))?;
        }
        let staged = build_index(&pending, None)?;
        if staged.invalid_archive_lines != 0
            || staged.total_spans == 0
            || !same_file(&src, &pending)?
            || !manifest_matches(source, &attempt)?
        {
            return Err("TRACE_ARCHIVE_CHANGED: Source changed or copy is invalid.".into());
        }
        sync_directory(&attempt)?;
        let selection = attempt.join("selection.pending");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&selection)
            .map_err(|e| e.to_string())?;
        let descriptor = ArchiveSelection {
            attempt: name.clone(),
            trace_len: file_length(&pending)?.ok_or("Staged archive is missing.")?,
            manifest_len: file_length(&attempt.join("manifest.json"))?,
        };
        serde_json::to_writer(&mut file, &descriptor).map_err(|e| e.to_string())?;
        file.flush()
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        match saved_archive_matches(source, app_data)? {
            Some(true) => return Ok(()),
            Some(false) => return Err(archive_conflict(&dest)),
            None => {}
        }
        let number = name
            .strip_prefix("attempt-")
            .ok_or("Invalid archive attempt.")?;
        match std::fs::hard_link(&selection, dest.join(format!("active-{number}.json"))) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                return match saved_archive_matches(source, app_data)? {
                    Some(true) => Ok(()),
                    _ => Err(archive_conflict(&dest)),
                };
            }
            Err(e) => return Err(format!("Could not publish archive: {e}")),
        }
        sync_directory(&dest)
    };
    write().map_err(|e| {
        format!(
            "{e} Files retained at {}; inspect before retrying.",
            attempt.display()
        )
    })?;
    Ok(format!(
        "Archive saved: {} (source: {}).",
        dest.display(),
        source.display()
    ))
}

#[tauri::command]
pub async fn persist_imported_trace_archive(
    app: tauri::AppHandle,
    source_dir: Option<String>,
) -> Result<String, String> {
    let data = app_data(&app)?;
    let source = match source_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(path) => PathBuf::from(path),
        None => import_dir()
            .ok_or("TRACE_INDEX_MISSING: LOOM_TRACE_IMPORT_DIR and LOCALAPPDATA are not set.")?,
    };
    if !source.is_dir() {
        return Err(format!(
            "TRACE_ARCHIVE_SOURCE_INVALID: {} is not a directory.",
            source.display()
        ));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let saved = persist_archive(&source, &data)?;
        if crate::trace_db::sidecar_binary().is_none() {
            return Ok(saved);
        }
        // The saved archive stays the source; the database is loaded from it.
        let Some(installed) = installed_path(&data)? else {
            return Ok(saved);
        };
        Ok(match crate::trace_db::import_archive(&data, &installed) {
            Ok(r) => format!(
                "{saved} Trace database: {} ({} spans, {} traces).",
                r["status"].as_str().unwrap_or("imported"),
                r["spans"].as_i64().or(r["ledger"]["spans"].as_i64()).unwrap_or(0),
                r["traces"].as_i64().or(r["ledger"]["traces"].as_i64()).unwrap_or(0)
            ),
            Err(e) => format!("{saved} Trace database import failed ({e}); the archive is still read directly. Retry with trace_db_import."),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn archived_trace(app_data: &Path, trace_id: &str) -> Result<crate::Trace, String> {
    let path = installed_path(app_data)?
        .ok_or("TRACE_ARCHIVE_NOT_INSTALLED: No complete saved trace archive is installed.")?;
    // Once this archive is migrated, the trace database is authoritative.
    if let Some(mut trace) = crate::trace_db::migrated_trace(app_data, &path, trace_id)? {
        trace.read_from = Some("trace database (saved archive)".into());
        return Ok(trace);
    }
    let index = load_index_path(path.clone())?;
    if index.invalid_archive_lines != 0 {
        return Err("TRACE_ARCHIVE_INVALID: Archive contains invalid records.".into());
    }
    let key = canonical_trace_id(trace_id);
    let offsets = index.offsets.get(key.as_ref()).ok_or_else(|| {
        format!("TRACE_ARCHIVE_NOT_FOUND: Trace {trace_id} is not in the archive.")
    })?;
    let before = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if index.source_path != path.display().to_string()
        || index.file_version != (before.len(), before.modified().ok())
    {
        return Err("TRACE_ARCHIVE_CHANGED: Archive changed after indexing; retry.".into());
    }
    let mut reader = BufReader::new(std::fs::File::open(&path).map_err(|e| e.to_string())?);
    let mut spans = Vec::new();
    let mut session_id = String::new();
    for offset in offsets {
        reader
            .seek(SeekFrom::Start(*offset))
            .map_err(|e| e.to_string())?;
        let mut line = String::new();
        reader.read_line(&mut line).map_err(|e| e.to_string())?;
        let rec: ArchiveRecord =
            serde_json::from_str(&line).map_err(|e| format!("TRACE_ARCHIVE_INVALID: {e}"))?;
        if canonical_trace_id(&rec.trace_id) != key || rec.span.id.is_empty() {
            return Err("TRACE_ARCHIVE_CHANGED: Indexed record changed; retry.".into());
        }
        if session_id.is_empty() {
            session_id = rec.session_id;
        }
        spans.push(rec.span);
    }
    let after = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if (before.len(), before.modified().ok()) != (after.len(), after.modified().ok()) {
        return Err("TRACE_ARCHIVE_CHANGED: Archive changed while reading; retry.".into());
    }
    spans.sort_by_key(|s| s.start_time_us);
    let root_span = spans.iter().find(|s| s.parent_id.is_empty()).cloned();
    let total_duration_ms = spans
        .iter()
        .try_fold(0i64, |sum, s| {
            sum.checked_add(s.duration_us.unwrap_or(0) / 1000)
        })
        .ok_or("TRACE_ARCHIVE_INVALID: Duration overflow.")?;
    Ok(crate::Trace {
        id: key.into_owned(),
        session_id,
        root_span,
        spans,
        total_duration_ms: Some(total_duration_ms),
        total_cost: None,
        read_from: Some("saved archive (JSONL)".into()),
    })
}
#[derive(Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TraceQuery {
    pub search: Option<String>,
    /// Exact ID before paging; 32-hex trace IDs are case-insensitive.
    pub trace_id: Option<String>,
    pub project: Option<String>,
    pub agent: Option<String>,
    pub session: Option<String>,
    pub referenced_only: Option<bool>,
    pub offset: Option<usize>,
    pub limit: Option<usize>,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct ImportedTrace {
    pub trace_id: String,
    pub root_name: String,
    pub start_us: i64,
    pub duration_us: i64,
    pub span_count: u32,
    pub project: String,
    pub agent: String,
    pub session: String,
    pub has_error: bool,
    pub referenced: bool,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct TracePage {
    #[serde(default)]
    pub source_path: String,
    #[serde(default)]
    pub references_dir: Option<String>,
    pub referenced_count: usize,
    pub total_traces: usize,
    pub total_spans: usize,
    pub skipped_lines: usize,
    pub matched: usize,
    pub offset: usize,
    pub limit: usize,
    pub items: Vec<ImportedTrace>,
    pub projects: Vec<Facet>,
    pub agents: Vec<Facet>,
    pub sessions: Vec<Facet>,
    pub indexed_ms: u64,
}

fn query_index(index: &Index, q: &TraceQuery) -> TracePage {
    let norm = |s: &Option<String>| {
        s.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let search = norm(&q.search).map(|s| s.to_lowercase());
    let trace_id = norm(&q.trace_id).map(|id| canonical_trace_id(&id).into_owned());
    let (project, agent, session) = (norm(&q.project), norm(&q.agent), norm(&q.session));
    let referenced_only = q.referenced_only.unwrap_or(false);
    let offset = q.offset.unwrap_or(0);
    let limit = q.limit.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);
    let s = &index.strings;
    let mut matched = 0;
    let mut items = Vec::new();
    for e in &index.entries {
        if referenced_only && !e.referenced {
            continue;
        }
        if trace_id.as_deref().is_some_and(|id| e.trace_id != id) {
            continue;
        }
        if project.as_deref().is_some_and(|p| s.get(e.project) != p)
            || agent.as_deref().is_some_and(|a| s.get(e.agent) != a)
            || session
                .as_deref()
                .is_some_and(|v| e.session.as_deref() != Some(v))
        {
            continue;
        }
        if let Some(term) = &search {
            let hit = e.trace_id.to_ascii_lowercase().contains(term.as_str())
                || e.root_name.to_lowercase().contains(term.as_str())
                || s.get(e.agent).to_lowercase().contains(term.as_str())
                || s.get(e.project).to_lowercase().contains(term.as_str())
                || e.session
                    .as_deref()
                    .is_some_and(|v| v.to_lowercase().contains(term.as_str()));
            if !hit {
                continue;
            }
        }
        if matched >= offset && items.len() < limit {
            items.push(ImportedTrace {
                trace_id: e.trace_id.clone(),
                root_name: e.root_name.clone(),
                start_us: e.start_us,
                duration_us: (e.end_us - e.start_us).max(0),
                span_count: e.span_count,
                project: s.get(e.project).to_string(),
                agent: s.get(e.agent).to_string(),
                session: e.session.clone().unwrap_or_default(),
                has_error: e.has_error,
                referenced: e.referenced,
            });
        }
        matched += 1;
    }
    TracePage {
        source_path: index.source_path.clone(),
        references_dir: index.references_dir.clone(),
        referenced_count: index.referenced_count,
        total_traces: index.entries.len(),
        total_spans: index.total_spans,
        skipped_lines: index.skipped_lines,
        matched,
        offset,
        limit,
        items,
        projects: index.projects.clone(),
        agents: index.agents.clone(),
        sessions: index.sessions.clone(),
        indexed_ms: index.indexed_ms,
    }
}

const MAX_OVERVIEW_GROUPS: usize = 1500;

/// Traces counted per recorded (project, agent, session) combination. Empty
/// strings mean the spans carried no such attribute; nothing is inferred.
#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct TraceGroup {
    pub project: String,
    pub agent: String,
    pub session: String,
    pub count: usize,
    pub referenced: usize,
    pub latest_start_us: i64,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct TraceOverview {
    #[serde(default)]
    pub source_path: String,
    pub total_traces: usize,
    pub total_spans: usize,
    pub referenced_count: usize,
    pub indexed_ms: u64,
    pub group_total: usize,
    pub groups: Vec<TraceGroup>,
}

fn overview_index(index: &Index) -> TraceOverview {
    grouped_index(index, &GroupScope::default(), 0, MAX_OVERVIEW_GROUPS)
}

/// Recorded attributes a graph drill-down is scoped to; `None` means any.
#[derive(Default, Debug)]
struct GroupScope<'a> {
    project: Option<&'a str>,
    agent: Option<&'a str>,
    session: Option<&'a str>,
}

fn grouped_index(index: &Index, scope: &GroupScope, offset: usize, limit: usize) -> TraceOverview {
    let s = &index.strings;
    let mut by: HashMap<(u32, u32, Option<&str>), TraceGroup> = HashMap::new();
    let (mut total_traces, mut total_spans, mut referenced_count) = (0, 0, 0);
    for e in &index.entries {
        if scope.project.is_some_and(|p| s.get(e.project) != p)
            || scope.agent.is_some_and(|a| s.get(e.agent) != a)
            || scope
                .session
                .is_some_and(|v| e.session.as_deref() != Some(v))
        {
            continue;
        }
        total_traces += 1;
        total_spans += e.span_count as usize;
        referenced_count += usize::from(e.referenced);
        let g = by
            .entry((e.project, e.agent, e.session.as_deref()))
            .or_insert_with(|| TraceGroup {
                project: s.get(e.project).to_string(),
                agent: s.get(e.agent).to_string(),
                session: e.session.clone().unwrap_or_default(),
                count: 0,
                referenced: 0,
                latest_start_us: 0,
            });
        g.count += 1;
        g.referenced += usize::from(e.referenced);
        g.latest_start_us = g.latest_start_us.max(e.start_us);
    }
    let mut groups: Vec<TraceGroup> = by.into_values().collect();
    // Linked groups (with an agent or session) first so a bulk unlinked
    // project never crowds them out of the cap.
    groups.sort_by(|a, b| {
        let linked = |g: &TraceGroup| !g.agent.is_empty() || !g.session.is_empty();
        linked(b)
            .cmp(&linked(a))
            .then(b.count.cmp(&a.count))
            .then(a.project.cmp(&b.project))
            .then(a.agent.cmp(&b.agent))
            .then(a.session.cmp(&b.session))
    });
    let group_total = groups.len();
    let groups = groups.into_iter().skip(offset).take(limit).collect();
    TraceOverview {
        source_path: index.source_path.clone(),
        total_traces,
        total_spans,
        referenced_count,
        indexed_ms: index.indexed_ms,
        group_total,
        groups,
    }
}

/// Grouped summary of the imported traces for the Knowledge graph. Read-only.
#[tauri::command]
pub async fn imported_trace_overview(app: tauri::AppHandle) -> Result<TraceOverview, String> {
    let data = app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some((path, v)) = db_listing(&data, serde_json::json!({ "op": "groups", "scope": {}, "offset": 0, "limit": MAX_OVERVIEW_GROUPS }))? {
            let mut o: TraceOverview = serde_json::from_value(v).map_err(|e| format!("TRACE_DB_CORRUPT: {e}"))?;
            o.source_path = path.display().to_string();
            return Ok(o);
        }
        Ok(overview_index(&*load_index(&data)?))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Page the groups of one drill-down scope (project, and optionally an agent
/// and session inside it) from the complete index, not the overview subset.
#[tauri::command]
pub async fn imported_trace_project(
    app: tauri::AppHandle,
    project: Option<String>,
    agent: Option<String>,
    session: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<TraceOverview, String> {
    let data = app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (offset, limit) = (offset.unwrap_or(0), limit.unwrap_or(100).clamp(1, MAX_PAGE));
        let req = serde_json::json!({ "op": "groups", "scope": { "project": project, "agent": agent, "session": session }, "offset": offset, "limit": limit });
        if let Some((path, v)) = db_listing(&data, req)? {
            let mut o: TraceOverview = serde_json::from_value(v).map_err(|e| format!("TRACE_DB_CORRUPT: {e}"))?;
            o.source_path = path.display().to_string();
            return Ok(o);
        }
        let scope = GroupScope {
            project: project.as_deref(),
            agent: agent.as_deref(),
            session: session.as_deref(),
        };
        Ok(grouped_index(
            &*load_index(&data)?,
            &scope,
            offset,
            limit,
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Page through the locally imported traces. Read-only.
#[tauri::command]
pub async fn list_imported_traces(
    app: tauri::AppHandle,
    query: Option<TraceQuery>,
) -> Result<TracePage, String> {
    let data = app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let query = query.unwrap_or_default();
        let req = serde_json::json!({ "op": "list", "query": {
            "search": query.search, "traceId": query.trace_id, "project": query.project, "agent": query.agent,
            "session": query.session, "referencedOnly": query.referenced_only, "offset": query.offset, "limit": query.limit,
        } });
        if let Some((path, v)) = db_listing(&data, req)? {
            let mut page: TracePage = serde_json::from_value(v).map_err(|e| format!("TRACE_DB_CORRUPT: {e}"))?;
            page.source_path = path.display().to_string();
            page.references_dir = references_dir().map(|d| d.display().to_string());
            return Ok(page);
        }
        let index = load_index(&data)?;
        Ok(query_index(&index, &query))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_selection_requires_install_and_incomplete_install_preserves_browsing() {
        let dir = tempfile_dir::Dir::new("archive-selection");
        let source = dir.path().join("source");
        let data = dir.path().join("data");
        std::fs::create_dir(&source).unwrap();
        let imported = source.join("traces.jsonl");
        std::fs::write(
            &imported,
            b"{\"trace_id\":\"original\",\"span\":{\"id\":\"root\"}}\n",
        )
        .unwrap();
        let select = || selected_path_with_import(&data, Some(source.clone())).unwrap();
        assert_eq!(select(), imported);
        assert!(
            archived_trace(&data, "original")
                .unwrap_err()
                .contains("TRACE_ARCHIVE_NOT_INSTALLED")
        );

        let installed = installed_dir(&data);
        std::fs::create_dir_all(&installed).unwrap();
        std::fs::write(installed.join("traces.pending"), b"incomplete").unwrap();
        assert_eq!(select(), imported);
        let index = load_index_path(select()).unwrap();
        assert_eq!(
            query_index(&index, &TraceQuery::default()).items[0].trace_id,
            "original"
        );
        assert!(
            archived_trace(&data, "original")
                .unwrap_err()
                .contains("TRACE_ARCHIVE_NOT_INSTALLED")
        );

        std::fs::write(
            installed.join("traces.jsonl"),
            b"{\"trace_id\":\"saved\",\"span\":{\"id\":\"root\"}}\n",
        )
        .unwrap();
        assert_eq!(select(), installed.join("traces.jsonl"));
        assert_eq!(archived_trace(&data, "saved").unwrap().id, "saved");
        assert!(
            archived_trace(&data, "original")
                .unwrap_err()
                .contains("TRACE_ARCHIVE_NOT_FOUND")
        );
    }

    #[test]
    fn archive_install_read_idempotence_and_conflict() {
        let dir = tempfile_dir::Dir::new("archive-install");
        let source = dir.path().join("source");
        let data = dir.path().join("data");
        std::fs::create_dir(&source).unwrap();
        let bytes = concat!(
            "{\"trace_id\":\"trace\",\"session_id\":\"first\",\"unknown\":true,\"span\":{\"id\":\"child\",\"parentId\":\"root\",\"name\":\"child\",\"startTimeUs\":\"2000\",\"durationUs\":\"2500\",\"events\":[{\"name\":\"event\",\"timestampUs\":\"2200\",\"attributes\":{\"detail\":{\"x\":1}}}]}}\n",
            "{\"trace_id\":\"trace\",\"session_id\":\"second\",\"span\":{\"id\":\"root\",\"name\":\"root\",\"startTimeUs\":\"1000\",\"durationUs\":\"1900\"}}\n",
            "{\"trace_id\":\"trace\",\"session_id\":\"ignored\",\"span\":{\"id\":\"child\",\"name\":\"duplicate\"}}\n"
        );
        std::fs::write(source.join("traces.jsonl"), bytes).unwrap();
        std::fs::write(source.join("manifest.json"), b"{\"provenance\":true}\n").unwrap();
        assert!(
            persist_archive(&source, &data)
                .unwrap()
                .contains("Archive saved")
        );
        assert!(
            persist_archive(&source, &data)
                .unwrap()
                .contains("already saved")
        );
        let dest = installed_archive_dir(&data).unwrap().unwrap();
        assert_eq!(
            std::fs::read(dest.join("traces.jsonl")).unwrap(),
            bytes.as_bytes()
        );
        assert_eq!(
            std::fs::read(dest.join("manifest.json")).unwrap(),
            b"{\"provenance\":true}\n"
        );
        let trace = archived_trace(&data, "trace").unwrap();
        assert_eq!(trace.session_id, "first");
        assert_eq!(trace.spans.len(), 2);
        assert_eq!(trace.root_span.unwrap().id, "root");
        assert_eq!(trace.total_duration_ms, Some(3));
        assert_eq!(trace.spans[1].parent_id, "root");
        assert_eq!(trace.spans[1].events[0].attributes["detail"]["x"], 1);
        std::fs::write(source.join("manifest.json"), b"different").unwrap();
        assert!(
            persist_archive(&source, &data)
                .unwrap_err()
                .contains("CONFLICT")
        );
        std::fs::write(source.join("manifest.json"), b"{\"provenance\":true}\n").unwrap();
        std::fs::write(
            source.join("traces.jsonl"),
            bytes.replace("child", "different"),
        )
        .unwrap();
        assert!(
            persist_archive(&source, &data)
                .unwrap_err()
                .contains("CONFLICT")
        );
        assert_eq!(
            std::fs::read(dest.join("traces.jsonl")).unwrap(),
            bytes.as_bytes()
        );
    }

    #[test]
    fn archive_rejects_invalid_input_without_installing() {
        let dir = tempfile_dir::Dir::new("archive-invalid");
        let source = dir.path().join("source");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(
            source.join("traces.jsonl"),
            "{\"trace_id\":\"x\",\"span\":{}}\n",
        )
        .unwrap();
        assert!(
            persist_archive(&source, dir.path())
                .unwrap_err()
                .contains("INVALID")
        );
        assert!(!installed_dir(dir.path()).exists());
    }

    #[test]
    fn archive_rejects_empty_input_without_reserving_destination() {
        let dir = tempfile_dir::Dir::new("archive-empty");
        let source = dir.path().join("source");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(source.join("traces.jsonl"), b"").unwrap();
        assert!(
            persist_archive(&source, dir.path())
                .unwrap_err()
                .contains("TRACE_ARCHIVE_EMPTY")
        );
        assert!(!installed_dir(dir.path()).exists());
        std::fs::write(
            source.join("traces.jsonl"),
            b"{\"trace_id\":\"t\",\"span\":{\"id\":\"root\"}}\n",
        )
        .unwrap();
        assert!(persist_archive(&source, dir.path()).is_ok());
    }

    #[test]
    fn interrupted_import_is_preserved_and_retry_can_finish() {
        let dir = tempfile_dir::Dir::new("archive-interrupted");
        let source = dir.path().join("source");
        let data = dir.path().join("data");
        std::fs::create_dir(&source).unwrap();
        let bytes = b"{\"trace_id\":\"t\",\"span\":{\"id\":\"root\"}}\n";
        std::fs::write(source.join("traces.jsonl"), bytes).unwrap();
        std::fs::write(source.join("manifest.json"), b"{\"provenance\":true}").unwrap();

        let root = installed_dir(&data);
        let interrupted = root.join("attempt-0");
        std::fs::create_dir_all(&interrupted).unwrap();
        std::fs::write(root.join("traces.pending"), b"legacy partial").unwrap();
        std::fs::write(root.join("manifest.json"), b"legacy partial manifest").unwrap();
        std::fs::write(interrupted.join("traces.jsonl"), b"partial").unwrap();
        std::fs::write(interrupted.join("manifest.json"), b"partial manifest").unwrap();
        assert!(installed_archive_dir(&data).unwrap().is_none());
        assert!(persist_archive(&source, &data).is_ok());
        assert!(
            persist_archive(&source, &data)
                .unwrap()
                .contains("already saved")
        );
        assert_eq!(
            std::fs::read(root.join("traces.pending")).unwrap(),
            b"legacy partial"
        );
        assert_eq!(
            std::fs::read(root.join("manifest.json")).unwrap(),
            b"legacy partial manifest"
        );
        assert_eq!(
            std::fs::read(interrupted.join("traces.jsonl")).unwrap(),
            b"partial"
        );
        assert_eq!(
            std::fs::read(interrupted.join("manifest.json")).unwrap(),
            b"partial manifest"
        );
        let installed = installed_archive_dir(&data).unwrap().unwrap();
        assert_ne!(installed, interrupted);
        assert_eq!(
            std::fs::read(installed.join("traces.jsonl")).unwrap(),
            bytes
        );
        assert!(manifest_matches(&source, &installed).unwrap());
        let index = load_index(&data).unwrap();
        assert_eq!((index.entries.len(), index.total_spans), (1, 1));
        assert_eq!(archived_trace(&data, "t").unwrap().spans.len(), 1);
    }

    #[test]
    fn incomplete_selection_is_not_treated_as_an_installed_archive() {
        let dir = tempfile_dir::Dir::new("archive-incomplete-selection");
        let source = dir.path().join("source");
        std::fs::create_dir(&source).unwrap();
        let bytes = b"{\"trace_id\":\"t\",\"span\":{\"id\":\"root\"}}\n";
        std::fs::write(source.join("traces.jsonl"), bytes).unwrap();
        let root = installed_dir(dir.path());
        std::fs::create_dir_all(root.join("attempt-0")).unwrap();
        std::fs::write(root.join("attempt-0").join("traces.jsonl"), bytes).unwrap();
        let marker = format!(
            "{{\"attempt\":\"attempt-0\",\"trace_len\":{},\"manifest_len\":3}}",
            bytes.len()
        );
        std::fs::write(root.join("active-0.json"), &marker).unwrap();
        std::fs::write(root.join("active-1.json"), [0xff]).unwrap();
        assert!(installed_archive_dir(dir.path()).unwrap().is_none());
        assert!(
            archived_trace(dir.path(), "t")
                .unwrap_err()
                .contains("NOT_INSTALLED")
        );
        assert!(persist_archive(&source, dir.path()).is_ok());
        assert_eq!(
            std::fs::read_to_string(root.join("active-0.json")).unwrap(),
            marker
        );
        assert_eq!(std::fs::read(root.join("active-1.json")).unwrap(), [0xff]);
        assert_eq!(archived_trace(dir.path(), "t").unwrap().spans.len(), 1);
    }

    #[test]
    fn concurrent_install_never_overwrites() {
        let dir = tempfile_dir::Dir::new("archive-concurrent");
        let source = dir.path().join("source");
        let data = dir.path().join("data");
        std::fs::create_dir(&source).unwrap();
        let bytes = b"{\"trace_id\":\"t\",\"span\":{\"id\":\"root\"}}\n";
        std::fs::write(source.join("traces.jsonl"), bytes).unwrap();
        let results = std::thread::scope(|scope| {
            let a = scope.spawn(|| persist_archive(&source, &data));
            let b = scope.spawn(|| persist_archive(&source, &data));
            (a.join().unwrap(), b.join().unwrap())
        });
        assert!(results.0.is_ok() || results.1.is_ok());
        let installed = installed_archive_dir(&data).unwrap().unwrap();
        assert_eq!(
            std::fs::read(installed.join("traces.jsonl")).unwrap(),
            bytes
        );
    }

    #[test]
    fn archive_lock_is_shared_across_processes() {
        let dir = tempfile_dir::Dir::new("archive-process-lock");
        let source = dir.path().join("source");
        let data = dir.path().join("data");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(
            source.join("traces.jsonl"),
            b"{\"trace_id\":\"t\",\"span\":{\"id\":\"root\"}}\n",
        )
        .unwrap();
        let root = installed_dir(&data);
        std::fs::create_dir_all(&root).unwrap();
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.join("archive.lock"))
            .unwrap();
        lock.try_lock().unwrap();
        let run = |mode: &str| {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "trace_index::tests::archive_lock_child"])
                .env("LOOM_ARCHIVE_LOCK_SOURCE", &source)
                .env("LOOM_ARCHIVE_LOCK_DATA", &data)
                .env("LOOM_ARCHIVE_LOCK_MODE", mode)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        };
        run("busy");
        assert!(installed_archive_dir(&data).unwrap().is_none());
        drop(lock);
        run("available");
        assert_eq!(archived_trace(&data, "t").unwrap().spans.len(), 1);
    }

    #[test]
    fn archive_lock_child() {
        let Some(source) = std::env::var_os("LOOM_ARCHIVE_LOCK_SOURCE") else {
            return;
        };
        let data = std::env::var_os("LOOM_ARCHIVE_LOCK_DATA").unwrap();
        let result = persist_archive(Path::new(&source), Path::new(&data));
        match std::env::var("LOOM_ARCHIVE_LOCK_MODE").as_deref() {
            Ok("busy") => assert!(result.unwrap_err().contains("TRACE_ARCHIVE_BUSY")),
            Ok("available") => assert!(result.is_ok()),
            _ => panic!("missing archive lock test mode"),
        }
    }

    #[test]
    fn archive_survives_process_restart() {
        let dir = tempfile_dir::Dir::new("archive-restart");
        let source = dir.path().join("source");
        let data = dir.path().join("isolated");
        std::fs::create_dir(&source).unwrap();
        std::fs::create_dir(&data).unwrap();
        std::fs::write(
            source.join("traces.jsonl"),
            "{\"trace_id\":\"restart\",\"span\":{\"id\":\"root\",\"name\":\"root\"}}\n",
        )
        .unwrap();
        persist_archive(&source, &data).unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "trace_index::tests::real_archive_integration",
                "--nocapture",
            ])
            .env("LOOM_ARCHIVE_TEST_SOURCE", source)
            .env("LOOM_ARCHIVE_TEST_DEST", data)
            .env("LOOM_ARCHIVE_TEST_CHILD", "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "Restarted read failed: {} {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// Opt in with LOOM_ARCHIVE_TEST_SOURCE and LOOM_ARCHIVE_TEST_DEST.
    /// DEST must be an existing, empty, isolated directory (never app data).
    #[test]
    #[ignore]
    fn real_archive_integration() {
        let source = PathBuf::from(
            std::env::var_os("LOOM_ARCHIVE_TEST_SOURCE")
                .expect("LOOM_ARCHIVE_TEST_SOURCE required"),
        );
        let data = PathBuf::from(
            std::env::var_os("LOOM_ARCHIVE_TEST_DEST").expect("LOOM_ARCHIVE_TEST_DEST required"),
        );
        let source = source.canonicalize().unwrap();
        let data = data.canonicalize().unwrap();
        assert!(
            !source.starts_with(&data) && !data.starts_with(&source),
            "Source and isolated destination must not overlap"
        );
        for key in ["APPDATA", "LOCALAPPDATA"] {
            if let Some(root) =
                std::env::var_os(key).and_then(|p| PathBuf::from(p).canonicalize().ok())
            {
                assert!(
                    !data.starts_with(root),
                    "Destination must not be in user app data"
                );
            }
        }
        if std::env::var_os("LOOM_ARCHIVE_TEST_CHILD").is_some() {
            let started = Instant::now();
            let index = load_index(&data).unwrap();
            let first = index
                .offsets
                .keys()
                .next()
                .expect("archive must contain traces")
                .clone();
            let query_started = Instant::now();
            let trace = archived_trace(&data, &first).unwrap();
            assert!(!trace.spans.is_empty());
            println!(
                "traces={} spans={} index_ms={} query_us={} total_ms={}",
                index.entries.len(),
                index.total_spans,
                index.indexed_ms,
                query_started.elapsed().as_micros(),
                started.elapsed().as_millis()
            );
            return;
        }
        assert!(
            std::fs::read_dir(&data).unwrap().next().is_none(),
            "Destination must be empty"
        );
        if std::env::var_os("LOOM_ARCHIVE_TEST_PARTIAL").is_some() {
            let partial = installed_dir(&data).join("attempt-0");
            std::fs::create_dir_all(&partial).unwrap();
            std::fs::write(partial.join("traces.jsonl"), b"interrupted").unwrap();
        }
        let started = Instant::now();
        persist_archive(&source, &data).unwrap();
        let installed = installed_archive_dir(&data).unwrap().unwrap();
        assert!(
            same_file(
                &source.join("traces.jsonl"),
                &installed.join("traces.jsonl")
            )
            .unwrap()
        );
        assert!(manifest_matches(&source, &installed).unwrap());
        if std::env::var_os("LOOM_ARCHIVE_TEST_PARTIAL").is_some() {
            assert_eq!(
                std::fs::read(installed_dir(&data).join("attempt-0").join("traces.jsonl")).unwrap(),
                b"interrupted"
            );
        }
        let first_ms = started.elapsed().as_millis();
        let started = Instant::now();
        persist_archive(&source, &data).unwrap();
        let second_ms = started.elapsed().as_millis();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "trace_index::tests::real_archive_integration",
                "--nocapture",
            ])
            .env("LOOM_ARCHIVE_TEST_CHILD", "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "Restarted archive read failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let index = load_index(&data).unwrap();
        println!(
            "traces={} spans={} copy_ms={} repeat_ms={}",
            index.entries.len(),
            index.total_spans,
            first_ms,
            second_ms
        );
    }

    fn project(name: &str) -> GroupScope<'_> {
        GroupScope {
            project: Some(name),
            ..GroupScope::default()
        }
    }

    #[test]
    fn agent_and_session_scopes_keep_only_that_lineage() {
        let (_dir, path) = fixture();
        let index = build_index(&path, None).unwrap();
        let agent = grouped_index(
            &index,
            &GroupScope {
                project: Some("bulk"),
                agent: Some("agent-1"),
                session: None,
            },
            0,
            100,
        );
        assert_eq!(agent.total_traces, 1);
        assert!(agent.groups.iter().all(|g| g.agent == "agent-1"));
        let session = grouped_index(
            &index,
            &GroupScope {
                session: Some("sess_1"),
                ..GroupScope::default()
            },
            0,
            100,
        );
        assert_eq!(session.groups.len(), 1);
        assert_eq!(session.groups[0].session, "sess_1");
        assert!(
            grouped_index(
                &index,
                &GroupScope {
                    agent: Some("nobody"),
                    ..GroupScope::default()
                },
                0,
                100
            )
            .groups
            .is_empty()
        );
    }

    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const C: &str = "cccccccccccccccccccccccccccccccc";

    #[test]
    fn session_alias_is_used_only_when_unambiguous_and_primary_is_absent() {
        let (dir, _) = fixture();
        let path = dir.path().join("session-alias.jsonl");
        let lines = [
            format!(
                r#"{{"trace_id":"{A}","span":{{"name":"save","attributes":{{"loom.session_id":"alias-only"}}}}}}"#
            ),
            format!(
                r#"{{"trace_id":"{A}","span":{{"name":"load","attributes":{{"loom.session_id":" alias-only "}}}}}}"#
            ),
            format!(
                r#"{{"trace_id":"{B}","span":{{"name":"save","attributes":{{"loom.session_id":"old-alias"}}}}}}"#
            ),
            format!(
                r#"{{"trace_id":"{B}","span":{{"name":"root","attributes":{{"session.id":"primary"}}}}}}"#
            ),
            format!(
                r#"{{"trace_id":"{C}","span":{{"name":"save","attributes":{{"loom.session_id":"first"}}}}}}"#
            ),
            format!(
                r#"{{"trace_id":"{C}","span":{{"name":"save","attributes":{{"loom.session_id":"second"}}}}}}"#
            ),
            format!(
                r#"{{"trace_id":"{C}","span":{{"name":"save","attributes":{{"loom.session_id":"first"}}}}}}"#
            ),
        ];
        std::fs::write(&path, lines.join("\n")).unwrap();
        let index = build_index(&path, None).unwrap();
        let session = |id: &str| {
            index
                .entries
                .iter()
                .find(|e| e.trace_id == id)
                .unwrap()
                .session
                .as_deref()
        };
        assert_eq!(session(A), Some("alias-only"));
        assert_eq!(session(B), Some("primary"));
        assert_eq!(session(C), None);
        let page = query_index(
            &index,
            &TraceQuery {
                session: Some("alias-only".into()),
                ..TraceQuery::default()
            },
        );
        assert_eq!(page.matched, 1);
        assert_eq!(page.items[0].trace_id, A);
        assert_eq!(
            grouped_index(
                &index,
                &GroupScope {
                    session: Some("alias-only"),
                    ..GroupScope::default()
                },
                0,
                100
            )
            .total_traces,
            1
        );
        assert!(
            index
                .sessions
                .iter()
                .any(|f| f.value == "alias-only" && f.count == 1)
        );
    }

    fn fixture() -> (tempfile_dir::Dir, PathBuf) {
        let dir = tempfile_dir::Dir::new("trace-index");
        let jsonl = format!(
            "{}\n{}\n{}\n{}\nnot json\n",
            format_args!(
                r#"{{"trace_id":"{A}","span":{{"id":"1","name":"child","parentId":"2","startTimeUs":"150","endTimeUs":"160","status":"error","attributes":{{"phoenix.project":"bulk"}}}}}}"#
            ),
            format_args!(
                r#"{{"trace_id":"{A}","span":{{"id":"2","name":"server.Weave","startTimeUs":"100","endTimeUs":"300","status":"unset","attributes":{{"phoenix.project":"bulk","gen_ai.agent.id":"agent-1","session.id":"sess_1"}}}}}}"#
            ),
            format_args!(
                r#"{{"trace_id":"{B}","span":{{"id":"3","name":"queue.dequeue","startTimeUs":"500","endTimeUs":"510","status":"unset","attributes":{{"phoenix.project":"bulk"}}}}}}"#
            ),
            format_args!(
                r#"{{"trace_id":"{C}","span":{{"id":"4","name":"agent.chat","startTimeUs":"50","endTimeUs":"90","status":"unset","attributes":{{"phoenix.project":"rare"}}}}}}"#
            ),
        );
        let path = dir.path().join("traces.jsonl");
        std::fs::write(&path, jsonl).unwrap();
        (dir, path)
    }

    mod tempfile_dir {
        use std::path::{Path, PathBuf};
        pub struct Dir(PathBuf);
        impl Dir {
            pub fn new(tag: &str) -> Self {
                let p = std::env::current_dir().unwrap().join(format!(
                    ".loom-test-{tag}-{}-{:?}",
                    std::process::id(),
                    std::thread::current().id()
                ));
                std::fs::create_dir_all(&p).unwrap();
                Dir(p)
            }
            pub fn path(&self) -> &Path {
                &self.0
            }
        }
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }

    #[test]
    fn aggregates_spans_per_trace_with_parentless_root() {
        let (_dir, path) = fixture();
        let index = build_index(&path, None).unwrap();
        assert_eq!(index.entries.len(), 3);
        assert_eq!(index.total_spans, 4);
        assert_eq!(index.skipped_lines, 1);
        let page = query_index(
            &index,
            &TraceQuery {
                search: Some("WEAVE".into()),
                ..Default::default()
            },
        );
        assert_eq!(page.matched, 1);
        let a = &page.items[0];
        assert_eq!(
            (a.trace_id.as_str(), a.root_name.as_str()),
            (A, "server.Weave")
        );
        assert_eq!((a.span_count, a.start_us, a.duration_us), (2, 100, 200));
        assert_eq!(
            (a.agent.as_str(), a.session.as_str()),
            ("agent-1", "sess_1")
        );
        assert!(a.has_error);
        assert_eq!(
            index.sessions,
            vec![Facet {
                value: "sess_1".into(),
                count: 1
            }]
        );
    }

    #[test]
    fn groups_hex_ids_case_insensitively_and_matches_references_in_any_case() {
        let (dir, path) = fixture();
        let mut original = std::fs::read_to_string(&path).unwrap();
        original.push_str(&format!(
            r#"{{"trace_id":"{}","span":{{"name":"extra","parentId":"2","startTimeUs":"120","endTimeUs":"180","attributes":{{}}}}}}"#,
            A.to_uppercase()
        ));
        original.push('\n');
        original.push_str(&format!(
            r#"{{"trace_id":"{}","span":{{"name":"extra","parentId":"4","attributes":{{}}}}}}"#,
            C.to_uppercase()
        ));
        original.push('\n');
        // Non-hex IDs remain case-sensitive and must not become ambiguous.
        original.push_str(
            "{\"trace_id\":\"custom-ID\",\"span\":{}}\n{\"trace_id\":\"CUSTOM-id\",\"span\":{}}\n",
        );
        std::fs::write(&path, &original).unwrap();
        let refs = dir.path().join("refs");
        std::fs::create_dir_all(&refs).unwrap();
        std::fs::write(
            refs.join("notes.md"),
            format!(
                "{} {} x{} {}",
                A.to_uppercase(),
                C,
                B.to_uppercase(),
                "f".repeat(33)
            ),
        )
        .unwrap();
        let index = build_index(&path, Some(&refs)).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        assert_eq!(index.entries.len(), 5);
        assert_eq!(index.total_spans, 8);
        assert_eq!(index.referenced_count, 2);
        let query = |id: &str| {
            query_index(
                &index,
                &TraceQuery {
                    trace_id: Some(id.to_string()),
                    limit: Some(1),
                    ..Default::default()
                },
            )
        };
        let a = query(&A.to_uppercase());
        assert_eq!(a.matched, 1);
        assert_eq!(a.items[0].trace_id, A);
        assert_eq!(a.items[0].span_count, 3);
        assert_eq!(a.items[0].session, "sess_1");
        assert!(a.items[0].referenced);
        let c = query(C);
        assert_eq!(c.matched, 1);
        assert_eq!(c.items[0].span_count, 2);
        assert!(c.items[0].referenced);
        assert!(!query(B).items[0].referenced);
        assert_eq!(query("custom-ID").matched, 1);
        assert_eq!(query("custom-ID").items[0].trace_id, "custom-ID");
        assert_eq!(query("CUSTOM-id").matched, 1);
        assert_eq!(query("custom-id").matched, 0);
    }

    #[test]
    fn exact_trace_id_is_found_past_a_page_of_substring_hits() {
        let (_dir, path) = fixture();
        let mut index = build_index(&path, None).unwrap();
        let (p, empty) = (index.strings.id("p"), index.strings.id(""));
        let target = "00000000000000000000000000abc123";
        let entry = |trace_id: String, session: &str| Entry {
            trace_id,
            root_name: String::new(),
            root_start: None,
            start_us: 1,
            end_us: 2,
            span_count: 1,
            project: p,
            agent: empty,
            session: Some(session.into()),
            has_error: false,
            referenced: false,
        };
        // Thirty longer IDs contain the target as a substring and sort ahead of it.
        for i in 0..30 {
            index
                .entries
                .push(entry(format!("{i:02x}{target}"), "near"));
        }
        index.entries.push(entry(target.into(), "exact"));
        let by_search = query_index(
            &index,
            &TraceQuery {
                search: Some(target.into()),
                limit: Some(12),
                ..Default::default()
            },
        );
        assert_eq!(by_search.matched, 31);
        assert!(by_search.items.iter().all(|t| t.trace_id != target));
        let exact = query_index(
            &index,
            &TraceQuery {
                trace_id: Some(format!(" {} ", target.to_uppercase())),
                limit: Some(1),
                ..Default::default()
            },
        );
        assert_eq!(exact.matched, 1);
        assert_eq!(
            (
                exact.items[0].trace_id.as_str(),
                exact.items[0].session.as_str()
            ),
            (target, "exact")
        );
        let missing = query_index(
            &index,
            &TraceQuery {
                trace_id: Some(target[2..].into()),
                ..Default::default()
            },
        );
        assert_eq!(missing.matched, 0);
    }

    #[test]
    fn project_groups_page_from_full_index_not_overview_cap() {
        let (_dir, path) = fixture();
        let mut index = build_index(&path, None).unwrap();
        let bulk = index.strings.id("bulk");
        let empty = index.strings.id("");
        for i in 0..MAX_OVERVIEW_GROUPS + 10 {
            index.entries.push(Entry {
                trace_id: format!("{i:032x}"),
                root_name: String::new(),
                root_start: None,
                start_us: 1,
                end_us: 2,
                span_count: 1,
                project: bulk,
                agent: empty,
                session: Some(format!("s{i}")),
                has_error: false,
                referenced: false,
            });
        }
        assert!(
            !overview_index(&index)
                .groups
                .iter()
                .any(|g| g.project == "rare")
        );
        let rare = grouped_index(&index, &project("rare"), 0, 100);
        assert_eq!(rare.total_traces, 1);
        assert_eq!(rare.total_spans, 1);
        assert_eq!(rare.group_total, 1);
        assert_eq!(rare.groups[0].project, "rare");
        let first = grouped_index(&index, &project("bulk"), 0, 100);
        let second = grouped_index(&index, &project("bulk"), 100, 100);
        assert_eq!(first.group_total, MAX_OVERVIEW_GROUPS + 12);
        assert_eq!(first.groups.len(), 100);
        assert_eq!(second.groups.len(), 100);
        assert!(
            first
                .groups
                .iter()
                .all(|g| g.project == "bulk" && !second.groups.contains(g))
        );
        assert!(
            grouped_index(&index, &project("missing"), 0, 100)
                .groups
                .is_empty()
        );
    }

    #[test]
    fn orders_referenced_then_rare_projects_then_richer_and_pages() {
        let (dir, path) = fixture();
        let refs = dir.path().join("refs");
        std::fs::create_dir_all(&refs).unwrap();
        std::fs::write(refs.join("notes.md"), format!("see trace {B}, not x{A}")).unwrap();
        let index = build_index(&path, Some(&refs)).unwrap();
        assert_eq!(index.referenced_count, 1);
        let order: Vec<_> = index.entries.iter().map(|e| e.trace_id.as_str()).collect();
        assert_eq!(order, vec![B, C, A]);
        let page = query_index(
            &index,
            &TraceQuery {
                offset: Some(1),
                limit: Some(1),
                ..Default::default()
            },
        );
        assert_eq!(
            (
                page.matched,
                page.items.len(),
                page.items[0].trace_id.as_str()
            ),
            (3, 1, C)
        );
        let only = query_index(
            &index,
            &TraceQuery {
                referenced_only: Some(true),
                ..Default::default()
            },
        );
        assert_eq!(only.matched, 1);
        let bulk = query_index(
            &index,
            &TraceQuery {
                project: Some("bulk".into()),
                ..Default::default()
            },
        );
        assert_eq!(bulk.matched, 2);
    }

    #[test]
    fn overview_groups_by_recorded_attributes_linked_first() {
        let (_dir, path) = fixture();
        let index = build_index(&path, None).unwrap();
        let o = overview_index(&index);
        let rows: Vec<_> = o
            .groups
            .iter()
            .map(|g| {
                (
                    g.project.as_str(),
                    g.agent.as_str(),
                    g.session.as_str(),
                    g.count,
                )
            })
            .collect();
        assert_eq!(
            rows,
            vec![
                ("bulk", "agent-1", "sess_1", 1),
                ("bulk", "", "", 1),
                ("rare", "", "", 1)
            ]
        );
        assert_eq!((o.total_traces, o.group_total), (3, 3));
    }

    #[test]
    fn trace_source_accepts_only_loopback() {
        assert_eq!(
            trace_source_addr("127.0.0.1:15306").unwrap(),
            "127.0.0.1:15306"
        );
        assert_eq!(
            trace_source_addr(" http://localhost:15306/ ").unwrap(),
            "127.0.0.1:15306"
        );
        assert_eq!(trace_source_addr("[::1]:5006").unwrap(), "[::1]:5006");
        assert!(trace_source_addr("10.0.0.5:15306").is_err());
        assert!(trace_source_addr("example.com:80").is_err());
        assert!(trace_source_addr("127.0.0.1").is_err());
    }
}
