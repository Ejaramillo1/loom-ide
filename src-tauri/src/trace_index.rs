//! Trace browsing over the backend's unified trace store.
//!
//! Every trace — live spans the backend persisted and imported archives —
//! lives in the backend's `loom.db` and is listed through
//! `TraceStoreService` (`/v1/traces`, `/v1/traces:overview`,
//! `/v1/traces:stats`). The backend computes summaries and ordering; Desktop
//! only maps them onto the Executions and Knowledge views' existing types.
//!
//! One thing stays in Desktop: *reference scanning*. Experiment notes and
//! results under the references directory are read for 32-hex trace IDs,
//! which are sent as `referenced_trace_ids` so those traces sort first and
//! are marked referenced.

use serde::{Deserialize, Deserializer, Serialize};
use std::borrow::Cow;
use std::collections::HashSet;
use std::io::Read;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Instant;

const DEFAULT_PAGE: usize = 50;
const MAX_PAGE: usize = 200;
const MAX_REFERENCE_FILE: u64 = 8 * 1024 * 1024;
const MAX_OVERVIEW_GROUPS: usize = 1000;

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

fn references_dir() -> Option<PathBuf> {
    env_dir("LOOM_TRACE_REFERENCES_DIR").or_else(|| {
        ["USERPROFILE", "HOME"]
            .iter()
            .find_map(|k| env_dir(k))
            .map(|h| h.join("Documents").join("loom-experiments"))
    })
}

fn canonical_trace_id(id: &str) -> Cow<'_, str> {
    if id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
        Cow::Owned(id.to_ascii_lowercase())
    } else {
        Cow::Borrowed(id)
    }
}

/// Exactly-32-character hex runs (trace IDs).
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

/// Every 32-hex token in the reference files (experiment notes and
/// results), canonicalised and sorted. Cached for a minute so paging does
/// not rescan the directory.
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
    let tokens = scan_references(&dir);
    if let Ok(mut c) = CACHE.lock() {
        *c = Some((dir, Instant::now(), tokens.clone()));
    }
    tokens
}

fn scan_references(dir: &std::path::Path) -> Vec<String> {
    let mut out = HashSet::new();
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
    let mut tokens: Vec<String> = out.into_iter().collect();
    tokens.sort();
    tokens
}

// ---------------------------------------------------------------------------
// Backend JSON (grpc-gateway protojson: camelCase, zero values omitted,
// int64 as strings). Snake-case aliases keep a proto-names server working.
// ---------------------------------------------------------------------------

fn de_i64<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum N {
        I(i64),
        F(f64),
        S(String),
    }
    Ok(match Option::<N>::deserialize(d)? {
        None => 0,
        Some(N::I(i)) => i,
        Some(N::F(f)) => f as i64,
        Some(N::S(s)) => s.trim().parse().map_err(serde::de::Error::custom)?,
    })
}

fn de_usize<'de, D: Deserializer<'de>>(d: D) -> Result<usize, D::Error> {
    de_i64(d).map(|v| v.max(0) as usize)
}

#[derive(Deserialize, Default, Debug)]
#[serde(default)]
struct WireSummary {
    #[serde(rename = "traceId", alias = "trace_id")]
    trace_id: String,
    #[serde(rename = "rootName", alias = "root_name")]
    root_name: String,
    #[serde(rename = "startUs", alias = "start_us", deserialize_with = "de_i64")]
    start_us: i64,
    #[serde(rename = "durationUs", alias = "duration_us", deserialize_with = "de_i64")]
    duration_us: i64,
    #[serde(rename = "spanCount", alias = "span_count", deserialize_with = "de_i64")]
    span_count: i64,
    project: String,
    agent: String,
    session: String,
    #[serde(rename = "hasError", alias = "has_error")]
    has_error: bool,
    referenced: bool,
    source: String,
}

#[derive(Deserialize, Default, Debug)]
#[serde(default)]
struct WireFacet {
    value: String,
    #[serde(deserialize_with = "de_usize")]
    count: usize,
}

#[derive(Deserialize, Default, Debug)]
#[serde(default)]
struct WireList {
    #[serde(rename = "totalTraces", alias = "total_traces", deserialize_with = "de_usize")]
    total_traces: usize,
    #[serde(rename = "totalSpans", alias = "total_spans", deserialize_with = "de_usize")]
    total_spans: usize,
    #[serde(deserialize_with = "de_usize")]
    matched: usize,
    #[serde(deserialize_with = "de_usize")]
    offset: usize,
    #[serde(deserialize_with = "de_usize")]
    limit: usize,
    items: Vec<WireSummary>,
    projects: Vec<WireFacet>,
    agents: Vec<WireFacet>,
    sessions: Vec<WireFacet>,
    #[serde(rename = "referencedCount", alias = "referenced_count", deserialize_with = "de_usize")]
    referenced_count: usize,
}

