// Executions view: durable trajectories (runs → sessions) drawn as a
// chronological graph with the recorded-event inspector. The state machine
// (generation counter, revocation, pagination, polling) is the reviewed port
// of origin/dsh-trajectory-view 26125f4; the event list became the graph.
import { trajectoryRead } from "./api";
import { list, page, mergeEvents, validTraceId, inspectRecord, type InspectorTab, type TraceMeta, type TraceEvent } from "./trajectory";
import { classifyTrajectoryError, focusGraph, projectTrajectory, type TraceProblem } from "./execution-graph";
import { createExecutionGraph, renderInspectorTabs } from "./execution-graph-view";

const TABS: readonly InspectorTab[] = ["Summary", "Input", "Output", "Timing", "Raw"];

/**
 * Map a `trajectory_read` failure to a view state. The Rust reader emits
 * stable `TRAJECTORY_<KIND>` prefixes; legacy `Trajectory HTTP n` strings
 * map the same way. A 401 reads as "not authorized" and a refused gateway
 * as "unavailable" — never the other way round. Auth/denied keep the
 * revoked latch (access lost: the view clears and stops polling) but say
 * what happened instead of "Access revoked". Everything else falls
 * through to `classifyTrajectoryError` (which owns the unconfigured,
 * integrity, and validation wordings in execution-graph.ts).
 */
export function classifyTrajectoryReadError(message: string): TraceProblem {
  const clean = message.replace(/^Error:\s*/, "");
  if (/TRAJECTORY_AUTH:|Trajectory HTTP 401/.test(clean))
    return { state: "revoked", text: "Loom is not authorized (HTTP 401) — the trajectory token was rejected. Check LOOM_TRAJECTORY_TOKEN and restart the IDE." };
  if (/TRAJECTORY_DENIED:|Trajectory HTTP 403/.test(clean))
    return { state: "revoked", text: "Access denied (HTTP 403) — this token has no read access to these trajectories." };
  if (/TRAJECTORY_OFFLINE:/.test(clean))
    return { state: "offline", text: "Trajectory gateway unavailable — not reachable. Is Loom running?" };
  if (/TRAJECTORY_UNSUPPORTED:/.test(clean))
    return { state: "unsupported", text: "Durable history is unavailable through this gateway (HTTP 404). This installation needs an authenticated trajectory gateway to access protected records." };
  if (/^TRAJECTORY_ERROR:/.test(clean))
    return { state: "error", text: `Trajectory unavailable: ${clean.replace(/^TRAJECTORY_ERROR:\s*/, "")}` };
  return classifyTrajectoryError(message);
}

