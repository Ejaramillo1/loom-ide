//! Native Loom Feed reader — read-only.
//!
//! The IDE reads `GET /v1/feed/{project}` from the configured Loom
//! (`LOOM_ADDR`) and nothing else: no append, grant or evidence calls, no
//! posting, approvals or execution.
//!
//! The feed requires a Supabase-verified JWT. The credential stays in this
//! module: it is never returned to the frontend, logged, or persisted, and is
//! only sent to a loopback Loom. Sources, in order:
//! 1. `LOOM_FEED_ACCESS_TOKEN` — explicit process-local dev configuration.
//! 2. The `loom login` session file fallback
//!    (`$LOOM_DATA_DIR|~/.loom/auth/session.json`), access token only, and only
//!    while unexpired. The IDE never refreshes it: that would send the refresh
//!    token off the machine. The OS-keyring copy is not read (no keyring
//!    dependency).
//!
//! Errors carry a stable `FEED_<KIND>:` prefix so the view can show distinct,
//! actionable states.

use serde_json::Value;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(crate) const FEED_TOKEN_ENV: &str = "LOOM_FEED_ACCESS_TOKEN";
const EXPIRY_LEEWAY_SECS: i64 = 30;

#[derive(Debug, PartialEq)]
enum CredentialGap {
    Missing,
    Expired,
}

/// Resolve `LOOM_ADDR` to a loopback `ip:port`, or refuse.
fn loopback_addr(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    let parsed = raw.parse::<SocketAddr>().ok().or_else(|| {
        let (host, port) = raw.rsplit_once(':')?;
        if host.eq_ignore_ascii_case("localhost") {
            Some(SocketAddr::from(([127, 0, 0, 1], port.parse().ok()?)))
        } else {
            None
        }
    });
    match parsed {
        Some(addr) if addr.ip().is_loopback() => Ok(addr.to_string()),
        _ => Err(format!(
            "FEED_NOT_LOOPBACK: The Feed only sends credentials to a loopback Loom \
             (127.0.0.1, ::1 or localhost). LOOM_ADDR is {raw}."
        )),
    }
}

fn home_dir() -> Option<PathBuf> {
    ["HOME", "USERPROFILE"]
        .iter()
        .filter_map(|k| std::env::var(k).ok())
        .find(|v| !v.trim().is_empty())
        .map(PathBuf::from)
}

/// Where `loom login` falls back to storing its session (mirrors the CLI's
/// `GetLoomDataDir()/auth/session.json`).
fn session_file() -> Option<PathBuf> {
    let base = match std::env::var("LOOM_DATA_DIR")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        Some(dir) => match dir.strip_prefix('~') {
            Some(rest) => home_dir()?.join(rest.trim_start_matches(['/', '\\'])),
            None => PathBuf::from(dir),
        },
        None => home_dir()?.join(".loom"),
    };
    Some(base.join("auth").join("session.json"))
}

/// Pick the credential: a non-empty env token wins; otherwise an unexpired
/// access token from the login session JSON.
fn credential_from(
    env_token: Option<String>,
    session_json: Option<String>,
    now_unix: i64,
) -> Result<String, CredentialGap> {
    if let Some(token) = env_token.map(|t| t.trim().to_string()) {
        if !token.is_empty() {
            return Ok(token);
        }
    }
    let session: Value = session_json
        .and_then(|s| serde_json::from_str(&s).ok())
        .ok_or(CredentialGap::Missing)?;
    let token = session
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .ok_or(CredentialGap::Missing)?;
    let expires_at = session
        .get("expires_at")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if expires_at > 0 && now_unix + EXPIRY_LEEWAY_SECS >= expires_at {
        return Err(CredentialGap::Expired);
    }
    Ok(token.to_string())
}

fn feed_path(project: &str, cursor: Option<&str>, limit: u32) -> String {
    let mut path = format!(
        "/v1/feed/{}?limit={}",
        crate::percent_encode(project),
        limit.clamp(1, 100)
    );
    if let Some(cursor) = cursor.filter(|c| !c.is_empty()) {
        path.push_str("&cursor=");
        path.push_str(&crate::percent_encode(cursor));
    }
    path
}

