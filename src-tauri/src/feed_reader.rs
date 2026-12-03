//! Track B pilot — read-only feed reader (Phase 3, local only).
//!
//! One narrow boundary: the IDE calls `feed.read` only, through this
//! Tauri command, against the Loom gateway's native FeedService
//! (`GET /v1/feed/{project}`). The bearer token never reaches the
//! frontend: it is read here from the `TRACKB_FEED_TOKEN` environment
//! variable (in memory only) and sent only as the Authorization header.
//! In the Loom pilot the gateway auth is disabled, so the operative
//! boundary is the loopback-only refusal below; the token gate is retained
//! so the command fails closed and is ready the moment Loom auth is
//! enabled. No posting, no approval buttons, no execution.
//!
//! Transport reuses the backend's raw-`TcpStream` HTTP pattern (see
//! `loom_http_raw` in lib.rs): no new dependencies. The gateway URL
//! comes from `TRACKB_FEED_ADAPTER_URL` (default `http://127.0.0.1:5006`,
//! Loom's HTTP port); any non-loopback host is refused.

use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

const DEFAULT_GATEWAY_URL: &str = "http://127.0.0.1:5006";

/// (host, port, token) for the Loom gateway, or a plain error.
/// The token is returned here for the single HTTP call below and is
/// never logged, never stored, and never sent to the frontend.
fn feed_config() -> Result<(String, u16, String), String> {
    let url = std::env::var("TRACKB_FEED_ADAPTER_URL")
        .unwrap_or_else(|_| DEFAULT_GATEWAY_URL.to_string());
    let token = std::env::var("TRACKB_FEED_TOKEN").map_err(|_| {
        "Feed reader is not configured: set TRACKB_FEED_TOKEN (dev pilot only) and restart the IDE."
            .to_string()
    })?;
    if token.trim().is_empty() {
        return Err("Feed reader is not configured: TRACKB_FEED_TOKEN is empty.".to_string());
    }
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| "TRACKB_FEED_ADAPTER_URL must be an http:// loopback URL.".to_string())?;
    let (hostport, _) = rest.split_once('/').unwrap_or((rest, ""));
    let (host, port) = match hostport.split_once(':') {
        Some((h, p)) => (
            h.to_string(),
            p.parse::<u16>()
                .map_err(|_| "TRACKB_FEED_ADAPTER_URL has an invalid port.".to_string())?,
        ),
        None => (hostport.to_string(), 80),
    };
    if host != "127.0.0.1" && host != "localhost" {
        return Err("Feed reader refuses non-loopback gateways.".to_string());
    }
    Ok((host, port, token))
}