export function installTrajectoryView() {
  const el = (id: string) => document.getElementById("trajectory-" + id)!;
  const projectInput = el("project") as HTMLInputElement;
  let generation = 0, project = "", active = false, busy = false, revoked = false;
  let roots: TraceMeta[] = [], sessions: TraceMeta[] = [], events: TraceEvent[] = [];
  let root = "", selected = "", rootCursor = "", sessionCursor = "", eventCursor = "";
  let currentMeta: TraceMeta | undefined;
  let inspected: string | undefined, tab: InspectorTab = "Summary", offline = false;
  let rootsMore = false, sessionsMore = false, eventsMore = false;
  let collapsed = new Set<string>(), focus: string | null = null, refit = true;
  const status = (s: string, state = "") => { el("status").textContent = s; el("status").dataset.state = state; };
  const graph = createExecutionGraph(el("graph"), {
    onSelect(id) { inspected = id; tab = "Summary"; render(); },
    onToggle(id) { collapsed.has(id) ? collapsed.delete(id) : collapsed.add(id); render(); },
    onToggleAll(collapse) {
      collapsed = collapse ? new Set(projectTrajectory(events, currentMeta).groups.map((g) => g.id)) : new Set();
      render();
    },
  });
  const clear = () => {
    roots = []; sessions = []; events = []; root = ""; selected = ""; rootCursor = ""; sessionCursor = ""; eventCursor = "";
    currentMeta = undefined; rootsMore = sessionsMore = eventsMore = false; inspected = undefined; collapsed = new Set(); focus = null; refit = true;
    render();
  };
  const button = (label: string, pressed: boolean, fn: () => void) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "btn ghost"; b.textContent = label;
    b.setAttribute("aria-pressed", String(pressed));
    b.addEventListener("click", fn);
    return b;
  };
  function renderInspector(model: ReturnType<typeof projectTrajectory>) {
    const node = model.nodes.find((n) => n.id === inspected);
    const pre = el("inspector");
    const head = el("inspector-head");
    el("focus").hidden = !node;
    (el("focus") as HTMLButtonElement).textContent = focus ? "Show whole run" : "Focus";
    if (!node) {
      el("tabs").replaceChildren();
      head.textContent = "";
      pre.textContent = events.length ? "Select a node to inspect its recorded events." : "";
      return;
    }
    head.textContent = node.label;
    if (node.kind === "group") {
      el("tabs").replaceChildren();
      const first = events.find((e) => e.eventId === node.records[0]), last = events.find((e) => e.eventId === node.records[node.records.length - 1]);
      pre.textContent = `${node.label} collapsed (source sequences ${first?.sourceSeq}–${last?.sourceSeq}). Expand the turn to inspect individual records.`;
      return;
    }
    renderInspectorTabs(el("tabs"), TABS, tab, (t) => { tab = t; render(); });
    const record = events.find((e) => e.eventId === node.records[0]);
    pre.textContent = record ? inspectRecord(record, events, tab) : "Record not loaded.";
  }
  function render() {
    el("runs").replaceChildren(...roots.map((m) => button(m.loomSessionId ?? m.sourceSessionId, m.traceId === root, () => void selectRoot(m.traceId))));
    const parents = new Map(sessions.map((m) => [m.sourceSessionId, m.loomSessionId ?? m.sourceSessionId]));
    el("sessions").replaceChildren(...sessions.map((m) => button(
      (m.parentSourceSessionId ? "↳ " + (parents.get(m.parentSourceSessionId) ?? "parent not loaded") + " / " : "") + (m.loomSessionId ?? m.sourceSessionId),
      m.traceId === selected, () => void selectStream(m.traceId))));
    el("runs-empty").hidden = roots.length > 0;
    el("sessions-empty").hidden = sessions.length > 0 || !root;
    const model = projectTrajectory(events, currentMeta, collapsed);
    if (inspected && !model.nodes.some((n) => n.id === inspected)) {
      // A collapsed turn swallowed the selection: select the group instead.
      inspected = model.nodes.find((n) => n.records.includes(inspected!))?.id;
    }
    if (focus && !model.nodes.some((n) => n.id === focus)) focus = null;
    el("graph").hidden = events.length === 0;
    el("graph-empty").hidden = events.length > 0;
    (document.querySelector(".trajectory-inspector") as HTMLElement | null)?.toggleAttribute("hidden", events.length === 0);
    el("graph-empty").textContent = selected ? "No recorded events loaded for this session yet." : "Select a run to draw its recorded execution.";
    if (events.length) {
      graph.update(focusGraph(model, focus), inspected ?? null, {
        refit, note: currentMeta && BigInt(currentMeta.inheritedEventCount) > 0n ? `${currentMeta.inheritedEventCount} inherited records dimmed` : undefined,
      });
      refit = false;
    }
    renderInspector(model);
    el("more-runs").hidden = !rootsMore; el("more-sessions").hidden = !sessionsMore; el("more-events").hidden = !eventsMore;
  }
  const mergeMeta = (old: TraceMeta[], next: TraceMeta[]) => [...new Map([...old, ...next].map((m) => [m.traceId, m])).values()];
  async function request(fn: (g: number) => Promise<void>) {
    if (busy || !active || revoked) return;
    busy = true; const g = generation;
    try { await fn(g); if (g === generation) offline = false; }
    catch (e) {
      if (g !== generation) return;
      const problem = classifyTrajectoryReadError(e instanceof Error ? e.message : String(e));
      if (problem.state === "revoked") { revoked = true; clear(); }
      else offline = true;
      status(problem.text, problem.state);
    }
    finally { if (g === generation) busy = false; }
  }
  async function loadRoots(reset = false) {
    await request(async (g) => {
      const result = list(await trajectoryRead(project, null, null, reset ? null : rootCursor || null), project);
      if (g !== generation) return;
      roots = mergeMeta(reset ? [] : roots, result.trajectories); rootCursor = result.nextCursor; rootsMore = result.hasMore; render();
      status(roots.length ? "Select a run to draw its durable sessions." : "No retained trajectories for this project.", roots.length ? "" : "empty");
    });
  }
  async function loadSessions() {
    await request(async (g) => {
      const result = list(await trajectoryRead(project, null, root, sessionCursor || null), project);
      if (g !== generation) return;
      sessions = mergeMeta(sessions, result.trajectories); sessionCursor = result.nextCursor; sessionsMore = result.hasMore; render();
    });
  }
  async function selectRoot(id: string) {
    generation++; busy = false; root = id; selected = ""; sessions = []; events = []; currentMeta = undefined;
    sessionCursor = eventCursor = ""; sessionsMore = eventsMore = false; inspected = undefined; collapsed = new Set(); focus = null; refit = true; render();
    const g = generation; await loadSessions(); if (g === generation && !revoked) await selectStream(id);
  }
  async function loadEvents() {
    if (!selected) return;
    await request(async (g) => {
      const p = page(await trajectoryRead(project, selected, null, eventCursor || null), project, selected);
      if (g !== generation) return;
      events = mergeEvents(events, p.events); currentMeta = p.metadata; eventCursor = p.nextCursor; eventsMore = p.hasMore; render();
      status(events.length + " loaded records · watermark " + p.snapshotHighWatermark + (p.hasMore ? " · more history available" : " · caught up to recorded boundary") + " · completion not inferred");
    });
  }
  async function selectStream(id: string) {
    generation++; busy = false; selected = id; events = []; eventCursor = ""; eventsMore = false; currentMeta = undefined;
    inspected = undefined; collapsed = new Set(); focus = null; refit = true; render(); await loadEvents();
  }
  async function start(p: string, trace?: string) {
    active = true; generation++; busy = false; revoked = false; offline = false; project = p; projectInput.value = p; clear();
    status("Loading retained trajectories…");
    const g = generation; await loadRoots(true);
    if (g !== generation || revoked || !trace || !validTraceId(trace)) return;
    // Resolve the exact trace only via an authorized event-page read.
    await request(async (gen) => {
      const first = page(await trajectoryRead(project, trace, null, null), project, trace);
      if (gen !== generation) return;
      root = first.metadata.rootTraceId; selected = trace; currentMeta = first.metadata; events = mergeEvents([], first.events);
      eventCursor = first.nextCursor; eventsMore = first.hasMore; render();
    });
    if (g === generation && root) await loadSessions();
  }
  el("refresh").addEventListener("click", () => { if (revoked || offline || !selected) void start(projectInput.value.trim()); else void loadEvents(); });
  projectInput.addEventListener("change", () => void start(projectInput.value.trim()));
  el("more-runs").addEventListener("click", () => void loadRoots());
  el("more-sessions").addEventListener("click", () => void loadSessions());
  el("more-events").addEventListener("click", () => void loadEvents());
  el("focus").addEventListener("click", () => { focus = focus ? null : inspected ?? null; refit = true; render(); });
  window.setInterval(() => { if (active && !document.hidden && !revoked && !offline && selected && !eventsMore && !busy) void loadEvents(); }, 2000);
  render();
  return { start, stop() { active = false; generation++; busy = false; clear(); }, open(project: string, id: string) { return start(project, id); } };
}
