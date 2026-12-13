//! Loom IDE — Tauri backend.
//!
//! Three data sources, kept strictly separate:
//!
//! 1. Local, structured work items (`<app-data>/loom-ide/work.json`) and a
//!    user files in a separate workspace folder (Documents/Loom by default).
//! 2. The Loom server on localhost:5006: sessions and agents, and chat via
//!    `POST /v1/weave` with the selected session/agent.
//!
//! 3. Shared markdown knowledge in native-app/Research Vault, via knowledge.rs.
//!
//! Nothing here invents a reply or fakes progress. When the server is not
//! reachable, session/agent/chat commands fail and the UI shows the error.
//! The workspace explorer is local and works regardless of the server.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};

mod backend;
mod experiment;
mod feed_reader;
mod hawk;
mod knowledge;
#[path = "../../shared/navigation.rs"]
mod navigation;
mod trace_db;
mod trace_index;
mod trajectory_reader;
use experiment::{Experiment, ExperimentStore};
mod loom_http;
mod loom_stream;
mod loom_tasks;
mod project;
mod spatial;
mod store;
mod workspace;

use store::{
    AcceptanceCriterion, AttentionItem, Intent, IntentStore, WorkItem, WorkStore, autonomy_rank,
};
use workspace::{WorkspaceInfo, WorkspaceStore};

#[cfg(test)]
mod execution_admission_tests;
#[cfg(test)]
mod gateway_tests;
#[cfg(test)]
mod workspace_tests;

/// Deserialize an `i64` that may arrive either as a JSON number or as a
/// JSON string. The Loom gateway (grpc-gateway / protojson) encodes every
/// 64-bit integer as a string (`"uptimeSeconds": "3600"`), while serde's
/// plain `i64` rejects a string. `#[serde(default)]` alone does not help:
/// it only applies when the key is absent, not when it is present with the
/// wrong JSON type.
fn de_i64<'de, D>(d: D) -> Result<i64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct I64Visitor;
    impl serde::de::Visitor<'_> for I64Visitor {
        type Value = i64;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("an integer or a string containing an integer")
        }
        fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<i64, E> {
            Ok(v)
        }
        fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<i64, E> {
            i64::try_from(v).map_err(|_| E::custom("integer out of range for i64"))
        }
        fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<i64, E> {
            v.parse::<i64>().map_err(E::custom)
        }
    }
    d.deserialize_any(I64Visitor)
}

/// Like `de_i64`, but an absent or null value stays `None` instead of 0:
/// for telemetry, "not recorded" and "recorded as 0" must remain distinct.
/// Malformed values are still errors, never a silent default.
fn de_opt_i64<'de, D>(d: D) -> Result<Option<i64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    struct Wrap(#[serde(deserialize_with = "de_i64")] i64);
    Ok(Option::<Wrap>::deserialize(d)?.map(|w| w.0))
}

/// `#[serde(default)]` only covers a missing key; this also maps an explicit
/// JSON null to the type's empty value (e.g. `"events": null`).
fn de_null_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

/// Percent-encode one URL path/query segment (RFC 3986 unreserved set kept
/// as-is). Used for ids interpolated into request paths.
pub(crate) fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Percent-encode a query-parameter value (spaces become %20).
fn percent_encode_query(s: &str) -> String {
    percent_encode(s)
}

fn workspace_settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("loom-ide/workspace.json"))
        .map_err(|e| format!("Could not locate workspace settings: {e}"))
}

/// Where work items live on disk: <app-data>/loom-ide/work.json
fn work_file_path(app: &AppHandle) -> std::path::PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("."))
        .join("loom-ide")
        .join("work.json")
}

/// Where experiments live on disk: <app-data>/loom-ide/experiments.json
fn experiments_file_path(app: &AppHandle) -> std::path::PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("."))
        .join("loom-ide")
        .join("experiments.json")
}

/// Where intents live on disk: <app-data>/loom-ide/intents.json
fn intents_file_path(app: &AppHandle) -> std::path::PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("."))
        .join("loom-ide")
        .join("intents.json")
}

pub struct AppState {
    work: Mutex<WorkStore>,
    experiments: Mutex<ExperimentStore>,
    intents: Mutex<IntentStore>,
    workspace: Mutex<WorkspaceStore>,
    projects: Mutex<project::ProjectStore>,
}

#[tauri::command]
fn list_local_projects(state: State<AppState>) -> Result<project::Projects, String> {
    state
        .projects
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .reload()
}

#[tauri::command]
fn create_local_project(
    name: String,
    description: String,
    state: State<AppState>,
) -> Result<project::Projects, String> {
    state
        .projects
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .create(name, description)
}

#[tauri::command]
fn select_local_project(id: String, state: State<AppState>) -> Result<project::Projects, String> {
    state
        .projects
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .select(&id)
}

#[tauri::command]
fn link_trace_project(
    id: String,
    source: String,
    project: String,
    state: State<AppState>,
) -> Result<project::Projects, String> {
    state
        .projects
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .add_trace_project(&id, source, project)
}

// ---------------------------------------------------------------------------
// Work items
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_work_items(state: State<AppState>) -> Vec<WorkItem> {
    state.work.lock().unwrap_or_else(|e| e.into_inner()).items()
}

#[tauri::command]
fn add_work_item(
    title: String,
    intent_id: Option<String>,
    state: State<AppState>,
) -> Result<WorkItem, String> {
    // The title is validated before any intent is auto-created, so a bad
    // title cannot leave a stray one-line intent behind.
    if title.trim().is_empty() {
        return Err("Work item title cannot be empty".to_string());
    }
    // Lock order is ALWAYS intents first, then work (never the reverse).
    let mut intents = state.intents.lock().unwrap_or_else(|e| e.into_inner());
    // The intent this call auto-created, if any: deleted again if the
    // work save below fails, so a failed add leaves no orphan intent.
    let mut auto_created: Option<String> = None;
    let resolved: Intent = match intent_id {
        Some(id) => intents
            .get(&id)
            .ok_or_else(|| format!("Unknown intent: {id}"))?,
        None => match intents.active() {
            Some(intent) => intent,
            None => {
                // Rule 1: no work exists without an intent. A one-line
                // intent the person confirms (the work title) is created
                // and made active.
                let mut intent = intents.create(
                    title.trim().to_string(),
                    None,
                    Vec::new(),
                    Some("collaborative".to_string()),
                    None,
                    None,
                )?;
                auto_created = Some(intent.id.clone());
                if intents.active_id().as_deref() != Some(intent.id.as_str()) {
                    intent = match intents.set_active(&intent.id) {
                        Ok(intent) => intent,
                        Err(e) => {
                            let work = state.work.lock().unwrap_or_else(|e| e.into_inner());
                            let _ = intents.delete(&intent.id, &work);
                            return Err(e);
                        }
                    };
                }
                intent
            }
        },
    };
    let mut work = state.work.lock().unwrap_or_else(|e| e.into_inner());
    let created = (|| -> Result<WorkItem, String> {
        let mut item = work.add(title, Some(resolved.id.clone()))?;
        // Inheritance (rule 3): the work starts at the intent's autonomy.
        if resolved.autonomy != "collaborative" {
            item = work.set_autonomy(&item.id, &resolved.autonomy)?;
        }
        Ok(item)
    })();
    match created {
        Ok(item) => Ok(item),
        Err(e) => {
            if let Some(id) = auto_created {
                // The work save failed (and no work references the intent
                // yet, so delete refuses nothing): remove it again.
                let _ = intents.delete(&id, &work);
            }
            Err(e)
        }
    }
}

/// One local work item's preview row for the full work→task migration
/// (decision 6, Step 10): the proposed Loom task and every conflict or
/// decision it carries. This is a READ-ONLY preview — it never writes,
/// never calls Loom, and never migrates anything. The migration itself
/// stays an explicit, user-triggered, journaled action.
#[derive(Serialize)]
pub struct MigrationPreviewItem {
    pub id: String,
    pub title: String,
    pub status: String,
    pub autonomy: String,
    pub proposed_task_name: String,
    pub conflicts: Vec<String>,
    pub notes: Vec<String>,
}

#[derive(Serialize)]
pub struct MigrationPreview {
    pub items: Vec<MigrationPreviewItem>,
    pub total: usize,
    /// Rows with no conflicts and no open decisions.
    pub ready: usize,
    /// Rows carrying a conflict or an open decision.
    pub needs_decision: usize,
}

fn migration_task_name(title: &str) -> String {
    let mut slug: String = title
        .trim()
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    while slug.contains("--") {
        slug = slug.replace("--", "-");
    }
    slug.trim_matches('-').to_string()
}

/// The pure preview mapping: conflict detection only, no I/O (Step 10 —
/// "full migration is explicitly interactive and must never be silent").
fn build_migration_preview(items: &[WorkItem]) -> MigrationPreview {
    let mut rows: Vec<MigrationPreviewItem> = Vec::new();
    let mut seen: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut ready = 0usize;
    let mut needs = 0usize;
    for item in items {
        let mut conflicts: Vec<String> = Vec::new();
        let mut notes: Vec<String> = Vec::new();
        let name = migration_task_name(&item.title);
        if name.is_empty() {
            conflicts.push("No usable title — rename before migrating.".into());
        } else if let Some(owner) = seen.get(&name) {
            conflicts.push(format!("Task name \"{name}\" collides with \"{owner}\"."));
        } else {
            seen.insert(name.clone(), item.title.clone());
        }
        // Loom tasks have no autonomy field: the level stays LOCAL.
        notes.push(format!(
            "Autonomy \"{}\" stays local (Loom tasks carry no autonomy field).",
            item.autonomy
        ));
        // Decision 6: the intents/attention mapping is defined before
        // migrating — an open decision, never guessed here. It applies to
        // EVERY row today, which is why the preview separates "name-ready"
        // rows (ready) from conflict rows (needs_decision).
        notes.push("Intent/attention mapping awaits the decision-6 definition.".into());
        if conflicts.is_empty() {
            ready += 1;
        } else {
            needs += 1;
        }
        rows.push(MigrationPreviewItem {
            id: item.id.clone(),
            title: item.title.clone(),
            status: item.status.clone(),
            autonomy: item.autonomy.clone(),
            proposed_task_name: name,
            conflicts,
            notes,
        });
    }
    MigrationPreview {
        total: rows.len(),
        items: rows,
        ready,
        needs_decision: needs,
    }
}

#[tauri::command]
fn work_migration_preview(state: State<AppState>) -> MigrationPreview {
    let work = state.work.lock().unwrap_or_else(|e| e.into_inner());
    build_migration_preview(&work.items())
}

#[tauri::command]
fn set_work_status(id: String, status: String, state: State<AppState>) -> Result<WorkItem, String> {
    state
        .work
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .set_status(&id, &status)
}

/// The local autonomy admission rule (Rule 3), independent of Tauri
/// plumbing so the boundary is directly testable. A work item's level can
/// be tightened freely; raising it above its intent's ceiling, or raising
/// without a justification, is rejected. This governs LOCAL work metadata
/// only — Loom's runtime reads no autonomy level, and this gate is not,
/// and must not be presented as, server-side tool authorization.
fn autonomy_admission(
    from: &str,
    requested: &str,
    intent_autonomy: Option<&str>,
    justification: Option<&str>,
) -> Result<(), String> {
    let requested_rank =
        autonomy_rank(requested).ok_or_else(|| format!("Unknown autonomy level: {requested}"))?;
    let current_rank = autonomy_rank(from).unwrap_or(0);
    if let Some(intent) = intent_autonomy {
        let allowed = autonomy_rank(intent).unwrap_or(2);
        if requested_rank > allowed {
            return Err(format!(
                "Cannot raise this work item to \"{requested}\": its intent allows at most \"{intent}\". Loosen the intent's autonomy first, or pick a lower level for this work item."
            ));
        }
    }
    // Moving down (tightening) is always instant; moving up requires
    // justification — the system never grants itself more freedom.
    if requested_rank > current_rank {
        let just = justification.unwrap_or("").trim();
        if just.is_empty() {
            return Err(format!(
                "Raising autonomy from \"{from}\" to \"{requested}\" requires a justification — why is more freedom needed?"
            ));
        }
    }
    Ok(())
}

/// The governing policy for one execution request, resolved from STORED
/// records — never from a caller-supplied level string (QC-01/W-2
/// hardening: changing or omitting a frontend autonomy string cannot
/// override stored policy).
#[derive(Debug)]
pub(crate) struct ExecutionPolicy {
    /// Resolved autonomy level (for the wire's backend_config and the UI).
    pub level: String,
}

fn validate_stored_level(level: &str) -> Result<(), String> {
    if autonomy_rank(level).is_some() {
        Ok(())
    } else {
        Err(format!("The stored autonomy level \"{level}\" is invalid."))
    }
}