#[derive(Deserialize, Default, Debug)]
#[serde(default)]
struct WireGroup {
    project: String,
    agent: String,
    session: String,
    #[serde(deserialize_with = "de_usize")]
    count: usize,
    #[serde(deserialize_with = "de_usize")]
    referenced: usize,
    #[serde(rename = "latestStartUs", alias = "latest_start_us", deserialize_with = "de_i64")]
    latest_start_us: i64,
}

#[derive(Deserialize, Default, Debug)]
#[serde(default)]
struct WireOverview {
    #[serde(rename = "totalTraces", alias = "total_traces", deserialize_with = "de_usize")]
    total_traces: usize,
    #[serde(rename = "totalSpans", alias = "total_spans", deserialize_with = "de_usize")]
    total_spans: usize,
    #[serde(rename = "referencedCount", alias = "referenced_count", deserialize_with = "de_usize")]
    referenced_count: usize,
    #[serde(rename = "groupTotal", alias = "group_total", deserialize_with = "de_usize")]
    group_total: usize,
    groups: Vec<WireGroup>,
}

// ---------------------------------------------------------------------------
// UI types (unchanged shapes; see src/api.ts)
// ---------------------------------------------------------------------------

#[derive(Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TraceQuery {
    pub search: Option<String>,
    /// Exact ID; 32-hex trace IDs are case-insensitive.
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
    /// live, archive:<sha256> or phoenix:<sha256>.
    #[serde(default)]
    pub source: String,
}

