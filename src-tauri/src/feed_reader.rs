//! Track B pilot — read-only feed reader (Phase 3, local only).
//!
//! One narrow boundary: the IDE calls `feed.read` only, through this
//! Tauri command. The bearer token never reaches the frontend: it is
//! read here from the `TRACKB_FEED_TOKEN` environment variable (explicit
//! dev-pilot configuration, in memory only) and sent only to a loopback
//! adapter. No posting, no approval buttons, no execution, no raw SQL,
//! no arbitrary gateway controls. If the token or the loopback adapter
//! is not configured, the command fails closed with a plain message.
//!
//! Transport reuses the backend's raw-`TcpStream` HTTP pattern (see
//! `loom_http_raw` in lib.rs): no new dependencies. The adapter URL
//! comes from `TRACKB_FEED_ADAPTER_URL` (default
//! `http://127.0.0.1:8765`); any non-loopback host is refused.

use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

const DEFAULT_ADAPTER_URL: &str = "http://127.0.0.1:8765";

/// (host, port, token) for the pilot adapter, or a plain error.
/// The token is returned here for the single HTTP call below and is
/// never logged, never stored, and never sent to the frontend.
fn feed_config() -> Result<(String, u16, String), String> {
    let url = std::env::var("TRACKB_FEED_ADAPTER_URL")
        .unwrap_or_else(|_| DEFAULT_ADAPTER_URL.to_string());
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
        return Err("Feed reader refuses non-loopback adapters.".to_string());
    }
    Ok((host, port, token))
}

/// POST one JSON-RPC request to the adapter and parse the JSON body.
/// Reads until the connection closes (the adapter sends Content-Length
/// and `Connection: close`); a non-2xx status is a plain error.
fn post_json(host: &str, port: u16, token: &str, body: &str) -> Result<Value, String> {
    let addr = format!("{host}:{port}");
    let mut stream = TcpStream::connect(&addr).map_err(|e| {
        format!("Feed adapter is unreachable at {addr}. Start the disposable adapter first. {e}")
    })?;
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| e.to_string())?;
    let request = format!(
        "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&raw);
    let (head, json_body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| "Feed adapter returned a malformed HTTP response.".to_string())?;
    let status: u16 = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if status == 401 {
        return Err(
            "Feed access denied: the pilot token is not accepted for this project.".to_string(),
        );
    }
    if !(200..300).contains(&status) {
        return Err(format!("Feed adapter returned HTTP {status}."));
    }
    serde_json::from_str(json_body).map_err(|_| "Feed adapter returned invalid JSON.".to_string())
}

/// Read one page of committed feed events for a project.
/// `cursor` is an opaque server cursor, passed through unchanged;
/// `None` starts from the beginning. Returns the adapter's
/// structuredContent: events, next_cursor, has_more, project_id.
/// The caller (frontend) owns deduplication by event_id and cursor
/// state; this command never invents, reorders, or filters events.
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
    let limit = limit.clamp(1, 100);
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "feed.read", "arguments": {
            "project": project, "cursor": cursor, "limit": limit}},
    })
    .to_string();
    let response =
        tauri::async_runtime::spawn_blocking(move || post_json(&host, port, &token, &body))
            .await
            .map_err(|e| e.to_string())??;
    let result = response.get("result").ok_or_else(|| {
        response
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .map(|m| format!("Feed read failed: {m}"))
            .unwrap_or_else(|| "Feed read failed with an unknown error.".to_string())
    })?;
    let content = result
        .get("structuredContent")
        .ok_or_else(|| "Feed adapter returned an unexpected result shape.".to_string())?;
    if content.get("ok") == Some(&Value::Bool(false)) {
        let code = content
            .get("error")
            .and_then(|e| e.get("code"))
            .and_then(|c| c.as_str())
            .unwrap_or("unknown");
        return Err(match code {
            "CURSOR_INVALID" | "UNKNOWN_CURSOR" => {
                "Feed cursor expired. Rebuilding retained history.".to_string()
            }
            "PROJECT_FORBIDDEN_OR_UNKNOWN" => "Feed access denied for this project.".to_string(),
            _ => format!("Feed read failed: {code}."),
        });
    }
    Ok(content.clone())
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
            std::env::set_var("TRACKB_FEED_ADAPTER_URL", "http://127.0.0.1:8765");
        }
        unsafe {
            std::env::remove_var("TRACKB_FEED_TOKEN");
        }
        let err = feed_config().unwrap_err();
        assert!(err.contains("not configured"), "{err}");
    }

    #[test]
    fn reads_one_page_from_a_stub_adapter() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            assert!(req.starts_with("POST /mcp "), "{req}");
            assert!(req.contains("Authorization: Bearer stub-token"), "{req}");
            assert!(req.contains("feed.read"), "{req}");
            let body = r#"{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"ok":true,"project_id":"my-ai-journey","events":[{"event_id":"evt_stub1","project_seq":"1"}],"next_cursor":null,"has_more":false}}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });
        let out = post_json(
            "127.0.0.1",
            port,
            "stub-token",
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"feed.read","arguments":{"project":"my-ai-journey","cursor":null,"limit":50}}}"#,
        )
        .unwrap();
        handle.join().unwrap();
        assert_eq!(
            out["result"]["structuredContent"]["events"][0]["event_id"],
            "evt_stub1"
        );
    }
}