/// Resolve explicit ownership and apply the intent ceiling to stored work policy.
/// Unscoped execution is an explicit project-default action, allowed only when
/// there is no active intent. Missing ownership is never silently inferred.
pub(crate) fn resolve_execution_policy(
    work: &WorkStore,
    intents: &IntentStore,
    work_id: Option<&str>,
    intent_id: Option<&str>,
    unscoped: bool,
    session_id: Option<&str>,
    action: &str,
) -> Result<ExecutionPolicy, String> {
    if work_id.is_some_and(|id| id.trim().is_empty())
        || intent_id.is_some_and(|id| id.trim().is_empty())
    {
        return Err("Execution ownership contains an empty identifier. Reopen the work or intent and try again.".into());
    }
    if unscoped && (work_id.is_some() || intent_id.is_some()) {
        return Err("An execution cannot be both owned and unscoped.".into());
    }
    let items = work.items();
    // A known session cannot escape its work policy by omitting or changing ids.
    let session_owners: Vec<_> = session_id
        .filter(|id| !id.trim().is_empty())
        .map(|id| {
            items
                .iter()
                .filter(|w| w.session_id.as_deref() == Some(id))
                .collect()
        })
        .unwrap_or_default();
    if session_owners.len() > 1 {
        return Err("This session is linked to more than one work item. Correct its work links before executing.".into());
    }
    let linked_work = session_owners.first().copied();
    if let Some(linked) = linked_work {
        if work_id.is_some_and(|id| id != linked.id) || unscoped {
            return Err(format!(
                "This session belongs to work item \"{}\". Reopen that work item before executing.",
                linked.title
            ));
        }
    }
    let work_id = work_id.or_else(|| linked_work.map(|w| w.id.as_str()));
    let requested_intent = intent_id
        .map(|id| intents.get(id).ok_or_else(|| "The intent referenced by this request no longer exists. Reopen the intent and try again.".to_string()))
        .transpose()?;
    if let Some(intent) = &requested_intent {
        validate_stored_level(&intent.autonomy)?;
    }
    let (level, owner) = if let Some(id) = work_id {
        let item = items.iter().find(|w| w.id == id).ok_or_else(|| {
            "The work item referenced by this request no longer exists. Reopen the work item and try again.".to_string()
        })?;
        validate_stored_level(&item.autonomy)?;
        let parent = item.intent_id.as_deref().map(|id| {
            intents.get(id).ok_or_else(|| "The work item's intent no longer exists. Repair its intent link before executing.".to_string())
        }).transpose()?;
        if intent_id.is_some() && intent_id != item.intent_id.as_deref() {
            return Err("The requested intent does not own this work item. Reopen the work item and try again.".into());
        }
        if let Some(parent) = &parent {
            validate_stored_level(&parent.autonomy)?;
        }
        let ceiling = parent.as_ref();
        if let Some(intent) =
            ceiling.filter(|i| autonomy_rank(&i.autonomy) < autonomy_rank(&item.autonomy))
        {
            (
                intent.autonomy.clone(),
                format!(
                    "intent \"{}\" governing work item \"{}\"",
                    intent.statement, item.title
                ),
            )
        } else {
            (
                item.autonomy.clone(),
                format!("work item \"{}\"", item.title),
            )
        }
    } else if let Some(intent) = requested_intent {
        (intent.autonomy, format!("intent \"{}\"", intent.statement))
    } else {
        if !unscoped {
            return Err("Execution ownership is required. Select a work item or intent, or explicitly start an unscoped request.".into());
        }
        if intents.active_id().is_some() {
            return Err("An active intent exists. Execute under that intent instead of an unscoped request.".into());
        }
        (
            "collaborative".to_string(),
            "the project default (collaborative)".to_string(),
        )
    };
    if autonomy_rank(&level) == Some(0) {
        return Err(format!(
            "Manual autonomy forbids {action} under {owner}. Raise that autonomy to Assisted or higher to let the agent act — or do it by hand."
        ));
    }
    Ok(ExecutionPolicy { level })
}

impl AppState {
    pub(crate) fn admit_execution(
        &self,
        work_id: Option<&str>,
        intent_id: Option<&str>,
        unscoped: Option<bool>,
        session_id: Option<&str>,
        action: &str,
    ) -> Result<ExecutionPolicy, String> {
        // Match the mutation commands' lock order to avoid deadlocking the dial.
        let intents = self.intents.lock().unwrap_or_else(|e| e.into_inner());
        let work = self.work.lock().unwrap_or_else(|e| e.into_inner());
        resolve_execution_policy(
            &work,
            &intents,
            work_id,
            intent_id,
            unscoped.unwrap_or(false),
            session_id,
            action,
        )
    }
}

#[tauri::command]
fn set_work_autonomy(
    id: String,
    autonomy: String,
    justification: Option<String>,
    state: State<AppState>,
) -> Result<WorkItem, String> {
    // Lock order is ALWAYS intents first, then work (never the reverse).
    let intents = state.intents.lock().unwrap_or_else(|e| e.into_inner());
    let mut work = state.work.lock().unwrap_or_else(|e| e.into_inner());
    // Rule 3: a work item's autonomy can be tightened below its intent's
    // setting, never loosened above it without the person. Work items
    // with no intent (created before intents existed) are unaffected.
    let item = work
        .items()
        .into_iter()
        .find(|w| w.id == id)
        .ok_or_else(|| format!("Unknown work item: {id}"))?;
    let intent_autonomy = item
        .intent_id
        .as_deref()
        .and_then(|iid| intents.get(iid))
        .map(|i| i.autonomy.clone());
    autonomy_admission(
        &item.autonomy,
        &autonomy,
        intent_autonomy.as_deref(),
        justification.as_deref(),
    )?;
    let current_rank = autonomy_rank(&item.autonomy).unwrap_or(0);
    let requested_rank = autonomy_rank(&autonomy).unwrap_or(0);
    if requested_rank > current_rank {
        work.autonomy_history_push(
            &id,
            &autonomy,
            justification.as_deref().map(|s| s.trim().to_string()),
        )?;
    }
    work.set_autonomy(&id, &autonomy)
}

#[tauri::command]
fn set_work_session(
    id: String,
    session_id: Option<String>,
    state: State<AppState>,
) -> Result<WorkItem, String> {
    state
        .work
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .set_session(&id, session_id)
}

#[tauri::command]
fn set_work_success_criteria(
    id: String,
    criteria: Vec<String>,
    state: State<AppState>,
) -> Result<WorkItem, String> {
    state
        .work
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .set_success_criteria(&id, criteria)
}

#[tauri::command]
fn set_work_artifacts(
    id: String,
    artifact_ids: Vec<String>,
    state: State<AppState>,
) -> Result<WorkItem, String> {
    state
        .work
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .set_artifacts(&id, artifact_ids)
}

// ---------------------------------------------------------------------------
// Intents (the primary object: what the person wants, why, what "done"
// means, and how much freedom the system has). One intent owns many
// pieces of work; no work exists without an intent.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
struct IntentsList {
    active_intent_id: Option<String>,
    intents: Vec<Intent>,
}

#[tauri::command]
fn get_intents(state: State<AppState>) -> IntentsList {
    let (active_intent_id, intents) = state
        .intents
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .list();
    IntentsList {
        active_intent_id,
        intents,
    }
}

#[tauri::command]
fn create_intent(
    statement: String,
    why: Option<String>,
    acceptance: Vec<AcceptanceCriterion>,
    autonomy: Option<String>,
    max_rounds: Option<i32>,
    timeout_seconds: Option<i32>,
    state: State<AppState>,
) -> Result<Intent, String> {
    state
        .intents
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .create(
            statement,
            why,
            acceptance,
            autonomy,
            max_rounds,
            timeout_seconds,
        )
}

#[tauri::command]
fn update_intent(
    id: String,
    statement: Option<String>,
    why: Option<String>,
    autonomy: Option<String>,
    status: Option<String>,
    justification: Option<String>,
    max_rounds: Option<i32>,
    timeout_seconds: Option<i32>,
    state: State<AppState>,
) -> Result<Intent, String> {
    let updated = state
        .intents
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .update(
            &id,
            statement,
            why,
            autonomy.clone(),
            status,
            justification,
            max_rounds,
            timeout_seconds,
        )?;
    // If the intent's autonomy was lowered, tighten any work items that
    // now exceed the new ceiling. Moving down is instant — no justification
    // needed, and the system does it automatically to preserve the rule.
    if let Some(a) = &autonomy {
        let new_rank = autonomy_rank(a).unwrap_or(0);
        let mut work = state.work.lock().unwrap_or_else(|e| e.into_inner());
        // The intent itself already updated above; a failure to tighten
        // a work item must not hide behind a success, so collect the
        // failures and report them instead of swallowing them.
        let mut failures: Vec<String> = Vec::new();
        for item in work.items() {
            if item.intent_id.as_deref() == Some(&id) {
                let item_rank = autonomy_rank(&item.autonomy).unwrap_or(0);
                if item_rank > new_rank {
                    // Record the automatic tightening in the work item's
                    // history, so the change is visible, not silent.
                    if let Err(e) = work.autonomy_history_push(
                        &item.id,
                        a,
                        Some(
                            "Tightened automatically: the intent's autonomy was lowered."
                                .to_string(),
                        ),
                    ) {
                        failures.push(format!("{}: {e}", item.id));
                        continue;
                    }
                    if let Err(e) = work.set_autonomy(&item.id, a) {
                        failures.push(format!("{}: {e}", item.id));
                    }
                }
            }
        }
        if !failures.is_empty() {
            return Err(format!(
                "Intent updated, but some work items could not be tightened: {}",
                failures.join("; ")
            ));
        }
    }
    Ok(updated)
}

#[tauri::command]
fn set_intent_acceptance(
    id: String,
    criteria: Vec<AcceptanceCriterion>,
    state: State<AppState>,
) -> Result<Intent, String> {
    state
        .intents
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .set_acceptance(&id, criteria)
}

#[tauri::command]
fn set_active_intent(id: String, state: State<AppState>) -> Result<Intent, String> {
    state
        .intents
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .set_active(&id)
}

#[tauri::command]
fn delete_intent(id: String, state: State<AppState>) -> Result<bool, String> {
    // Lock order is ALWAYS intents first, then work (never the reverse):
    // delete refuses when work still references the intent.
    let mut intents = state.intents.lock().unwrap_or_else(|e| e.into_inner());
    let work = state.work.lock().unwrap_or_else(|e| e.into_inner());
    intents.delete(&id, &work)
}

// ---------------------------------------------------------------------------
// Experiments (local definitions; arms run through real Loom calls)
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_experiments(state: State<AppState>) -> Vec<Experiment> {
    state
        .experiments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .items()
}

#[tauri::command]
fn add_experiment(
    title: String,
    question: String,
    hypothesis: String,
    state: State<AppState>,
) -> Result<Experiment, String> {
    state
        .experiments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .add(title, question, hypothesis)
}

#[tauri::command]
fn add_experiment_arm(
    id: String,
    label: String,
    config: String,
    state: State<AppState>,
) -> Result<Experiment, String> {
    state
        .experiments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .add_arm(&id, label, config)
}

#[tauri::command]
fn set_experiment_arm_status(
    id: String,
    arm_id: String,
    status: String,
    state: State<AppState>,
) -> Result<Experiment, String> {
    state
        .experiments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .set_arm_status(&id, &arm_id, &status)
}

#[tauri::command]
fn set_experiment_arm_result(
    id: String,
    arm_id: String,
    result: String,
    state: State<AppState>,
) -> Result<Experiment, String> {
    state
        .experiments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .set_arm_result(&id, &arm_id, result)
}

#[tauri::command]
fn choose_experiment_arm(
    id: String,
    arm_id: String,
    state: State<AppState>,
) -> Result<Experiment, String> {
    state
        .experiments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .choose_arm(&id, &arm_id)
}

#[tauri::command]
fn clear_experiment_decision(id: String, state: State<AppState>) -> Result<Experiment, String> {
    state
        .experiments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear_decision(&id)
}