/// GET one page from Loom's FeedService and parse the JSON body.
/// Reads until the connection closes; a non-2xx status is a plain error,
/// with the gateway's `message` field surfaced when present.
fn get_json(host: &str, port: u16, token: &str, path_and_query: &str) -> Result<Value, String> {
    let addr = format!("{host}:{port}");
    let mut stream = TcpStream::connect(&addr)
        .map_err(|e| format!("Loom gateway is unreachable at {addr}. Start Loom first. {e}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| e.to_string())?;
    let request = format!(
        "GET {path_and_query} HTTP/1.1\r\nHost: {addr}\r\nAccept: application/json\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&raw);
    let (head, json_body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| "Loom gateway returned a malformed HTTP response.".to_string())?;
    let status: u16 = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if status == 401 || status == 403 {
        return Err("Feed access denied for this project.".to_string());
    }
    if !(200..300).contains(&status) {
        let msg = serde_json::from_str::<Value>(json_body)
            .ok()
            .and_then(|v| {
                v.get("message")
                    .and_then(|m| m.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| format!("Loom gateway returned HTTP {status}."));
        return Err(msg);
    }
    serde_json::from_str(json_body).map_err(|_| "Loom gateway returned invalid JSON.".to_string())
}

/// Translate one Loom protojson event (camelCase) into the snake_case
/// shape the feed-view contract expects. Unknown fields are not copied.
fn snake_event(e: &Value) -> Value {
    let mut out = serde_json::Map::new();
    for (src, dst) in [
        ("eventId", "event_id"),
        ("projectSeq", "project_seq"),
        ("authorPrincipalId", "author_principal_id"),
        ("eventType", "event_type"),
        ("occurredAt", "occurred_at"),
        ("recordedAt", "recorded_at"),
        ("mode", "mode"),
        ("payload", "payload"),
        ("contentHash", "content_hash"),
        ("principalKind", "principal_kind"),
        ("delegationId", "delegation_id"),
    ] {
        if let Some(v) = e.get(src) {
            out.insert(dst.to_string(), v.clone());
        }
    }
    Value::Object(out)
}

/// Read one page of committed feed events for a project, from Loom.
/// `cursor` is an opaque server cursor, passed through unchanged;
/// `None` starts from the beginning. Returns the snake_case page
/// (project_id, events, next_cursor, has_more, snapshot_high_watermark)
/// the frontend owns; the command never invents, reorders, or filters
/// events, and the frontend deduplicates by event_id.
#[tauri::command]
pub async fn feed_read_page(
    project: String,
    cursor: Option<String>,
    limit: u32,
) -> Result<Value, String> {
    let (host, port, token) = feed_config()?;
    if project.trim().is_empty() || project.len() > 256 {
        return Err("Feed project must be 1-256 characters.".to_string());
    }
    if project.contains('/') || project.contains('?') || project.contains('#') {
        return Err("Feed project contains invalid characters.".to_string());
    }
    let limit = limit.clamp(1, 100);
    let mut q = format!("/v1/feed/{project}?limit={limit}");
    if let Some(c) = cursor.filter(|c| !c.is_empty()) {
        q.push_str("&cursor=");
        q.push_str(&c);
    }
    let response = tauri::async_runtime::spawn_blocking(move || get_json(&host, port, &token, &q))
        .await
        .map_err(|e| e.to_string())??;

    // Loom returns ReadFeedResponse directly (protojson camelCase).
    // Re-emit the snake_case page the feed-view contract expects.
    let events = response
        .get("events")
        .and_then(|e| e.as_array())
        .map(|arr| arr.iter().map(snake_event).collect::<Vec<_>>())
        .unwrap_or_default();
    Ok(json!({
        "project_id": project,
        "events": events,
        "next_cursor": response.get("nextCursor").and_then(|v| v.as_str()),
        "has_more": response.get("hasMore").and_then(|v| v.as_bool()).unwrap_or(false),
        "snapshot_high_watermark": response.get("snapshotHighWatermark").and_then(|v| v.as_str()),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn refuses_non_loopback_adapter() {
        unsafe {
            std::env::set_var("TRACKB_FEED_ADAPTER_URL", "http://example.com:8765");
        }
        unsafe {
            std::env::set_var("TRACKB_FEED_TOKEN", "synthetic-test-token");
        }
        let err = feed_config().unwrap_err();
        assert!(err.contains("non-loopback"), "{err}");
        unsafe {
            std::env::remove_var("TRACKB_FEED_ADAPTER_URL");
        }
    }

    #[test]
    fn fails_closed_without_a_token() {
        unsafe {
            std::env::set_var("TRACKB_FEED_ADAPTER_URL", "http://127.0.0.1:5006");
        }
        unsafe {
            std::env::remove_var("TRACKB_FEED_TOKEN");
        }
        let err = feed_config().unwrap_err();
        assert!(err.contains("not configured"), "{err}");
    }

    #[test]
    fn reads_one_page_from_a_stub_gateway() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            assert!(
                req.starts_with("GET /v1/feed/my-ai-journey?limit=50 "),
                "{req}"
            );
            assert!(req.contains("Authorization: Bearer stub-token"), "{req}");
            // Loom protojson omits empty/default fields (hasMore=false,
            // nextCursor absent); field names are camelCase.
            let body = r#"{"projectId":"my-ai-journey","events":[{"eventId":"evt_stub1","projectSeq":"1","eventType":"post","authorPrincipalId":"hilo","payload":{"statement":"hi"}}],"snapshotHighWatermark":"1"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });
        let out = get_json(
            "127.0.0.1",
            port,
            "stub-token",
            "/v1/feed/my-ai-journey?limit=50",
        )
        .unwrap();
        handle.join().unwrap();

        let events = out["events"]
            .as_array()
            .map(|a| a.iter().map(snake_event).collect::<Vec<_>>())
            .unwrap_or_default();
        let page = json!({
            "project_id": "my-ai-journey",
            "events": events,
            "next_cursor": out.get("nextCursor").and_then(|v| v.as_str()),
            "has_more": out.get("hasMore").and_then(|v| v.as_bool()).unwrap_or(false),
            "snapshot_high_watermark": out.get("snapshotHighWatermark").and_then(|v| v.as_str()),
        });
        assert_eq!(page["events"][0]["event_id"], "evt_stub1");
        assert_eq!(page["events"][0]["project_seq"], "1");
        assert_eq!(page["events"][0]["author_principal_id"], "hilo");
        assert_eq!(page["snapshot_high_watermark"], "1");
    }
}
