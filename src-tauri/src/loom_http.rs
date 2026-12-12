//! Loom HTTP surfaces the IDE had not wired before: MCP server management,
//! agent lifecycle, patterns, embedded apps, presets/templates and session
//! completeness. All of these are HTTP-bound in Loom v1.4.0, so no transport
//! decision is needed — the frontend gets real typed commands over the same
//! raw HTTP client the rest of the backend uses.
//!
//! gRPC-only services (tasks, graph memory, judge, skills import, …) stay
//! unwired until the Phase 5 transport decision is made; nothing here fakes
//! them.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use super::{AppState, loom_request, percent_encode};

async fn loom_get(path: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || loom_request("GET", &path, None))
        .await
        .map_err(|e| e.to_string())?
}

async fn loom_send(
    method: &'static str,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    let body = body.map(|b| b.to_string());
    tauri::async_runtime::spawn_blocking(move || loom_request(method, &path, body))
        .await
        .map_err(|e| e.to_string())?
}

fn list_field<'a>(value: &'a Value, keys: &[&str]) -> &'a [Value] {
    for key in keys {
        if let Some(arr) = value.get(*key).and_then(|v| v.as_array()) {
            return arr;
        }
    }
    &[]
}

// ---------------------------------------------------------------------------
// MCP server management (9 HTTP RPCs)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServer {
    pub name: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub connected: bool,
    #[serde(default)]
    pub transport: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: serde_json::Map<String, Value>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub error: String,
    #[serde(default)]
    pub url: String,
}