// ---------------------------------------------------------------------------
// Attention (derived locally from experiments awaiting a decision; Loom
// exposes no attention endpoint — collaboration.proto has no service)
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_attention(state: State<AppState>) -> Vec<AttentionItem> {
    // The Loom server does not expose attention items yet, but the
    // decisions already waiting in local experiments are real attention
    // items: an experiment with >= 2 finished arms and no decision.
    let experiments = state
        .experiments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .awaiting_decision();
    experiments
        .iter()
        .map(|exp| {
            let done = exp.arms.iter().filter(|a| a.status == "done").count();
            AttentionItem {
                id: format!("decision-{}", exp.id),
                kind: "decision".to_string(),
                title: format!("Decide: {}", exp.title),
                detail: format!(
                    "{done} arms finished and no winner picked yet — open the experiment to decide."
                ),
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Loom server: sessions + agents + chat
// ---------------------------------------------------------------------------

const LOOM_HTTP_URL: &str = "http://localhost:5006";

/// A Loom conversation session (the subset the IDE shows). Field names are
/// snake_case in this struct; the server may answer with either snake_case or
/// camelCase keys, so the aliases accept both.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub state: String,
    #[serde(default, alias = "agentId")]
    pub agent_id: String,
    #[serde(default, alias = "agentName")]
    pub agent_name: String,
    #[serde(default, alias = "updatedAt", deserialize_with = "de_i64")]
    pub updated_at: i64,
    #[serde(default, alias = "conversationCount")]
    pub conversation_count: i32,
    #[serde(
        default,
        rename(deserialize = "metadata", serialize = "project_id"),
        deserialize_with = "session_project_id"
    )]
    pub project_id: Option<String>,
}

fn session_project_id<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let metadata = Option::<HashMap<String, String>>::deserialize(deserializer)?;
    Ok(metadata.and_then(|m| {
        m.get("project_id")
            .filter(|id| !id.trim().is_empty())
            .cloned()
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Agent {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub error: String,
    #[serde(default, alias = "uptimeSeconds", deserialize_with = "de_i64")]
    pub uptime_seconds: i64,
    #[serde(default, alias = "activeSessions")]
    pub active_sessions: i32,
    #[serde(default, alias = "totalMessages", deserialize_with = "de_i64")]
    pub total_messages: i64,
}

#[derive(Debug, Deserialize)]
struct SessionsResponse {
    #[serde(default)]
    sessions: Vec<Session>,
}

#[derive(Debug, Deserialize)]
struct AgentsResponse {
    #[serde(default)]
    agents: Vec<Agent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryMessage {
    #[serde(default)]
    pub role: String,
    /// None when the JSON had no content (absent or null); Some("") is a recorded empty value.
    /// `decode_loom_history` applies Loom's proto3 rule first: an omitted key there is Some("").
    #[serde(default)]
    pub content: Option<String>,
    /// Unix seconds; 0 when Loom did not send one.
    #[serde(default, deserialize_with = "de_i64")]
    pub timestamp: i64,
    /// Declared by loom.proto but not filled in by Loom's history today.
    #[serde(default, alias = "toolCalls")]
    pub tool_calls: Vec<HistoryToolCall>,
    #[serde(default)]
    pub cost: Option<HistoryCost>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryToolCall {
    #[serde(default)]
    pub name: String,
    #[serde(default, alias = "argsJson")]
    pub args_json: String,
    #[serde(default, alias = "resultJson")]
    pub result_json: Option<String>,
    #[serde(default, alias = "durationMs", deserialize_with = "de_opt_i64")]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub success: bool,
    #[serde(default)]
    pub error: String,
}

/// CostInfo. A missing total stays None (unknown), never 0.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryCost {
    #[serde(default, alias = "totalCostUsd")]
    pub total_cost_usd: Option<f64>,
    #[serde(default, alias = "llmCost")]
    pub llm_cost: Option<HistoryLlmCost>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryLlmCost {
    #[serde(default, alias = "totalTokens", deserialize_with = "de_opt_i64")]
    pub total_tokens: Option<i64>,
    #[serde(default, alias = "inputTokens", deserialize_with = "de_opt_i64")]
    pub input_tokens: Option<i64>,
    #[serde(default, alias = "outputTokens", deserialize_with = "de_opt_i64")]
    pub output_tokens: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct HistoryResponse {
    #[serde(default)]
    messages: Vec<HistoryMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Workflow {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, rename = "type")]
    pub workflow_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowExecution {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub status: String,
    #[serde(default, alias = "startedAt", deserialize_with = "de_i64")]
    pub started_at: i64,
    #[serde(default, alias = "completedAt", deserialize_with = "de_i64")]
    pub completed_at: i64,
    #[serde(default)]
    pub error: String,
    /// The run's recorded output (`WorkflowResult`), when the server
    /// returns it. Ignored by older responses.
    #[serde(default)]
    pub result: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Artifact {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub purpose: String,
    #[serde(default)]
    pub source: String,
    #[serde(default, alias = "createdAt", deserialize_with = "de_i64")]
    pub created_at: i64,
    /// The session that produced this artifact, when the server reports it.
    /// Lets the UI show "what this work produced" instead of a global list.
    #[serde(default, alias = "sessionId")]
    pub session_id: String,
}

#[derive(Debug, Deserialize)]
struct WorkflowsResponse {
    #[serde(default)]
    workflows: Vec<Workflow>,
}

#[derive(Debug, Deserialize)]
struct ExecutionsResponse {
    #[serde(default)]
    executions: Vec<WorkflowExecution>,
}

#[derive(Debug, Deserialize)]
struct ArtifactsResponse {
    #[serde(default)]
    artifacts: Vec<Artifact>,
}

#[derive(Debug, Deserialize)]
struct ToolListResponse {
    #[serde(default)]
    tools: Vec<ToolDefinition>,
}

#[derive(Debug, Deserialize)]
struct ModelListResponse {
    #[serde(default)]
    models: Vec<ModelInfo>,
}

#[derive(Debug, Deserialize)]
struct ProviderListResponse {
    #[serde(default)]
    providers: Vec<ProviderEntry>,
    #[serde(default, alias = "activeProvider")]
    active_provider: String,
}

impl ProviderListResponse {
    fn into_entries(self) -> Vec<ProviderEntry> {
        self.providers
            .into_iter()
            .map(|mut entry| {
                entry.active =
                    !self.active_provider.is_empty() && entry.name == self.active_provider;
                entry
            })
            .collect()
    }
}

#[derive(Debug, Deserialize)]
struct GetArtifactResponse {
    #[serde(default)]
    artifact: Artifact,
}

#[derive(Debug, Deserialize)]
struct GetArtifactContentResponse {
    #[serde(default)]
    content: serde_json::Value,
    #[serde(default)]
    encoding: String,
}

impl GetArtifactContentResponse {
    fn decode(self) -> Result<String, String> {
        // protojson always base64-encodes bytes. The handler adds an inner
        // base64 layer for binary content, so that encoding needs two decodes.
        let encoded = match self.content {
            serde_json::Value::String(content) => content,
            // protojson omits an empty bytes field.
            serde_json::Value::Null => String::new(),
            _ => return Err("Artifact content had an unexpected format.".into()),
        };
        let mut bytes = decode_base64(&encoded)?;
        if self.encoding == "base64" {
            let inner = std::str::from_utf8(&bytes)
                .map_err(|e| format!("Invalid inner base64 content: {e}"))?;
            bytes = decode_base64(inner)?;
        }
        match String::from_utf8(bytes) {
            Ok(text) => Ok(text),
            Err(error) => Ok(encode_base64(error.as_bytes())),
        }
    }
}

// RFC 4648 standard alphabet, as emitted by Go's protojson and artifact handler.
const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn decode_base64(encoded: &str) -> Result<Vec<u8>, String> {
    let invalid = || "Artifact content contains invalid base64.".to_string();
    if encoded.len() % 4 != 0 {
        return Err(invalid());
    }
    let mut bytes = Vec::with_capacity(encoded.len() / 4 * 3);
    for (index, chunk) in encoded.as_bytes().chunks_exact(4).enumerate() {
        let padding = if chunk[2] == b'=' {
            2
        } else if chunk[3] == b'=' {
            1
        } else {
            0
        };
        if padding > 0 && (chunk[3] != b'=' || (index + 1) * 4 != encoded.len()) {
            return Err(invalid());
        }
        let mut value = 0u32;
        for (position, byte) in chunk.iter().enumerate() {
            let digit = if position >= 4 - padding {
                0
            } else {
                BASE64_ALPHABET
                    .iter()
                    .position(|candidate| candidate == byte)
                    .ok_or_else(invalid)? as u32
            };
            value = (value << 6) | digit;
        }
        // Padding must not hide nonzero trailing bits.
        if (padding == 2 && value & 0xffff != 0) || (padding == 1 && value & 0xff != 0) {
            return Err(invalid());
        }
        bytes.push((value >> 16) as u8);
        if padding < 2 {
            bytes.push((value >> 8) as u8);
        }
        if padding == 0 {
            bytes.push(value as u8);
        }
    }
    Ok(bytes)
}

fn encode_base64(bytes: &[u8]) -> String {
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let value = ((chunk[0] as u32) << 16)
            | ((chunk.get(1).copied().unwrap_or(0) as u32) << 8)
            | chunk.get(2).copied().unwrap_or(0) as u32;
        encoded.push(BASE64_ALPHABET[(value >> 18) as usize] as char);
        encoded.push(BASE64_ALPHABET[((value >> 12) & 63) as usize] as char);
        encoded.push(if chunk.len() > 1 {
            BASE64_ALPHABET[((value >> 6) & 63) as usize] as char
        } else {
            '='
        });
        encoded.push(if chunk.len() > 2 {
            BASE64_ALPHABET[(value & 63) as usize] as char
        } else {
            '='
        });
    }
    encoded
}

#[derive(Debug, Deserialize)]
struct SearchArtifactsResponse {
    #[serde(default)]
    artifacts: Vec<Artifact>,
}

/// Detailed session (GET /v1/sessions/{session_id}).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionDetail {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub backend: String,
    #[serde(default, alias = "createdAt", deserialize_with = "de_i64")]
    pub created_at: i64,
    #[serde(default, alias = "updatedAt", deserialize_with = "de_i64")]
    pub updated_at: i64,
    #[serde(default)]
    pub state: String,
    #[serde(default, alias = "totalCostUsd")]
    pub total_cost_usd: Option<f64>,
    #[serde(default, alias = "conversationCount")]
    pub conversation_count: i32,
    #[serde(default)]
    pub metadata: HashMap<String, String>,
    #[serde(default, alias = "agentId")]
    pub agent_id: String,
    #[serde(default, alias = "agentName")]
    pub agent_name: String,
    #[serde(default, alias = "startedAt")]
    pub started_at: String,
    #[serde(default, alias = "endedAt")]
    pub ended_at: String,
    #[serde(default, alias = "metadataStatus")]
    pub metadata_status: String,
    #[serde(default, alias = "artifactCount")]
    pub artifact_count: i32,
}

/// A tool definition from Loom (GET /v1/tools).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolDefinition {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, alias = "inputSchemaJson")]
    pub input_schema_json: String,
    #[serde(default, alias = "outputSchemaJson")]
    pub output_schema_json: String,
    #[serde(default)]
    pub backends: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub providers: Vec<String>,
}

/// An execution trace (GET /v1/traces/{trace_id}).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Trace {
    #[serde(default)]
    pub id: String,
    #[serde(default, alias = "sessionId")]
    pub session_id: String,
    #[serde(default, alias = "rootSpan")]
    pub root_span: Option<TraceSpan>,
    #[serde(default)]
    pub spans: Vec<TraceSpan>,
    #[serde(default, alias = "totalDurationMs", deserialize_with = "de_opt_i64")]
    pub total_duration_ms: Option<i64>,
    /// Trace.total_cost (CostInfo); None when Loom sent none.
    #[serde(default, alias = "totalCost")]
    pub total_cost: Option<HistoryCost>,
    /// Where this copy was read from, for the inspector: the connected Loom,
    /// the trace database (and which source in it), or the JSONL archive.
    /// Set by the Desktop, never by Loom.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub read_from: Option<String>,
}

/// A trace span. End time and duration are None when not recorded (an
/// open span), distinct from an explicit 0.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TraceSpan {
    #[serde(default)]
    pub id: String,
    #[serde(default, alias = "parentId")]
    pub parent_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, alias = "startTimeUs", deserialize_with = "de_i64")]
    pub start_time_us: i64,
    #[serde(default, alias = "endTimeUs", deserialize_with = "de_opt_i64")]
    pub end_time_us: Option<i64>,
    #[serde(default, alias = "durationUs", deserialize_with = "de_opt_i64")]
    pub duration_us: Option<i64>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub attributes: HashMap<String, String>,
    #[serde(default, deserialize_with = "de_null_default")]
    pub events: Vec<SpanEvent>,
}

/// A span event (loom.proto SpanEvent). Any event name is kept, known or
/// not; attribute values are kept as sent, including nested JSON.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpanEvent {
    #[serde(default, deserialize_with = "de_null_default")]
    pub name: String,
    #[serde(default, alias = "timestampUs", deserialize_with = "de_opt_i64")]
    pub timestamp_us: Option<i64>,
    #[serde(default, deserialize_with = "de_null_default")]
    pub attributes: serde_json::Map<String, serde_json::Value>,
}

