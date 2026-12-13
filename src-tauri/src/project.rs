//! Local projects and explicit links to external trace projects.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(test)]
#[path = "project_tests.rs"]
mod tests;

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct TraceProjectLink {
    pub source: String,
    pub project: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub description: String,
    pub trace_projects: Vec<TraceProjectLink>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Projects {
    version: u32,
    pub active_project_id: Option<String>,
    pub projects: Vec<Project>,
}

impl Default for Projects {
    fn default() -> Self {
        Self {
            version: 1,
            active_project_id: None,
            projects: Vec::new(),
        }
    }
}

pub struct ProjectStore {
    path: PathBuf,
    data: Projects,
    original: Option<Vec<u8>>,
    persist: crate::store::Persist,
}

fn project_cols(p: &Project) -> crate::workspace_api::Columns {
    crate::workspace_api::Columns {
        title: p.name.clone(),
        ..Default::default()
    }
}

impl ProjectStore {
    pub fn load(path: PathBuf) -> Result<Self, String> {
        let original = match fs::read(&path) {
            Ok(bytes) => Some(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(format!("Could not read local projects: {error}")),
        };
        let data = match &original {
            Some(bytes) => serde_json::from_slice::<Projects>(bytes).map_err(|error| {
                format!("Could not read local projects; file preserved: {error}")
            })?,
            None => Projects::default(),
        };
        data.validate()?;
        Ok(Self {
            path,
            data,
            original,
            persist: crate::store::Persist::File,
        })
    }

    /// A store that holds nothing until `connect` (see workspace_api).
    pub fn pending() -> Self {
        Self {
            path: PathBuf::new(),
            data: Projects::default(),
            original: None,
            persist: crate::store::Persist::Pending,
        }
    }

    /// Load from the backend and write through to it from now on.
    pub fn connect(&mut self, fallback_order: &[String]) -> Result<(), String> {
        use crate::workspace_api::{self as api, Mirror};
        let (mirror, projects) = Mirror::load::<Project>(api::KIND_PROJECT, fallback_order)?;
        let ui = api::list_ui(api::SCOPE_PROJECTS)?;
        let active_project_id = ui
            .get("active_project_id")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .filter(|id| projects.iter().any(|p| &p.id == id));
        let data = Projects {
            version: 1,
            active_project_id,
            projects,
        };
        data.validate()?;
        self.data = data;
        self.original = None;
        self.persist = crate::store::Persist::Remote(std::sync::Mutex::new(mirror));
        Ok(())
    }

    pub fn list(&self) -> Projects {
        self.data.clone()
    }

    pub fn reload(&mut self) -> Result<Projects, String> {
        if matches!(self.persist, crate::store::Persist::Remote(_)) {
            self.connect(&[])?;
            return Ok(self.list());
        }
        let current = Self::load(self.path.clone())?;
        if self.original.is_some() && current.original.is_none() {
            return Err("Local projects file is missing; existing state was preserved.".into());
        }
        *self = current;
        Ok(self.list())
    }

    fn save(&mut self, next: Projects) -> Result<(), String> {
        next.validate()?;
        if let Some(result) = self.persist.sync(&next.projects, |p| &p.id, project_cols) {
            result?;
            if next.active_project_id != self.data.active_project_id {
                use crate::workspace_api as api;
                match &next.active_project_id {
                    Some(id) => api::put_ui(
                        api::SCOPE_PROJECTS,
                        "active_project_id",
                        &serde_json::Value::String(id.clone()),
                    )?,
                    None => api::delete_ui(api::SCOPE_PROJECTS, "active_project_id")?,
                }
            }
            self.data = next;
            return Ok(());
        }
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let lock_path = self.path.with_extension("lock");
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)
            .map_err(|error| format!("Could not open local projects lock: {error}"))?;
        lock.try_lock().map_err(|error| {
            format!("Local projects are being edited by another app instance or cannot be locked: {error}")
        })?;
        let actual = match fs::read(&self.path) {
            Ok(bytes) => Some(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(format!("Could not read local projects: {error}")),
        };
        if actual != self.original {
            return Err("Local projects changed on disk; reload projects before saving.".into());
        }
        let bytes = serde_json::to_vec_pretty(&next).map_err(|error| error.to_string())?;
        crate::workspace::atomic_write(&self.path, &bytes, None)?;
        self.data = next;
        self.original = Some(bytes);
        Ok(())
    }

    pub fn create(&mut self, name: String, description: String) -> Result<Projects, String> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 255 {
            return Err("Project name must contain 1–255 characters.".into());
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos();
        let id = format!(
            "project-{}-{}-{}",
            now,
            std::process::id(),
            NEXT_ID.fetch_add(1, Ordering::Relaxed)
        );
        let mut next = self.data.clone();
        next.projects.push(Project {
            id: id.clone(),
            name: name.to_string(),
            description: description.trim().to_string(),
            trace_projects: Vec::new(),
        });
        next.active_project_id = Some(id);
        self.save(next)?;
        Ok(self.list())
    }

    pub fn select(&mut self, id: &str) -> Result<Projects, String> {
        if !self.data.projects.iter().any(|project| project.id == id) {
            return Err("Local project not found.".into());
        }
        let mut next = self.data.clone();
        next.active_project_id = Some(id.to_string());
        self.save(next)?;
        Ok(self.list())
    }

    pub fn add_trace_project(
        &mut self,
        id: &str,
        source: String,
        project: String,
    ) -> Result<Projects, String> {
        let source = source.trim();
        let project = project.trim();
        if source.is_empty() || project.is_empty() {
            return Err("Both trace source and trace project are required.".into());
        }
        let mut next = self.data.clone();
        let local = next
            .projects
            .iter_mut()
            .find(|local| local.id == id)
            .ok_or("Local project not found.")?;
        let link = TraceProjectLink {
            source: source.to_string(),
            project: project.to_string(),
        };
        if local.trace_projects.contains(&link) {
            return Err("This trace source and project are already linked.".into());
        }
        local.trace_projects.push(link);
        self.save(next)?;
        Ok(self.list())
    }
}

impl Projects {
    fn validate(&self) -> Result<(), String> {
        if self.version != 1 {
            return Err("Unsupported local projects version; file preserved.".into());
        }

        let mut ids = HashSet::new();
        for project in &self.projects {
            if project.id.trim().is_empty()
                || !ids.insert(&project.id)
                || project.name.trim().is_empty()
                || project.name.chars().count() > 255
            {
                return Err("Invalid or duplicate local project; file preserved.".into());
            }
            let mut links = HashSet::new();
            for link in &project.trace_projects {
                if link.source.trim().is_empty()
                    || link.project.trim().is_empty()
                    || !links.insert((&link.source, &link.project))
                {
                    return Err("Invalid or duplicate trace project link; file preserved.".into());
                }
            }
        }
        if self
            .active_project_id
            .as_ref()
            .is_some_and(|id| !ids.contains(id))
        {
            return Err("Active local project is missing; file preserved.".into());
        }
        Ok(())
    }
}