fn parse_mcp(value: &Value) -> McpServer {
    let s = |k: &str| {
        value
            .get(k)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    McpServer {
        name: s("name"),
        enabled: value
            .get("enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        connected: value
            .get("connected")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        transport: s("transport"),
        command: s("command"),
        args: value
            .get("args")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default(),
        env: value
            .get("env")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default(),
        status: s("status"),
        error: s("error"),
        url: s("url"),
    }
}

#[tauri::command]
pub async fn mcp_servers_list() -> Result<Vec<McpServer>, String> {
    let value = loom_get("/v1/mcp/servers".into()).await?;
    Ok(list_field(&value, &["servers"])
        .iter()
        .map(parse_mcp)
        .collect())
}

#[tauri::command]
pub async fn mcp_server_get(server_name: String) -> Result<McpServer, String> {
    let value = loom_get(format!("/v1/mcp/servers/{}", percent_encode(&server_name))).await?;
    Ok(parse_mcp(&value))
}

#[tauri::command]
pub async fn mcp_server_add(
    name: String,
    transport: String,
    command: Option<String>,
    args: Option<Vec<String>>,
    url: Option<String>,
    enabled: Option<bool>,
) -> Result<McpServer, String> {
    if name.trim().is_empty() {
        return Err("The server needs a name.".into());
    }
    let mut body = serde_json::json!({ "name": name.trim(), "transport": transport.trim() });
    if let Some(c) = command {
        if !c.trim().is_empty() {
            body["command"] = Value::String(c);
        }
    }
    if let Some(a) = args {
        body["args"] = Value::Array(a.into_iter().map(Value::String).collect());
    }
    if let Some(u) = url {
        if !u.trim().is_empty() {
            body["url"] = Value::String(u);
        }
    }
    if let Some(e) = enabled {
        body["enabled"] = Value::Bool(e);
    }
    let value = loom_send("POST", "/v1/mcp/servers".into(), Some(body)).await?;
    // AddMCPServerResponse { success, message, server }: a 200 with
    // success=false is still a rejection (QC-12), and the created server
    // is the nested `server` field, never the envelope itself.
    if value.get("success").and_then(Value::as_bool) == Some(false) {
        return Err(value
            .get("message")
            .or_else(|| value.get("error"))
            .and_then(Value::as_str)
            .unwrap_or("Loom rejected the MCP server.")
            .to_string());
    }
    match value.get("server") {
        Some(server) => Ok(parse_mcp(server)),
        None => Err("Unexpected MCP add response shape (no server field).".into()),
    }
}

#[tauri::command]
pub async fn mcp_server_update(
    server_name: String,
    transport: Option<String>,
    command: Option<String>,
    args: Option<Vec<String>>,
    url: Option<String>,
    enabled: Option<bool>,
) -> Result<McpServer, String> {
    if server_name.trim().is_empty() {
        return Err("No server selected.".into());
    }
    let mut body = serde_json::Map::new();
    if let Some(t) = transport {
        body.insert("transport".into(), Value::String(t));
    }
    if let Some(c) = command {
        body.insert("command".into(), Value::String(c));
    }
    if let Some(a) = args {
        body.insert(
            "args".into(),
            Value::Array(a.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(u) = url {
        body.insert("url".into(), Value::String(u));
    }
    if let Some(e) = enabled {
        body.insert("enabled".into(), Value::Bool(e));
    }
    let value = loom_send(
        "PUT",
        format!("/v1/mcp/servers/{}", percent_encode(&server_name)),
        Some(Value::Object(body)),
    )
    .await?;
    Ok(parse_mcp(&value))
}

#[tauri::command]
pub async fn mcp_server_delete(server_name: String) -> Result<String, String> {
    if server_name.trim().is_empty() {
        return Err("No server selected.".into());
    }
    let value = loom_send(
        "DELETE",
        format!("/v1/mcp/servers/{}", percent_encode(&server_name)),
        None,
    )
    .await?;
    Ok(value
        .get("message")
        .and_then(|m| m.as_str())
        .unwrap_or("Deleted.")
        .to_string())
}

#[tauri::command]
pub async fn mcp_server_restart(server_name: String) -> Result<McpServer, String> {
    if server_name.trim().is_empty() {
        return Err("No server selected.".into());
    }
    let value = loom_send(
        "POST",
        format!("/v1/mcp/servers/{}:restart", percent_encode(&server_name)),
        Some(serde_json::json!({})),
    )
    .await?;
    Ok(parse_mcp(&value))
}

#[tauri::command]
pub async fn mcp_servers_health_check() -> Result<Vec<McpServer>, String> {
    // HealthCheckMCPServersResponse { servers: map<name, MCPServerHealth> }.
    // Only status/error ride the health map; the frontend merges them into
    // the existing configuration rows by name so a health check never
    // erases configured servers (QC-12).
    let value = loom_get("/v1/mcp/servers:health".into()).await?;
    // Protojson omits an empty map entirely: a healthy zero-server
    // configuration returns {} with no `servers` key (review #15). Only a
    // present-but-non-object field is malformed.
    let map = match value.get("servers") {
        None => &serde_json::Map::new(),
        Some(v) => v.as_object().ok_or_else(|| {
            "Unexpected MCP health response shape (servers is not a map).".to_string()
        })?,
    };
    let mut rows = Vec::with_capacity(map.len());
    for (name, health) in map {
        rows.push(McpServer {
            name: name.clone(),
            enabled: false,
            connected: false,
            transport: String::new(),
            command: String::new(),
            args: Vec::new(),
            env: serde_json::Map::new(),
            status: health
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string(),
            error: health
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            url: String::new(),
        });
    }
    Ok(rows)
}

/// The result of testing an MCP server configuration
/// (TestMCPServerConnectionResponse). Not a server row: the test returns
/// success/message/error/tool_count, and a failure must never display as
/// passed (QC-12).
#[derive(Debug, Clone, serde::Serialize)]
pub struct McpTestResult {
    pub success: bool,
    pub message: String,
    pub tool_count: i64,
}

/// The HITL respond endpoint caps the whole request body at 16 KiB
/// (pkg/server/http.go: handleHumanRequestRespond, maxBodyBytes). A
/// response longer than that can never be accepted, so it is rejected
/// here with a plain message instead of a 413 after the round-trip.
/// The server stays authoritative for bodies near the cap (JSON
/// overhead counts too); this guard only catches the certainly-too-big.
pub(crate) fn hitl_response_valid(response: &str) -> Result<(), String> {
    if response.len() > 16 * 1024 {
        return Err(
            "Response is too large for the HITL endpoint (16 KiB limit). Shorten it and try again."
                .into(),
        );
    }
    Ok(())
}

/// Answer a stored HITL request (approval hold) over the gateway's
/// POST /v1/human-requests/{id}:respond — the same store `looms hitl`
/// resolves. The status vocabulary is validated verbatim (approved /
/// rejected / responded); anything else is rejected before the network.
/// The body carries exactly {status, response}: the handler rejects
/// unknown fields, so nothing else travels.
#[tauri::command]
pub async fn respond_human_request(
    request_id: String,
    status: String,
    response: Option<String>,
) -> Result<Value, String> {
    if request_id.trim().is_empty() {
        return Err("No hold selected.".into());
    }
    let status = status.trim().to_string();
    if !matches!(status.as_str(), "approved" | "rejected" | "responded") {
        return Err("Status must be approved, rejected, or responded.".into());
    }
    let response = response.unwrap_or_default();
    let response = response.trim().to_string();
    hitl_response_valid(&response)?;
    let body = serde_json::json!({
        "status": status,
        "response": response,
    });
    loom_send(
        "POST",
        format!(
            "/v1/human-requests/{}:respond",
            percent_encode(request_id.trim())
        ),
        Some(body),
    )
    .await
}

#[tauri::command]
pub async fn mcp_server_test(
    _name: String,
    transport: String,
    command: Option<String>,
    args: Option<Vec<String>>,
    url: Option<String>,
) -> Result<McpTestResult, String> {
    // TestMCPServerConnectionRequest has no `name` field — the connection
    // is tested from the transport config alone.
    let mut body = serde_json::json!({ "transport": transport.trim() });
    if let Some(c) = command {
        if !c.trim().is_empty() {
            body["command"] = Value::String(c);
        }
    }
    if let Some(a) = args {
        body["args"] = Value::Array(a.into_iter().map(Value::String).collect());
    }
    if let Some(u) = url {
        if !u.trim().is_empty() {
            body["url"] = Value::String(u);
        }
    }
    let value = loom_send("POST", "/v1/mcp/servers:test".into(), Some(body)).await?;
    let success = value
        .get("success")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !success {
        return Err(value
            .get("error")
            .or_else(|| value.get("message"))
            .and_then(Value::as_str)
            .filter(|m| !m.is_empty())
            .unwrap_or("Loom rejected the MCP connection test.")
            .to_string());
    }
    Ok(McpTestResult {
        success: true,
        message: value
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        tool_count: value
            .get("toolCount")
            .or_else(|| value.get("tool_count"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
    })
}

#[tauri::command]
pub async fn mcp_server_tools(server_name: String) -> Result<Vec<Value>, String> {
    if server_name.trim().is_empty() {
        return Err("No server selected.".into());
    }
    let value = loom_get(format!(
        "/v1/mcp/servers/{}/tools",
        percent_encode(&server_name)
    ))
    .await?;
    Ok(list_field(&value, &["tools"]).to_vec())
}

// ---------------------------------------------------------------------------
// Agent lifecycle (create / start / stop / reload / delete)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn agent_create(config: Value) -> Result<Value, String> {
    let config = config
        .as_object()
        .ok_or("The agent config must be a JSON object.")?;
    if config.is_empty() {
        return Err("The agent config is empty.".into());
    }
    // CreateAgentRequest { config: AgentConfig } — the nested wrapper is
    // the contract; a bare config posts to an incompatible shape (QC-08).
    loom_send(
        "POST",
        "/v1/agents".into(),
        Some(serde_json::json!({ "config": config })),
    )
    .await
}

#[tauri::command]
pub async fn agent_start(agent_id: String) -> Result<Value, String> {
    if agent_id.trim().is_empty() {
        return Err("No agent selected.".into());
    }
    loom_send(
        "POST",
        format!("/v1/agents/{}:start", percent_encode(&agent_id)),
        Some(serde_json::json!({})),
    )
    .await
}

#[tauri::command]
pub async fn agent_stop(agent_id: String) -> Result<Value, String> {
    if agent_id.trim().is_empty() {
        return Err("No agent selected.".into());
    }
    loom_send(
        "POST",
        format!("/v1/agents/{}:stop", percent_encode(&agent_id)),
        Some(serde_json::json!({})),
    )
    .await
}

#[tauri::command]
pub async fn agent_reload(agent_id: String) -> Result<Value, String> {
    if agent_id.trim().is_empty() {
        return Err("No agent selected.".into());
    }
    loom_send(
        "POST",
        format!("/v1/agents/{}:reload", percent_encode(&agent_id)),
        Some(serde_json::json!({})),
    )
    .await
}

#[tauri::command]
pub async fn agent_delete(agent_id: String) -> Result<Value, String> {
    if agent_id.trim().is_empty() {
        return Err("No agent selected.".into());
    }
    loom_send(
        "DELETE",
        format!("/v1/agents/{}", percent_encode(&agent_id)),
        None,
    )
    .await
}

// ---------------------------------------------------------------------------
// Presets + workflow templates
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn agent_presets_list() -> Result<Vec<Value>, String> {
    let value = loom_get("/v1/presets/agents".into()).await?;
    Ok(list_field(&value, &["presets", "agents"]).to_vec())
}

#[tauri::command]
pub async fn workflow_templates_list() -> Result<Vec<Value>, String> {
    let value = loom_get("/v1/templates/workflows".into()).await?;
    Ok(list_field(&value, &["templates", "workflows"]).to_vec())
}

// ---------------------------------------------------------------------------
// Patterns (HTTP-bound; the gRPC-only skills service stays unwired)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn patterns_list() -> Result<Vec<Value>, String> {
    let value = loom_get("/v1/patterns".into()).await?;
    Ok(list_field(&value, &["patterns"]).to_vec())
}

#[tauri::command]
pub async fn pattern_get(name: String) -> Result<Value, String> {
    if name.trim().is_empty() {
        return Err("No pattern selected.".into());
    }
    loom_get(format!("/v1/patterns/{}", percent_encode(&name))).await
}

#[tauri::command]
pub async fn pattern_create(body: Value) -> Result<Value, String> {
    loom_send("POST", "/v1/patterns".into(), Some(body)).await
}

#[tauri::command]
pub async fn patterns_load(source: String) -> Result<Value, String> {
    if source.trim().is_empty() {
        return Err("No pattern source provided.".into());
    }
    loom_send(
        "POST",
        "/v1/patterns:load".into(),
        Some(serde_json::json!({ "source": source.trim() })),
    )
    .await
}

// ---------------------------------------------------------------------------
// Embedded MCP apps (Conversation Viewer, Data Chart, …)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn apps_list() -> Result<Vec<Value>, String> {
    let value = loom_get("/v1/apps".into()).await?;
    Ok(list_field(&value, &["apps"]).to_vec())
}

// ---------------------------------------------------------------------------
// Workflow scheduling (HTTP-bound; no transport decision needed)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn workflow_schedules_list() -> Result<Vec<Value>, String> {
    let value = loom_get("/v1/workflows/schedules".into()).await?;
    Ok(list_field(&value, &["schedules"]).to_vec())
}

#[tauri::command]
pub async fn workflow_schedule_get(schedule_id: String) -> Result<Value, String> {
    if schedule_id.trim().is_empty() {
        return Err("No schedule selected.".into());
    }
    loom_get(format!(
        "/v1/workflows/schedules/{}",
        percent_encode(&schedule_id)
    ))
    .await
}

#[tauri::command]
pub async fn workflow_schedule_create(
    workflow_name: String,
    cron: String,
    timezone: Option<String>,
    enabled: Option<bool>,
    work_id: Option<String>,
    intent_id: Option<String>,
    unscoped: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    if workflow_name.trim().is_empty() || cron.trim().is_empty() {
        return Err("A workflow name and a cron expression are required.".into());
    }
    // Creating a schedule that can fire is an execution-class action; a
    // deliberately disabled schedule is still allowed (inspect later).
    if enabled != Some(false) {
        state.admit_execution(
            work_id.as_deref(),
            intent_id.as_deref(),
            unscoped,
            None,
            "creating a scheduled workflow",
        )?;
    }
    let mut schedule = serde_json::Map::new();
    schedule.insert("cron".into(), Value::String(cron.trim().to_string()));
    if let Some(tz) = timezone {
        if !tz.trim().is_empty() {
            schedule.insert("timezone".into(), Value::String(tz));
        }
    }
    if let Some(e) = enabled {
        schedule.insert("enabled".into(), Value::Bool(e));
    }
    let body = serde_json::json!({
        "workflowName": workflow_name.trim(),
        "schedule": Value::Object(schedule),
    });
    loom_send("POST", "/v1/workflows/schedules".into(), Some(body)).await
}

#[tauri::command]
pub async fn workflow_schedule_update(
    schedule_id: String,
    cron: Option<String>,
    timezone: Option<String>,
    enabled: Option<bool>,
    work_id: Option<String>,
    intent_id: Option<String>,
    unscoped: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    if schedule_id.trim().is_empty() {
        return Err("No schedule selected.".into());
    }
    // Editing a possibly enabled schedule can change future execution.
    // Only an explicit disable is guaranteed not to initiate work.
    if enabled != Some(false) {
        state.admit_execution(
            work_id.as_deref(),
            intent_id.as_deref(),
            unscoped,
            None,
            "enabling a scheduled workflow",
        )?;
    }
    let mut schedule = serde_json::Map::new();
    if let Some(c) = cron {
        if !c.trim().is_empty() {
            schedule.insert("cron".into(), Value::String(c));
        }
    }
    if let Some(tz) = timezone {
        if !tz.trim().is_empty() {
            schedule.insert("timezone".into(), Value::String(tz));
        }
    }
    if let Some(e) = enabled {
        schedule.insert("enabled".into(), Value::Bool(e));
    }
    let body = serde_json::json!({ "schedule": Value::Object(schedule) });
    loom_send(
        "PATCH",
        format!("/v1/workflows/schedules/{}", percent_encode(&schedule_id)),
        Some(body),
    )
    .await
}

#[tauri::command]
pub async fn workflow_schedule_delete(schedule_id: String) -> Result<String, String> {
    if schedule_id.trim().is_empty() {
        return Err("No schedule selected.".into());
    }
    let value = loom_send(
        "DELETE",
        format!("/v1/workflows/schedules/{}", percent_encode(&schedule_id)),
        None,
    )
    .await?;
    Ok(value
        .get("message")
        .and_then(|m| m.as_str())
        .unwrap_or("Deleted.")
        .to_string())
}

#[tauri::command]
pub async fn workflow_schedule_trigger(
    schedule_id: String,
    work_id: Option<String>,
    intent_id: Option<String>,
    unscoped: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    if schedule_id.trim().is_empty() {
        return Err("No schedule selected.".into());
    }
    {
        state.admit_execution(
            work_id.as_deref(),
            intent_id.as_deref(),
            unscoped,
            None,
            "triggering a scheduled workflow",
        )?;
    }
    loom_send(
        "POST",
        format!(
            "/v1/workflows/schedules/{}:trigger",
            percent_encode(&schedule_id)
        ),
        Some(serde_json::json!({})),
    )
    .await
}

#[tauri::command]
pub async fn workflow_schedule_history(schedule_id: String) -> Result<Vec<Value>, String> {
    if schedule_id.trim().is_empty() {
        return Err("No schedule selected.".into());
    }
    let value = loom_get(format!(
        "/v1/workflows/schedules/{}/history",
        percent_encode(&schedule_id)
    ))
    .await?;
    Ok(list_field(&value, &["history", "executions"]).to_vec())
}

#[tauri::command]
pub async fn workflow_schedule_pause(schedule_id: String) -> Result<Value, String> {
    if schedule_id.trim().is_empty() {
        return Err("No schedule selected.".into());
    }
    loom_send(
        "POST",
        format!(
            "/v1/workflows/schedules/{}:pause",
            percent_encode(&schedule_id)
        ),
        Some(serde_json::json!({})),
    )
    .await
}

#[tauri::command]
pub async fn workflow_schedule_resume(
    schedule_id: String,
    work_id: Option<String>,
    intent_id: Option<String>,
    unscoped: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    if schedule_id.trim().is_empty() {
        return Err("No schedule selected.".into());
    }
    state.admit_execution(
        work_id.as_deref(),
        intent_id.as_deref(),
        unscoped,
        None,
        "resuming a scheduled workflow",
    )?;
    loom_send(
        "POST",
        format!(
            "/v1/workflows/schedules/{}:resume",
            percent_encode(&schedule_id)
        ),
        Some(serde_json::json!({})),
    )
    .await
}

#[tauri::command]
pub async fn workflow_schedule_cancel_execution(execution_id: String) -> Result<Value, String> {
    if execution_id.trim().is_empty() {
        return Err("No execution selected.".into());
    }
    loom_send(
        "POST",
        format!(
            "/v1/workflows/schedules/executions/{}:cancel",
            percent_encode(&execution_id)
        ),
        Some(serde_json::json!({})),
    )
    .await
}

// ---------------------------------------------------------------------------
// Skills (100% HTTP — no transport decision needed)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn skills_add(inline: Value) -> Result<Value, String> {
    let name = inline
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or("The skill needs a name.")?;
    let _ = name;
    if inline
        .get("skill_md")
        .or_else(|| inline.get("skillMd"))
        .is_none()
    {
        return Err("The skill needs its SKILL.md content.".into());
    }
    loom_send(
        "POST",
        "/v1/skills".into(),
        Some(serde_json::json!({ "inline": inline })),
    )
    .await
}

#[tauri::command]
pub async fn skills_classify(
    skill_name: String,
    work_id: Option<String>,
    intent_id: Option<String>,
    unscoped: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    if skill_name.trim().is_empty() {
        return Err("No skill selected.".into());
    }
    state.admit_execution(
        work_id.as_deref(),
        intent_id.as_deref(),
        unscoped,
        None,
        "classifying a skill",
    )?;
    loom_send(
        "POST",
        format!("/v1/skills/{}:classify", percent_encode(&skill_name)),
        Some(serde_json::json!({})),
    )
    .await
}

#[tauri::command]
pub async fn skills_bulk_import(
    app: tauri::AppHandle,
    request_id: String,
    src_dir: String,
    out_dir: Option<String>,
) -> Result<(), String> {
    if src_dir.trim().is_empty() {
        return Err("The skill source directory is required.".into());
    }
    let mut body = serde_json::json!({ "srcDir": src_dir.trim() });
    if let Some(o) = out_dir {
        if !o.trim().is_empty() {
            body["outDir"] = Value::String(o);
        }
    }
    super::loom_stream::start_loom_stream(
        app,
        request_id,
        "loom-skills",
        "POST",
        "/v1/skills:bulkImport".into(),
        body,
    )
}

// ---------------------------------------------------------------------------
// MCP apps CRUD + component types
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn apps_get(name: String) -> Result<Value, String> {
    if name.trim().is_empty() {
        return Err("No app selected.".into());
    }
    loom_get(format!("/v1/apps/{}", percent_encode(&name))).await
}

#[tauri::command]
pub async fn apps_create(body: Value) -> Result<Value, String> {
    loom_send("POST", "/v1/apps".into(), Some(body)).await
}

#[tauri::command]
pub async fn apps_update(name: String, body: Value) -> Result<Value, String> {
    if name.trim().is_empty() {
        return Err("No app selected.".into());
    }
    loom_send(
        "PUT",
        format!("/v1/apps/{}", percent_encode(&name)),
        Some(body),
    )
    .await
}

#[tauri::command]
pub async fn apps_delete(name: String) -> Result<String, String> {
    if name.trim().is_empty() {
        return Err("No app selected.".into());
    }
    let value = loom_send(
        "DELETE",
        format!("/v1/apps/{}", percent_encode(&name)),
        None,
    )
    .await?;
    Ok(value
        .get("message")
        .and_then(|m| m.as_str())
        .unwrap_or("Deleted.")
        .to_string())
}

#[tauri::command]
pub async fn apps_component_types() -> Result<Vec<Value>, String> {
    let value = loom_get("/v1/apps/component-types".into()).await?;
    Ok(list_field(&value, &["componentTypes", "types"]).to_vec())
}

// ---------------------------------------------------------------------------
// Tools: register + permission request (the human answer path for holds is
// the clarification endpoint; this is the agent-side request surface)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn tools_register(tool: Value) -> Result<Value, String> {
    loom_send(
        "POST",
        "/v1/tools:register".into(),
        Some(serde_json::json!({ "tool": tool })),
    )
    .await
}

#[tauri::command]
pub async fn tool_permission_request(
    session_id: String,
    tool_name: String,
    args_json: Option<String>,
    description: Option<String>,
    risk_level: Option<String>,
) -> Result<Value, String> {
    if session_id.trim().is_empty() || tool_name.trim().is_empty() {
        return Err("A session and tool name are required.".into());
    }
    let mut body = serde_json::json!({
        "sessionId": session_id.trim(),
        "toolName": tool_name.trim(),
    });
    if let Some(a) = args_json {
        if !a.trim().is_empty() {
            body["argsJson"] = Value::String(a);
        }
    }
    if let Some(d) = description {
        if !d.trim().is_empty() {
            body["description"] = Value::String(d);
        }
    }
    if let Some(r) = risk_level {
        if !r.trim().is_empty() {
            body["riskLevel"] = Value::String(r);
        }
    }
    loom_send("POST", "/v1/tools:request-permission".into(), Some(body)).await
}

// ---------------------------------------------------------------------------
// Server administration (TLS status/renew, storage migration)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn tls_status() -> Result<Value, String> {
    loom_get("/v1/server/tls".into()).await
}