/// An LLM model (GET /v1/models).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelInfo {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default, alias = "contextWindow")]
    pub context_window: i32,
    #[serde(default, alias = "costPer1mInputUsd")]
    pub cost_per_1m_input_usd: f64,
    #[serde(default, alias = "costPer1mOutputUsd")]
    pub cost_per_1m_output_usd: f64,
    #[serde(default)]
    pub available: bool,
    #[serde(default, alias = "maxOutputTokens")]
    pub max_output_tokens: i32,
    #[serde(default, alias = "isReasoning")]
    pub is_reasoning: bool,
    #[serde(default, alias = "showInDropdown")]
    pub show_in_dropdown: bool,
}

/// A named provider (GET /v1/providers).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderEntry {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub config: LLMConfig,
    /// Derived from ListProvidersResponse.active_provider, never from an entry.
    #[serde(skip_deserializing)]
    pub active: bool,
}

/// Provider fields used by the inspector from the nested LLMConfig message.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LLMConfig {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
}

/// Artifact stats (GET /v1/artifacts/stats).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactStats {
    #[serde(default, alias = "totalFiles")]
    pub total_files: i32,
    #[serde(default, alias = "totalSizeBytes", deserialize_with = "de_i64")]
    pub total_size_bytes: i64,
    #[serde(default, alias = "userFiles")]
    pub user_files: i32,
    #[serde(default, alias = "generatedFiles")]
    pub generated_files: i32,
    #[serde(default, alias = "deletedFiles")]
    pub deleted_files: i32,
}

/// Server configuration (GET /v1/server/config).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConfig {
    #[serde(default)]
    pub name: String,
    pub network: Option<NetworkConfig>,
    pub tls: Option<TlsConfig>,
    pub behavior: Option<ServerBehavior>,
    #[serde(default)]
    pub metadata: HashMap<String, String>,
    pub storage: Option<ServerStorageConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkConfig {
    #[serde(default, alias = "grpcAddress")]
    pub grpc_address: String,
    #[serde(default, alias = "httpAddress")]
    pub http_address: String,
    #[serde(default, alias = "httpEnabled")]
    pub http_enabled: bool,
    #[serde(default, alias = "reflectionEnabled")]
    pub reflection_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TlsConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerBehavior {
    #[serde(default, alias = "maxConcurrentRequests")]
    pub max_concurrent_requests: i32,
    #[serde(default, alias = "requestTimeoutSeconds")]
    pub request_timeout_seconds: i32,
    #[serde(default, alias = "gracefulShutdown")]
    pub graceful_shutdown: bool,
    #[serde(default, alias = "shutdownTimeoutSeconds")]
    pub shutdown_timeout_seconds: i32,
    #[serde(default, alias = "corsEnabled")]
    pub cors_enabled: bool,
    #[serde(default, alias = "corsAllowedOrigins")]
    pub cors_allowed_origins: Vec<String>,
}

/// Only the storage backend is shown; connection credentials stay out of the UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerStorageConfig {
    #[serde(default)]
    pub backend: String,
}

#[derive(Debug, Deserialize)]
struct StorageStatusResponse {
    status: StorageStatus,
}

/// Storage status (GET /v1/server/storage).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageStatus {
    #[serde(default)]
    pub backend: String,
    #[serde(default)]
    pub healthy: bool,
    #[serde(default)]
    pub error: String,
    #[serde(default, alias = "latencyMs", deserialize_with = "de_i64")]
    pub latency_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ExecuteWorkflowResponse {
    #[serde(default, alias = "executionId")]
    execution_id: String,
    /// The run's recorded output (`WorkflowResult`), when the server
    /// returns it with the execute response.
    #[serde(default)]
    result: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
struct LoomStatus {
    online: bool,
    url: String,
    detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ChatCard {
    title: String,
    detail: String,
}

#[derive(Debug, Clone, Serialize)]
struct ChatReply {
    text: String,
    source: String, // always "live" — there is no demo reply
    card: Option<ChatCard>,
    // The session the reply belongs to; set when the server reports one
    // (so a first message without a session adopts the auto-created one).
    session_id: Option<String>,
    // The trace id the server reports, when tracing is enabled — the
    // handle for the observability surface (GetTrace).
    trace_id: Option<String>,
    // The turn's cost from the server's CostInfo (USD). Missing cost is
    // unknown, never zero (QC-14/Step 6).
    cost_usd: Option<f64>,
}

/// Summarize the non-healthy components of a /v1/health body, if any.
fn component_errors(value: &serde_json::Value) -> String {
    let mut errs = Vec::new();
    if let Some(components) = value.get("components").and_then(|v| v.as_object()) {
        for (name, comp) in components {
            let st = comp.get("status").and_then(|v| v.as_str()).unwrap_or("");
            if st != "healthy" {
                let e = comp.get("error").and_then(|v| v.as_str()).unwrap_or(st);
                errs.push(format!("{name}: {e}"));
            }
        }
    }
    if errs.is_empty() {
        "see /v1/health".to_string()
    } else {
        errs.join("; ")
    }
}

#[tauri::command]
async fn get_loom_status() -> LoomStatus {
    // The real component check, not the static /health stub (which returns
    // 200 {"status":"healthy"} unconditionally). /v1/health pings each
    // configured LLM provider, so it gets a longer read timeout, and any
    // 2xx counts as "the server is up" regardless of the body shape.
    let result = tauri::async_runtime::spawn_blocking(|| {
        loom_http_raw("GET", "/v1/health", None, Duration::from_secs(30), &[])
    })
    .await;
    let (online, detail) = match result {
        Ok(Ok((status, payload))) if (200..300).contains(&status) => {
            match serde_json::from_slice::<serde_json::Value>(&payload) {
                Ok(value) => {
                    // The probe validates the body shape (§2.2.2): a 2xx
                    // without the health contract is not "up".
                    let has_contract = value.get("status").and_then(|v| v.as_str()).is_some();
                    if !has_contract {
                        (
                            false,
                            "Loom answered without a health body (missing status).".to_string(),
                        )
                    } else {
                        match value.get("status").and_then(|v| v.as_str()) {
                            Some("healthy") => (true, "Loom HTTP service is healthy.".to_string()),
                            Some("degraded") => (
                                true,
                                format!("Loom is degraded ({}).", component_errors(&value)),
                            ),
                            Some(other) => (
                                false,
                                format!("Loom reports {other}: {}.", component_errors(&value)),
                            ),
                            None => (true, "Loom HTTP service is up.".to_string()),
                        }
                    }
                }
                Err(_) => (
                    false,
                    "Loom HTTP service is up but its health body is unreadable.".to_string(),
                ),
            }
        }
        // A 401 is not "unavailable": the server is up but refused the
        // request, so the sphere must say auth, not "start the server".
        Ok(Ok((401, _))) => (
            false,
            "Loom refused the connection (HTTP 401). The server requires auth: set LOOM_SERVER_TOKEN and restart the IDE.".to_string(),
        ),
        // A set-but-invalid token is a configuration error, not downtime.
        Ok(Err(e)) if e.contains("LOOM_SERVER_TOKEN") => {
            (false, format!("Loom status check failed: {e}"))
        }
        _ => (
            false,
            "Loom is unavailable. Start looms serve --http-port 5006.".to_string(),
        ),
    };
    LoomStatus {
        online,
        url: LOOM_HTTP_URL.to_string(),
        detail,
    }
}

// Parse a `Content-Length` value out of an HTTP response head, if one is
// present and numeric. Returns None when the header is absent or invalid,
// in which case callers fall back to reading until EOF.
fn parse_content_length(head: &str) -> Option<usize> {
    head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        if name.trim().eq_ignore_ascii_case("content-length") {
            value.trim().parse().ok()
        } else {
            None
        }
    })
}

/// Raw HTTP request over a plain TCP connection, including chunked
/// responses from gRPC-gateway. Returns (status, body). The read has a
/// *total* deadline (not per-read) and a 16 MB size cap, so a server that
/// dribbles bytes cannot hold a worker forever and a runaway response
/// cannot grow memory without bound. Timeouts surface as a plain
/// "timed out" message instead of raw OS text.
///
/// Redirects are NEVER followed: this function issues exactly one request
/// on one connection and returns whatever status the peer answered,
/// including a 3xx, to the caller as-is — it never reads a `Location`
/// header and never issues a second request. A bearer token therefore
/// cannot leak to a redirect destination; see
/// `gateway_tests::redirect_response_is_not_followed_and_token_never_leaves_origin`.
/// The one retry in `loom_request_at` is not a redirect either: it re-issues
/// the same GET to the same address, and only after a connection-level
/// failure (refused/timed out) that produced no response at all.
/// The Loom server address: `LOOM_ADDR` overrides it (§2.2.4 — configurable
/// without recompiling); otherwise it comes from the backend's own settings
/// (`LOOM_SERVER_HOST`/`LOOM_SERVER_HTTP_PORT`, then `looms.yaml`), falling
/// back to 127.0.0.1:5006. See `backend::resolve_addr`.
pub(crate) fn loom_addr() -> String {
    std::env::var("LOOM_ADDR")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(backend::configured_addr)
}

/// The bearer token sent on the main Loom connection when the server runs
/// with required JWT auth. `LOOM_SERVER_TOKEN` is optional: when unset (or
/// empty) the IDE sends no Authorization header, preserving the legacy
/// auth-disabled / x-user-id behavior. A set-but-invalid token is a hard
/// error so a silently skipped header can't masquerade as "auth not needed".
/// Distinct from the feed credential (`LOOM_FEED_ACCESS_TOKEN`, feed_reader.rs)
/// and the trajectory credential (`LOOM_TRAJECTORY_TOKEN`,
/// trajectory_reader.rs): the three tokens are not unified.
pub(crate) fn loom_server_token() -> Result<Option<String>, String> {
    match std::env::var("LOOM_SERVER_TOKEN") {
        Ok(v) => {
            let token = v.trim().to_string();
            if token.is_empty() {
                return Ok(None);
            }
            // Printable ASCII only: a bearer token is a single opaque value and must
            // not contain CR/LF (header injection) or non-ASCII bytes.
            if !token.bytes().all(|b| b.is_ascii_graphic()) {
                return Err("LOOM_SERVER_TOKEN must contain only printable ASCII".into());
            }
            Ok(Some(token))
        }
        Err(_) => Ok(None),
    }
}

fn loom_http_raw(
    method: &str,
    path: &str,
    body: Option<String>,
    read_timeout: Duration,
    extra_headers: &[(&str, &str)],
) -> Result<(u16, Vec<u8>), String> {
    loom_http_raw_at_authed(
        &loom_addr(),
        method,
        path,
        body,
        read_timeout,
        extra_headers,
    )
}

/// `loom_http_raw` against an explicit `ip:port`, with NO Loom server
/// token. Hawk (a different service on 127.0.0.1:8080) and the feed reader
/// (which carries its own feed credential, or probes the public spec
/// unauthenticated) use this directly: the Loom server token must never be
/// sent to either of them.
pub(crate) fn loom_http_raw_at(
    addr: &str,
    method: &str,
    path: &str,
    body: Option<String>,
    read_timeout: Duration,
    extra_headers: &[(&str, &str)],
) -> Result<(u16, Vec<u8>), String> {
    loom_http_raw_at_inner(addr, method, path, body, read_timeout, extra_headers, None)
}

/// `loom_http_raw_at` for the Loom server itself: sends
/// `Authorization: Bearer <token>` from `loom_server_token()` when set.
/// A set-but-invalid token is a hard error, never a silently omitted header.
fn loom_http_raw_at_authed(
    addr: &str,
    method: &str,
    path: &str,
    body: Option<String>,
    read_timeout: Duration,
    extra_headers: &[(&str, &str)],
) -> Result<(u16, Vec<u8>), String> {
    let token = loom_server_token()?;
    loom_http_raw_at_inner(
        addr,
        method,
        path,
        body,
        read_timeout,
        extra_headers,
        token.as_deref(),
    )
}

