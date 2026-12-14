use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::time::Duration;

use super::{de_opt_i64, loom_http_raw_at, percent_encode};

const HAWK: &str = "127.0.0.1:8080";

fn get(path: &str) -> Result<serde_json::Value, String> {
    let (status, body) = loom_http_raw_at(HAWK, "GET", path, None, Duration::from_secs(10), &[])
        .map_err(|e| e.replace("Loom is unavailable", "Hawk is unavailable"))?;
    if !(200..300).contains(&status) {
        return Err(format!("Hawk returned HTTP {status}"));
    }
    serde_json::from_slice(&body).map_err(|e| format!("Invalid Hawk response: {e}"))
}

#[derive(Deserialize)]
struct TraceList {
    #[serde(default)]
    traces: Vec<TraceRow>,
}

#[derive(Deserialize)]
struct TraceRow {
    #[serde(alias = "sessionId")]
    session_id: String,
    source: String,
}

fn session_ids(value: serde_json::Value) -> Result<Vec<String>, String> {
    let list: TraceList =
        serde_json::from_value(value).map_err(|e| format!("Invalid Hawk session listing: {e}"))?;
    let mut seen = HashSet::new();
    Ok(list
        .traces
        .into_iter()
        .filter(|t| t.source == "loom" && !t.session_id.trim().is_empty())
        .filter_map(|t| seen.insert(t.session_id.clone()).then_some(t.session_id))
        .collect())
}

#[derive(Serialize, Deserialize)]
pub struct HawkSession {
    id: String,
    #[serde(default, alias = "updatedAt", deserialize_with = "de_opt_i64")]
    updated_at: Option<i64>,
    #[serde(default)]
    messages: Vec<HawkMessage>,
    #[serde(default, alias = "toolResults")]
    tool_results: Vec<HawkTool>,
}

#[derive(Serialize, Deserialize)]
struct HawkMessage {
    role: String,
    #[serde(default)]
    content: Option<String>,
    #[serde(default, deserialize_with = "de_opt_i64")]
    timestamp: Option<i64>,
}

#[derive(Serialize, Deserialize)]
struct HawkTool {
    #[serde(alias = "toolName")]
    tool_name: String,
    #[serde(default, alias = "argsJson")]
    args_json: Option<String>,
    #[serde(default)]
    result: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    success: Option<bool>,
    #[serde(default, deserialize_with = "de_opt_i64")]
    timestamp: Option<i64>,
}

#[tauri::command]
pub async fn hawk_recorded_sessions() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| session_ids(get("/v1/traces?sources=loom&limit=10")?))
        .await
        .map_err(|e| format!("Hawk request failed: {e}"))?
}

#[tauri::command]
pub async fn hawk_recorded_session(session_id: String) -> Result<HawkSession, String> {
    if session_id.trim().is_empty() || session_id.len() > 512 {
        return Err("Select a valid Hawk session ID.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let value = get(&format!(
            "/v1/telemetry/loom/sessions/{}",
            percent_encode(&session_id)
        ))?;
        let session: HawkSession =
            serde_json::from_value(value).map_err(|e| format!("Invalid Hawk session: {e}"))?;
        if session.id != session_id {
            return Err("Hawk returned a different session ID.".into());
        }
        Ok(session)
    })
    .await
    .map_err(|e| format!("Hawk request failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn listing_deduplicates_only_loom_session_ids() {
        let data = json!({"traces": [
            {"sessionId": "a", "source": "loom"},
            {"sessionId": "a", "source": "loom"},
            {"sessionId": "b", "source": "otel"}
        ]});
        assert_eq!(session_ids(data).unwrap(), vec!["a"]);
        assert!(session_ids(json!({"traces": [{"source": "loom"}]})).is_err());
    }

    #[test]
    fn detail_preserves_actual_messages_tools_and_missing_fields() {
        let data = json!({"id":"a", "updatedAt":"12",
            "messages":[{"role":"user","content":"hello","timestamp":"11"}],
            "toolResults":[{"toolName":"read","result":"output","success":true}]});
        let session: HawkSession = serde_json::from_value(data).unwrap();
        let value = serde_json::to_value(session).unwrap();
        assert_eq!(value["updated_at"], 12);
        assert_eq!(value["messages"][0]["content"], "hello");
        assert_eq!(value["tool_results"][0]["result"], "output");
        assert!(value["tool_results"][0]["args_json"].is_null());
    }

    #[test]
    #[ignore = "read-only check requiring local Hawk and recorded sessions"]
    fn local_hawk_session_read_only_smoke() {
        let ids = tauri::async_runtime::block_on(hawk_recorded_sessions()).unwrap();
        let id = ids.first().expect("Hawk returned no recorded sessions");
        let session = tauri::async_runtime::block_on(hawk_recorded_session(id.clone())).unwrap();
        assert_eq!(&session.id, id);
        let value = serde_json::to_value(&session).unwrap();
        assert!(value["messages"].is_array());
        assert!(value["tool_results"].is_array());
        println!(
            "Hawk returned {} discovered sessions; selected record has {} messages and {} tool operations",
            ids.len(),
            session.messages.len(),
            session.tool_results.len()
        );
    }
}