#[tauri::command]
pub async fn tls_renew() -> Result<Value, String> {
    loom_send(
        "POST",
        "/v1/server/tls:renew".into(),
        Some(serde_json::json!({})),
    )
    .await
}

#[tauri::command]
pub async fn run_migration() -> Result<Value, String> {
    loom_send(
        "POST",
        "/v1/server/storage:migrate".into(),
        Some(serde_json::json!({})),
    )
    .await
}

// ---------------------------------------------------------------------------
// Session completeness (delete / resume / resolve-gap)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_delete(session_id: String) -> Result<String, String> {
    if session_id.trim().is_empty() {
        return Err("No session selected.".into());
    }
    let value = loom_send(
        "DELETE",
        format!("/v1/sessions/{}", percent_encode(&session_id)),
        None,
    )
    .await?;
    Ok(value
        .get("message")
        .and_then(|m| m.as_str())
        .unwrap_or("Deleted.")
        .to_string())
}

#[tauri::command]
pub async fn session_resume(
    session_id: String,
    work_id: Option<String>,
    intent_id: Option<String>,
    unscoped: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    if session_id.trim().is_empty() {
        return Err("No session selected.".into());
    }
    {
        state.admit_execution(
            work_id.as_deref(),
            intent_id.as_deref(),
            unscoped,
            Some(&session_id),
            "resuming an agent session",
        )?;
    }
    loom_send(
        "POST",
        format!("/v1/sessions/{}:resume", percent_encode(&session_id)),
        Some(serde_json::json!({})),
    )
    .await
}