fn loom_http_raw_at_inner(
    addr: &str,
    method: &str,
    path: &str,
    body: Option<String>,
    read_timeout: Duration,
    extra_headers: &[(&str, &str)],
    server_token: Option<&str>,
) -> Result<(u16, Vec<u8>), String> {
    let addr = addr.to_string();
    let mut stream = TcpStream::connect_timeout(&addr.parse().unwrap(), Duration::from_secs(2))
        .map_err(|e| {
            format!("Loom is unavailable at {addr}. Start looms serve --http-port 5006. {e}")
        })?;
    stream
        .set_read_timeout(Some(read_timeout))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| e.to_string())?;
    let body = body.unwrap_or_default();
    let mut headers = String::from("Content-Type: application/json\r\n");
    if let Some(token) = server_token {
        headers.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    for (name, value) in extra_headers {
        headers.push_str(name);
        headers.push_str(": ");
        headers.push_str(value);
        headers.push_str("\r\n");
    }
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;
    const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
    let started = Instant::now();
    let mut raw = Vec::new();
    let mut buf = [0u8; 65536];
    loop {
        if started.elapsed() > read_timeout {
            return Err(format!(
                "Loom request timed out after {}s.",
                read_timeout.as_secs()
            ));
        }
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() > MAX_RESPONSE_BYTES {
                    return Err("Loom response exceeded 16 MB.".to_string());
                }
                // Stop as soon as the whole body is here: with a
                // Content-Length the server need not close the
                // connection first. Chunked bodies have no usable
                // length, so they still read to EOF.
                if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&raw[..end]);
                    if !head
                        .to_ascii_lowercase()
                        .contains("transfer-encoding: chunked")
                    {
                        if let Some(len) = parse_content_length(&head) {
                            if raw.len() >= end + 4 + len {
                                break;
                            }
                        }
                    }
                }
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::TimedOut
                    || e.kind() == std::io::ErrorKind::WouldBlock =>
            {
                return Err(format!(
                    "Loom request timed out after {}s.",
                    read_timeout.as_secs()
                ));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("Invalid HTTP response")?;
    let head = String::from_utf8_lossy(&raw[..header_end]);
    let status: u16 = head
        .split_whitespace()
        .nth(1)
        .and_then(|v| v.parse().ok())
        .ok_or("Invalid HTTP status")?;
    let mut payload = raw[header_end + 4..].to_vec();
    if head
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked")
    {
        let mut decoded = Vec::new();
        let mut rest = payload.as_slice();
        loop {
            let end = rest
                .windows(2)
                .position(|w| w == b"\r\n")
                .ok_or("Invalid chunk header")?;
            let header = std::str::from_utf8(&rest[..end]).map_err(|e| e.to_string())?;
            let size = usize::from_str_radix(header.split(';').next().unwrap_or("").trim(), 16)
                .map_err(|e| e.to_string())?;
            if size == 0 {
                break;
            }
            rest = &rest[end + 2..];
            if size > rest.len().saturating_sub(2) {
                return Err("Incomplete HTTP chunk".into());
            }
            decoded.extend_from_slice(&rest[..size]);
            rest = &rest[size + 2..];
        }
        payload = decoded;
    }
    Ok((status, payload))
}

/// JSON request to the Loom gateway: status is checked *before* parsing, so
/// a non-2xx error with an empty or non-JSON body reports its status instead
/// of a misleading parse error.
fn loom_request(
    method: &str,
    path: &str,
    body: Option<String>,
) -> Result<serde_json::Value, String> {
    loom_request_with_headers(method, path, body, &[])
}

/// `loom_request` with extra request headers. Used by the weave path to
/// assert the slot origin: absent the header the server classifies every
/// turn as BATCH and it queues at the admission door when the active-turn
/// ceiling is reached (issue 013).
fn loom_request_with_headers(
    method: &str,
    path: &str,
    body: Option<String>,
    extra_headers: &[(&str, &str)],
) -> Result<serde_json::Value, String> {
    loom_request_at(&loom_addr(), method, path, body, extra_headers)
}

/// `loom_request_with_headers` against an explicit `ip:port`. The trace
/// source uses it with a loopback-checked address so traces can be read from
/// a second local Loom while chat stays on `LOOM_ADDR`.
fn loom_request_at(
    addr: &str,
    method: &str,
    path: &str,
    body: Option<String>,
    extra_headers: &[(&str, &str)],
) -> Result<serde_json::Value, String> {
    let read_timeout = Duration::from_secs(if body.is_some() { 180 } else { 4 });
    // One retry for transient connection failures on idempotent GETs only
    // (§2.2.5); a failed POST is never replayed — it may have executed.
    let first = loom_http_raw_at_authed(
        addr,
        method,
        path,
        body.clone(),
        read_timeout,
        extra_headers,
    );
    let (status, payload) = match first {
        Err(e)
            if method == "GET" && (e.contains("Connection refused") || e.contains("timed out")) =>
        {
            std::thread::sleep(Duration::from_millis(500));
            loom_http_raw_at_authed(addr, method, path, body, read_timeout, extra_headers)
                .map_err(|_| e)?
        }
        other => other?,
    };
    if status == 204 {
        return Ok(serde_json::Value::Null);
    }
    if !(200..300).contains(&status) {
        if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&payload) {
            let msg = value
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("Request failed");
            return Err(format!("Loom returned HTTP {status}: {msg}"));
        }
        let snippet: String = String::from_utf8_lossy(&payload)
            .chars()
            .take(200)
            .collect();
        return Err(format!("Loom returned HTTP {status}: {snippet}"));
    }
    serde_json::from_slice(&payload).map_err(|e| format!("Invalid Loom response: {e}"))
}

#[tauri::command]
async fn list_sessions() -> Result<Vec<Session>, String> {
    let value = tauri::async_runtime::spawn_blocking(|| {
        loom_request("GET", "/v1/sessions?limit=500", None)
    })
    .await
    .map_err(|e| e.to_string())??;
    let resp: SessionsResponse =
        serde_json::from_value(value).map_err(|e| format!("Unexpected sessions response: {e}"))?;
    Ok(resp.sessions)
}

#[tauri::command]
async fn create_session(name: Option<String>, agent_id: Option<String>) -> Result<Session, String> {
    let mut obj = serde_json::Map::new();
    if let Some(n) = name {
        if !n.trim().is_empty() {
            obj.insert("name".into(), n.into());
        }
    }
    if let Some(a) = agent_id {
        if !a.trim().is_empty() {
            obj.insert("agentId".into(), a.into());
        }
    }
    let body = serde_json::Value::Object(obj).to_string();
    let value = tauri::async_runtime::spawn_blocking(move || {
        loom_request("POST", "/v1/sessions", Some(body))
    })
    .await
    .map_err(|e| e.to_string())??;
    serde_json::from_value(value).map_err(|e| format!("Unexpected session response: {e}"))
}

#[tauri::command]
async fn list_agents() -> Result<Vec<Agent>, String> {
    let value = tauri::async_runtime::spawn_blocking(|| loom_request("GET", "/v1/agents", None))
        .await
        .map_err(|e| e.to_string())??;
    let resp: AgentsResponse =
        serde_json::from_value(value).map_err(|e| format!("Unexpected agents response: {e}"))?;
    Ok(resp.agents)
}

