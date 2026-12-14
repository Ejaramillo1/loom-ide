//! Read-only access to the loopback Loom trajectory gateway. Tokens stay in Rust.
use serde_json::Value;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

const MAX_RESPONSE: u64 = 64 * 1024 * 1024;
fn project_ok(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 256
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
fn trace_ok(v: &str) -> bool {
    v.strip_prefix("trj_").is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
fn encode(v: &str) -> String {
    v.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}
fn config() -> Result<(u16, String), String> {
    let url = std::env::var("LOOM_TRAJECTORY_GATEWAY_URL").map_err(|_| {
        "Set LOOM_TRAJECTORY_GATEWAY_URL to the Loom loopback HTTP gateway.".to_string()
    })?;
    let port = url
        .strip_prefix("http://127.0.0.1:")
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|p| *p > 0)
        .ok_or("Trajectory gateway must be http://127.0.0.1:PORT.")?;
    let token = std::env::var("LOOM_TRAJECTORY_TOKEN")
        .map_err(|_| "Set LOOM_TRAJECTORY_TOKEN and restart the IDE.".to_string())?;
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("Invalid trajectory token.".into());
    }
    Ok((port, token))
}
fn get(path: &str) -> Result<Value, String> {
    let (port, token) = config()?;
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5)).map_err(|_| {
        "TRAJECTORY_OFFLINE: Trajectory gateway is unavailable (not reachable). \
         Is Loom running?"
            .to_string()
    })?;
    stream
        .set_read_timeout(Some(Duration::from_secs(15)))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| e.to_string())?;
    // HTTP/1.0 asks the Go gateway for close-delimited framing, no chunked encoding.
    write!(stream,"GET {path} HTTP/1.0\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n").map_err(|_|"Trajectory request failed.")?;
    let mut raw = Vec::new();
    stream
        .take(MAX_RESPONSE + 1)
        .read_to_end(&mut raw)
        .map_err(|_| "Trajectory response incomplete.")?;
    if raw.len() as u64 > MAX_RESPONSE {
        return Err("Trajectory response too large.".into());
    }
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("Invalid HTTP response.")?;
    let head = std::str::from_utf8(&raw[..split]).map_err(|_| "Invalid HTTP header.")?;
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or("Invalid HTTP status.")?;
    if status != 200 {
        // Auth and reachability stay distinct all the way to the view: a
        // 401 is "not authorized", a 403 is "denied", anything else is a
        // plain gateway error (the view renders it "unavailable").
        return Err(match status {
            401 => "TRAJECTORY_AUTH: Loom is not authorized for this trajectory request \
                 (HTTP 401) — the trajectory token was rejected or expired. \
                 Check LOOM_TRAJECTORY_TOKEN and restart the IDE."
                .to_string(),
            403 => "TRAJECTORY_DENIED: Loom denied access to these trajectories (HTTP 403) — \
                 this token has no read access. Check LOOM_TRAJECTORY_TOKEN and restart the IDE."
                .to_string(),
            404 => "TRAJECTORY_UNSUPPORTED: This Loom server does not serve durable \
                 trajectories (HTTP 404)."
                .to_string(),
            _ => format!("TRAJECTORY_ERROR: Loom returned HTTP {status}."),
        });
    }
    let body = &raw[split + 4..];
    for line in head.lines().skip(1) {
        if let Some((key, value)) = line.split_once(':') {
            if key.eq_ignore_ascii_case("transfer-encoding") {
                return Err("Unsupported trajectory response framing.".into());
            }
            if key.eq_ignore_ascii_case("content-length")
                && value.trim().parse::<usize>().ok() != Some(body.len())
            {
                return Err("Truncated trajectory response.".into());
            }
        }
    }
    serde_json::from_slice(body).map_err(|_| "Invalid trajectory JSON.".into())
}
#[tauri::command]
pub async fn trajectory_read(
    project: String,
    trace: Option<String>,
    root: Option<String>,
    cursor: Option<String>,
    limit: u32,
) -> Result<Value, String> {
    if !project_ok(&project)
        || trace.as_deref().is_some_and(|v| !trace_ok(v))
        || root.as_deref().is_some_and(|v| !trace_ok(v))
        || cursor.as_deref().is_some_and(|v| v.len() > 4096)
    {
        return Err("Invalid trajectory scope.".into());
    }
    let mut path = format!("/v1/projects/{}/trajectories", encode(&project));
    if let Some(id) = trace {
        path.push_str(&format!("/{id}/events"));
    }
    path.push_str(&format!("?limit={}", limit.clamp(1, 100)));
    if let Some(v) = cursor {
        path.push_str(&format!("&cursor={}", encode(&v)));
    }
    if let Some(v) = root {
        path.push_str(&format!("&rootTraceId={}", encode(&v)));
    }
    tauri::async_runtime::spawn_blocking(move || get(&path))
        .await
        .map_err(|_| "Trajectory reader task failed.".to_string())?
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread::JoinHandle;

    /// One-shot loopback stub: answers with `status`/`body` and returns the
    /// raw request it received. Returns the stub's port, not the address.
    fn stub(status: &str, body: &'static str) -> (u16, JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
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
        (port, handle)
    }

    fn point_at(port: u16) {
        unsafe {
            std::env::set_var("LOOM_TRAJECTORY_TOKEN", "synthetic-token");
            std::env::set_var(
                "LOOM_TRAJECTORY_GATEWAY_URL",
                format!("http://127.0.0.1:{port}"),
            );
        }
    }

    #[test]
    fn rejects_injected_paths() {
        assert!(!project_ok("../x/y"));
        assert!(!trace_ok("trj_/../../"));
        assert_eq!(encode("a&b /"), "a%26b%20%2F");
    }

    #[test]
    fn maps_gateway_statuses_to_distinct_errors() {
        // One test, cases sequential: config() reads process-wide env, and
        // no other test in this binary touches these variables.
        let cases: [(&str, &'static str, &str, &str); 4] = [
            (
                "401 Unauthorized",
                r#"{"message":"verified authentication required"}"#,
                "TRAJECTORY_AUTH:",
                "not authorized",
            ),
            (
                "403 Forbidden",
                r#"{"message":"forbidden"}"#,
                "TRAJECTORY_DENIED:",
                "denied",
            ),
            (
                "404 Not Found",
                r#"{"message":"Not Found"}"#,
                "TRAJECTORY_UNSUPPORTED:",
                "does not serve",
            ),
            (
                "500 Internal Server Error",
                r#"{"message":"boom"}"#,
                "TRAJECTORY_ERROR:",
                "HTTP 500",
            ),
        ];
        for (status, body, prefix, wording) in cases {
            let (port, handle) = stub(status, body);
            point_at(port);
            let err = get("/v1/projects/demo/trajectories?limit=50").unwrap_err();
            let req = handle.join().unwrap();
            assert!(err.starts_with(prefix), "{status}: {err}");
            assert!(err.contains(wording), "{status}: {err}");
            assert!(
                req.contains("Authorization: Bearer synthetic-token"),
                "{req}"
            );
        }
        // A 200 still parses; a 401 never says "unavailable".
        let (port, handle) = stub("200 OK", r#"{"trajectories":[]}"#);
        point_at(port);
        let page = get("/v1/projects/demo/trajectories?limit=50").unwrap();
        handle.join().unwrap();
        assert_eq!(page["trajectories"], Value::Array(vec![]));

        let (port, handle) = stub("401 Unauthorized", r#"{}"#);
        point_at(port);
        let err = get("/v1/projects/demo/trajectories?limit=50").unwrap_err();
        handle.join().unwrap();
        assert!(!err.contains("unavailable"), "{err}");

        // A refused connection reads as "unavailable", never as auth.
        unsafe {
            std::env::set_var("LOOM_TRAJECTORY_GATEWAY_URL", "http://127.0.0.1:1");
        }
        let err = get("/v1/projects/demo/trajectories?limit=50").unwrap_err();
        assert!(err.starts_with("TRAJECTORY_OFFLINE:"), "{err}");
        assert!(err.contains("unavailable"), "{err}");
        assert!(!err.contains("not authorized"), "{err}");
    }
}