#[tauri::command]
pub async fn session_resolve_gap(session_id: String) -> Result<Value, String> {
    if session_id.trim().is_empty() {
        return Err("No session selected.".into());
    }
    loom_send(
        "POST",
        format!(
            "/v1/sessions/{}:resolveExecutionGap",
            percent_encode(&session_id)
        ),
        Some(serde_json::json!({})),
    )
    .await
}

// ---------------------------------------------------------------------------
// Session lineage (POST /v1/sessions:lookupLineage)
//
// Only a recorded parent is a relationship. NO_PARENT_RECORDED is not proof of
// a root, UNAVAILABLE means missing or inaccessible, and an older Loom without
// the endpoint reports `supported: false` instead of any status.
// ---------------------------------------------------------------------------

/// Loom accepts 1–200 session IDs per lookup, each at most 512 bytes.
pub const LINEAGE_BATCH: usize = 200;
pub const LINEAGE_ID_MAX: usize = 512;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LineageStatus {
    ParentRecorded,
    NoParentRecorded,
    Unavailable,
    /// Unspecified, unknown, or a parent status without a parent ID.
    Unrecognized,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SessionLineageRecord {
    pub session_id: String,
    pub status: LineageStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SessionLineageLookup {
    /// False when the connected Loom has no lineage endpoint (older server).
    pub supported: bool,
    pub records: Vec<SessionLineageRecord>,
    /// IDs never sent: empty or longer than Loom accepts.
    pub rejected: Vec<String>,
    /// IDs without an answer because their batch (or an earlier one) failed.
    pub failed: Vec<String>,
    pub error: Option<String>,
}

/// Unique, valid IDs in first-seen order, split into request-sized batches.
pub(crate) fn lineage_batches(ids: &[String]) -> (Vec<Vec<String>>, Vec<String>) {
    let mut seen = std::collections::HashSet::new();
    let mut valid = Vec::new();
    let mut rejected = Vec::new();
    for id in ids {
        if !seen.insert(id.as_str()) {
            continue;
        }
        if id.trim().is_empty() || id.len() > LINEAGE_ID_MAX {
            rejected.push(id.clone());
        } else {
            valid.push(id.clone());
        }
    }
    let batches = valid.chunks(LINEAGE_BATCH).map(|c| c.to_vec()).collect();
    (batches, rejected)
}

fn parse_lineage_status(value: Option<&Value>) -> LineageStatus {
    match value {
        Some(Value::String(s)) => match s.as_str() {
            "STATUS_PARENT_RECORDED" => LineageStatus::ParentRecorded,
            "STATUS_NO_PARENT_RECORDED" => LineageStatus::NoParentRecorded,
            "STATUS_UNAVAILABLE" => LineageStatus::Unavailable,
            _ => LineageStatus::Unrecognized,
        },
        Some(Value::Number(n)) => match n.as_i64() {
            Some(1) => LineageStatus::ParentRecorded,
            Some(2) => LineageStatus::NoParentRecorded,
            Some(3) => LineageStatus::Unavailable,
            _ => LineageStatus::Unrecognized,
        },
        _ => LineageStatus::Unrecognized,
    }
}

/// One record per requested ID, in request order; anything else is rejected
/// rather than matched up by guesswork.
pub(crate) fn parse_lineage_batch(
    requested: &[String],
    value: &Value,
) -> Result<Vec<SessionLineageRecord>, String> {
    let rows = value
        .get("sessions")
        .and_then(|v| v.as_array())
        .ok_or("Lineage response has no sessions list.")?;
    if rows.len() != requested.len() {
        return Err(format!(
            "Lineage response has {} records for {} requested sessions.",
            rows.len(),
            requested.len()
        ));
    }
    let text = |row: &Value, a: &str, b: &str| {
        row.get(a)
            .or_else(|| row.get(b))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    requested
        .iter()
        .zip(rows)
        .map(|(id, row)| {
            if text(row, "sessionId", "session_id") != *id {
                return Err(format!("Lineage response is out of request order at {id}."));
            }
            let parent = text(row, "parentSessionId", "parent_session_id");
            let status = parse_lineage_status(row.get("status"));
            Ok(match status {
                LineageStatus::ParentRecorded if !parent.is_empty() => SessionLineageRecord {
                    session_id: id.clone(),
                    status,
                    parent_session_id: Some(parent),
                },
                LineageStatus::ParentRecorded => SessionLineageRecord {
                    session_id: id.clone(),
                    status: LineageStatus::Unrecognized,
                    parent_session_id: None,
                },
                status => SessionLineageRecord {
                    session_id: id.clone(),
                    status,
                    parent_session_id: None,
                },
            })
        })
        .collect()
}

/// A Loom built before the lineage endpoint answers with no route.
pub(crate) fn lineage_unsupported(err: &str) -> bool {
    ["404", "405", "501"]
        .iter()
        .any(|code| err.starts_with(&format!("Loom returned HTTP {code}")))
}

/// The lineage request body. The gateway decodes with protojson, so the
/// proto field `session_ids` (LookupSessionLineageRequest, loom.proto)
/// travels as camelCase `sessionIds` — snake_case here would be silently
/// dropped and the server would reject the empty request. The SSE
/// handler's encoding/json decoder is the only snake_case surface; the
/// gateway is not one (QC-03's lesson applied here).
pub(crate) fn lineage_request_body(batch: &[String]) -> Value {
    serde_json::json!({ "sessionIds": batch })
}

#[tauri::command]
pub async fn session_lineage_lookup(
    session_ids: Vec<String>,
) -> Result<SessionLineageLookup, String> {
    let (batches, rejected) = lineage_batches(&session_ids);
    let mut out = SessionLineageLookup {
        supported: true,
        records: Vec::new(),
        rejected,
        failed: Vec::new(),
        error: None,
    };
    for (i, batch) in batches.iter().enumerate() {
        let result = loom_send(
            "POST",
            "/v1/sessions:lookupLineage".into(),
            Some(lineage_request_body(batch)),
        )
        .await
        .and_then(|value| parse_lineage_batch(batch, &value));
        match result {
            Ok(records) => out.records.extend(records),
            Err(e) => {
                out.supported = !lineage_unsupported(&e);
                out.error = Some(e);
                out.failed = batches[i..].concat();
                break;
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn lineage_batches_dedupe_reject_and_bound() {
        let mut list: Vec<String> = (0..450).map(|i| format!("s{i}")).collect();
        list.push("s3".into());
        list.push(" ".into());
        list.push("x".repeat(LINEAGE_ID_MAX + 1));
        let (batches, rejected) = lineage_batches(&list);
        assert_eq!(
            batches.iter().map(Vec::len).collect::<Vec<_>>(),
            vec![200, 200, 50]
        );
        assert_eq!(batches[0][0], "s0");
        assert_eq!(batches[2][49], "s449");
        assert_eq!(rejected.len(), 2);
    }

    #[test]
    fn parse_lineage_keeps_the_three_states_distinct() {
        let req = ids(&["a", "b", "c", "d"]);
        let body = json!({ "sessions": [
            { "sessionId": "a", "status": "STATUS_PARENT_RECORDED", "parentSessionId": "p" },
            { "sessionId": "b", "status": "STATUS_NO_PARENT_RECORDED" },
            { "sessionId": "c", "status": 3 },
            { "sessionId": "d", "status": "STATUS_PARENT_RECORDED" },
        ]});
        let rows = parse_lineage_batch(&req, &body).unwrap();
        assert_eq!(rows[0].status, LineageStatus::ParentRecorded);
        assert_eq!(rows[0].parent_session_id.as_deref(), Some("p"));
        assert_eq!(rows[1].status, LineageStatus::NoParentRecorded);
        assert_eq!(rows[1].parent_session_id, None);
        assert_eq!(rows[2].status, LineageStatus::Unavailable);
        // A parent status without a parent ID is not an edge.
        assert_eq!(rows[3].status, LineageStatus::Unrecognized);
        assert_eq!(rows[3].parent_session_id, None);
    }

    #[test]
    fn parse_lineage_rejects_misaligned_responses() {
        let req = ids(&["a", "b"]);
        let swapped = json!({ "sessions": [
            { "sessionId": "b", "status": "STATUS_NO_PARENT_RECORDED" },
            { "sessionId": "a", "status": "STATUS_NO_PARENT_RECORDED" },
        ]});
        assert!(parse_lineage_batch(&req, &swapped).is_err());
        assert!(parse_lineage_batch(&req, &json!({ "sessions": [] })).is_err());
        assert!(parse_lineage_batch(&req, &json!({})).is_err());
    }

    #[test]
    fn lineage_request_body_uses_gateway_protojson_names() {
        // The gateway decodes with protojson: `sessionIds`, never the
        // proto field's snake_case spelling (which the gateway would
        // silently drop, leaving an empty request). The loopback-stub
        // test below pins the same shape on the wire.
        let body = lineage_request_body(&ids(&["s1", "s2"]));
        assert_eq!(body["sessionIds"], json!(["s1", "s2"]));
        assert!(body.get("session_ids").is_none());
        assert!(body.get("sessionIds").is_some());
    }

    #[test]
    fn hitl_response_rejects_bodies_the_server_cannot_accept() {
        assert!(hitl_response_valid("").is_ok());
        assert!(hitl_response_valid("approved, thanks").is_ok());
        assert!(hitl_response_valid(&"x".repeat(16 * 1024)).is_ok());
        let err = hitl_response_valid(&"x".repeat(16 * 1024 + 1)).unwrap_err();
        assert!(err.contains("16 KiB"), "{err}");
    }

    #[test]
    fn older_loom_without_the_route_is_unsupported_not_an_error_state() {
        assert!(lineage_unsupported("Loom returned HTTP 404: Not Found"));
        assert!(lineage_unsupported(
            "Loom returned HTTP 501: Not Implemented"
        ));
        assert!(!lineage_unsupported("Loom returned HTTP 500: boom"));
        assert!(!lineage_unsupported("Connection refused"));
    }

    // --- Agent-create + session wire contract (loopback stub) ---
    //
    // These commands resolve LOOM_ADDR at call time, so the only safe seam
    // in a multithreaded test process is a child process with its own
    // environment (same pattern as execution_admission_tests.rs). The parent
    // serves a disposable loopback peer and asserts the exact method, path,
    // and body each command sends; the child drives the commands. The
    // assertions pin method/path/body only — no Authorization header is
    // asserted here (bearer injection is separate pending work).
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    use std::time::Duration;

    #[test]
    fn agent_and_session_commands_reject_blank_inputs() {
        tauri::async_runtime::block_on(async {
            assert!(agent_create(json!("not-an-object")).await.is_err());
            assert!(agent_create(json!({})).await.is_err());
            assert!(agent_start("  ".into()).await.is_err());
            assert!(agent_delete("".into()).await.is_err());
            assert!(session_delete("".into()).await.is_err());
            let empty = session_lineage_lookup(vec![]).await.unwrap();
            assert!(empty.supported && empty.records.is_empty());
        });
    }

    #[test]
    fn agent_create_and_session_commands_hit_the_stub() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let peer = std::thread::spawn(move || {
            let mut requests: Vec<(String, String)> = Vec::new();
            while !stopped.load(Ordering::SeqCst) {
                let (mut stream, _) = match listener.accept() {
                    Ok(s) => s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                    Err(_) => continue,
                };
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                if reader.read_line(&mut first).is_err() {
                    continue;
                }
                let mut length = 0usize;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).is_err() {
                        break;
                    }
                    if line.trim().is_empty() {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        if key.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0; length];
                if length > 0 && reader.read_exact(&mut body).is_err() {
                    continue;
                }
                let mut parts = first.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let path = parts.next().unwrap_or("").to_string();
                let (status, payload) = match (method.as_str(), path.as_str()) {
                    ("POST", "/v1/agents") => ("200 OK", r#"{"agentId":"ag-1"}"#),
                    ("POST", "/v1/agents/ag-1:start") => ("200 OK", r#"{"agentId":"ag-1"}"#),
                    ("DELETE", "/v1/agents/a%20b") => ("200 OK", r#"{"message":"Deleted."}"#),
                    ("DELETE", "/v1/sessions/sess-1") => {
                        ("200 OK", r#"{"message":"Session deleted."}"#)
                    }
                    ("POST", "/v1/sessions:lookupLineage") => (
                        "200 OK",
                        r#"{"sessions":[{"sessionId":"s1","status":"STATUS_PARENT_RECORDED","parentSessionId":"p1"}]}"#,
                    ),
                    _ => ("404 Not Found", r#"{"message":"Not Found"}"#),
                };
                requests.push((
                    first.trim().to_string(),
                    String::from_utf8_lossy(&body).into_owned(),
                ));
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
            }
            requests
        });
        // A child process scopes LOOM_ADDR without mutating a multithreaded test process's environment.
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "loom_http::tests::agent_create_and_session_child",
                "--nocapture",
            ])
            .env("LOOM_HTTP_STUB_CHILD", "1")
            .env("LOOM_ADDR", addr.to_string())
            .output()
            .unwrap();
        stop.store(true, Ordering::SeqCst);
        let requests = peer.join().unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let lines: Vec<&str> = requests.iter().map(|(l, _)| l.as_str()).collect();
        assert_eq!(
            lines,
            [
                "POST /v1/agents HTTP/1.1",
                "POST /v1/agents/ag-1:start HTTP/1.1",
                "DELETE /v1/agents/a%20b HTTP/1.1",
                "DELETE /v1/sessions/sess-1 HTTP/1.1",
                "POST /v1/sessions:lookupLineage HTTP/1.1",
            ],
            "unexpected requests: {requests:?}"
        );
        // agent_create posts the nested CreateAgentRequest wrapper, never a bare config.
        let created: Value = serde_json::from_str(&requests[0].1).unwrap();
        assert_eq!(created["config"]["name"], "fixture-agent");
        assert!(
            created.get("name").is_none(),
            "bare config must not be posted: {created}"
        );
        assert_eq!(requests[1].1, "{}");
        assert_eq!(requests[2].1, "");
        assert_eq!(requests[3].1, "");
        let lineage: Value = serde_json::from_str(&requests[4].1).unwrap();
        assert_eq!(lineage["sessionIds"], json!(["s1"]));
    }

    #[test]
    fn agent_create_and_session_child() {
        if std::env::var("LOOM_HTTP_STUB_CHILD").as_deref() != Ok("1") {
            return;
        }
        tauri::async_runtime::block_on(async {
            let created = agent_create(json!({"name": "fixture-agent", "model": "test"}))
                .await
                .unwrap();
            assert_eq!(created["agentId"], "ag-1");
            agent_start("ag-1".into()).await.unwrap();
            assert_eq!(
                agent_delete("a b".into()).await.unwrap()["message"],
                json!("Deleted.")
            );
            assert_eq!(
                session_delete("sess-1".into()).await.unwrap(),
                "Session deleted."
            );
            let lookup = session_lineage_lookup(vec!["s1".to_string()])
                .await
                .unwrap();
            assert!(lookup.supported);
            assert_eq!(lookup.records.len(), 1);
            assert_eq!(lookup.records[0].status, LineageStatus::ParentRecorded);
            assert_eq!(lookup.records[0].parent_session_id.as_deref(), Some("p1"));
        });
    }
}