#[derive(Clone, Serialize, Debug, PartialEq, Deserialize)]
pub struct Facet {
    pub value: String,
    pub count: usize,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct TracePage {
    /// Where the traces are read from (for the status line).
    #[serde(default)]
    pub source_path: String,
    #[serde(default)]
    pub references_dir: Option<String>,
    pub referenced_count: usize,
    pub total_traces: usize,
    pub total_spans: usize,
    /// Always 0: the backend stores only valid spans.
    pub skipped_lines: usize,
    pub matched: usize,
    pub offset: usize,
    pub limit: usize,
    pub items: Vec<ImportedTrace>,
    pub projects: Vec<Facet>,
    pub agents: Vec<Facet>,
    pub sessions: Vec<Facet>,
    /// Round-trip time of the listing request.
    pub indexed_ms: u64,
}

/// Traces counted per recorded (project, agent, session) combination.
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

fn store_label() -> String {
    format!("loom.db (Loom backend at {})", crate::loom_addr())
}

fn facets(v: Vec<WireFacet>) -> Vec<Facet> {
    v.into_iter()
        .map(|f| Facet { value: f.value, count: f.count })
        .collect()
}

fn clean(s: Option<String>) -> Option<String> {
    s.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// The ListTraces request body for a UI query.
pub(crate) fn list_request(q: TraceQuery, referenced: &[String]) -> serde_json::Value {
    let limit = q.limit.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);
    let mut body = serde_json::json!({
        "offset": q.offset.unwrap_or(0),
        "limit": limit,
        "includeFacets": true,
        "referencedOnly": q.referenced_only.unwrap_or(false),
        "referencedTraceIds": referenced,
    });
    for (key, v) in [
        ("search", clean(q.search)),
        ("traceId", clean(q.trace_id).map(|id| canonical_trace_id(&id).into_owned())),
        ("project", clean(q.project)),
        ("agent", clean(q.agent)),
        ("session", clean(q.session)),
    ] {
        if let Some(v) = v {
            body[key] = serde_json::Value::String(v);
        }
    }
    body
}

pub(crate) fn overview_request(
    project: Option<String>,
    agent: Option<String>,
    session: Option<String>,
    offset: usize,
    limit: usize,
    referenced: &[String],
) -> serde_json::Value {
    let mut body = serde_json::json!({
        "offset": offset,
        "limit": limit,
        "referencedTraceIds": referenced,
    });
    for (key, v) in [("project", clean(project)), ("agent", clean(agent)), ("session", clean(session))] {
        if let Some(v) = v {
            body[key] = serde_json::Value::String(v);
        }
    }
    body
}

pub(crate) fn page_from(v: serde_json::Value, elapsed_ms: u64) -> Result<TracePage, String> {
    let w: WireList =
        serde_json::from_value(v).map_err(|e| format!("Unexpected trace list response: {e}"))?;
    Ok(TracePage {
        source_path: store_label(),
        references_dir: references_dir().map(|d| d.display().to_string()),
        referenced_count: w.referenced_count,
        total_traces: w.total_traces,
        total_spans: w.total_spans,
        skipped_lines: 0,
        matched: w.matched,
        offset: w.offset,
        limit: w.limit,
        items: w
            .items
            .into_iter()
            .map(|t| ImportedTrace {
                trace_id: t.trace_id,
                root_name: t.root_name,
                start_us: t.start_us,
                duration_us: t.duration_us.max(0),
                span_count: t.span_count.clamp(0, u32::MAX as i64) as u32,
                project: t.project,
                agent: t.agent,
                session: t.session,
                has_error: t.has_error,
                referenced: t.referenced,
                source: t.source,
            })
            .collect(),
        projects: facets(w.projects),
        agents: facets(w.agents),
        sessions: facets(w.sessions),
        indexed_ms: elapsed_ms,
    })
}

pub(crate) fn overview_from(v: serde_json::Value, elapsed_ms: u64) -> Result<TraceOverview, String> {
    let w: WireOverview =
        serde_json::from_value(v).map_err(|e| format!("Unexpected trace overview response: {e}"))?;
    Ok(TraceOverview {
        source_path: store_label(),
        total_traces: w.total_traces,
        total_spans: w.total_spans,
        referenced_count: w.referenced_count,
        indexed_ms: elapsed_ms,
        group_total: w.group_total,
        groups: w
            .groups
            .into_iter()
            .map(|g| TraceGroup {
                project: g.project,
                agent: g.agent,
                session: g.session,
                count: g.count,
                referenced: g.referenced,
                latest_start_us: g.latest_start_us,
            })
            .collect(),
    })
}

fn post(path: &'static str, body: serde_json::Value) -> Result<(serde_json::Value, u64), String> {
    let started = Instant::now();
    let v = crate::loom_request("POST", path, Some(body.to_string()))?;
    Ok((v, started.elapsed().as_millis() as u64))
}

async fn overview(
    project: Option<String>,
    agent: Option<String>,
    session: Option<String>,
    offset: usize,
    limit: usize,
) -> Result<TraceOverview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let body = overview_request(project, agent, session, offset, limit, &reference_tokens());
        let (v, ms) = post("/v1/traces:overview", body)?;
        overview_from(v, ms)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Grouped summary of every stored trace for the Knowledge graph.
#[tauri::command]
pub async fn imported_trace_overview() -> Result<TraceOverview, String> {
    overview(None, None, None, 0, MAX_OVERVIEW_GROUPS).await
}

/// Page the groups of one drill-down scope (project, and optionally an agent
/// and session inside it).
#[tauri::command]
pub async fn imported_trace_project(
    project: Option<String>,
    agent: Option<String>,
    session: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<TraceOverview, String> {
    let limit = limit.unwrap_or(100).clamp(1, MAX_PAGE);
    overview(project, agent, session, offset.unwrap_or(0), limit).await
}

/// Page through the stored traces (live and imported).
#[tauri::command]
pub async fn list_imported_traces(query: Option<TraceQuery>) -> Result<TracePage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let body = list_request(query.unwrap_or_default(), &reference_tokens());
        let (v, ms) = post("/v1/traces:query", body)?;
        page_from(v, ms)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn trace_source_accepts_only_loopback() {
        assert_eq!(trace_source_addr("127.0.0.1:15306").unwrap(), "127.0.0.1:15306");
        assert_eq!(trace_source_addr(" http://localhost:15306/ ").unwrap(), "127.0.0.1:15306");
        assert_eq!(trace_source_addr("[::1]:5006").unwrap(), "[::1]:5006");
        assert!(trace_source_addr("10.0.0.5:15306").is_err());
        assert!(trace_source_addr("example.com:80").is_err());
        assert!(trace_source_addr("127.0.0.1").is_err());
    }

    #[test]
    fn hex_tokens_take_only_bounded_32_hex_runs() {
        let a = "0123456789abcdef0123456789ABCDEF";
        let text = format!("x {a} y{a} {a}0 ({a})");
        assert_eq!(hex_tokens(text.as_bytes()), vec![a, a]);
        assert_eq!(canonical_trace_id(a), a.to_ascii_lowercase());
        assert_eq!(canonical_trace_id("not-hex"), "not-hex");
    }

    #[test]
    fn list_request_sends_filters_references_and_clamps_paging() {
        let q = TraceQuery {
            search: Some("  ".into()),
            trace_id: Some("0123456789ABCDEF0123456789ABCDEF".into()),
            project: Some(" p ".into()),
            referenced_only: Some(true),
            limit: Some(5000),
            ..Default::default()
        };
        let body = list_request(q, &["aa".to_string()]);
        assert_eq!(body["traceId"], "0123456789abcdef0123456789abcdef");
        assert_eq!(body["project"], "p");
        assert!(body.get("search").is_none(), "blank search is not sent");
        assert!(body.get("agent").is_none());
        assert_eq!(body["limit"], MAX_PAGE);
        assert_eq!(body["offset"], 0);
        assert_eq!(body["referencedOnly"], true);
        assert_eq!(body["includeFacets"], true);
        assert_eq!(body["referencedTraceIds"], json!(["aa"]));
    }

    #[test]
    fn overview_request_scopes_only_given_fields() {
        let body = overview_request(Some("p".into()), None, Some("".into()), 10, 100, &[]);
        assert_eq!(body["project"], "p");
        assert!(body.get("agent").is_none() && body.get("session").is_none());
        assert_eq!((body["offset"].as_u64(), body["limit"].as_u64()), (Some(10), Some(100)));
    }

    #[test]
    fn page_maps_protojson_with_string_int64_and_omitted_zeros() {
        let v = json!({
            "totalTraces": 3, "totalSpans": "42", "matched": 1, "limit": 50,
            "referencedCount": 1,
            "items": [{
                "traceId": "t1", "rootName": "weave", "startUs": "1700000000000000",
                "endUs": "1700000000500000", "durationUs": "500000", "spanCount": 7,
                "project": "p", "agent": "a", "session": "s", "referenced": true,
                "source": "archive:abc", "totalTokens": "12", "costUsd": 0.5
            }, { "traceId": "t2" }],
            "projects": [{ "value": "p", "count": 3 }],
            "agents": [{ "value": "a", "count": 1 }]
        });
        let page = page_from(v, 7).unwrap();
        assert_eq!((page.total_traces, page.total_spans, page.matched, page.offset), (3, 42, 1, 0));
        assert_eq!((page.referenced_count, page.indexed_ms, page.skipped_lines), (1, 7, 0));
        let t = &page.items[0];
        assert_eq!((t.start_us, t.duration_us, t.span_count), (1_700_000_000_000_000, 500_000, 7));
        assert!(t.referenced && !t.has_error);
        assert_eq!(t.source, "archive:abc");
        let empty = &page.items[1];
        assert_eq!((empty.trace_id.as_str(), empty.span_count, empty.project.as_str()), ("t2", 0, ""));
        assert_eq!(page.projects, vec![Facet { value: "p".into(), count: 3 }]);
        assert!(page.sessions.is_empty());
        assert!(page.source_path.starts_with("loom.db"));
    }

    #[test]
    fn page_accepts_proto_field_names_too() {
        let v = json!({ "total_traces": 1, "items": [{ "trace_id": "t", "span_count": "2", "has_error": true }] });
        let page = page_from(v, 0).unwrap();
        assert_eq!(page.total_traces, 1);
        assert_eq!((page.items[0].trace_id.as_str(), page.items[0].span_count), ("t", 2));
        assert!(page.items[0].has_error);
    }

    #[test]
    fn overview_maps_groups() {
        let v = json!({
            "totalTraces": 5, "totalSpans": "9", "referencedCount": 2, "groupTotal": 2,
            "groups": [{ "project": "p", "agent": "a", "count": 4, "referenced": 2, "latestStartUs": "99" },
                       { "project": "q", "count": 1 }]
        });
        let o = overview_from(v, 3).unwrap();
        assert_eq!((o.total_traces, o.total_spans, o.referenced_count, o.group_total), (5, 9, 2, 2));
        assert_eq!(o.groups[0], TraceGroup {
            project: "p".into(), agent: "a".into(), session: "".into(),
            count: 4, referenced: 2, latest_start_us: 99,
        });
        assert_eq!(o.groups[1].count, 1);
    }

    #[test]
    fn malformed_int_is_an_error_not_a_zero() {
        assert!(page_from(json!({ "totalTraces": "lots" }), 0).is_err());
    }
}
