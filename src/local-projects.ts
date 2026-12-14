import {
  createLocalProject,
  linkTraceProject,
  listLocalProjects,
  selectLocalProject,
  type LocalProjects,
} from "./api";

let activeProjectName: string | null = null;

/** The active local project's name, or null when none is selected or the
    projects have not loaded. Requests send it so Loom files their traces
    under this project. */
export function activeLocalProjectName(): string | null {
  return activeProjectName;
}

/** Local project records are distinct from Loom sessions and Phoenix projects. */
export function installLocalProjects(host: HTMLElement) {
  const details = document.createElement("details");
  details.className = "local-projects";
  const summary = document.createElement("summary");
  summary.textContent = "Local project";
  const panel = document.createElement("div");
  panel.className = "local-projects-panel";
  const label = document.createElement("label");
  label.htmlFor = "local-project-select";
  label.textContent = "Active local project";
  const select = document.createElement("select");
  select.id = "local-project-select";
  const notice = document.createElement("p");
  notice.textContent = "Conversations record their traces under the active project. Sessions and workflows are not linked to local projects.";
  notice.className = "kg-hint";
  const create = document.createElement("form");
  const name = document.createElement("input");
  name.placeholder = "New project name";
  name.setAttribute("aria-label", "New project name");
  name.maxLength = 255;
  name.required = true;
  const description = document.createElement("input");
  description.placeholder = "Description (optional)";
  description.setAttribute("aria-label", "Project description");
  const createButton = document.createElement("button");
  createButton.textContent = "Create project";
  createButton.type = "submit";
  create.append(name, description, createButton);
  const linksHeading = document.createElement("strong");
  linksHeading.textContent = "Trace project references";
  const links = document.createElement("ul");
  const linkNote = document.createElement("p");
  linkNote.textContent = "References are user-provided; a source label alone does not verify its identity.";
  linkNote.className = "kg-hint";
  const link = document.createElement("form");
  const source = document.createElement("input");
  source.placeholder = "Trace source";
  source.setAttribute("aria-label", "Trace source");
  source.required = true;
  const project = document.createElement("input");
  project.placeholder = "Recorded trace project";
  project.setAttribute("aria-label", "Recorded trace project");
  project.required = true;
  const linkButton = document.createElement("button");
  linkButton.textContent = "Add reference";
  linkButton.type = "submit";
  link.append(source, project, linkButton);
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "Retry loading projects";
  panel.append(label, select, notice, create, linksHeading, links, linkNote, link, status, retry);
  details.append(summary, panel);
  host.replaceChildren(details);

  let data: LocalProjects | null = null;
  let busy = false;
  let canReload = false;
  function draw() {
    const active = data?.projects.find((item) => item.id === data?.active_project_id);
    activeProjectName = active?.name.trim() || null;
    summary.textContent = active ? `Local project: ${active.name}` : "Local project";
    select.replaceChildren();
    if (!data?.projects.length) {
      const empty = document.createElement("option");
      empty.value = "";
      empty.textContent = data ? "No local projects" : "Projects unavailable";
      select.append(empty);
    } else {
      for (const item of data.projects) {
        const option = document.createElement("option");
        option.value = item.id;
        option.textContent = item.name;
        select.append(option);
      }
      select.value = active?.id ?? "";
    }
    select.disabled = busy || !data?.projects.length;
    retry.hidden = busy || !canReload;
    retry.textContent = data ? "Reload projects" : "Retry loading projects";
    for (const input of [name, description, createButton]) input.disabled = busy || !data;
    for (const input of [source, project, linkButton]) input.disabled = busy || !active;
    links.replaceChildren();
    for (const item of active?.trace_projects ?? []) {
      const li = document.createElement("li");
      li.textContent = `${item.project} — ${item.source}`;
      links.append(li);
    }
    links.hidden = !active?.trace_projects.length;
  }
  async function perform(action: () => Promise<LocalProjects>, success: () => void = () => {}) {
    if (busy) return;
    busy = true;
    status.textContent = "";
    draw();
    try {
      data = await action();
      canReload = false;
      success();
    } catch (error) {
      status.textContent = `Could not update local projects: ${error instanceof Error ? error.message : String(error)}`;
      canReload = true;
    } finally {
      busy = false;
      draw();
    }
  }
  select.addEventListener("change", () => {
    const id = select.value;
    void perform(() => selectLocalProject(id));
  });
  create.addEventListener("submit", (event) => {
    event.preventDefault();
    void perform(() => createLocalProject(name.value, description.value), () => { name.value = ""; description.value = ""; });
  });
  link.addEventListener("submit", (event) => {
    event.preventDefault();
    const id = data?.active_project_id;
    if (id) void perform(() => linkTraceProject(id, source.value, project.value), () => { source.value = ""; project.value = ""; });
  });
  async function load() {
    busy = true;
    status.textContent = "Loading local projects…";
    draw();
    try {
      data = await listLocalProjects();
      status.textContent = "";
      canReload = false;
    } catch (error) {
      status.textContent = `Could not load local projects: ${error instanceof Error ? error.message : String(error)}`;
      canReload = true;
    } finally {
      busy = false;
      draw();
    }
  }
  retry.addEventListener("click", () => { void load(); });
  draw();
  void load();
}