fn offline(addr: &str, err: String) -> String {
    // The transport error usually already says "Loom is unavailable at
    // {addr}"; don't repeat the address. A timeout carries no such prefix.
    if err.contains("Loom is unavailable") {
        format!("FEED_OFFLINE: {err}")
    } else {
        format!("FEED_OFFLINE: Loom is unavailable at {addr}. {err}")
    }
}

fn unsupported(addr: &str) -> String {
    format!(
        "FEED_UNSUPPORTED: The Loom at {addr} has no native Feed API. \
         Point LOOM_ADDR at a Loom build that serves /v1/feed and restart the IDE."
    )
}

fn server_message(json: Option<&Value>) -> String {
    json.and_then(|v| v.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .take(200)
        .collect()
}

/// Map one native ReadFeed HTTP response to a page or a `FEED_*` error.
fn classify(status: u16, body: &[u8], addr: &str, project: &str) -> Result<Value, String> {
    let json: Option<Value> = serde_json::from_slice(body).ok();
    let message = server_message(json.as_ref());
    match status {
        200..=299 => {}
        401 => {
            return Err(format!(
                "FEED_AUTH_INVALID: Loom is not authorized for this Feed request \
                 (HTTP 401) — the native credential was rejected (expired, wrong \
                 issuer or audience, or this Loom has no JWT authenticator). Sign in with \
                 `loom login` or set {FEED_TOKEN_ENV}, then restart the IDE."
            ));
        }
        403 => {
            return Err(
                "FEED_DENIED: You do not have read access to this project's Feed. \
                 A project manager must grant read access; unknown or quarantined \
                 projects report the same."
                    .to_string(),
            );
        }
        400 if message.to_ascii_lowercase().contains("cursor") => {
            return Err(
                "FEED_CURSOR: The saved Feed cursor is no longer valid. Rebuilding from the start."
                    .to_string(),
            );
        }
        400 => return Err(format!("FEED_INVALID: {message}")),
        404 | 405 | 501 => return Err(unsupported(addr)),
        _ => {
            return Err(format!(
                "FEED_ERROR: Loom returned HTTP {status}{}",
                if message.is_empty() {
                    String::new()
                } else {
                    format!(": {message}")
                }
            ));
        }
    }
    let mut page = json
        .filter(Value::is_object)
        .ok_or_else(|| "FEED_ERROR: Loom returned an invalid Feed response.".to_string())?;
    if page.get("ok") == Some(&Value::Bool(false)) {
        let msg = page
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("unknown error");
        return Err(format!("FEED_ERROR: {msg}"));
    }
    // protojson omits empty and default fields; give the view a full page.
    let obj = page.as_object_mut().expect("checked object");
    obj.entry("projectId")
        .or_insert_with(|| Value::String(project.to_string()));
    if !obj.get("events").is_some_and(Value::is_array) {
        obj.insert("events".into(), Value::Array(Vec::new()));
    }
    obj.entry("hasMore").or_insert(Value::Bool(false));
    obj.entry("nextCursor").or_insert(Value::Null);
    Ok(page)
}

fn read_page_at(
    addr: &str,
    credential: Result<String, CredentialGap>,
    project: &str,
    cursor: Option<&str>,
    limit: u32,
) -> Result<Value, String> {
    let token = match credential {
        Ok(token) => token,
        Err(gap) => {
            // Without a credential, check the public spec only, so an
            // unsupported server is distinct from missing auth and the feed
            // route itself is never called unauthenticated.
            let (status, _) = crate::loom_http_raw_at(
                addr,
                "GET",
                "/openapi/feed.json",
                None,
                Duration::from_secs(4),
                &[],
            )
            .map_err(|e| offline(addr, e))?;
            if !(200..300).contains(&status) {
                return Err(unsupported(addr));
            }
            return Err(match gap {
                CredentialGap::Missing => format!(
                    "FEED_AUTH_MISSING: The Feed needs a native Loom sign-in. Run `loom login` \
                     (file session) or set {FEED_TOKEN_ENV} for this IDE process, then restart."
                ),
                CredentialGap::Expired => {
                    "FEED_AUTH_MISSING: Your `loom login` session has expired. \
                     Sign in again with `loom login`, then restart the IDE."
                        .to_string()
                }
            });
        }
    };
    let auth = format!("Bearer {token}");
    let (status, body) = crate::loom_http_raw_at(
        addr,
        "GET",
        &feed_path(project, cursor, limit),
        None,
        Duration::from_secs(10),
        &[("Authorization", auth.as_str())],
    )
    .map_err(|e| offline(addr, e))?;
    classify(status, &body, addr, project)
}

/// Read one page of committed feed events (ascending `projectSeq`).
/// `cursor` is the opaque `nextCursor` from the previous page; `None` starts
/// from the beginning. Returns the native ReadFeed response unchanged except
/// for defaults protojson omits. The view owns dedupe and cursor state.
#[tauri::command]
pub async fn feed_read_page(
    project: String,
    cursor: Option<String>,
    limit: u32,
) -> Result<Value, String> {
    let project = project.trim().to_string();
    if project.is_empty() || project.len() > 256 {
        return Err("FEED_INVALID: Feed project must be 1-256 characters.".to_string());
    }
    let addr = loopback_addr(&crate::loom_addr())?;
    tauri::async_runtime::spawn_blocking(move || {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let credential = credential_from(
            std::env::var(FEED_TOKEN_ENV).ok(),
            session_file().and_then(|p| std::fs::read_to_string(p).ok()),
            now,
        );
        read_page_at(&addr, credential, &project, cursor.as_deref(), limit)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread::JoinHandle;

    /// One-shot loopback stub: answers with `status`/`body` and returns the
    /// raw request it received.
    fn stub(status: &str, body: &'static str) -> (String, JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let status = status.to_string();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 4096];
            while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = stream.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
            }
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(resp.as_bytes()).unwrap();
            String::from_utf8_lossy(&req).into_owned()
        });
        (addr, handle)
    }

    #[test]
    fn only_loopback_addresses_are_accepted() {
        assert_eq!(loopback_addr("127.0.0.1:5006").unwrap(), "127.0.0.1:5006");
        assert_eq!(loopback_addr("localhost:15106").unwrap(), "127.0.0.1:15106");
        assert_eq!(loopback_addr("[::1]:5006").unwrap(), "[::1]:5006");
        for bad in [
            "10.0.0.5:5006",
            "0.0.0.0:5006",
            "example.com:5006",
            "nonsense",
        ] {
            let err = loopback_addr(bad).unwrap_err();
            assert!(err.starts_with("FEED_NOT_LOOPBACK:"), "{bad}: {err}");
        }
    }

    #[test]
    fn credential_prefers_env_then_unexpired_login_session() {
        let session = |exp: i64| {
            Some(format!(
                r#"{{"access_token":"sess-tok","expires_at":{exp}}}"#
            ))
        };
        assert_eq!(
            credential_from(Some("env-tok".into()), session(10), 1000).unwrap(),
            "env-tok"
        );
        assert_eq!(
            credential_from(Some("  ".into()), session(5000), 1000).unwrap(),
            "sess-tok"
        );
        assert_eq!(credential_from(None, session(0), 1000).unwrap(), "sess-tok");
        assert_eq!(
            credential_from(None, session(1010), 1000),
            Err(CredentialGap::Expired)
        );
        assert_eq!(
            credential_from(None, None, 1000),
            Err(CredentialGap::Missing)
        );
        assert_eq!(
            credential_from(None, Some(r#"{"access_token":""}"#.into()), 1000),
            Err(CredentialGap::Missing)
        );
    }

    #[test]
    fn feed_path_encodes_project_and_cursor() {
        assert_eq!(
            feed_path("my proj", None, 500),
            "/v1/feed/my%20proj?limit=100"
        );
        assert_eq!(feed_path("p", Some(""), 0), "/v1/feed/p?limit=1");
        assert_eq!(
            feed_path("p", Some("a+b/c="), 50),
            "/v1/feed/p?limit=50&cursor=a%2Bb%2Fc%3D"
        );
    }

    #[test]
    fn reads_a_native_page_with_bearer_auth() {
        let (addr, handle) = stub(
            "200 OK",
            r#"{"ok":true,"projectId":"demo","events":[{"eventId":"evt_1","projectSeq":"1","eventType":"note"}],"nextCursor":"c2","snapshotHighWatermark":"1"}"#,
        );
        let page =
            read_page_at(&addr, Ok("synthetic-token".into()), "demo", Some("c1"), 50).unwrap();
        let req = handle.join().unwrap();
        assert!(
            req.starts_with("GET /v1/feed/demo?limit=50&cursor=c1 HTTP/1.1\r\n"),
            "{req}"
        );
        assert!(
            req.contains("\r\nAuthorization: Bearer synthetic-token\r\n"),
            "{req}"
        );
        assert_eq!(page["events"][0]["eventId"], "evt_1");
        assert_eq!(page["nextCursor"], "c2");
        assert_eq!(page["hasMore"], false);
    }

    #[test]
    fn empty_history_page_gets_defaults() {
        let (addr, handle) = stub(
            "200 OK",
            r#"{"ok":true,"projectId":"demo","nextCursor":"c0"}"#,
        );
        let page = read_page_at(&addr, Ok("t".into()), "demo", None, 50).unwrap();
        handle.join().unwrap();
        assert_eq!(page["events"], Value::Array(vec![]));
        assert_eq!(page["hasMore"], false);
    }

    #[test]
    fn maps_native_error_statuses_to_distinct_states() {
        let cases: [(&str, &'static str, &str); 6] = [
            (
                "401 Unauthorized",
                r#"{"code":16,"message":"verified authentication required"}"#,
                "FEED_AUTH_INVALID:",
            ),
            (
                "403 Forbidden",
                r#"{"code":7,"message":"feed access denied"}"#,
                "FEED_DENIED:",
            ),
            (
                "400 Bad Request",
                r#"{"code":3,"message":"invalid feed cursor"}"#,
                "FEED_CURSOR:",
            ),
            (
                "400 Bad Request",
                r#"{"code":3,"message":"project is required"}"#,
                "FEED_INVALID:",
            ),
            (
                "404 Not Found",
                r#"{"code":5,"message":"Not Found"}"#,
                "FEED_UNSUPPORTED:",
            ),
            (
                "500 Internal Server Error",
                r#"{"code":13,"message":"feed storage operation failed"}"#,
                "FEED_ERROR:",
            ),
        ];
        for (status, body, want) in cases {
            let (addr, handle) = stub(status, body);
            let err = read_page_at(&addr, Ok("t".into()), "demo", None, 50).unwrap_err();
            handle.join().unwrap();
            assert!(err.starts_with(want), "{status}: {err}");
            assert!(!err.contains("Bearer"), "{err}");
        }
    }

    #[test]
    fn auth_and_offline_errors_use_distinct_words() {
        // A 401 must read as "not authorized", never as "unavailable".
        let (addr, handle) = stub(
            "401 Unauthorized",
            r#"{"code":16,"message":"verified authentication required"}"#,
        );
        let err = read_page_at(&addr, Ok("t".into()), "demo", None, 50).unwrap_err();
        handle.join().unwrap();
        assert!(err.starts_with("FEED_AUTH_INVALID:"), "{err}");
        assert!(err.contains("not authorized"), "{err}");
        assert!(err.contains("HTTP 401"), "{err}");
        assert!(!err.contains("unavailable"), "{err}");

        // A refused connection must read as "unavailable", never as auth.
        // Port 1 on loopback refuses immediately with nothing listening.
        let err = read_page_at("127.0.0.1:1", Ok("t".into()), "demo", None, 50).unwrap_err();
        assert!(err.starts_with("FEED_OFFLINE:"), "{err}");
        assert!(err.contains("unavailable"), "{err}");
        assert!(!err.contains("not authorized"), "{err}");
        assert!(!err.contains("AUTH"), "{err}");
    }

    #[test]
    fn without_credential_probes_spec_only_and_never_sends_auth() {
        let (addr, handle) = stub("200 OK", "{}");
        let err = read_page_at(&addr, Err(CredentialGap::Missing), "demo", None, 50).unwrap_err();
        let req = handle.join().unwrap();
        assert!(err.starts_with("FEED_AUTH_MISSING:"), "{err}");
        assert!(req.starts_with("GET /openapi/feed.json "), "{req}");
        assert!(!req.to_ascii_lowercase().contains("authorization"), "{req}");

        let (addr, handle) = stub("404 Not Found", r#"{"code":5,"message":"Not Found"}"#);
        let err = read_page_at(&addr, Err(CredentialGap::Expired), "demo", None, 50).unwrap_err();
        handle.join().unwrap();
        assert!(err.starts_with("FEED_UNSUPPORTED:"), "{err}");
    }
}