#[tauri::command]
async fn get_session_history(session_id: String) -> Result<Vec<HistoryMessage>, String> {
    if session_id.trim().is_empty() {
        return Err("No session selected.".to_string());
    }
    let value = tauri::async_runtime::spawn_blocking(move || {
        loom_request(
            "GET",
            &format!("/v1/sessions/{}/history", percent_encode(&session_id)),
            None,
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    decode_loom_history(value)
}

/// Decodes a Loom `GetSessionHistory` HTTP response. `loom.v1.Message.content`
/// is a proto3 `string` without presence and the gateway's protojson marshaler
/// omits it when it is "", so on this wire an absent key is Loom's recorded
/// empty string, not missing data. An explicit `null` (never emitted by Loom)
/// stays None, i.e. "no result recorded".
fn decode_loom_history(mut value: serde_json::Value) -> Result<Vec<HistoryMessage>, String> {
    if let Some(messages) = value.get_mut("messages").and_then(|m| m.as_array_mut()) {
        for message in messages.iter_mut().filter_map(|m| m.as_object_mut()) {
            message
                .entry("content")
                .or_insert_with(|| serde_json::Value::String(String::new()));
        }
    }
    let resp: HistoryResponse =
        serde_json::from_value(value).map_err(|e| format!("Unexpected history response: {e}"))?;
    Ok(resp.messages)
}

#[tauri::command]
async fn list_workflows() -> Result<Vec<Workflow>, String> {
    let value = tauri::async_runtime::spawn_blocking(|| loom_request("GET", "/v1/workflows", None))
        .await
        .map_err(|e| e.to_string())??;
    let resp: WorkflowsResponse =
        serde_json::from_value(value).map_err(|e| format!("Unexpected workflows response: {e}"))?;
    Ok(resp.workflows)
}

#[tauri::command]
async fn execute_workflow(
    workflow_ref: String,
    work_id: Option<String>,
    intent_id: Option<String>,
    unscoped: Option<bool>,
    state: State<'_, AppState>,
) -> Result<ExecuteWorkflowResponse, String> {
    if workflow_ref.trim().is_empty() {
        return Err("No workflow selected.".to_string());
    }
    {
        state.admit_execution(
            work_id.as_deref(),
            intent_id.as_deref(),
            unscoped,
            None,
            "workflow runs",
        )?;
    }
    let body = serde_json::json!({ "workflowRef": workflow_ref }).to_string();
    let value = tauri::async_runtime::spawn_blocking(move || {
        loom_request("POST", "/v1/workflows:execute", Some(body))
    })
    .await
    .map_err(|e| e.to_string())??;
    // The full response, including `result` when the server returns it, so
    // the UI can show the run's actual output instead of re-listing.
    serde_json::from_value(value).map_err(|e| format!("Unexpected execute response: {e}"))
}

/// Fetch one execution (for polling the run just started instead of
/// re-listing everything).
#[tauri::command]
async fn get_workflow_execution(execution_id: String) -> Result<WorkflowExecution, String> {
    if execution_id.trim().is_empty() {
        return Err("No execution selected.".to_string());
    }
    let value = tauri::async_runtime::spawn_blocking(move || {
        loom_request(
            "GET",
            &format!(
                "/v1/workflows/executions/{}",
                percent_encode(execution_id.trim())
            ),
            None,
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    serde_json::from_value(value).map_err(|e| format!("Unexpected execution response: {e}"))
}

#[tauri::command]
async fn list_workflow_executions() -> Result<Vec<WorkflowExecution>, String> {
    let value = tauri::async_runtime::spawn_blocking(|| {
        loom_request("GET", "/v1/workflows/executions?limit=500", None)
    })
    .await
    .map_err(|e| e.to_string())??;
    let resp: ExecutionsResponse = serde_json::from_value(value)
        .map_err(|e| format!("Unexpected executions response: {e}"))?;
    Ok(resp.executions)
}

#[tauri::command]
async fn list_artifacts(session_id: Option<String>) -> Result<Vec<Artifact>, String> {
    // The server caps unfiltered lists at 50 rows; ask for more, and scope
    // to one session when the caller passes one ("what this work produced").
    let mut path = "/v1/artifacts?limit=200".to_string();
    if let Some(s) = session_id {
        if !s.trim().is_empty() {
            path.push_str(&format!("&session_id={}", percent_encode(s.trim())));
        }
    }
    let value = tauri::async_runtime::spawn_blocking(move || loom_request("GET", &path, None))
        .await
        .map_err(|e| e.to_string())??;
    let resp: ArtifactsResponse =
        serde_json::from_value(value).map_err(|e| format!("Unexpected artifacts response: {e}"))?;
    Ok(resp.artifacts)
}

/// Get details of a single session (GET /v1/sessions/{session_id}).
#[tauri::command]
async fn get_session(session_id: String) -> Result<SessionDetail, String> {
    if session_id.trim().is_empty() {
        return Err("No session selected.".to_string());
    }
    let value = tauri::async_runtime::spawn_blocking(move || {
        loom_request(
            "GET",
            &format!("/v1/sessions/{}", percent_encode(&session_id)),
            None,
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    serde_json::from_value(value).map_err(|e| format!("Unexpected session response: {e}"))
}

/// List all registered tools (GET /v1/tools).
#[tauri::command]
async fn list_tools() -> Result<Vec<ToolDefinition>, String> {
    let value = tauri::async_runtime::spawn_blocking(|| loom_request("GET", "/v1/tools", None))
        .await
        .map_err(|e| e.to_string())??;
    let resp: ToolListResponse =
        serde_json::from_value(value).map_err(|e| format!("Unexpected tools response: {e}"))?;
    Ok(resp.tools)
}

/// Get an execution trace from Loom, a loopback source, or the selected archive.
#[tauri::command]
async fn get_trace(
    app: AppHandle,
    trace_id: String,
    source: Option<String>,
) -> Result<Trace, String> {
    if trace_id.trim().is_empty() {
        return Err("No trace ID provided.".to_string());
    }
    if source.as_deref() == Some("archive") {
        let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
        return tauri::async_runtime::spawn_blocking(move || {
            trace_index::archived_trace(&data, &trace_id)
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    let addr = match source.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => trace_index::trace_source_addr(raw)?,
        None => loom_addr(),
    };
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        match loom_request_at(
            &addr,
            "GET",
            &format!("/v1/traces/{}", percent_encode(&trace_id)),
            None,
            &[],
        ) {
            Ok(value) => {
                let mut trace: Trace = serde_json::from_value(value.clone())
                    .map_err(|e| format!("Unexpected trace response: {e}"))?;
                trace.read_from = Some(format!("connected Loom ({addr})"));
                // Keep a copy that survives Loom restarts and its in-memory
                // trace limit. Best-effort and off this request's path.
                trace_db::capture_live_in_background(data, addr, value);
                Ok(trace)
            }
            // Loom cannot serve it (offline, or no longer holds it): a copy
            // this installation captured earlier answers instead. Refusals
            // (401/403) are returned as they are.
            Err(e) if trace_db::live_fallback_allowed(&e) => {
                match trace_db::live_trace(&data, &addr, &trace_id) {
                    Ok(Some(trace)) => Ok(trace),
                    _ => Err(e),
                }
            }
            Err(e) => Err(e),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Get details of a single agent (GET /v1/agents/{agent_id}).
#[tauri::command]
async fn get_agent(agent_id: String) -> Result<Agent, String> {
    if agent_id.trim().is_empty() {
        return Err("No agent selected.".to_string());
    }
    let value = tauri::async_runtime::spawn_blocking(move || {
        loom_request(
            "GET",
            &format!("/v1/agents/{}", percent_encode(&agent_id)),
            None,
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    serde_json::from_value(value).map_err(|e| format!("Unexpected agent response: {e}"))
}

/// List available LLM models (GET /v1/models).
#[tauri::command]
async fn list_models() -> Result<Vec<ModelInfo>, String> {
    let value = tauri::async_runtime::spawn_blocking(|| loom_request("GET", "/v1/models", None))
        .await
        .map_err(|e| e.to_string())??;
    let resp: ModelListResponse =
        serde_json::from_value(value).map_err(|e| format!("Unexpected models response: {e}"))?;
    Ok(resp.models)
}

/// List named LLM providers (GET /v1/providers).
#[tauri::command]
async fn list_providers() -> Result<Vec<ProviderEntry>, String> {
    let value = tauri::async_runtime::spawn_blocking(|| loom_request("GET", "/v1/providers", None))
        .await
        .map_err(|e| e.to_string())??;
    let resp: ProviderListResponse =
        serde_json::from_value(value).map_err(|e| format!("Unexpected providers response: {e}"))?;
    Ok(resp.into_entries())
}

/// Switch the LLM model for a session (POST /v1/sessions/{session_id}:switch-model).
#[tauri::command]
async fn switch_model(
    session_id: String,
    agent_id: Option<String>,
    provider: Option<String>,
    model: Option<String>,
) -> Result<serde_json::Value, String> {
    if session_id.trim().is_empty() {
        return Err("No session selected.".to_string());
    }
    let provider = provider
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty());
    let model = model
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty());
    if provider.is_none() && model.is_none() {
        return Err("Choose a provider, a model, or both before switching.".to_string());
    }
    let mut obj = serde_json::Map::new();
    if let Some(a) = agent_id
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty())
    {
        // The authoritative owner agent (QC-21): the switch applies at the
        // agent level, so it must name whose configuration changes.
        obj.insert("agentId".into(), a.into());
    }
    if let Some(p) = provider {
        obj.insert("provider".into(), p.into());
    }
    if let Some(m) = model {
        obj.insert("model".into(), m.into());
    }
    let body = serde_json::Value::Object(obj).to_string();
    let value = tauri::async_runtime::spawn_blocking(move || {
        loom_request(
            "POST",
            &format!("/v1/sessions/{}:switch-model", percent_encode(&session_id)),
            Some(body),
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    // SwitchModelResponse { success, previous_model, new_model, message }:
    // a 200 with success=false is still a rejection.
    if value.get("success").and_then(|v| v.as_bool()) == Some(false) {
        return Err(value
            .get("message")
            .or_else(|| value.get("error"))
            .and_then(|m| m.as_str())
            .unwrap_or("Loom rejected the model switch.")
            .to_string());
    }
    Ok(value)
}

/// Get artifact details (GET /v1/artifacts/{id}).
#[tauri::command]
async fn get_artifact(artifact_id: String) -> Result<Artifact, String> {
    if artifact_id.trim().is_empty() {
        return Err("No artifact selected.".to_string());
    }
    let value = tauri::async_runtime::spawn_blocking(move || {
        loom_request(
            "GET",
            &format!("/v1/artifacts/{}", percent_encode(&artifact_id)),
            None,
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    let resp: GetArtifactResponse =
        serde_json::from_value(value).map_err(|e| format!("Unexpected artifact response: {e}"))?;
    Ok(resp.artifact)
}

/// Read artifact file content (GET /v1/artifacts/{id}/content).
#[tauri::command]
async fn get_artifact_content(
    artifact_id: String,
    encoding: Option<String>,
) -> Result<String, String> {
    if artifact_id.trim().is_empty() {
        return Err("No artifact selected.".to_string());
    }
    let mut path = format!("/v1/artifacts/{}/content", percent_encode(&artifact_id));
    if let Some(e) = encoding {
        if !e.trim().is_empty() {
            path.push_str(&format!("?encoding={}", percent_encode(&e)));
        }
    }
    let value = tauri::async_runtime::spawn_blocking(move || loom_request("GET", &path, None))
        .await
        .map_err(|e| e.to_string())??;
    let resp: GetArtifactContentResponse = serde_json::from_value(value)
        .map_err(|e| format!("Unexpected artifact content response: {e}"))?;
    resp.decode()
}

/// Search artifacts (GET /v1/artifacts:search).
#[tauri::command]
async fn search_artifacts(query: String) -> Result<Vec<Artifact>, String> {
    if query.trim().is_empty() {
        return Err("No search query provided.".to_string());
    }
    let path = format!(
        "/v1/artifacts:search?query={}&limit=200",
        percent_encode(&query.trim())
    );
    let value = tauri::async_runtime::spawn_blocking(move || loom_request("GET", &path, None))
        .await
        .map_err(|e| e.to_string())??;
    let resp: SearchArtifactsResponse =
        serde_json::from_value(value).map_err(|e| format!("Unexpected search response: {e}"))?;
    Ok(resp.artifacts)
}

/// Get artifact storage statistics (GET /v1/artifacts/stats).
#[tauri::command]
async fn get_artifact_stats() -> Result<ArtifactStats, String> {
    let value =
        tauri::async_runtime::spawn_blocking(|| loom_request("GET", "/v1/artifacts/stats", None))
            .await
            .map_err(|e| e.to_string())??;
    serde_json::from_value(value).map_err(|e| format!("Unexpected artifact stats response: {e}"))
}

/// Get server configuration (GET /v1/server/config).
#[tauri::command]
async fn get_server_config() -> Result<ServerConfig, String> {
    let value =
        tauri::async_runtime::spawn_blocking(|| loom_request("GET", "/v1/server/config", None))
            .await
            .map_err(|e| e.to_string())??;
    serde_json::from_value(value).map_err(|e| format!("Unexpected server config response: {e}"))
}

/// Get storage backend status (GET /v1/server/storage).
#[tauri::command]
async fn get_storage_status() -> Result<StorageStatus, String> {
    let value =
        tauri::async_runtime::spawn_blocking(|| loom_request("GET", "/v1/server/storage", None))
            .await
            .map_err(|e| e.to_string())??;
    let resp: StorageStatusResponse = serde_json::from_value(value)
        .map_err(|e| format!("Unexpected storage status response: {e}"))?;
    Ok(resp.status)
}

/// Build the unary weave request body. The grpc-gateway decodes with
/// protojson, so these keys are camelCase (`sessionId`, `agentId`,
/// `maxRounds`, `timeoutSeconds`, `enableTrace`) — the mirror of the
/// snake_case stream body in `loom_stream.rs`. Blank optionals are omitted;
/// budget values only travel when positive (None/0 = server default).
fn weave_unary_body(
    message: &str,
    session_id: Option<&str>,
    agent_id: Option<&str>,
    context: Option<&HashMap<String, String>>,
    max_rounds: Option<i32>,
    timeout_seconds: Option<i32>,
    autonomy: Option<&str>,
) -> serde_json::Map<String, serde_json::Value> {
    let mut obj = serde_json::Map::new();
    obj.insert("query".into(), message.into());
    if let Some(s) = session_id.filter(|s| !s.trim().is_empty()) {
        obj.insert("sessionId".into(), s.into());
    }
    if let Some(a) = agent_id.filter(|a| !a.trim().is_empty()) {
        obj.insert("agentId".into(), a.into());
    }
    if let Some(r) = max_rounds.filter(|&v| v > 0) {
        obj.insert("maxRounds".into(), serde_json::json!(r));
    }
    if let Some(t) = timeout_seconds.filter(|&v| v > 0) {
        obj.insert("timeoutSeconds".into(), serde_json::json!(t));
    }
    if let Some(c) = context {
        if !c.is_empty() {
            obj.insert("context".into(), serde_json::json!(c));
        }
    }
    // The governing autonomy level rides in backend_config so a patched
    // Loom runtime can hold or refuse tool calls per level (QC-01/W-2,
    // 17-autonomy-enforcement.md). protojson camelCases the map field.
    if let Some(a) = autonomy {
        obj.insert("backendConfig".into(), serde_json::json!({ "autonomy": a }));
    }
    obj.insert("enableTrace".into(), serde_json::Value::Bool(true));
    obj
}

#[tauri::command]
async fn ask_loom(
    message: String,
    session_id: Option<String>,
    agent_id: Option<String>,
    context: Option<HashMap<String, String>>,
    max_rounds: Option<i32>,
    timeout_seconds: Option<i32>,
    work_id: Option<String>,
    intent_id: Option<String>,
    unscoped: Option<bool>,
    state: State<'_, AppState>,
) -> Result<ChatReply, String> {
    if message.trim().is_empty() {
        return Err("Enter a message first.".into());
    }
    // Authoritative admission: the stored records decide, not the caller
    // (QC-01/W-2 hardening). Manual is rejected before any network work.
    // Guards are scoped so no store lock crosses the await below.
    let policy = {
        state.admit_execution(
            work_id.as_deref(),
            intent_id.as_deref(),
            unscoped,
            session_id.as_deref(),
            "agent chat",
        )?
    };
    let body = serde_json::Value::Object(weave_unary_body(
        &message,
        session_id.as_deref(),
        agent_id.as_deref(),
        context.as_ref(),
        max_rounds,
        timeout_seconds,
        Some(&policy.level),
    ))
    .to_string();
    tauri::async_runtime::spawn_blocking(move || {
        // Interactive slot origin: a human is waiting on this turn, so it
        // must bypass the batch admission door (issue 013).
        let value = loom_request_with_headers(
            "POST",
            "/v1/weave",
            Some(body),
            &[("X-Loom-Slot-Origin", "interactive")],
        )?;
        let text = ["text", "response", "content", "reply", "message"]
            .iter()
            .find_map(|key| {
                value
                    .get(key)
                    .and_then(|v| v.as_str())
                    .filter(|v| !v.trim().is_empty())
            })
            .ok_or("Loom returned an empty response. Check its agent configuration.")?;
        let session_id = value
            .get("session_id")
            .or_else(|| value.get("sessionId"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string());
        let trace_id = value
            .get("trace_id")
            .or_else(|| value.get("traceId"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string());
        // WeaveResponse.cost (CostInfo.total_cost_usd); protojson emits
        // camelCase, the SSE handler snake_case — accept both at the
        // boundary. Absent cost stays None (unknown), never 0.
        let cost_usd = value.get("cost").and_then(|c| {
            c.get("totalCostUsd")
                .or_else(|| c.get("total_cost_usd"))
                .and_then(|v| v.as_f64())
        });
        Ok(ChatReply {
            text: text.into(),
            source: "live".into(),
            card: None,
            session_id,
            trace_id,
            cost_usd,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Workspace explorer (local filesystem; independent of the Loom server)
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_workspace(state: State<AppState>) -> WorkspaceInfo {
    state
        .workspace
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .info()
}

#[tauri::command]
fn open_workspace(path: String, state: State<AppState>) -> Result<WorkspaceInfo, String> {
    state
        .workspace
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .open(&path)
}

#[derive(Debug, Clone, Serialize)]
struct DirEntry {
    name: String,
    path: String,
    is_dir: bool,
}

/// List a directory's entries: directories first, then files, each
/// alphabetically. Include dotfiles so files such as .gitignore are visible.
fn list_dir_entries(dir: &Path) -> Result<Vec<DirEntry>, String> {
    let read = std::fs::read_dir(dir).map_err(|e| format!("Cannot read {}: {e}", dir.display()))?;
    let mut out: Vec<DirEntry> = Vec::new();
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        out.push(DirEntry {
            name,
            path: path.display().to_string(),
            is_dir: path.is_dir(),
        });
    }
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

#[tauri::command]
fn list_workspace(state: State<AppState>) -> Result<Vec<DirEntry>, String> {
    list_dir_entries(
        state
            .workspace
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .root(),
    )
}

#[tauri::command]
fn list_directory(path: String, state: State<AppState>) -> Result<Vec<DirEntry>, String> {
    let workspace = state.workspace.lock().unwrap_or_else(|e| e.into_inner());
    let target = workspace::resolve(workspace.root(), &path)?;
    if !target.is_dir() {
        return Err(format!("Not a directory: {}", target.display()));
    }
    list_dir_entries(&target)
}

/// Create a single entry without replacing anything that already exists.
fn create_workspace_entry_at(
    root: &Path,
    parent: &str,
    name: &str,
    is_dir: bool,
) -> Result<DirEntry, String> {
    let name = name.trim();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
    {
        return Err(
            "Enter a file or folder name without path separators or control characters.".into(),
        );
    }
    let root = root
        .canonicalize()
        .map_err(|e| format!("Workspace not found: {e}"))?;
    let requested = Path::new(parent);
    let parent = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        root.join(requested)
    };
    let parent = parent
        .canonicalize()
        .map_err(|e| format!("Cannot open destination folder: {e}"))?;
    if !parent.starts_with(&root) {
        return Err("Destination is outside the workspace.".into());
    }
    if !parent.is_dir() {
        return Err("Destination is not a folder.".into());
    }
    let target = parent.join(name);
    let result = if is_dir {
        std::fs::create_dir(&target)
    } else {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map(|_| ())
    };
    result.map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            format!("An entry named \"{name}\" already exists in this folder.")
        } else {
            format!("Could not create \"{name}\": {e}")
        }
    })?;
    Ok(DirEntry {
        name: name.into(),
        path: target.display().to_string(),
        is_dir,
    })
}

#[tauri::command]
fn create_workspace_file(
    parent: String,
    name: String,
    state: State<AppState>,
) -> Result<DirEntry, String> {
    create_workspace_entry_at(
        state
            .workspace
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .root(),
        &parent,
        &name,
        false,
    )
}

#[tauri::command]
fn create_workspace_directory(
    parent: String,
    name: String,
    state: State<AppState>,
) -> Result<DirEntry, String> {
    create_workspace_entry_at(
        state
            .workspace
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .root(),
        &parent,
        &name,
        true,
    )
}

#[tauri::command]
fn read_file(path: String, state: State<AppState>) -> Result<String, String> {
    let workspace = state.workspace.lock().unwrap_or_else(|e| e.into_inner());
    workspace::read_text(workspace.root(), &path)
}

#[tauri::command]
fn write_file(
    path: String,
    content: String,
    original: String,
    state: State<AppState>,
) -> Result<(), String> {
    let workspace = state.workspace.lock().unwrap_or_else(|e| e.into_inner());
    workspace::write_text(workspace.root(), &path, &content, &original)
}

// ---------------------------------------------------------------------------
// App entry
// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let instance = match navigation::Instance::claim(navigation::TAURI) {
        Ok(Some(instance)) => instance,
        Ok(None) => return,
        Err(error) => {
            eprintln!("{error}");
            return;
        }
    };
    tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            instance.serve(move || {
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            });
            // Refuse to guess where data lives: if the app-data directory
            // cannot be determined, fail startup loudly instead of writing
            // work.json next to wherever the app was launched from.
            if app.handle().path().app_data_dir().is_err() {
                return Err(
                    "Could not determine the app data directory; refusing to write work data to the current directory.".into(),
                );
            }
            let path = work_file_path(app.handle());
            let store = WorkStore::load(path)?;
            let exp_path = experiments_file_path(app.handle());
            let exp_store = ExperimentStore::load(exp_path)?;
            let int_path = intents_file_path(app.handle());
            let int_store = IntentStore::load(int_path)?;
            // Start the trace database early; the first launch of a newly
            // installed sidecar can be slow while Windows scans it.
            trace_db::prewarm(app.handle().path().app_data_dir()?);
            // Attach to a running Loom backend, or start and supervise one.
            backend::start(app.handle().clone());
            let project_path = app.handle().path().app_data_dir()?.join("loom-ide/projects.json");
            let project_store = project::ProjectStore::load(project_path)?;
            let workspace_settings = workspace_settings_path(app.handle())?;
            let documents = app.handle().path().document_dir()
                .map_err(|e| format!("Could not locate your Documents folder: {e}"))?;
            let workspace_store = WorkspaceStore::load(workspace_settings, documents.join("Loom"))?;
            app.manage(AppState {
                work: Mutex::new(store),
                experiments: Mutex::new(exp_store),
                intents: Mutex::new(int_store),
                workspace: Mutex::new(workspace_store),
                projects: Mutex::new(project_store),
            });
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            knowledge::knowledge_list,
            knowledge::knowledge_read,
            knowledge::knowledge_create,
            knowledge::knowledge_save,
            knowledge::knowledge_relate,
            knowledge::knowledge_review,
            knowledge::knowledge_archive,
            knowledge::knowledge_restore,
            knowledge::knowledge_export_canvas,
            knowledge::knowledge_sync_from_loom,
            knowledge::knowledge_signature,
            knowledge::knowledge_canvas_layout_save,
            knowledge::knowledge_canvas_layout_load,
            list_local_projects,
            create_local_project,
            select_local_project,
            link_trace_project,
            get_work_items,
            add_work_item,
            set_work_status,
            set_work_autonomy,
            set_work_session,
            set_work_success_criteria,
            set_work_artifacts,
            work_migration_preview,
            get_intents,
            create_intent,
            update_intent,
            set_intent_acceptance,
            set_active_intent,
            delete_intent,
            get_attention,
            get_loom_status,
            backend::loom_backend_status,
            backend::loom_backend_restart,
            hawk::hawk_recorded_sessions,
            hawk::hawk_recorded_session,
            ask_loom,
            loom_stream::ask_loom_stream,
            loom_stream::cancel_loom_stream,
            loom_stream::answer_clarification,
            loom_stream::execute_workflow_stream,
            loom_stream::session_subscribe,
            loom_stream::provider_abtest,
            loom_stream::pattern_updates_stream,
            loom_stream::task_updates_stream,
            feed_reader::feed_read_page,
            trajectory_reader::trajectory_read,
            trace_index::list_imported_traces,
            trace_index::persist_imported_trace_archive,
            trace_db::trace_db_status,
            trace_db::trace_db_import,
            trace_db::trace_db_verify,
            trace_db::trace_db_stats,
            trace_db::capture_live_trace,
            trace_index::imported_trace_overview,
            trace_index::imported_trace_project,
            loom_http::mcp_servers_list,
            loom_http::mcp_server_get,
            loom_http::mcp_server_add,
            loom_http::mcp_server_update,
            loom_http::mcp_server_delete,
            loom_http::mcp_server_restart,
            loom_http::mcp_servers_health_check,
            loom_http::respond_human_request,
            loom_http::mcp_server_test,
            loom_http::mcp_server_tools,
            loom_http::agent_create,
            loom_http::agent_start,
            loom_http::agent_stop,
            loom_http::agent_reload,
            loom_http::agent_delete,
            loom_http::agent_presets_list,
            loom_http::workflow_templates_list,
            loom_http::workflow_schedules_list,
            loom_http::workflow_schedule_get,
            loom_http::workflow_schedule_create,
            loom_http::workflow_schedule_update,
            loom_http::workflow_schedule_delete,
            loom_http::workflow_schedule_trigger,
            loom_http::workflow_schedule_history,
            loom_http::workflow_schedule_pause,
            loom_http::workflow_schedule_resume,
            loom_http::workflow_schedule_cancel_execution,
            loom_http::skills_add,
            loom_http::skills_classify,
            loom_http::skills_bulk_import,
            loom_http::apps_get,
            loom_http::apps_create,
            loom_http::apps_update,
            loom_http::apps_delete,
            loom_http::apps_component_types,
            loom_http::tools_register,
            loom_http::tool_permission_request,
            loom_http::tls_status,
            loom_http::tls_renew,
            loom_http::run_migration,
            loom_tasks::task_boards_list,
            loom_tasks::task_board_get,
            loom_tasks::task_board_create,
            loom_tasks::loom_tasks_list,
            loom_tasks::loom_task_get,
            loom_tasks::loom_task_create,
            loom_tasks::loom_task_update,
            loom_tasks::loom_task_delete,
            loom_tasks::loom_task_claim,
            loom_tasks::loom_task_release,
            loom_tasks::loom_task_close,
            loom_tasks::loom_task_transition,
            loom_tasks::loom_task_add_dependency,
            loom_tasks::loom_task_remove_dependency,
            loom_tasks::task_board_ready,
            loom_tasks::task_board_blocked,
            loom_tasks::loom_task_decompose,
            loom_tasks::loom_task_context,
            loom_http::patterns_list,
            loom_http::pattern_get,
            loom_http::pattern_create,
            loom_http::patterns_load,
            loom_http::apps_list,
            loom_http::session_delete,
            loom_http::session_resume,
            loom_http::session_resolve_gap,
            loom_http::session_lineage_lookup,
            list_sessions,
            create_session,
            list_agents,
            get_session_history,
            list_workflows,
            execute_workflow,
            get_workflow_execution,
            list_workflow_executions,
            list_artifacts,
            get_session,
            list_tools,
            get_trace,
            get_agent,
            list_models,
            list_providers,
            switch_model,
            get_artifact,
            get_artifact_content,
            search_artifacts,
            get_artifact_stats,
            get_server_config,
            get_storage_status,
            get_experiments,
            add_experiment,
            add_experiment_arm,
            set_experiment_arm_status,
            set_experiment_arm_result,
            choose_experiment_arm,
            clear_experiment_decision,
            get_workspace,
            open_workspace,
            list_workspace,
            list_directory,
            create_workspace_file,
            create_workspace_directory,
            read_file,
            write_file
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            // Stop the backend only if Desktop started it.
            if let tauri::RunEvent::Exit = event {
                backend::shutdown();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    // ------------------------------------------------------------------
    // weave_unary_body: the gateway is protojson (camelCase), so the
    // budget fields must be `maxRounds`/`timeoutSeconds` (W-1).
    // ------------------------------------------------------------------

    #[test]
    fn weave_unary_body_carries_budget_as_camel_case_when_positive() {
        let body = weave_unary_body("hi", None, None, None, Some(4), Some(120), None);
        assert_eq!(body.get("maxRounds"), Some(&serde_json::json!(4)));
        assert_eq!(body.get("timeoutSeconds"), Some(&serde_json::json!(120)));
        // protojson ignores snake_case budget keys.
        assert!(body.get("max_rounds").is_none());
        assert!(body.get("timeout_seconds").is_none());
    }

    #[test]
    fn weave_unary_body_omits_non_positive_budget() {
        let body = weave_unary_body("hi", None, None, None, Some(0), Some(-3), None);
        assert!(body.get("maxRounds").is_none());
        assert!(body.get("timeoutSeconds").is_none());
    }

    // ------------------------------------------------------------------
    // Autonomy on the wire (QC-01/W-2): the governing level rides in
    // backend_config — camelCase on the protojson unary path
    // (`backendConfig`), snake_case on the SSE stream path.
    // ------------------------------------------------------------------

    #[test]
    fn weave_unary_body_carries_autonomy_in_camel_case_backend_config() {
        let body = weave_unary_body("hi", None, None, None, None, None, Some("manual"));
        assert_eq!(
            body.get("backendConfig"),
            Some(&serde_json::json!({ "autonomy": "manual" }))
        );
        let without = weave_unary_body("hi", None, None, None, None, None, None);
        assert!(without.get("backendConfig").is_none());
    }

    // ------------------------------------------------------------------
    // resolve_execution_policy (QC-01/W-2 hardening): stored records are
    // authoritative; caller-supplied level strings no longer exist, so a
    // changed or omitted frontend value cannot override policy.
    // ------------------------------------------------------------------

    fn admission_stores() -> (std::path::PathBuf, WorkStore, IntentStore) {
        let dir = std::env::temp_dir().join(format!(
            "loom-ide-admission-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let work = WorkStore::load(dir.join("work.json")).unwrap();
        let intents = IntentStore::load(dir.join("intents.json")).unwrap();
        (dir, work, intents)
    }

    #[test]
    fn stored_manual_work_rejects_execution_no_matter_what_the_caller_wants() {
        let (_dir, mut work, mut intents) = admission_stores();
        let intent = intents
            .create(
                "t".into(),
                None,
                vec![],
                Some("delegated".into()),
                None,
                None,
            )
            .unwrap();
        let item = work.add("manual work".into(), Some(intent.id)).unwrap();
        // The stored record is Manual even though its intent is Delegated:
        // the work item governs its own execution.
        work.set_autonomy(&item.id, "manual").unwrap();
        for action in ["agent chat", "workflow runs"] {
            let err = resolve_execution_policy(
                &work,
                &intents,
                Some(&item.id),
                None,
                false,
                None,
                action,
            )
            .unwrap_err();
            assert!(
                err.contains("Manual autonomy forbids"),
                "unexpected message: {err}"
            );
            assert!(err.contains("manual work"), "owner not named: {err}");
        }
    }

    #[test]
    fn stored_manual_intent_rejects_when_no_work_is_referenced() {
        let (_dir, work, mut intents) = admission_stores();
        let intent = intents
            .create(
                "strict intent".into(),
                None,
                vec![],
                Some("manual".into()),
                None,
                None,
            )
            .unwrap();
        let err = resolve_execution_policy(
            &work,
            &intents,
            None,
            Some(&intent.id),
            false,
            None,
            "agent chat",
        )
        .unwrap_err();
        assert!(err.contains("Manual autonomy forbids"), "{err}");
        assert!(err.contains("strict intent"), "{err}");
    }

    #[test]
    fn missing_referenced_records_are_rejected() {
        let (_dir, work, intents) = admission_stores();
        assert!(
            resolve_execution_policy(
                &work,
                &intents,
                Some("ghost"),
                None,
                false,
                None,
                "agent chat"
            )
            .unwrap_err()
            .contains("no longer exists")
        );
        assert!(
            resolve_execution_policy(
                &work,
                &intents,
                None,
                Some("ghost"),
                false,
                None,
                "agent chat"
            )
            .unwrap_err()
            .contains("no longer exists")
        );
    }

    #[test]
    fn valid_non_manual_policy_passes_and_names_its_owner() {
        let (_dir, mut work, mut intents) = admission_stores();
        let intent = intents
            .create(
                "t".into(),
                None,
                vec![],
                Some("collaborative".into()),
                None,
                None,
            )
            .unwrap();
        let item = work.add("open work".into(), Some(intent.id)).unwrap();
        let policy = resolve_execution_policy(
            &work,
            &intents,
            Some(&item.id),
            None,
            false,
            None,
            "agent chat",
        )
        .unwrap();
        assert_eq!(policy.level, "collaborative");
        // Owner naming is asserted through the Manual rejection message
        // in stored_manual_work_rejects_execution_no_matter_what.
    }

    #[test]
    fn invalid_stored_level_is_rejected() {
        // Store loading itself rejects unknown levels loudly; the
        // resolver's validation is the second layer and is tested here
        // directly.
        assert!(validate_stored_level("supervised").is_err());
        assert!(validate_stored_level("manual").is_ok());
    }

    #[test]
    fn omitted_ownership_is_rejected_and_unscoped_requires_no_active_intent() {
        let (_dir, work, mut intents) = admission_stores();
        assert!(
            resolve_execution_policy(&work, &intents, None, None, false, None, "agent chat")
                .is_err()
        );
        assert_eq!(
            resolve_execution_policy(&work, &intents, None, None, true, None, "agent chat")
                .unwrap()
                .level,
            "collaborative"
        );
        let manual = intents
            .create(
                "strict".into(),
                None,
                vec![],
                Some("manual".into()),
                None,
                None,
            )
            .unwrap();
        intents.set_active(&manual.id).unwrap();
        assert!(
            resolve_execution_policy(&work, &intents, None, None, true, None, "agent chat")
                .is_err()
        );
    }

    #[test]
    fn policy_lowered_before_fallback_is_seen_by_the_recheck() {
        let (_dir, mut work, mut intents) = admission_stores();
        let intent = intents
            .create(
                "t".into(),
                None,
                vec![],
                Some("delegated".into()),
                None,
                None,
            )
            .unwrap();
        let item = work.add("fallback work".into(), Some(intent.id)).unwrap();
        // First pass: Delegated — the request may start.
        assert!(
            resolve_execution_policy(
                &work,
                &intents,
                Some(&item.id),
                None,
                false,
                None,
                "agent chat"
            )
            .is_ok()
        );
        // The owner becomes Manual before the fallback dispatches: the
        // re-resolution (a fresh call per request) must reject.
        work.set_autonomy(&item.id, "manual").unwrap();
        assert!(
            resolve_execution_policy(
                &work,
                &intents,
                Some(&item.id),
                None,
                false,
                None,
                "agent chat"
            )
            .is_err()
        );
    }

    // ------------------------------------------------------------------
    // de_i64: the gateway sends every int64 as a JSON string.
    // ------------------------------------------------------------------

    #[derive(Debug, Deserialize)]
    struct I64Holder {
        #[serde(default, deserialize_with = "de_i64")]
        v: i64,
    }

    fn parse_i64(json: &str) -> Result<i64, String> {
        serde_json::from_str::<I64Holder>(json)
            .map(|h| h.v)
            .map_err(|e| e.to_string())
    }

    #[test]
    fn de_i64_accepts_number_and_string_forms() {
        assert_eq!(parse_i64(r#"{"v": 42}"#).unwrap(), 42);
        assert_eq!(parse_i64(r#"{"v": "3600"}"#).unwrap(), 3600);
        assert_eq!(parse_i64(r#"{"v": -5}"#).unwrap(), -5);
        assert_eq!(parse_i64(r#"{"v": "-5"}"#).unwrap(), -5);
        assert_eq!(parse_i64(r#"{"v": 0}"#).unwrap(), 0);
    }

    #[test]
    fn de_i64_rejects_floats_bools_and_garbage() {
        // A float must fail: this is the trap that mistyped total_cost_usd
        // fell into (proto double read through de_i64).
        assert!(parse_i64(r#"{"v": 0.05}"#).is_err());
        assert!(parse_i64(r#"{"v": true}"#).is_err());
        assert!(parse_i64(r#"{"v": "abc"}"#).is_err());
        assert!(parse_i64(r#"{"v": null}"#).is_err());
        // Out of range for i64.
        assert!(parse_i64(r#"{"v": 18446744073709551615}"#).is_err());
    }

    #[test]
    fn de_i64_missing_key_defaults_to_zero() {
        assert_eq!(parse_i64(r#"{}"#).unwrap(), 0);
    }

    #[test]
    fn history_keeps_gateway_timestamp_and_optional_tool_calls_and_cost() {
        // What the running Loom sends today: int64 timestamp as a string, nothing else.
        let live: HistoryResponse = serde_json::from_str(
            r#"{"sessionId":"s","messages":[{"id":"26","role":"user","content":"hi","timestamp":"1796881058"}]}"#,
        )
        .unwrap();
        let m = &live.messages[0];
        assert_eq!(m.timestamp, 1_796_881_058);
        assert!(m.tool_calls.is_empty() && m.cost.is_none());
        // The proto's optional fields pass through when a Loom fills them in.
        let full: HistoryResponse = serde_json::from_str(
            r#"{"messages":[{"role":"assistant","content":"ok","timestamp":7,
              "toolCalls":[{"name":"search","argsJson":"{}","resultJson":"[]","durationMs":"12","success":true}],
              "cost":{"totalCostUsd":0.25,"llmCost":{"totalTokens":30,"inputTokens":20,"outputTokens":10}}}]}"#,
        )
        .unwrap();
        let m = &full.messages[0];
        assert_eq!(m.tool_calls[0].duration_ms, Some(12));
        assert_eq!(
            m.cost
                .as_ref()
                .unwrap()
                .llm_cost
                .as_ref()
                .unwrap()
                .total_tokens,
            Some(30)
        );
        let out = serde_json::to_value(m).unwrap();
        assert_eq!(out["tool_calls"][0]["args_json"], "{}");
        assert_eq!(out["cost"]["total_cost_usd"], 0.25);
    }

    // ------------------------------------------------------------------
    // parse_content_length (loom_http_raw stops reading once the body
    // is complete instead of waiting for EOF)
    // ------------------------------------------------------------------

    #[test]
    fn parse_content_length_finds_the_header_and_ignores_the_rest() {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 42";
        assert_eq!(parse_content_length(head), Some(42));
        let head = "HTTP/1.1 200 OK\r\ncontent-length: 0";
        assert_eq!(parse_content_length(head), Some(0));
        let head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked";
        assert_eq!(parse_content_length(head), None);
        let head = "HTTP/1.1 200 OK\r\nContent-Length: not-a-number";
        assert_eq!(parse_content_length(head), None);
    }

    // ------------------------------------------------------------------
    // percent_encode (ids interpolated into request paths)
    // ------------------------------------------------------------------

    #[test]
    fn percent_encode_keeps_unreserved_and_escapes_the_rest() {
        assert_eq!(percent_encode("abc-_.~123"), "abc-_.~123");
        assert_eq!(percent_encode("hello world"), "hello%20world");
        assert_eq!(percent_encode("a/b?c=d&e"), "a%2Fb%3Fc%3Dd%26e");
        assert_eq!(percent_encode("sess:1"), "sess%3A1");
        assert_eq!(percent_encode(""), "");
    }

    // ------------------------------------------------------------------
    // Wire format: gateway-shaped JSON (camelCase keys, int64 as strings).
    // Existing response structs retain their gateway compatibility. The
    // newer response shapes and content decoding are tested in gateway_tests.
    // ------------------------------------------------------------------

    #[test]
    fn session_parses_gateway_json_camel_and_snake_case() {
        let camel = r#"{"id":"s-1","name":"Main","state":"active","agentId":"a-1","agentName":"Weaver","updatedAt":"1720000000","conversationCount":3,"metadata":{"project_id":"p-1","other":"ignored"}}"#;
        let s: Session = serde_json::from_str(camel).unwrap();
        assert_eq!(s.id, "s-1");
        assert_eq!(s.agent_id, "a-1");
        assert_eq!(s.agent_name, "Weaver");
        assert_eq!(s.updated_at, 1_720_000_000);
        assert_eq!(s.conversation_count, 3);
        assert_eq!(s.project_id.as_deref(), Some("p-1"));
        let serialized = serde_json::to_value(&s).unwrap();
        assert_eq!(serialized["project_id"], "p-1");
        assert!(serialized.get("metadata").is_none());
        // protojson also accepts the proto field names; the aliases must
        // not break that.
        let snake = r#"{"id":"s-1","agent_id":"a-1","agent_name":"Weaver","updated_at":"1720000000","conversation_count":3}"#;
        let s2: Session = serde_json::from_str(snake).unwrap();
        assert_eq!(s2.agent_id, "a-1");
        assert_eq!(s2.updated_at, 1_720_000_000);
        assert_eq!(s2.project_id, None);
        let empty: Session = serde_json::from_str(r#"{"metadata":{"project_id":"  "}}"#).unwrap();
        assert_eq!(empty.project_id, None);
    }

    #[test]
    fn agent_parses_gateway_json() {
        let json = r#"{"id":"a-1","name":"Weaver","status":"active","uptimeSeconds":"3600","activeSessions":2,"totalMessages":"123"}"#;
        let a: Agent = serde_json::from_str(json).unwrap();
        assert_eq!(a.uptime_seconds, 3600);
        assert_eq!(a.active_sessions, 2);
        assert_eq!(a.total_messages, 123);
    }

    #[test]
    fn workflow_execution_parses_gateway_json() {
        let json = r#"{"id":"e-1","status":"completed","startedAt":"1720000000","completedAt":"1720000300","error":"","result":{"merged_output":"ok"}}"#;
        let e: WorkflowExecution = serde_json::from_str(json).unwrap();
        assert_eq!(e.started_at, 1_720_000_000);
        assert_eq!(e.completed_at, 1_720_000_300);
        assert!(e.result.is_some());
    }

    #[test]
    fn artifact_parses_gateway_json() {
        let json = r#"{"id":"art-1","name":"notes.md","purpose":"notes","source":"session","createdAt":"1720000000","sessionId":"s-1"}"#;
        let a: Artifact = serde_json::from_str(json).unwrap();
        assert_eq!(a.created_at, 1_720_000_000);
        assert_eq!(a.session_id, "s-1");
    }

    #[test]
    fn sessions_and_agents_wrappers_parse() {
        let sessions = r#"{"sessions":[{"id":"s-1","updatedAt":"1720000000"}]}"#;
        let r: SessionsResponse = serde_json::from_str(sessions).unwrap();
        assert_eq!(r.sessions.len(), 1);
        assert_eq!(r.sessions[0].updated_at, 1_720_000_000);
        let agents = r#"{"agents":[{"id":"a-1","uptimeSeconds":"60"}]}"#;
        let r: AgentsResponse = serde_json::from_str(agents).unwrap();
        assert_eq!(r.agents[0].uptime_seconds, 60);
    }
}
