// Knowledge → Graph: one navigable graph of notes and the execution
// entities Loom recorded (projects → agents → sessions), with a panel that
// pages a node's recorded traces. Opening a trace grows its metro-map flow
// out of the session on the same canvas (trace-flow.ts).
// Model: knowledge-graph-model.ts. Pan/zoom: viewbox.ts.
import type { HawkRecordedSession, HistoryMessage, ImportedTrace, ImportedTraceOverview, ImportedTracePage, ImportedTraceQuery, KnowledgeEdge, KnowledgeNote, Session, SessionLineageLookup, Trace, TraceSpan } from "./api";
import { classifySpanError, inspectSpan, type SpanTab } from "./execution-graph";
import { renderInspectorTabs } from "./execution-graph-view";
import { svgNode } from "./knowledge";
import { buildGraphModel, COL_GAP, filterModel, layoutModel, lineageStates, neighbourhood, NODE_H, NODE_W, PAD, ROW_GAP, scopeKey, type GraphKind, type GraphModel, type GraphNode, type GraphScope, type LineageState, type Placed } from "./knowledge-graph-model";
import { exactIndexedTrace, experimentReference, formatRecordedDuration, formatTraceNodeDuration, formatTraceStart, formatTraceSumDuration, liveTraceRootOnly, liveTraceSessionId, lookupIndexedTrace, normalizeTraceSource, recordedTraceDurationUs, recordedTraceScope, TRACE_SOURCE_KEY } from "./trace-browser";
import { conversationTurns, historyExtras, toolCallFacts, toolResultView, turnCostLabel } from "./session-conversation";
import { buildFlow, discloseFlow, disconnectedRootIds, FLOW_COL, FLOW_ROW, FLOW_TYPE_LABEL, flowIntegrity, flowRelated, flowRootSpan, hiddenBy, recordedParent, revealFlowPath, spanCategorySource, type Flow, type FlowDisclosure, type FlowEdge, type FlowEnding, type FlowLevel, type FlowNode, type FlowType } from "./trace-flow";
import { semanticInspector } from "./span-inspector-view";
import { queuePersistenceRelations, semanticLabel, toolRelations, type Relation } from "./span-semantics";
import { DRAG_THRESHOLD, centreOn, clampPan, fitView, panBy, viewBoxOf, zoomAt, type PanZoom } from "./viewbox";

export interface KnowledgeGraphDeps {
  loadSessions(): Promise<Session[]>;
  loadOverview(): Promise<ImportedTraceOverview>;
  loadProject(scope: GraphScope, offset: number): Promise<ImportedTraceOverview>;
  listTraces(query: ImportedTraceQuery): Promise<ImportedTracePage>;
  getTrace(traceId: string, source: string): Promise<Trace>;
  /** A connected Loom session's message history; rejects when Loom cannot serve it. */
  loadHistory?(sessionId: string): Promise<HistoryMessage[]>;
  loadHawkSessions?(): Promise<string[]>;
  loadHawkSession?(sessionId: string): Promise<HawkRecordedSession>;
  /** Loom's recorded parent sessions for these IDs (batched by the backend). */
  lookupLineage?(sessionIds: string[]): Promise<SessionLineageLookup>;
  openNote(id: string): void;
  showTraceInspector?(): void;
  setTraceInspector?(panel: HTMLElement | null): void;
  /** Graph-owned discovery and durable-history companions; never another workspace page. */
  browseTraces?(): void;
  browseDurableHistory?(): void;
}

const FLOW_TYPES: FlowType[] = ["input", "prompt", "agent", "llm", "tool", "result", "memory", "other"];
const TABS: SpanTab[] = ["Summary", "Attributes", "Timing", "Raw"];
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const KIND_LABEL: Record<GraphKind, string> = { project: "Trace project", agent: "Agent", session: "Session", note: "Note", more: "More sessions" };
const KINDS: GraphKind[] = ["project", "agent", "session", "note"];
// Marks for lineage answers that draw no edge: no parent recorded, unavailable at Loom, not known.
const LINEAGE_MARK: Record<Exclude<LineageState["state"], "parent">, string> = { none: "○", unavailable: "⊘", unknown: "?" };
/** Loom's lineage answer for a session, in words; "" when it was never asked. */
function lineageText(n: GraphNode): string {
  if (n.lineageOnly && !n.lineage) return "Known only as a recorded parent session; no traces or Loom session for it are loaded here.";
  const st = n.lineage;
  if (!st) return n.kind === "session" ? "Lineage not looked up yet." : "";
  return st.state === "parent" ? `Loom recorded parent session ${st.parent}.`
    : st.state === "none" ? "Loom has no parent recorded. That does not make it a root."
    : st.state === "unavailable" ? "Lineage unavailable: Loom could not resolve this session or its parent (missing or not accessible)."
    : `Lineage unknown: ${st.reason}.`;
}
const PAGE = 25;
type Level = { kind: "project" | "agent" | "session"; value: string; label: string; derived?: boolean };
const RANK: Record<Level["kind"], number> = { project: 0, agent: 1, session: 2 };
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") => {
  const n = document.createElement(tag); n.textContent = text; if (className) n.className = className; return n;
};
const btn = (text: string, fn: () => void, className = "btn ghost") => { const b = el("button", text, className); b.type = "button"; b.addEventListener("click", fn); return b; };
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const recordedTime = (seconds: number | null) => {
  if (seconds === null) return "";
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : "";
};

/** A rectangle in stage pixels. */
type Box = { l: number; t: number; r: number; b: number };
const relBox = (r: DOMRect, w: DOMRect): Box => ({ l: r.left - w.left, t: r.top - w.top, r: r.right - w.left, b: r.bottom - w.top });
const CELL = 8, CLEAR = 6;
/** What a floating overlay must not cover: graph boxes and edge samples move with a pan, fixed overlays do not. */
interface Obstacles { moving: Box[]; points: number[]; fixed: Box[] }
function cardObstacles(wrap: HTMLElement, fixedSel = ".kg-flow-chip, .kg-flow-legend"): Obstacles {
  const w = wrap.getBoundingClientRect();
  const out: Obstacles = { moving: [], points: [], fixed: [] };
  for (const g of wrap.querySelectorAll<SVGGraphicsElement>(".kg-graph .kg-node, .kg-graph .kg-flow-node")) out.moving.push(relBox(g.getBoundingClientRect(), w));
  for (const p of wrap.querySelectorAll<SVGPathElement>(".kg-graph .kg-edge, .kg-graph .kg-flow-edge")) {
    try {
      const m = p.getScreenCTM?.();
      if (!m || typeof p.getTotalLength !== "function") { out.moving.push(relBox(p.getBoundingClientRect(), w)); continue; }
      const len = p.getTotalLength(), n = Math.max(2, Math.ceil((len * Math.hypot(m.a, m.b)) / 5));
      for (let i = 0; i <= n; i++) { const q = p.getPointAtLength((len * i) / n); out.points.push(m.a * q.x + m.c * q.y + m.e - w.left, m.b * q.x + m.d * q.y + m.f - w.top); }
    } catch { out.moving.push(relBox(p.getBoundingClientRect(), w)); }
  }
  for (const f of fixedSel ? wrap.querySelectorAll<HTMLElement>(fixedSel) : []) out.fixed.push(relBox(f.getBoundingClientRect(), w));
  return out;
}
/** Occupancy of the stage in 8px cells with a summed-area table, so any rectangle is tested in constant time. */
class FreeGrid {
  private cols: number; private rows: number; private occ: Uint8Array; private sum: Int32Array;
  constructor(W: number, H: number) {
    this.cols = Math.ceil(W / CELL); this.rows = Math.ceil(H / CELL);
    this.occ = new Uint8Array(this.cols * this.rows); this.sum = new Int32Array((this.cols + 1) * (this.rows + 1));
  }
  private mark(l: number, t: number, r: number, b: number) {
    const x0 = Math.max(0, Math.floor((l - CLEAR) / CELL)), x1 = Math.min(this.cols - 1, Math.floor((r + CLEAR) / CELL));
    const y0 = Math.max(0, Math.floor((t - CLEAR) / CELL)), y1 = Math.min(this.rows - 1, Math.floor((b + CLEAR) / CELL));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) this.occ[y * this.cols + x] = 1;
  }
  fill(o: Obstacles, dx: number, dy: number) {
    this.occ.fill(0);
    for (const b of o.moving) this.mark(b.l + dx, b.t + dy, b.r + dx, b.b + dy);
    for (let i = 0; i < o.points.length; i += 2) this.mark(o.points[i] + dx, o.points[i + 1] + dy, o.points[i] + dx, o.points[i + 1] + dy);
    for (const b of o.fixed) this.mark(b.l, b.t, b.r, b.b);
    const C = this.cols + 1;
    for (let y = 0; y < this.rows; y++) for (let x = 0; x < this.cols; x++)
      this.sum[(y + 1) * C + x + 1] = this.occ[y * this.cols + x] + this.sum[y * C + x + 1] + this.sum[(y + 1) * C + x] - this.sum[y * C + x];
  }
  /** Occupied cells under a rectangle (0 = clear). */
  count(x: number, y: number, w: number, h: number) {
    const C = this.cols + 1;
    const x0 = Math.max(0, Math.floor(x / CELL)), x1 = Math.min(this.cols, Math.ceil((x + w) / CELL));
    const y0 = Math.max(0, Math.floor(y / CELL)), y1 = Math.min(this.rows, Math.ceil((y + h) / CELL));
    if (x1 <= x0 || y1 <= y0) return 0;
    return this.sum[y1 * C + x1] - this.sum[y0 * C + x1] - this.sum[y1 * C + x0] + this.sum[y0 * C + x0];
  }
}
const steps = (lo: number, hi: number) => { const out: number[] = []; for (let v = lo; v < hi; v += CELL) out.push(v); out.push(Math.max(lo, hi)); return out; };
/** Pan offsets in order of distance: along each axis first, then coarse diagonals. */
function panCandidates(W: number, H: number): [number, number][] {
  const c: [number, number][] = [];
  for (let k = 40; k <= W; k += 40) c.push([-k, 0], [k, 0]);
  for (let k = 40; k <= H; k += 40) c.push([0, -k], [0, k]);
  for (let i = 120; i <= W; i += 120) for (let j = 120; j <= H; j += 120) c.push([-i, -j], [-i, j], [i, -j], [i, j]);
  return c.sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1]));
}

/** A recorded trace drawn as a graph node: from the imported index, or from the loaded trace itself. */
interface TraceInfo { id: string; name: string; start_us?: number; duration_us?: number; duration_recorded?: boolean; spans?: number; error?: boolean; referenced?: boolean }
/** Trace nodes hanging off one graph node, plus how many more are recorded. */
interface Fan { from: string; items: TraceInfo[]; more: number }
const TRACE_W = 268, TRACE_STEP = 12;
const infoOf = (t: ImportedTrace): TraceInfo => ({ id: t.trace_id, name: t.root_name || "(unnamed root)", start_us: t.start_us, duration_us: t.duration_us, spans: t.span_count, error: t.has_error, referenced: t.referenced });
function infoFromTrace(id: string, data: Trace): TraceInfo {
  const ids = new Set(data.spans.map((s) => s.id));
  const root = data.root_span ?? data.spans.find((s) => !s.parent_id || !ids.has(s.parent_id));
  return {
    id, name: root?.name || "(unnamed root)", start_us: root?.start_time_us,
    duration_us: recordedTraceDurationUs(data), duration_recorded: true,
    spans: data.spans.length, error: data.spans.some((s) => /error|fail/i.test(s.status)),
  };
}

export function createKnowledgeGraph(deps: KnowledgeGraphDeps) {
  let sessions: Session[] | null = null, sessionsError = "";
  let sessionsRefreshing = false;
  let hawkOpen = false, hawkLoading = false, hawkError = "", hawkIds: string[] | null = null;
  let hawkSelected = "", hawkDetail: HawkRecordedSession | null = null, hawkDetailError = "", hawkDetailLoading = false, hawkGen = 0;
  let overview: ImportedTraceOverview | null = null, overviewError = "";
  let loading: Promise<void> | null = null, loaded = false;
  /** A press is in progress inside the graph; redraws wait for its release. */
  let pointerHeld = false, drawPending = false;
  const trackedHosts = new WeakSet<HTMLElement>();
  function trackPointer(el: HTMLElement) {
    if (trackedHosts.has(el)) return;
    trackedHosts.add(el);
    el.addEventListener("pointerdown", (ev) => { if (ev.button === 0) pointerHeld = true; }, true);
  }
  const release = () => {
    if (!pointerHeld) return;
    pointerHeld = false;
    // After the click: it is dispatched right after pointerup, on the element
    // that was pressed. A deferred redraw runs once it has been handled.
    if (drawPending) setTimeout(() => { if (!pointerHeld && drawPending) { drawPending = false; draw(); } }, 0);
  };
  for (const t of ["pointerup", "pointercancel", "blur"] as const) window.addEventListener(t, release, true);
  /** New traces were recorded since the overview loaded; the next showing reloads it. */
  let stale = false;
  let focus: string | null = null, selected: string | null = null;
  // Drill-down path (project › agent › session); only its lineage is drawn.
  let path: Level[] = [], projectOverview: ImportedTraceOverview | null = null;
  let projectLoading = false, projectError = "", projectGen = 0;
  let search = "";
  const kinds = new Set<GraphKind>([...KINDS, "more"]);
  let trace: { id: string; from: string | null; info?: TraceInfo } | null = null;
  let traceGen = 0, openGen = 0;
  // The scoped session's traces, drawn as nodes fanning out from it.
  let fanned: { key: string; state: "loading" | "ready" | "error"; items: ImportedTrace[]; matched: number } | null = null;
  let fanGen = 0;
  // Loom message history per connected session, read when its card opens.
  const histories = new Map<string, { state: "loading" | "ready" | "error"; messages: HistoryMessage[]; error: string }>();
  let historyGen = 0;
  // Loom's recorded parent-session answers by raw session ID; cleared on Reload.
  const lineage = new Map<string, LineageState>();
  const lineagePending = new Set<string>();
  let lineageGen = 0, lineageUnsupported: SessionLineageLookup | null = null;
  let loadedTrace: { key: string; state: "loading" | "ready" | "error"; data?: Trace; error?: string } | null = null;
  const expanded = new Set<string>();
  const branches = new Set<string>();
  let disconnected = false;
  let disclosure: FlowDisclosure["continuation"] = new Map();
  let flowSel: string | null = null, tab: SpanTab = "Summary";
  let positionedFlow: string | null = null;
  /**
   * One trace view: internal steps start folded (the quietest level), any
   * folded group opens in place, and "Expand all" shows every recorded span.
   * The former Overview / Operations / All spans switch chose between those
   * same states, so it is gone.
   */
  const level: FlowLevel = "overview";
  let failIdx = -1;
  let view: PanZoom | null = null;
  // Details card over the stage: shown for a selection until closed; the summary opens on request.
  // The details card is opt-in: hidden on entry; activating a node (or pressing Details) opens it for the selection until dismissed.
  let cardOn = false, lastCardKey = "", returnFocus = false;
  let stagePan: ((dx: number, dy: number) => void) | null = null;
  // The pan a request would actually get once clamped, without applying it.
  let stageProbe: ((dx: number, dy: number) => [number, number]) | null = null;
  // Narrows the graph viewport by a right/bottom inset so a docked card has its own room.
  let stageDock: ((r: number, b: number) => void) | null = null;
  let placing = false;
  // Zoom and Details controls for the current stage; they render in the header.
  let zoomTools: HTMLElement | null = null;
  let page = { offset: 0, search: "" };
  let source = "";
  try { source = localStorage.getItem(TRACE_SOURCE_KEY) ?? ""; } catch { /* storage unavailable */ }
  let sourceDraft = source, sourceError = "", sourcesOpen = false;
  let host: HTMLElement | null = null, notes: KnowledgeNote[] = [], edges: KnowledgeEdge[] = [];

  function load(force = false) {
    if (loading || (loaded && !force)) return;
    if (force) { ++historyGen; histories.clear(); resetLineage(); }
    loading = (async () => {
      const [s, o] = await Promise.allSettled([deps.loadSessions(), deps.loadOverview()]);
      sessions = s.status === "fulfilled" ? s.value : null; sessionsError = s.status === "rejected" ? errText(s.reason) : "";
      overview = o.status === "fulfilled" ? o.value : null; overviewError = o.status === "rejected" ? errText(o.reason) : "";
      loaded = true;
    })().finally(() => { loading = null; draw(); });
    draw();
  }

  async function refreshSessions() {
    if (sessionsRefreshing || loading) return;
    sessionsRefreshing = true; draw();
    try {
      sessions = await deps.loadSessions();
      sessionsError = "";
      ++historyGen;
      histories.clear();
    } catch (e) {
      sessionsError = errText(e);
    } finally {
      sessionsRefreshing = false; draw();
    }
  }

  async function refreshHawk() {
    if (!deps.loadHawkSessions || hawkLoading) return;
    hawkLoading = true; hawkError = ""; draw();
    try {
      hawkIds = await deps.loadHawkSessions();
      if (hawkSelected && !hawkIds.includes(hawkSelected)) { ++hawkGen; hawkSelected = ""; hawkDetail = null; hawkDetailError = ""; hawkDetailLoading = false; }
      else if (hawkSelected) void openHawk(hawkSelected);
    } catch (e) { hawkError = errText(e); }
    finally { hawkLoading = false; draw(); }
  }

  async function openHawk(id: string) {
    if (!deps.loadHawkSession) return;
    const gen = ++hawkGen;
    hawkSelected = id; hawkDetail = null; hawkDetailError = ""; hawkDetailLoading = !!id; draw();
    if (!id) return;
    try {
      const detail = await deps.loadHawkSession(id);
      if (gen === hawkGen) hawkDetail = detail;
    } catch (e) { if (gen === hawkGen) hawkDetailError = errText(e); }
    finally { if (gen === hawkGen) { hawkDetailLoading = false; draw(); } }
  }

  function scopeOf(): GraphScope | null {
    if (!path.length) return null;
    const s: GraphScope = {};
    // A derived level (filled in for the drawn lineage) narrows the query only once it is the level shown.
    path.forEach((l, i) => { if (!l.derived || i === path.length - 1) s[l.kind] = l.value; });
    return s;
  }
  const target = () => scopeKey(scopeOf());

  function model(): GraphModel {
    return buildGraphModel({ notes, edges, sessions, groups: (path.length ? projectOverview : overview)?.groups ?? null, scope: scopeOf() ?? undefined, lineage, knownSessions: (overview?.groups ?? []).map((g) => g.session) });
  }

  /** Ask Loom once per drawn session ID for its recorded parent; answers redraw the graph. */
  function ensureLineage(m: GraphModel) {
    const ids = m.nodes.filter((n) => n.kind === "session" && !n.lineageOnly).map((n) => n.id.slice("session:".length)).filter((id) => !lineage.has(id) && !lineagePending.has(id));
    if (!ids.length) return;
    if (!deps.lookupLineage) { for (const id of ids) lineage.set(id, { state: "unknown", reason: "lineage lookup is not available in this build" }); return; }
    // An older Loom has no lineage endpoint; one answer says so for every later session too.
    if (lineageUnsupported) { for (const [id, st] of lineageStates(ids, lineageUnsupported)) lineage.set(id, st); return; }
    const gen = lineageGen;
    for (const id of ids) lineagePending.add(id);
    deps.lookupLineage(ids).then(
      (r) => { if (gen !== lineageGen) return; if (!r.supported) lineageUnsupported = r; for (const [id, st] of lineageStates(ids, r)) lineage.set(id, st); },
      (e) => { if (gen !== lineageGen) return; for (const [id, st] of lineageStates(ids, null, errText(e))) lineage.set(id, st); },
    ).finally(() => { if (gen !== lineageGen) return; for (const id of ids) lineagePending.delete(id); draw(); });
  }
  function resetLineage() { ++lineageGen; lineage.clear(); lineagePending.clear(); lineageUnsupported = null; }

  function setPath(next: Level[]) {
    ++projectGen; path = next; projectOverview = null; projectLoading = false; projectError = "";
    focus = null; selected = target(); trace = null; search = ""; page = { offset: 0, search: "" }; view = null;
    if (path.length) void loadProject();
    else if (stale && !loading) { stale = false; load(true); }
    else draw();
  }


  /** Scope the graph to a project, agent or session, keeping only shallower levels of the path. */
  function enter(n: GraphNode) {
    if (n.kind !== "project" && n.kind !== "agent" && n.kind !== "session") return;
    if (target() === n.id) { selected = n.id; draw(); return; }
    const kind = n.kind;
    const levels = path.filter((l) => RANK[l.kind] < RANK[kind]);
    // A session entered straight from its project still keeps its recorded agent (and so on up) in the path.
    const m = model();
    let cur = n.id;
    for (const k of (["agent", "project"] as const).filter((k) => RANK[k] < RANK[kind])) {
      const have = levels.find((l) => l.kind === k);
      if (have) { cur = `${k}:${have.value}`; continue; }
      const e = m.edges.find((x) => x.to === cur && x.from.startsWith(`${k}:`));
      if (!e) continue;
      levels.push({ kind: k, value: e.from.slice(k.length + 1), label: m.nodes.find((x) => x.id === e.from)?.label ?? e.from.slice(k.length + 1), derived: true });
      cur = e.from;
    }
    levels.sort((a, b) => RANK[a.kind] - RANK[b.kind]);
    setPath([...levels, { kind, value: n.id.slice(n.id.indexOf(":") + 1), label: n.label }]);
  }

  async function loadProject(append = false) {
    const scope = scopeOf();
    if (!scope || projectLoading) return;
    const gen = ++projectGen;
    const offset = append ? projectOverview?.groups.length ?? 0 : 0;
    projectLoading = true; projectError = ""; draw();
    try {
      const next = await deps.loadProject(scope, offset);
      if (gen !== projectGen) return;
      projectOverview = { ...next, groups: append ? [...(projectOverview?.groups ?? []), ...next.groups] : next.groups };
    } catch (e) {
      if (gen !== projectGen) return;
      projectError = errText(e);
    } finally {
      if (gen === projectGen) { projectLoading = false; draw(); }
    }
  }

  /** Open a trace in place: its flow grows out of `from` on the same canvas. */
  function openTrace(id: string, from: string | null, info?: TraceInfo) {
    trace = { id, from, info }; flowSel = null; tab = "Summary"; expanded.clear(); branches.clear(); disconnected = false; view = null;
    deps.showTraceInspector?.();
    draw();
  }
  function closeTrace() { trace = null; flowSel = null; view = null; draw(); }
  /** Scope the drill path to the trace's recorded index metadata and open it in place. */
  function applyRecorded(id: string, recorded: ImportedTrace | null) {
    const { levels, from } = recordedTraceScope(recorded);
    const st = { flowSel, tab };
    setPath(levels.map((l) => ({ ...l, label: l.value })));
    trace = { id, from, info: recorded ? infoOf(recorded) : undefined };
    ({ flowSel, tab } = st);
    draw();
  }
  /**
   * Open one exact trace on the graph, as Executions does. Its lineage comes
   * from the imported index entry (passed in or found by exact ID); a trace
   * the index does not associate opens standalone, with no edge — until its
   * live GetTrace record names a session (ensureTrace), which resolves it
   * to that session instead. The index association, when present, is kept:
   * it is what the trace was opened from.
   */
  function openRecordedTrace(id: string, traceSource: string, recorded?: ImportedTrace) {
    const norm = normalizeTraceSource(traceSource);
    source = "addr" in norm ? norm.addr : source;
    focus = null; search = ""; cardOn = false; failIdx = -1;
    flowSel = null; tab = "Summary"; expanded.clear(); branches.clear(); disconnected = false;
    if (recorded) { applyRecorded(id, exactIndexedTrace([recorded], id)); return; }
    applyRecorded(id, null);
    const gen = ++openGen;
    lookupIndexedTrace(deps.listTraces, id).then(
      (hit) => { if (hit && trace?.id === id && openGen === gen) applyRecorded(id, hit); },
      () => { /* no index: the trace stays standalone */ },
    );
  }
  /** Fetch the open trace once per trace and source; late replies are dropped. */
  function ensureTrace() {
    if (!trace) return;
    const key = `${trace.id}@${source}`;
    if (loadedTrace?.key === key) return;
    const gen = ++traceGen;
    loadedTrace = { key, state: "loading" };
    deps.getTrace(trace.id, source).then(
      (data) => {
        if (gen !== traceGen) return;
        loadedTrace = { key, state: "ready", data };
        // Trace-to-session correlation (Step 3): the live record names the
        // session the trace actually ran in. When the imported index had no
        // association for this trace, that session becomes the rail the
        // flow hangs off — but only if the session node is in the drawn
        // scope; nothing is invented when it is not (the trace stays
        // standalone, and the panel still shows the session). An index
        // association is never overwritten: it is what the trace was
        // opened from, and a live/index disagreement stays visible in the
        // panel's Session fact rather than being silently resolved.
        if (trace && !trace.from) {
          const sessionId = liveTraceSessionId(data);
          if (sessionId) trace.from = `session:${sessionId}`;
        }
        view = null; draw();
      },
      (e) => { if (gen === traceGen) { loadedTrace = { key, state: "error", error: errText(e) }; draw(); } },
    );
  }

  /** Page the scoped session's traces from the imported index; late replies are dropped. */
  function ensureFan(more = false) {
    const last = path[path.length - 1];
    if (last?.kind !== "session") return;
    const key = last.value;
    if (!more && fanned?.key === key) return;
    if (more && (fanned?.key !== key || fanned.state === "loading")) return;
    const gen = ++fanGen;
    const prev = more ? fanned!.items : [];
    fanned = { key, state: "loading", items: prev, matched: fanned?.key === key ? fanned.matched : 0 };
    deps.listTraces({ session: key, offset: prev.length, limit: TRACE_STEP }).then(
      (r) => { if (gen === fanGen) { fanned = { key, state: "ready", items: [...prev, ...r.items], matched: r.matched }; if (more) view = null; draw(); } },
      () => { if (gen === fanGen) { fanned = { key, state: "error", items: prev, matched: prev.length }; draw(); } },
    );
  }
  function fanFor(m: GraphModel): Fan | null {
    const last = path[path.length - 1];
    if (last?.kind !== "session" || fanned?.key !== last.value || !fanned.items.length) return null;
    const from = `session:${last.value}`;
    if (!m.nodes.some((n) => n.id === from)) return null;
    return { from, items: fanned.items.map(infoOf), more: Math.max(0, fanned.matched - fanned.items.length) };
  }
  function traceInfo(): TraceInfo {
    if (trace!.info) return trace!.info;
    if (loadedTrace?.state === "ready") return infoFromTrace(trace!.id, loadedTrace.data!);
    return { id: trace!.id, name: `Trace ${trace!.id.slice(0, 12)}…` };
  }

  function render(parent: HTMLElement, nextNotes: KnowledgeNote[], nextEdges: KnowledgeEdge[]) {
    if (parent !== host) { cardOn = false; trackPointer(parent); }
    host = parent; notes = nextNotes; edges = nextEdges;
    if (stale && !loading) { stale = false; load(true); } else load();
    draw();
  }

  function draw() {
    if (!host || !host.isConnected) return;
    // A redraw replaces every element. One that lands between a press and its
    // release would swap the pressed button for a new one and the click would
    // be lost, so a redraw waits until the pointer is released (see below).
    if (pointerHeld) { drawPending = true; return; }
    const previousSources = document.querySelector<HTMLDetailsElement>(".kg-sources");
    if (previousSources) sourcesOpen = previousSources.open;
    const headerActive = (document.activeElement as HTMLElement | null)?.closest(".knowledge-graph-head")
      ? document.activeElement as HTMLElement : null;
    const headerFocus = headerActive?.dataset.headerFocus;
    const focusedInput = headerActive instanceof HTMLInputElement ? headerActive : null;
    const inputSelection = focusedInput ? [focusedInput.selectionStart, focusedInput.selectionEnd] as const : null;
    const wasInCard = !!(document.activeElement as Element | null)?.closest?.(".kg-card");
    const activeElement = document.activeElement as HTMLElement | null;
    const tracePane = activeElement?.closest<HTMLElement>("#inspector-trace");
    const focusedButton = tracePane && activeElement?.tagName === "BUTTON"
      ? [...tracePane.querySelectorAll("button")].indexOf(activeElement as HTMLButtonElement) : -1;
    const full = model();
    ensureLineage(full);
    if (focus && !full.nodes.some((n) => n.id === focus)) focus = null;
    if (selected && !full.nodes.some((n) => n.id === selected) && !(projectLoading && selected === target())) selected = null;
    const root = el("div", "", "kg");
    // Sources, search, filters, pager and graph controls live in the Knowledge header, not over the canvas.
    const meta = statusLine();
    const controls = el("div", "", "kg-controls");
    zoomTools = null;
    if (trace) {
      ensureTrace();
      const keep = new Set([...path.map((l) => `${l.kind}:${l.value}`), trace.from ?? ""]);
      // Recorded ancestors of the trace's node (project › agent › session) stay on the rail.
      for (let grew = true; grew;) { grew = false; for (const e of full.edges) if (e.kind !== "parent" && keep.has(e.to) && !keep.has(e.from)) { keep.add(e.from); grew = true; } }
      const lineage: GraphModel = { nodes: full.nodes.filter((n) => keep.has(n.id)), edges: full.edges.filter((e) => keep.has(e.from) && keep.has(e.to)) };
      const data = loadedTrace?.state === "ready" ? loadedTrace.data! : null;
      const fullFlow = data ? buildFlow(data, expanded, level) : null;
      const rootId = data && fullFlow ? flowRootSpan(data, fullFlow)?.id : undefined;
      const projected = fullFlow && rootId !== undefined ? discloseFlow(fullFlow, fullFlow.owner.get(rootId) ?? `span:${rootId}`, branches, disconnected) : null;
      const flow = projected?.flow ?? fullFlow;
      disclosure = projected?.continuation ?? new Map();
      if (flowSel && !flow?.nodes.some((n) => n.id === flowSel)) flowSel = null;
      const allGroups = new Set(data?.spans.map((s) => `group:${s.id}`) ?? []);
      const layout = data ? buildFlow(data, allGroups, level) : null;
      const layoutRoot = rootId !== undefined && layout ? layout.owner.get(rootId) ?? `span:${rootId}` : null;
      const backdrop = layout && layoutRoot
        ? discloseFlow(layout, layoutRoot, new Set(layout.nodes.map((n) => n.id)), true).flow
        : layout;
      const body = el("div", "", "kg-body");
      const st = stage(lineage, backdrop, flow, !!tracePane);
      body.append(st);
      root.append(body);
      controls.append(exploreMenu());
      mountHead(root, meta, controls);
      host.replaceChildren(root);
      restoreHeaderFocus(headerFocus, inputSelection);
      if (deps.setTraceInspector) {
        deps.setTraceInspector(flowPanel(flow));
        if (focusedButton >= 0) requestAnimationFrame(() => document.querySelectorAll<HTMLButtonElement>("#inspector-trace button")[focusedButton]?.focus({ preventScroll: true }));
      }
      else mountCard(st, flowPanel(flow), wasInCard);
      return;
    }
    deps.setTraceInspector?.(null);
    controls.append(toolbar());
    if (path.length) {
      const progress = el("div", "", "kg-pager");
      progress.setAttribute("role", "status");
      progress.append(el("span", projectLoading ? `Loading ${path[path.length - 1].label}…` : projectError ? `Could not load ${KIND_LABEL[path[path.length - 1].kind].toLowerCase()}: ${projectError}` : `${projectOverview?.groups.length ?? 0} of ${projectOverview?.group_total ?? 0} recorded groups · ${plural(projectOverview?.total_traces ?? 0, "trace")}`));
      if (projectError) progress.append(btn("Try again", () => { void loadProject(projectOverview !== null); }));
      else if (projectOverview && projectOverview.groups.length < projectOverview.group_total) {
        const more = btn("Load more groups", () => { view = null; void loadProject(true); });
        more.disabled = projectLoading; progress.append(more);
      }
      controls.append(progress);
    }
    const body = el("div", "", "kg-body");
    ensureFan();
    const shown = filterModel(neighbourhood(full, focus), kinds, search);
    if (selected && !shown.nodes.some((n) => n.id === selected) && !(projectLoading && selected === target())) selected = null;
    const st = stage(shown);
    body.append(st);
    root.append(body);
    mountHead(root, meta, controls);
    host.replaceChildren(root);
    restoreHeaderFocus(headerFocus, inputSelection);
    mountCard(st, panel(full), wasInCard);
  }

  function restoreHeaderFocus(key?: string, selection?: readonly [number | null, number | null] | null) {
    if (!key) return;
    const target = document.querySelector<HTMLElement>(`.knowledge-graph-head [data-header-focus="${key}"]`);
    target?.focus({ preventScroll: true });
    if (target instanceof HTMLInputElement && selection?.[0] !== null && selection?.[1] !== null && selection)
      target.setSelectionRange(selection[0], selection[1]);
  }

  /** Fill the graph part of the unified Knowledge header; without one (tests, other hosts) it sits above the stage. */
  function mountHead(root: HTMLElement, meta: HTMLElement, controls: HTMLElement) {
    controls.append(meta);
    if (zoomTools) controls.append(zoomTools);
    const slot = host?.closest?.(".view-knowledge")?.querySelector<HTMLElement>("#knowledge-graph-head");
    if (slot) { slot.hidden = false; slot.replaceChildren(controls); return; }
    const head = el("div", "", "knowledge-graph-head"); head.append(controls);
    root.prepend(head);
  }

  function selKey() { return trace ? (flowSel ? `f:${flowSel}` : "") : selected ? `n:${selected}` : ""; }
  function cardVisible() { return cardOn; }
  function selectedEl(wrap: HTMLElement) {
    return trace
      ? wrap.querySelector<SVGGElement>(`[data-flow-id="${CSS.escape(flowSel ?? "")}"]`)
      : wrap.querySelector<SVGGElement>(`[data-node-id="${CSS.escape(selected ?? "")}"]`);
  }
  function closeCard() {
    cardOn = false; returnFocus = true; draw();
  }
  /** Float the details panel over the stage as a card, or offer a Details button when it is closed. */
  function mountCard(wrap: HTMLElement, side: HTMLElement, wasInCard: boolean) {
    const k = selKey();
    if (!cardVisible()) {
      lastCardKey = "";
      const open = btn("Details", () => { cardOn = true; draw(); }, "btn ghost exec-tool kg-card-open");
      open.setAttribute("aria-label", k ? "Show details for the selection" : trace ? "Show trace summary" : "Show graph summary");
      zoomTools?.prepend(open);
      if (returnFocus || wasInCard) { returnFocus = false; requestAnimationFrame(() => (selectedEl(wrap) ?? wrap).focus({ preventScroll: true })); }
      return;
    }
    returnFocus = false;
    side.classList.add("kg-card"); side.tabIndex = -1;
    const x = btn("×", closeCard, "kg-card-close"); x.setAttribute("aria-label", "Close details"); x.title = "Close (Esc)";
    side.prepend(x);
    side.addEventListener("keydown", (ev) => { if (ev.key === "Escape") { ev.preventDefault(); closeCard(); } ev.stopPropagation(); });
    for (const t of ["pointerdown", "wheel", "dblclick"]) side.addEventListener(t, (ev) => ev.stopPropagation());
    side.style.visibility = "hidden";
    wrap.append(side);
    const ck = k || "summary";
    const focusIn = wasInCard || ck !== lastCardKey;
    lastCardKey = ck;
    requestAnimationFrame(() => { placeCard(wrap, side); side.style.visibility = ""; if (focusIn) side.focus({ preventScroll: true }); });
  }
  /**
   * The card only ever sits in empty canvas: every drawn node, label and edge is an obstacle.
   * It looks for the free spot nearest the selection; when none exists it pans the graph by the
   * smallest offset that opens one while the selection stays on screen. When the graph is denser
   * than the stage, the card docks to the edge and the graph viewport narrows beside it, so the
   * graph moves aside rather than being covered. `allowPan` is false when re-fitting after the
   * user pans, so the graph is never moved out from under them.
   */
  function placeCard(wrap: HTMLElement, card: HTMLElement, allowPan = true) {
    const W = wrap.clientWidth, H = wrap.clientHeight, m = 8;
    if (!W || !H) return;
    // Panning or zooming inside a docked viewport never reaches under the card.
    if (!allowPan && wrap.classList.contains("kg-stage-docked")) return;
    const sheet = W < 640;
    const prevLeft = parseFloat(card.style.left), prevTop = parseFloat(card.style.top);
    card.classList.toggle("kg-card-sheet", sheet);
    card.style.left = card.style.top = card.style.maxHeight = "";
    const box = (): Box | null => {
      const n = selectedEl(wrap); if (!n) return null;
      return relBox(n.getBoundingClientRect(), wrap.getBoundingClientRect());
    };
    placing = true;
    try {
      stageDock?.(0, 0);
      let n = box();
      // A resize or stale view can leave the selection off-stage; bring it back first.
      if (allowPan && n && (n.l < m || n.r > W - m || n.t < m || n.b > H - m)) { stagePan?.(W / 2 - (n.l + n.r) / 2, H / 2 - (n.t + n.b) / 2); n = box(); }
      const cw = sheet ? W - 2 * m : card.offsetWidth;
      const ch0 = Math.min(card.offsetHeight, sheet ? Math.round(H * 0.48) : Math.max(220, Math.round(H * 0.62)), H - 2 * m);
      let ch = ch0;
      const obs = cardObstacles(wrap);
      const grid = new FreeGrid(W, H);
      const search = (dx: number, dy: number, overlap: boolean) => {
        grid.fill(obs, dx, dy);
        const nb = n && { l: n.l + dx, t: n.t + dy, r: n.r + dx, b: n.b + dy };
        const xs = sheet ? [m] : steps(m, W - m - cw), ys = sheet ? [H - m - ch] : steps(m, H - m - ch);
        let best: { x: number; y: number; cost: number; score: number } | null = null;
        for (const y of ys) for (const x of xs) {
          const cost = grid.count(x, y, cw, ch);
          if (cost && !overlap) continue;
          if (nb && x < nb.r + 4 && x + cw > nb.l - 4 && y < nb.b + 4 && y + ch > nb.t - 4) continue;
          // Nearest to the selection; with nothing selected, toward the top-right corner.
          const score = nb ? Math.hypot(Math.max(nb.l - (x + cw), x - nb.r, 0), Math.max(nb.t - (y + ch), y - nb.b, 0)) + Math.abs(y - nb.t) * 0.25 : (W - m - cw - x) + (y - m);
          if (!best || cost < best.cost || (cost === best.cost && score < best.score)) best = { x, y, cost, score };
        }
        return best;
      };
      let spot = null as { x: number; y: number } | null;
      // After a manual pan, keep the card still while its current spot is clear.
      if (!allowPan && Number.isFinite(prevLeft) && Number.isFinite(prevTop) && !sheet) {
        grid.fill(obs, 0, 0);
        if (!grid.count(prevLeft, prevTop, cw, ch)) spot = { x: prevLeft, y: prevTop };
      }
      if (!spot) spot = search(0, 0, false);
      if (!spot && allowPan && stageProbe) {
        const tried = new Set<string>(["0,0"]);
        for (const [wx, wy] of panCandidates(W, H)) {
          const [dx, dy] = stageProbe(wx, wy);
          const key = `${Math.round(dx)},${Math.round(dy)}`;
          if (tried.has(key)) continue;
          tried.add(key);
          if (n && (n.l + dx < m || n.r + dx > W - m || n.t + dy < m || n.b + dy > H - m)) continue;
          const s = search(dx, dy, false);
          if (s) { stagePan?.(dx, dy); spot = s; break; }
        }
      }
      // A card can give up height (its content scrolls) rather than cover the graph.
      for (const min = Math.min(ch0, 140); !spot && ch > min;) { ch = Math.max(min, ch - 40); spot = search(0, 0, false); }
      // Nothing clear even after panning (a graph denser than the stage): dock the card and narrow the
      // graph viewport to the space beside it, then keep the selection inside that space.
      if (!spot && stageDock) {
        ch = ch0;
        spot = sheet ? { x: m, y: H - m - ch } : { x: W - m - cw, y: m };
        const r = sheet ? 0 : cw + 2 * m, b = sheet ? ch + 2 * m : 0;
        stageDock(r, b);
        const s = box(), vw = W - r, vh = H - b;
        if (s && (s.l < m || s.r > vw - m || s.t < m || s.b > vh - m)) stagePan?.(vw / 2 - (s.l + s.r) / 2, vh / 2 - (s.t + s.b) / 2);
      }
      if (!spot) { ch = ch0; spot = search(0, 0, true) ?? { x: W - m - cw, y: m }; }
      if (!sheet) card.style.left = `${spot.x}px`;
      card.style.top = `${spot.y}px`;
      card.style.maxHeight = `${ch}px`;
    } finally { placing = false; }
  }

  function label(id: string | null, m: GraphModel) { return m.nodes.find((n) => n.id === id)?.label ?? id ?? ""; }
  function statusLine() {
    const details = el("details", "", "kg-sources"); details.open = sourcesOpen;
    details.addEventListener("toggle", () => { sourcesOpen = details.open; });
    const summary = el("summary", !loaded ? "Sources · loading" : (!sessions || sessionsError || !overview || lineageUnsupported) ? "Sources · attention" : "Sources");
    summary.dataset.headerFocus = "sources";
    details.append(summary);
    const wrap = el("div", "", "kg-meta");
    const p = el("p", "", "kg-status");
    const parts: string[] = [];
    if (!loaded) parts.push("Loading sessions and the stored trace index…");
    else {
      parts.push(sessions ? `Connected Loom: ${plural(sessions.length, "session")}${sessionsError ? `; refresh failed: ${sessionsError}` : ""}` : `Connected Loom sessions unavailable: ${sessionsError}`);
      parts.push(overview
        ? `Stored traces (loom.db): ${plural(overview.total_traces, "trace")} in ${plural(overview.group_total, "recorded group")}${overview.group_total > overview.groups.length ? `, ${overview.groups.length} shown` : ""}`
        : `Imported traces unavailable: ${overviewError.replace(/^TRACE_INDEX_MISSING: /, "")}`);
      parts.push("Loom sessions and history are snapshots; a running execution or live trace is not established by this view");
      if (lineageUnsupported) parts.push("Session lineage unavailable: the connected Loom has no lineage lookup");
    }
    p.textContent = parts.join(" · ");
    const src = el("form", "", "kg-source");
    const input = el("input"); input.value = sourceDraft; input.placeholder = "Connected Loom"; input.setAttribute("aria-label", "Trace source (archive or loopback address)"); input.size = 16; input.dataset.headerFocus = "source-input";
    input.addEventListener("input", () => { sourceDraft = input.value; });
    const err = el("span", sourceError, "kg-source-error"); err.setAttribute("role", "status");
    const use = el("button", "Use", "btn ghost"); use.dataset.headerFocus = "source-use";
    src.append(el("span", "Traces open from"), input, use, err);
    src.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const r = normalizeTraceSource(input.value);
      if ("error" in r) { sourceError = r.error; err.textContent = sourceError; return; }
      source = r.addr; sourceDraft = source; sourceError = "";
      try { source ? localStorage.setItem(TRACE_SOURCE_KEY, source) : localStorage.removeItem(TRACE_SOURCE_KEY); } catch { /* storage unavailable */ }
      draw();
    });
    const note = el("p", "Durable trajectory history requires an authorized gateway. Open Graph → Durable history to check availability; an HTTP 404 does not provide recorded events.", "kg-gateway-note");
    wrap.append(p, src, note); details.append(wrap);
    return details;
  }

  /** Keep discovery available in both the graph overview and open trace mode. */
  function exploreMenu() {
    const explore = el("details", "", "kg-explore-menu");
    const summary = el("summary", "Explore", "btn ghost");
    summary.title = "Find traces or inspect authenticated durable history";
    summary.dataset.headerFocus = "explore";
    explore.append(summary);
    const options = el("div", "", "kg-explore-options");
    if (deps.browseTraces) options.append(btn("Find traces", () => { explore.open = false; deps.browseTraces!(); }));
    if (deps.browseDurableHistory) options.append(btn("Durable history", () => { explore.open = false; deps.browseDurableHistory!(); }));
    explore.append(options);
    return explore;
  }

  function toolbar() {
    const bar = el("div", "", "kg-toolbar");
    const q = el("input", "", "kg-search"); q.type = "search"; q.placeholder = "Find agent, session, project or note"; q.value = search; q.setAttribute("aria-label", "Find in graph"); q.dataset.headerFocus = "search";
    let t = 0;
    q.addEventListener("input", () => { search = q.value; clearTimeout(t); t = window.setTimeout(() => { view = null; draw(); }, 200); });
    const legend = el("div", "", "kg-legend"); legend.setAttribute("aria-label", "Node types (toggle to filter)");
    for (const k of KINDS) {
      const b = btn("", () => { kinds.has(k) ? kinds.delete(k) : kinds.add(k); if (k === "session") kinds.has(k) ? kinds.add("more") : kinds.delete("more"); view = null; draw(); }, "kg-chip");
      b.dataset.kind = k; b.dataset.headerFocus = `filter-${k}`; b.setAttribute("aria-pressed", String(kinds.has(k)));
      b.append(el("i", "", "kg-swatch"), el("span", KIND_LABEL[k]));
      legend.append(b);
    }
    const reload = btn("Reload graph", () => { resetLineage(); if (path.length) { void loadProject(); } else load(true); });
    reload.dataset.headerFocus = "reload"; reload.title = path.length ? "Reload the current scope and session lineage" : "Reload Loom sessions, trace index and session lineage";
    const sessionPicker = el("select", "", "kg-session-picker");
    sessionPicker.setAttribute("aria-label", "Open a connected Loom session");
    sessionPicker.title = "Recorded Loom sessions; this does not indicate a running execution.";
    sessionPicker.dataset.headerFocus = "session-picker";
    const all = el("option", "Loom sessions"); all.value = ""; sessionPicker.append(all);
    for (const s of sessions ?? []) {
      const option = el("option", s.name && s.name !== s.id ? `${s.name} · ${s.id}` : s.id);
      option.value = s.id; sessionPicker.append(option);
    }
    const current = path[path.length - 1];
    sessionPicker.value = current?.kind === "session" && sessions?.some((s) => s.id === current.value) ? current.value : "";
    sessionPicker.disabled = !sessions?.length;
    sessionPicker.addEventListener("change", () => {
      if (!sessionPicker.value) { cardOn = false; setPath([]); return; }
      const s = sessions?.find((item) => item.id === sessionPicker.value);
      if (!s) return;
      kinds.add("session"); kinds.add("more");
      cardOn = true;
      setPath([{ kind: "session", value: s.id, label: s.name || s.id }]);
    });
    const refresh = btn(sessionsRefreshing ? "Refreshing sessions…" : "Refresh sessions", () => { void refreshSessions(); });
    refresh.dataset.headerFocus = "refresh-sessions";
    refresh.disabled = sessionsRefreshing || !!loading;
    refresh.title = "Reload Loom sessions and their conversation history; not a live execution feed.";
    bar.append(q, legend, sessionPicker, refresh, reload);
    bar.append(exploreMenu());
    if (deps.loadHawkSessions && deps.loadHawkSession) bar.append(hawkPanel());
    return bar;
  }

  function hawkPanel() {
    const details = el("details", "", "kg-hawk");
    details.open = hawkOpen;
    const summary = el("summary", "Hawk recorded sessions");
    summary.dataset.headerFocus = "hawk-sessions";
    details.append(summary);
    details.addEventListener("toggle", () => {
      hawkOpen = details.open;
      if (hawkOpen && hawkIds === null && !hawkLoading && !hawkError) void refreshHawk();
    });
    const box = el("div", "", "kg-meta");
    box.append(el("p", "Hawk reads its configured Loom database. This incomplete list includes only sessions with user messages from up to 10 database sessions. It does not show running activity or full traces.", "kg-hint"));
    const refresh = btn(hawkLoading ? "Loading…" : "Refresh Hawk", () => { void refreshHawk(); });
    refresh.disabled = hawkLoading;
    const select = el("select");
    select.setAttribute("aria-label", "Open a Hawk recorded session");
    const placeholder = el("option", "Choose a recorded session"); placeholder.value = ""; select.append(placeholder);
    for (const id of hawkIds ?? []) { const option = el("option", id); option.value = id; select.append(option); }
    select.value = hawkSelected; select.disabled = !hawkIds?.length;
    select.addEventListener("change", () => { void openHawk(select.value); });
    box.append(refresh, select);
    if (hawkError) box.append(el("p", `Could not read Hawk sessions: ${hawkError}`, "kg-hint error"));
    else if (hawkIds && !hawkIds.length) box.append(el("p", "Hawk returned no sessions with user messages. It may omit sessions or fail to read a source.", "kg-hint"));
    if (hawkDetailLoading) box.append(el("p", "Reading recorded session…", "kg-hint"));
    if (hawkDetailError) box.append(el("p", `Could not read Hawk session: ${hawkDetailError}`, "kg-hint error"));
    if (hawkDetail) {
      const d = hawkDetail;
      const updated = recordedTime(d.updated_at);
      if (updated) box.append(el("p", `Last recorded update: ${updated}`, "kg-hint"));
      box.append(el("h4", `Messages (${d.messages.length})`));
      for (const m of d.messages) {
        const time = recordedTime(m.timestamp);
        const row = el("details"); row.append(el("summary", `${m.role || "Message"}${time ? ` · ${time}` : ""}`));
        row.append(el("pre", m.content ?? "No content in Hawk response", "kg-turn-text")); box.append(row);
      }
      box.append(el("h4", `Recorded tool operations (${d.tool_results.length})`));
      for (const t of d.tool_results) {
        const time = recordedTime(t.timestamp);
        const row = el("details"); row.append(el("summary", `${t.tool_name}${time ? ` · ${time}` : ""}`));
        if (t.args_json !== null) row.append(el("p", "Arguments", "kg-turn-label"), el("pre", t.args_json, "kg-turn-text"));
        if (t.result !== null) row.append(el("p", "Result", "kg-turn-label"), el("pre", t.result, "kg-turn-text"));
        if (t.error) row.append(el("p", t.error, "kg-hint error"));
        box.append(row);
      }
    }
    details.append(box);
    return details;
  }

  function stage(m: GraphModel, flow: Flow | null = null, active: Flow | null = flow, inspectorFocused = false) {
    const wrap = el("div", "", trace ? "kg-stage kg-stage-flow" : "kg-stage"); wrap.tabIndex = 0;
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-label", trace ? "Trace flow from its session. Drag or arrow keys pan; plus and minus zoom; Tab moves between stops." : "Knowledge graph. Drag or arrow keys pan; plus and minus zoom; Tab moves between nodes.");
    if (!m.nodes.length && !trace) {
      wrap.classList.add("kg-stage-empty");
      wrap.append(el("p", projectLoading ? "Loading…" : projectError ? "Unavailable. Try again, or go back up." : !loaded ? "Loading…" : search || kinds.size < 5 ? "Nothing matches this search or filter." : path.length ? "Nothing recorded at this level." : "No notes, sessions or imported traces yet. Sync from Loom or create a note.", "knowledge-empty"));
      // With no node to select there is no card either, so the way back up is offered here.
      if (path.length) wrap.append(btn(path.length > 1 ? `Up to ${path[path.length - 2].label}` : "All projects", () => setPath(path.slice(0, -1)), "btn ghost kg-up"));
      return wrap;
    }
    const fresh = !view;
    const laid = layoutModel(m);
    let { placed, width, height } = laid;
    // Recorded traces placed as nodes: the scoped session's fan, or the open trace on the rail.
    let tnodes: { info: TraceInfo; x: number; y: number }[] = [];
    let tmore: { n: number; x: number; y: number } | null = null;
    let tfrom: Placed | undefined;
    const RAIL = ROW_GAP + 14;
    if (trace) {
      // Lineage becomes a vertical rail (project above agent above session above the trace) beside the flow.
      placed = placed.map((p, i) => ({ ...p, x: PAD, y: PAD + 24 + i * RAIL }));
      // Only a recorded association links the flow to the rail; an unassociated trace stands alone.
      tfrom = trace.from ? placed.find((p) => p.node.id === trace!.from) : undefined;
      tnodes = [{ info: traceInfo(), x: PAD, y: PAD + 24 + placed.length * RAIL }];
      width = PAD * 2 + TRACE_W; height = PAD * 2 + 24 + (placed.length + 1) * RAIL;
    } else {
      const fan = fanFor(m);
      tfrom = fan ? placed.find((p) => p.node.id === fan.from) : undefined;
      if (fan && tfrom) {
        // Traces fan out one column to the right of their session; anything further right moves over.
        const sx = tfrom.x;
        placed = placed.map((p) => (p.x > sx ? { ...p, x: p.x + COL_GAP } : p));
        const tx = sx + COL_GAP;
        const top = Math.max(PAD + 24, tfrom.y - Math.floor((fan.items.length - 1) / 2) * ROW_GAP);
        tnodes = fan.items.map((info, i) => ({ info, x: tx, y: top + i * ROW_GAP }));
        if (fan.more) tmore = { n: fan.more, x: tx, y: top + fan.items.length * ROW_GAP };
        width = Math.max(width + COL_GAP, tx + TRACE_W + PAD);
        height = Math.max(height, top + (fan.items.length + (fan.more ? 1 : 0)) * ROW_GAP + PAD);
      }
    }
    const at = new Map(placed.map((p) => [p.node.id, p]));
    const svg = svgNode("svg", { class: "kg-graph", role: "group", "aria-label": trace ? `${m.nodes.length} lineage nodes${flow ? `, ${flow.nodes.length} trace stops` : ""}` : `${m.nodes.length} nodes, ${m.edges.length} recorded links` }) as SVGSVGElement;
    const focusFlowSelection = (keepInspectorFocus: boolean) => {
      const selected = svg.querySelector<SVGGElement>(`[data-flow-id="${CSS.escape(flowSel ?? "")}"]`);
      if (selected && flowSel !== positionedFlow) {
        const node = selected.getBoundingClientRect();
        const bounds = svg.getBoundingClientRect();
        const margin = 20;
        const dx = node.left < bounds.left + margin ? bounds.left + margin - node.left : node.right > bounds.right - margin ? bounds.right - margin - node.right : 0;
        let dy = node.top < bounds.top + margin ? bounds.top + margin - node.top : node.bottom > bounds.bottom - margin ? bounds.bottom - margin - node.bottom : 0;
        const legend = wrap.querySelector<HTMLElement>(".kg-flow-legend")?.getBoundingClientRect();
        if (legend && node.left < legend.right && node.right > legend.left && node.bottom + dy > legend.top && node.top + dy < legend.bottom)
          dy = legend.top - margin - node.bottom;
        if (dx || dy) stagePan?.(dx, dy);
      }
      positionedFlow = flowSel;
      if (!keepInspectorFocus) (selected ?? (fresh ? null : wrap))?.focus({ preventScroll: true });
    };
    const layer = svgNode("g", {});
    svg.append(layer);
    if (m.edges.some((e) => e.kind === "parent")) {
      const defs = svgNode("defs", {}), mk = svgNode("marker", { id: "kg-parent-arrow", viewBox: "0 0 8 8", refX: "7", refY: "4", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" });
      mk.append(svgNode("path", { d: "M0 0 L8 4 L0 8 z", class: "kg-parent-arrow" })); defs.append(mk); svg.prepend(defs);
    }
    for (const e of m.edges) {
      const a = at.get(e.from), b = at.get(e.to);
      if (!a || !b) continue;
      const [l, r] = a.x <= b.x ? [a, b] : [b, a];
      const x1 = l.x + NODE_W, y1 = l.y + NODE_H / 2, x2 = r.x + 3, y2 = r.y + NODE_H / 2;
      const same = l.x === r.x;
      const [u, w] = a.y <= b.y ? [a, b] : [b, a];
      const d = same && trace ? `M${u.x + 14} ${u.y + NODE_H / 2 + 8} V${w.y + NODE_H / 2 - 8}` : same ? `M${l.x + NODE_W} ${y1} C${l.x + NODE_W + 40} ${y1} ${l.x + NODE_W + 40} ${y2} ${l.x + NODE_W} ${y2}` :       `M${x1} ${y1} C${x1 + 60} ${y1} ${x2 - 60} ${y2} ${x2} ${y2}`;
      const path = svgNode("path", { d, class: `kg-edge${focus && (e.from === focus || e.to === focus) ? " kg-edge-focus" : ""}`, "data-kind": e.kind, "data-from": e.from, "data-to": e.to, ...(e.kind === "parent" ? { "marker-end": "url(#kg-parent-arrow)" } : {}) });
      const t = svgNode("title", {}); t.textContent = e.kind === "parent" ? `Loom recorded session ${label(e.from, m)} as the parent of ${label(e.to, m)}` : `${label(e.from, m)} ${e.kind === "ran" ? "ran" : e.kind === "traces" ? "recorded traces for" : e.kind} ${label(e.to, m)}${e.count ? ` (${plural(e.count, "trace")})` : ""}`;
      path.append(t); layer.append(path);
    }
    for (const p of placed) layer.append(nodeEl(p.node, p.x, p.y));
    {
      const f = tfrom;
      const link = (x: number, y: number, what: string) => {
        if (!f) return;
        const d = trace ? `M${f.x + 14} ${f.y + NODE_H / 2 + 8} V${y + NODE_H / 2 - 8}` : `M${f.x + NODE_W} ${f.y + NODE_H / 2} C${f.x + NODE_W + 60} ${f.y + NODE_H / 2} ${x - 60} ${y + NODE_H / 2} ${x + 3} ${y + NODE_H / 2}`;
        const e = svgNode("path", { d, class: "kg-edge", "data-kind": "recorded" });
        const t = svgNode("title", {}); t.textContent = `${f.node.label} recorded ${what}`; e.append(t);
        layer.prepend(e);
      };
      for (const t of tnodes) { link(t.x, t.y, `trace ${t.info.name}`); layer.append(traceNodeEl(t.info, t.x, t.y, f?.node.id ?? null)); }
      if (tmore) { link(tmore.x, tmore.y, `${plural(tmore.n, "more trace")}`); layer.append(moreTracesEl(tmore.n, tmore.x, tmore.y)); }
    }
    let content = { w: width, h: height };
    let home: { x: number; y: number; w: number; h: number } | null = null;
    let initialRootX: number | null = null;
    if (trace) {
      // The flow's main line continues the trace node's row to its right.
      const anchor = tnodes[0];
      const ox = anchor.x + TRACE_W + 96, oy = anchor.y + NODE_H / 2;
      const rows = flow ? [flow.minRow, flow.maxRow] : [0, 0];
      const shift = Math.max(0, PAD + 40 - (oy + rows[0] * FLOW_ROW));
      layer.setAttribute("transform", `translate(0,${shift})`);
      const pos = (n: FlowNode) => ({ x: ox + n.col * FLOW_COL, y: oy + n.row * FLOW_ROW });
      if (flow?.nodes.length) {
        const byId = new Map(flow.nodes.map((n) => [n.id, n]));
        const rootStop = byId.get(flow.start ?? "") ?? flow.nodes[0];
        initialRootX = pos(rootStop).x;
        const first = flow.nodes.find((n) => n.kind === "input" && n.span?.id === rootStop.span?.id) ?? rootStop;
        const firstPos = pos(first);
        const link = svgNode("path", { d: `M${anchor.x + TRACE_W} ${oy} H${firstPos.x - 14}`, class: "kg-flow-edge kg-flow-link", "data-kind": "spine", "data-type": "agent" });
        const t = svgNode("title", {}); t.textContent = `Trace ${anchor.info.name} starts its recorded flow`;
        link.append(t); layer.prepend(link);
        const activeNodes = new Map((active?.nodes ?? []).map((n) => [n.id, n]));
        const edgeKey = (e: FlowEdge) => `${e.from}\0${e.to}\0${e.rel}\0${e.via ?? ""}`;
        const activeEdges = new Map((active?.edges ?? []).map((e, i) => [edgeKey(e), i]));
        const rel = flowSel && active ? flowRelated(active, flowSel) : null;
        const refreshSelection = () => {
          if (!active || !deps.setTraceInspector) { draw(); return; }
          const focused = document.activeElement as HTMLElement | null;
          const tracePane = focused?.closest<HTMLElement>("#inspector-trace");
          const focusedButton = tracePane && focused?.tagName === "BUTTON"
            ? [...tracePane.querySelectorAll("button")].indexOf(focused as HTMLButtonElement) : -1;
          const related = flowSel ? flowRelated(active, flowSel) : null;
          for (const node of svg.querySelectorAll<SVGGElement>(".kg-flow-node:not(.kg-backdrop)")) {
            const id = node.dataset.flowId ?? "";
            node.classList.toggle("kg-selected", id === flowSel);
            node.classList.toggle("kg-dim", !!related && !related.nodes.has(id));
            node.setAttribute("aria-pressed", String(id === flowSel));
          }
          for (const edge of svg.querySelectorAll<SVGPathElement>(".kg-flow-edge[data-active-index]")) {
            const index = Number(edge.dataset.activeIndex);
            edge.classList.toggle("kg-rel", !!related && related.edges.has(index));
            edge.classList.toggle("kg-dim", !!related && !related.edges.has(index));
          }
          const oldTools = zoomTools?.querySelector(".kg-flow-tools");
          const tools = flowTools(flow);
          if (oldTools && tools) oldTools.replaceWith(tools);
          deps.setTraceInspector(flowPanel(active));
          requestAnimationFrame(() => {
            if (!svg.isConnected) return;
            focusFlowSelection(!!tracePane);
            if (focusedButton >= 0) document.querySelectorAll<HTMLButtonElement>("#inspector-trace button")[focusedButton]?.focus({ preventScroll: true });
          });
        };
        const displayEdges = [...flow.edges];
        const displayKeys = new Set(displayEdges.map(edgeKey));
        for (const e of active?.edges ?? []) if (!displayKeys.has(edgeKey(e))) displayEdges.push(e);
        displayEdges.forEach((e) => {
          const a = byId.get(e.from), b = byId.get(e.to);
          if (!a || !b) return;
          const p = pos(a), q = pos(b);
          let d = `M${p.x} ${p.y} H${q.x}`;
          if (e.kind === "link") {
            const lift = Math.max(70, Math.abs(q.x - p.x) / 3);
            d = `M${p.x} ${p.y} C${p.x} ${Math.min(p.y, q.y) - lift} ${q.x} ${Math.min(p.y, q.y) - lift} ${q.x} ${q.y}`;
          } else if (p.y !== q.y) {
            // Recorded ancestry is a direct, continuous relationship, not
            // the shared vertical "metro" elbow that looks like a cut wire.
            if (e.rel === "contains") {
              const bend = Math.max(36, Math.min(130, Math.abs(q.x - p.x) / 2));
              d = `M${p.x} ${p.y} C${p.x + bend} ${p.y} ${q.x - bend} ${q.y} ${q.x} ${q.y}`;
            } else {
              const tx = p.x + 44, r = 14, dir = q.y > p.y ? 1 : -1;
              d = `M${p.x} ${p.y} H${tx - r} Q${tx} ${p.y} ${tx} ${p.y + dir * r} V${q.y - dir * r} Q${tx} ${q.y} ${tx + r} ${q.y} H${q.x}`;
            }
          }
          const index = activeEdges.get(edgeKey(e));
          const path = svgNode("path", {
            d, class: `kg-flow-edge${index === undefined ? " kg-backdrop" : rel ? (rel.edges.has(index) ? " kg-rel" : " kg-dim") : ""}`,
            "data-kind": e.kind, "data-rel": e.rel, "data-from": e.from, "data-to": e.to, "data-type": e.kind === "sequence" ? "agent" : b.type,
            ...(index === undefined ? {} : { "data-active-index": String(index) }),
          });
          const t = svgNode("title", {}); t.textContent = edgeTitle(e, a, b); path.append(t);
          layer.prepend(path);
        });
        for (const n of flow.nodes) {
          const p = pos(n), current = activeNodes.get(n.id);
          layer.append(flowNodeEl(current ?? n, p.x, p.y, !!current && !!rel && !rel.nodes.has(n.id), !current, current ? refreshSelection : undefined));
        }
      }
      const right = flow?.nodes.length ? ox + (flow.cols - 1) * FLOW_COL + 110 : ox + 260;
      content = { w: Math.max(width, right), h: Math.max(height + shift, oy + shift + rows[1] * FLOW_ROW + 70) };
      home = { x: 0, y: oy + shift - 90, w: 0, h: 180 };
      const sel = flowSel && flow?.nodes.find((n) => n.id === flowSel);
      if (sel) { const p = pos(sel); home = { x: p.x - 60, y: p.y + shift - 40, w: 120, h: 80 }; }
      wrap.append(flowOverlay(flow));
    }
    wrap.append(svg);
    let dock = { r: 0, b: 0 };
    const size = () => ({ w: Math.max(120, (wrap.clientWidth || 900) - dock.r), h: Math.max(120, (wrap.clientHeight || 480) - dock.b) });
    let refit = 0;
    const apply = () => {
      if (!view) view = fitView(size(), content); view = clampPan(view, size(), content); svg.setAttribute("viewBox", viewBoxOf(view, size())); zoom.textContent = `${Math.round(view.scale * 100)}%`;
      // A user pan or zoom can slide nodes under the card; once it settles, move the card (never the graph) to clear space.
      if (!placing) { clearTimeout(refit); refit = window.setTimeout(() => { if (!wrap.isConnected) return; const c = wrap.querySelector<HTMLElement>(":scope > .kg-card"); if (c) placeCard(wrap, c, false); }, 180); }
    };
    const zoomBy = (f: number, px = size().w / 2, py = size().h / 2) => { if (!view) apply(); view = zoomAt(view!, f, px, py); apply(); };
    stagePan = (dx, dy) => { if (!view) return; view = panBy(view, dx, dy); apply(); };
    stageDock = (r, b) => {
      if (dock.r === r && dock.b === b) return;
      dock = { r, b };
      svg.style.width = r ? `calc(100% - ${r}px)` : "";
      svg.style.height = b ? `calc(100% - ${b}px)` : "";
      wrap.style.setProperty("--kg-dock-r", `${r}px`);
      wrap.style.setProperty("--kg-dock-b", `${b}px`);
      wrap.classList.toggle("kg-stage-docked", !!(r || b));
      if (view) apply();
    };
    stageProbe = (dx, dy) => {
      if (!view) return [0, 0];
      const v = clampPan(panBy(view, dx, dy), size(), content);
      return [(view.x - v.x) * view.scale, (view.y - v.y) * view.scale];
    };
    const zoom = el("span", "", "exec-zoom");
    const tools = el("div", "", "kg-zoom");
    const out = btn("−", () => zoomBy(1 / 1.25), "btn ghost exec-tool"), inn = btn("+", () => zoomBy(1.25), "btn ghost exec-tool");
    out.setAttribute("aria-label", "Zoom out"); inn.setAttribute("aria-label", "Zoom in");
    tools.setAttribute("role", "group"); tools.setAttribute("aria-label", "Graph view");
    tools.append(out, zoom, inn, btn("Fit", () => { view = null; apply(); }, "btn ghost exec-tool"));
    const ft = trace ? flowTools(flow) : null;
    if (ft) tools.prepend(ft);
    zoomTools = tools;
    let lastSize = "";
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => {
      const s = `${wrap.clientWidth}x${wrap.clientHeight}`;
      if (!wrap.isConnected || !view || s === lastSize) { lastSize = s; return; }
      lastSize = s;
      apply();
      const card = wrap.querySelector<HTMLElement>(":scope > .kg-card");
      if (card) placeCard(wrap, card);
    }).observe(wrap);
    requestAnimationFrame(() => {
      apply();
      if (trace) {
        if (fresh && home && view) {
          // A fresh trace reads from its lineage rail at the left; a selected stop is centred.
          view = home.w ? centreOn(view, size(), home) : {
            ...view,
            x: Math.max(0, (initialRootX ?? 0) - (size().w - 90) / view.scale),
            y: home.y + home.h / 2 - size().h / view.scale / 2,
          };
          apply();
        }
        focusFlowSelection(inspectorFocused);
        return;
      }
      const p = (selected && selected !== target() && at.get(selected)) || (focus && at.get(focus));
      if (p && view) { view = centreOn(view, size(), { x: p.x, y: p.y, w: NODE_W, h: NODE_H }); apply(); }
      svg.querySelector<SVGGElement>(`[data-node-id="${CSS.escape(selected ?? "")}"]`)?.focus({ preventScroll: true });
    });
    wrap.addEventListener("keydown", (ev) => {
      const k = ev.key, s = 60;
      if (!view) return;
      if (k === "+" || k === "=") zoomBy(1.25); else if (k === "-") zoomBy(1 / 1.25); else if (k === "0") { view = null; apply(); }
      else if (k === "ArrowLeft") { view = panBy(view, s, 0); apply(); } else if (k === "ArrowRight") { view = panBy(view, -s, 0); apply(); }
      else if (k === "ArrowUp") { view = panBy(view, 0, s); apply(); } else if (k === "ArrowDown") { view = panBy(view, 0, -s); apply(); }
      // An open card is dismissed first; selection and scope stay as they are.
      else if (k === "Escape" && cardOn) closeCard();
      else if (k === "Escape" && trace) { if (flowSel) { flowSel = null; draw(); } else closeTrace(); }
      else if (k === "Escape" && focus) { focus = null; view = null; draw(); }
      else return;
      ev.preventDefault();
    });
    wrap.addEventListener("wheel", (ev) => {
      if (!view) return; ev.preventDefault();
      const r = wrap.getBoundingClientRect();
      if (ev.ctrlKey || ev.metaKey) zoomBy(ev.deltaY < 0 ? 1.1 : 1 / 1.1, ev.clientX - r.left, ev.clientY - r.top);
      else { view = panBy(view, -ev.deltaX, -ev.deltaY); apply(); }
    }, { passive: false });
    let drag: { x: number; y: number; start: PanZoom; moved: boolean } | null = null;
    wrap.addEventListener("pointerdown", (ev) => { if (view && ev.button === 0 && !(ev.target as Element).closest?.(".kg-node,.kg-flow-node,.kg-flow-chip,.kg-flow-legend,.kg-card")) drag = { x: ev.clientX, y: ev.clientY, start: view, moved: false }; });
    wrap.addEventListener("pointermove", (ev) => {
      if (!drag) return;
      const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      drag.moved = true; wrap.classList.add("dragging"); view = panBy(drag.start, dx, dy); apply();
    });
    const end = () => { drag = null; wrap.classList.remove("dragging"); };
    wrap.addEventListener("pointerup", end); wrap.addEventListener("pointerleave", end);
    return wrap;
  }

  function nodeEl(n: GraphNode, x: number, y: number) {
    const traces = n.kind === "more" || n.traces ? plural(n.traces, "trace") : n.outOfScope ? "" : n.kind === "session" ? "no linked traces" : "";
    const origin = n.lineageOnly ? "parent link only" : n.outOfScope ? "parent · outside scope" : n.kind === "agent" || n.kind === "session" ? (n.sources.includes("loom") || n.sources.includes("vault") ? "Loom" : "imported") : "";
    const count = [origin, traces].filter(Boolean).join(" · ");
    const lin = lineageText(n);
    const g = svgNode("g", {
      class: `kg-node${n.id === selected ? " kg-selected" : ""}${n.id === focus ? " kg-focus" : ""}`, "data-kind": n.kind, "data-node-id": n.id,
      ...(n.lineage ? { "data-lineage": n.lineage.state } : {}), ...(n.lineageOnly ? { "data-lineage-only": "true" } : {}), ...(n.outOfScope ? { "data-out-of-scope": "true" } : {}),
      transform: `translate(${x},${y})`, tabindex: "0", role: "button", "aria-pressed": String(n.id === selected),
      "aria-label": `${KIND_LABEL[n.kind]} ${n.label}${count ? `, ${count}` : ""}${lin ? `. ${lin}` : ""}`,
    });
    g.append(svgNode("rect", { width: `${NODE_W}`, height: `${NODE_H}`, rx: "10", class: "kg-box" }));
    g.append(svgNode("circle", { cx: "14", cy: `${NODE_H / 2}`, r: "11", class: "kg-halo" }));
    g.append(svgNode("circle", { cx: "14", cy: `${NODE_H / 2}`, r: "11", class: "kg-ring" }));
    g.append(svgNode("circle", { cx: "14", cy: `${NODE_H / 2}`, r: "6", class: "kg-dot" }));
    const room = n.lineage && n.lineage.state !== "parent" ? 22 : 24;
    const text = svgNode("text", { x: "32", y: count ? "15" : "22", class: "kg-label" }); text.textContent = n.label.length > room ? `${n.label.slice(0, room - 1)}…` : n.label;
    g.append(text);
    if (count) { const c = svgNode("text", { x: "32", y: "29", class: "kg-count" }); c.textContent = count; g.append(c); }
    // Lineage states other than a drawn parent edge get a small mark; the card spells them out.
    const mark = n.lineage && n.lineage.state !== "parent" ? LINEAGE_MARK[n.lineage.state] : "";
    if (mark) { const b = svgNode("text", { x: `${NODE_W - 10}`, y: "22", class: "kg-lineage-mark", "text-anchor": "middle" }); b.textContent = mark; g.append(b); }
    const title = svgNode("title", {}); title.textContent = `${KIND_LABEL[n.kind]}: ${n.label}${count ? ` — ${count}` : ""} (${n.sources.join(" + ")})${lin ? `\n${lin}` : ""}`;
    g.append(title);
    const scopable = (n.kind === "project" || n.kind === "agent" || n.kind === "session") && !n.lineageOnly && !n.outOfScope;
    // Activating a node is the opt-in: it opens (or reopens) that node's own details card.
    const pick = () => {
      cardOn = true;
      if (trace && n.id === trace.from) { closeTrace(); return; }
      if (scopable) { enter(n); return; } if (selected === n.id && focus !== n.id) { focus = n.id; search = ""; view = null; } selected = n.id; page = { offset: 0, search: "" }; draw();
    };
    g.addEventListener("click", pick);
    g.addEventListener("dblclick", () => { cardOn = true; if (scopable) { enter(n); return; } focus = n.id; selected = n.id; search = ""; view = null; draw(); });
    g.addEventListener("keydown", (ev) => { const k = (ev as KeyboardEvent).key; if (k === "Enter" || k === " ") { ev.preventDefault(); pick(); } else if (k.startsWith("Arrow")) ev.stopPropagation(); });
    return g;
  }

  /** A recorded trace as a graph node: root span name, then start · time source · spans. */
  function traceNodeEl(info: TraceInfo, x: number, y: number, from: string | null) {
    const open = trace?.id === info.id;
    const meta = [info.start_us ? formatTraceStart(info.start_us) : "", info.duration_us !== undefined ? formatTraceNodeDuration(info.duration_us, info.duration_recorded ? "trace" : "index", info.start_us) : "", info.spans !== undefined ? plural(info.spans, "span") : "", info.error ? "error" : "", info.referenced ? "experiment" : ""].filter(Boolean).join(" · ");
    const g = svgNode("g", {
      class: `kg-node kg-trace-node${open ? " kg-selected" : ""}${info.error ? " kg-has-error" : ""}`, "data-kind": "trace", "data-node-id": `trace:${info.id}`,
      transform: `translate(${x},${y})`, tabindex: "0", role: "button", "aria-pressed": String(open),
      "aria-label": `Trace ${info.name}${meta ? `, ${meta}` : ""}${open ? ", open" : ", opens its flow"}`,
    });
    g.append(svgNode("rect", { width: `${TRACE_W}`, height: `${NODE_H}`, rx: "10", class: "kg-box" }));
    g.append(svgNode("circle", { cx: "14", cy: `${NODE_H / 2}`, r: "11", class: "kg-halo" }));
    g.append(svgNode("circle", { cx: "14", cy: `${NODE_H / 2}`, r: "11", class: "kg-ring" }));
    g.append(svgNode("circle", { cx: "14", cy: `${NODE_H / 2}`, r: "6", class: "kg-dot" }));
    const room = 30;
    const text = svgNode("text", { x: "32", y: meta ? "15" : "22", class: "kg-label" }); text.textContent = info.name.length > room ? `${info.name.slice(0, room - 1)}…` : info.name;
    g.append(text);
    if (meta) { const c = svgNode("text", { x: "32", y: "29", class: "kg-count" }); c.textContent = meta; g.append(c); }
    const title = svgNode("title", {}); title.textContent = `Trace ${info.id}: ${info.name}${meta ? ` — ${meta}` : ""}${info.duration_recorded ? "" : "\nIndexed range uses available span timestamps and may be incomplete; a missing end is replaced by its start."}`;
    g.append(title);
    const pick = () => { cardOn = true; if (!open) openTrace(info.id, from, info); else { flowSel = null; draw(); } };
    g.addEventListener("click", pick);
    g.addEventListener("keydown", (ev) => { const k = (ev as KeyboardEvent).key; if (k === "Enter" || k === " ") { ev.preventDefault(); pick(); } else if (k.startsWith("Arrow")) ev.stopPropagation(); });
    return g;
  }
  function moreTracesEl(n: number, x: number, y: number) {
    const loading = fanned?.state === "loading";
    const g = svgNode("g", { class: "kg-node", "data-kind": "more", "data-node-id": "trace-more", transform: `translate(${x},${y})`, tabindex: "0", role: "button", "aria-label": `${plural(n, "more trace")}; show ${Math.min(n, TRACE_STEP)} more` });
    g.append(svgNode("rect", { width: `${TRACE_W}`, height: `${NODE_H}`, rx: "10", class: "kg-box" }));
    g.append(svgNode("circle", { cx: "14", cy: `${NODE_H / 2}`, r: "6", class: "kg-dot" }));
    const text = svgNode("text", { x: "32", y: "15", class: "kg-label" }); text.textContent = `+${n} more traces`; g.append(text);
    const c = svgNode("text", { x: "32", y: "29", class: "kg-count" }); c.textContent = loading ? "Loading…" : `Show next ${Math.min(n, TRACE_STEP)}`; g.append(c);
    const go = () => ensureFan(true);
    g.addEventListener("click", go);
    g.addEventListener("keydown", (ev) => { const k = (ev as KeyboardEvent).key; if (k === "Enter" || k === " ") { ev.preventDefault(); go(); } else if (k.startsWith("Arrow")) ev.stopPropagation(); });
    return g;
  }

  function panel(m: GraphModel) {
    const side = el("aside", "", "kg-panel"); side.setAttribute("aria-label", "Selected node");
    const n = m.nodes.find((x) => x.id === selected);
    if (!n) {
      side.append(el("h3", "Explore recorded work"), el("p", "Select a project, agent or session to show only it and its recorded lineage, with its traces. The scope's own node, or any node above it, takes you back up.", "kg-hint"));
      const legend = el("dl", "", "kg-facts");
      const count = (k: GraphKind) => m.nodes.filter((x) => x.kind === k).length;
      for (const k of KINDS) legend.append(el("dt", `${KIND_LABEL[k]}s`), el("dd", String(count(k))));
      legend.append(el("dt", "Recorded links"), el("dd", String(m.edges.length)));
      side.append(legend);
      return side;
    }
    const head = el("div", "", "kg-panel-head");
    head.append(el("span", KIND_LABEL[n.kind], "kg-kind"), el("h3", n.label));
    side.append(head);
    const facts = el("dl", "", "kg-facts");
    const fact = (k: string, v: string) => { if (v) facts.append(el("dt", k), el("dd", v)); };
    const raw = n.id.slice(n.id.indexOf(":") + 1);
    if (n.kind !== "more" && raw !== n.label) fact("ID", raw);
    fact("Recorded in", n.sources.map((s) => s === "loom" ? "connected Loom" : s === "imported" ? "stored traces (loom.db)" : s === "lineage" ? "Loom session lineage" : "vault note").join(", "));
    const parentOf = m.edges.find((e) => e.kind === "parent" && e.to === n.id)?.from;
    const childrenOf = m.edges.filter((e) => e.kind === "parent" && e.from === n.id).map((e) => e.to);
    if (n.kind === "session") {
      fact("Parent session", n.lineage?.state === "parent" ? n.lineage.parent : n.lineage?.state === "none" ? "none recorded" : n.lineage?.state === "unavailable" ? "unavailable" : n.lineage ? "unknown" : n.lineageOnly ? "not looked up" : "looking up…");
      if (childrenOf.length) fact("Child sessions", childrenOf.map((c) => label(c, m)).join(", "));
    }
    if (n.session) { fact("Recorded state", n.session.state); fact("Agent", n.session.agent_name || n.session.agent_id); fact("Conversations", String(n.session.conversation_count)); if (n.session.updated_at) fact("Last recorded update", new Date(n.session.updated_at * 1000).toLocaleString()); }
    const links = m.edges.filter((e) => e.from === n.id || e.to === n.id).length;
    fact("Links", String(links));
    side.append(facts);
    const lin = lineageText(n);
    if (n.kind === "session" && lin) { const p = el("p", lin, "kg-hint kg-lineage-hint"); p.dataset.lineage = n.lineage?.state ?? (n.lineageOnly ? "parent-only" : "pending"); side.append(p); }
    const actions = el("div", "", "kg-actions");
    actions.append(n.id === target() ? btn(path.length > 1 ? `Up to ${path[path.length - 2].label}` : "All projects", () => setPath(path.slice(0, -1))) : btn(focus === n.id ? "Show overview" : "Focus neighbours", () => { focus = focus === n.id ? null : n.id; search = ""; view = null; draw(); }));
    if (n.noteId) actions.append(btn("Open note", () => deps.openNote(n.noteId!)));
    if (parentOf) actions.append(btn("Parent session", () => { selected = parentOf; draw(); }));
    side.append(actions);
    if (n.lineageOnly) {
      side.append(el("p", "Loom recorded this ID as a parent session. No imported traces or connected-Loom session for it are loaded, so there is nothing to open here.", "kg-hint"));
      return side;
    }
    if (n.outOfScope) {
      side.append(el("p", "Loom recorded this session as the parent, but it belongs outside the current scope. Go up to its project or agent to open its traces.", "kg-hint"));
      return side;
    }
    if (n.kind === "more") {
      side.append(el("h4", "Other sessions with imported traces"));
      const list = el("ul", "", "kg-list");
      for (const id of n.hidden ?? []) { const li = el("li"); li.append(btn(id, () => { tracesFor(side, { session: id }, `session:${id}`); }, "kg-link")); list.append(li); }
      side.append(list);
      return side;
    }
    if (!n.query) {
      side.append(el("p", n.kind === "session" ? "No linked traces: none of the imported spans record this session ID." : n.kind === "agent" ? "No imported traces record this agent ID." : "This note has no recorded execution links.", "kg-hint"));
      if (n.kind === "session") side.append(conversation(raw));
      return side;
    }
    // Traces are drawn as graph nodes, so the card only says where to find them.
    side.append(el("p", n.kind === "session" ? "Its recorded traces are the nodes beside it; select one to open its flow." : `${plural(n.traces, "recorded trace")}. Open a session to see its traces as nodes.`, "kg-hint"));
    if (n.kind === "session") side.append(conversation(raw));
    return side;
  }

  /** The session's turns from Loom history, read once per card; later replies only re-render the card. */
  function conversation(sessionId: string) {
    const sec = el("section", "", "kg-convo"); sec.setAttribute("aria-label", "Conversation");
    sec.append(el("h4", "Conversation"));
    sec.append(el("p", "Recorded Loom history; not a live execution or a full trace.", "kg-hint"));
    if (!deps.loadHistory) { sec.append(el("p", "Session history is not available in this view.", "kg-hint")); return sec; }
    const h = histories.get(sessionId);
    if (!h && cardOn) {
      histories.set(sessionId, { state: "loading", messages: [], error: "" });
      const gen = historyGen;
      // Stale guard: a reply only redraws while this session's card is still the one shown.
      const settle = (v: { state: "ready" | "error"; messages: HistoryMessage[]; error: string }) => {
        if (gen !== historyGen) return;
        histories.set(sessionId, v);
        if (cardOn && !trace && selected === `session:${sessionId}`) draw();
      };
      deps.loadHistory(sessionId).then(
        (messages) => settle({ state: "ready", messages: messages ?? [], error: "" }),
        (e) => settle({ state: "error", messages: [], error: errText(e) }),
      );
    }
    const cur = histories.get(sessionId);
    if (!cur || cur.state === "loading") { sec.append(el("p", "Reading Loom history…", "kg-hint")); return sec; }
    if (cur.state === "error") {
      const missing = /404|not found/i.test(cur.error);
      sec.append(el("p", missing ? "Loom has no history for this session: it only serves history for sessions held by a running agent." : `Could not read Loom history: ${cur.error}`, "kg-hint error"));
      sec.append(btn("Try again", () => { histories.delete(sessionId); draw(); }, "btn ghost kg-convo-retry"));
      return sec;
    }
    const turns = conversationTurns(cur.messages);
    if (!turns.length) { sec.append(el("p", "No messages recorded for this session.", "kg-hint")); return sec; }
    const list = el("ol", "", "kg-convo-list");
    for (const t of turns) {
      const li = el("li", "", "kg-turn");
      const d = document.createElement("details");
      const sum = document.createElement("summary");
      sum.append(el("span", t.query ? short(t.query.replace(/\s+/g, " ").trim(), 140) : "(no recorded query)", "kg-turn-q"));
      const meta = el("span", "", "kg-turn-meta");
      if (t.at) { const time = document.createElement("time"); time.dateTime = new Date(t.at * 1000).toISOString(); time.textContent = new Date(t.at * 1000).toLocaleString(); meta.append(time); }
      if (t.tokens !== null) meta.append(el("span", `${t.tokens.toLocaleString()} tokens`));
      const cost = turnCostLabel(t);
      if (cost !== null) meta.append(el("span", cost, t.costUsd === null ? "kg-turn-cost unknown" : "kg-turn-cost"));
      if (t.toolCalls.length) meta.append(el("span", plural(t.toolCalls.length, "tool call")));
      if (meta.childNodes.length) sum.append(meta);
      d.append(sum);
      if (t.query) d.append(el("p", "Query", "kg-turn-label"), el("pre", t.query, "kg-turn-text"));
      d.append(el("p", "Reply", "kg-turn-label"), t.reply ? el("pre", t.reply, "kg-turn-text") : el("p", "No reply recorded.", "kg-hint"));
      for (const c of t.toolCalls) {
        d.append(el("p", `Tool · ${c.name}${c.success ? "" : c.error ? " · failed" : ""}${typeof c.duration_ms === "number" ? ` · ${c.duration_ms} ms` : ""}`, "kg-turn-label"));
        if (c.args_json) d.append(el("pre", c.args_json, "kg-turn-text"));
        if (c.result_json) d.append(el("pre", c.result_json, "kg-turn-text"));
      }
      for (const r of t.toolResults) { const v = toolResultView(r); d.append(el("p", "Tool result", "kg-turn-label"), v.text !== null ? el("pre", v.text, "kg-turn-text") : el("p", v.hint ?? "", "kg-hint")); }
      li.append(d); list.append(li);
    }
    sec.append(list);
    const x = historyExtras(cur.messages);
    const gaps = [!x.timestamps && "times", !x.cost && "tokens or cost", !x.toolCalls && "tool calls"].filter(Boolean);
    if (gaps.length) sec.append(el("p", `Loom history does not record ${gaps.join(", ")} per message; imported traces, when available, may contain additional telemetry.`, "kg-hint"));
    return sec;
  }

  function tracesFor(side: HTMLElement, query: ImportedTraceQuery, from: string) {
    side.querySelector(".kg-traces")?.remove();
    const box = el("section", "", "kg-traces");
    const head = el("div", "", "kg-traces-head");
    const q = el("input"); q.type = "search"; q.placeholder = "Filter traces"; q.value = page.search; q.setAttribute("aria-label", "Filter this node's traces");
    head.append(el("h4", "Recorded traces"), q);
    const list = el("ol", "", "kg-trace-list");
    const pager = el("div", "", "kg-pager");
    box.append(head, list, pager);
    side.append(box);
    const fetchPage = async () => {
      list.replaceChildren(el("li", "Loading traces…", "kg-hint"));
      try {
        const r = await deps.listTraces({ ...query, search: page.search || undefined, offset: page.offset, limit: PAGE });
        list.replaceChildren();
        if (!r.items.length) list.append(el("li", page.search ? "No traces match this filter." : "No traces recorded.", "kg-hint"));
        for (const t of r.items) {
          const li = el("li");
          const b = btn("", () => openTrace(t.trace_id, from, infoOf(t)), "kg-trace");
          b.title = `Open trace ${t.trace_id}`;
          // The card list is an index into the graph: pointing at an item lights up its node when it is drawn.
          const hl = (on: boolean) => side.closest(".kg-stage")?.querySelector(`[data-node-id="${CSS.escape(`trace:${t.trace_id}`)}"]`)?.classList.toggle("kg-hl", on);
          b.addEventListener("mouseenter", () => hl(true)); b.addEventListener("mouseleave", () => hl(false));
          b.addEventListener("focus", () => hl(true)); b.addEventListener("blur", () => hl(false));
          b.title = "Indexed range uses available span timestamps and may be incomplete; a missing end is replaced by its start.";
          b.append(el("strong", t.root_name || "(unnamed root)"), el("span", `${formatTraceStart(t.start_us)} · ${formatTraceNodeDuration(t.duration_us, "index", t.start_us)} · ${plural(t.span_count, "span")}${t.has_error ? " · error" : ""}${t.referenced ? " · referenced" : ""}`));
          li.append(b); list.append(li);
        }
        pager.replaceChildren();
        if (r.matched > PAGE) {
          const prev = btn("Previous", () => { page.offset = Math.max(0, page.offset - PAGE); void fetchPage(); });
          const next = btn("Next", () => { page.offset += PAGE; void fetchPage(); });
          prev.disabled = page.offset === 0; next.disabled = page.offset + PAGE >= r.matched;
          pager.append(prev, el("span", `${(page.offset + 1).toLocaleString()}–${Math.min(page.offset + PAGE, r.matched).toLocaleString()} of ${r.matched.toLocaleString()}`), next);
        } else pager.append(el("span", plural(r.matched, "trace")));
      } catch (e) {
        list.replaceChildren(el("li", `Could not list imported traces: ${errText(e)}`, "kg-hint error"));
      }
    };
    let t = 0;
    q.addEventListener("input", () => { clearTimeout(t); t = window.setTimeout(() => { page = { offset: 0, search: q.value.trim() }; void fetchPage(); }, 250); });
    void fetchPage();
  }

  /** Selecting a span that a folded group hides expands the groups around it first. */
  function reveal(spanId: string, open = cardOn) {
    const data = loadedTrace?.data;
    if (!data) return;
    for (let i = 0; i < 20; i++) { const g = hiddenBy(buildFlow(data, expanded, level), spanId); if (!g) break; expanded.add(g); }
    const full = buildFlow(data, expanded, level);
    const ancestor = revealFlowPath(full, spanId, branches);
    const root = flowRootSpan(data, full)?.id;
    if (root !== undefined && full.owner.get(ancestor) !== full.owner.get(root)) disconnected = true;
    cardOn = open; flowSel = `span:${spanId}`; draw();
  }

  function edgeTitle(e: FlowEdge, a: FlowNode, b: FlowNode) {
    if (e.rel === "membership") return `${b.label} is a member of the ${a.label} group`;
    if (e.kind === "link") return `Recorded data link: ${a.label} → ${b.label} share tool call ID ${e.via}`;
    if (e.rel === "data") return e.kind === "result" ? `${a.label} recorded this result (output.value)` : a.kind === "input" ? `Recorded input.value of ${b.name}` : b.kind === "output" ? `Recorded output.value of ${a.name}` : `Recorded value of ${a.name}`;
    if (e.rel === "contains") return `${a.label} contains ${b.label} (recorded parent)`;
    return `Visual placement only: no recorded parent link between ${a.label} and ${b.label}${b.parentName ? ` (recorded parent: ${b.parentName})` : ""}. Position does not show elapsed time or overlap.`;
  }

  const ENDING: Record<FlowEnding, { glyph: string; text: string }> = {
    failed: { glyph: "!", text: "Failed: the span recorded an error status." },
    folded: { glyph: "", text: "Folded: its spans are hidden in this group." },
    consumed: { glyph: "→", text: "Consumed: a recorded relationship identifies a consumer." },
    "consumer-unknown": { glyph: "?", text: "Consumer unknown: no unambiguous recorded relationship identifies where this result went." },
    open: { glyph: "…", text: "No end time recorded." },
    leaf: { glyph: "", text: "No recorded child spans." },
  };

  function categoryBasis(span: TraceSpan): string {
    const source = spanCategorySource(span);
    return source === "recorded-kind" ? "Category from recorded span kind." : source === "name" ? "Category inferred from recorded operation name." : "No supported category recorded or inferred.";
  }

  function flowNodeEl(n: FlowNode, x: number, y: number, dim = false, backdrop = false, refreshSelection?: () => void) {
    const type = FLOW_TYPE_LABEL[n.type];
    const what = n.kind === "group" ? `${type}, ${plural(n.members!.length, "span")} ${n.expanded ? "expanded" : "folded"}` : n.kind === "span" ? type : `${n.label} recorded on ${n.span?.name}`;
    const err = /error|fail/i.test(n.status) || n.failures > 0;
    const state = disclosure.get(n.id);
    const stateText = state?.state === "collapsed" ? `Collapsed, ${plural(state.count, "immediate connection")} inactive`
      : state?.state === "expanded" ? `Expanded, ${plural(state.count, "immediate connection")}`
      : state?.state === "unknown" ? "Continuation unknown"
      : "No recorded downstream connections";
    const g = svgNode("g", {
      class: `kg-flow-node${n.id === flowSel ? " kg-selected" : ""}${err ? " kg-flow-error" : ""}${dim ? " kg-dim" : ""}${backdrop ? " kg-backdrop" : ""}`, "data-type": n.type, "data-kind": n.kind, "data-flow-id": n.id,
      "data-continuation": state?.state ?? "unknown",
      ...(n.ending ? { "data-ending": n.ending } : {}),
      ...(state && (state.state === "collapsed" || state.state === "expanded") ? { "aria-expanded": String(state.state === "expanded") } : {}),
      transform: `translate(${x},${y})`, tabindex: backdrop ? "-1" : "0", role: "button", "aria-pressed": String(n.id === flowSel),
      "aria-label": `${n.label}: ${what}${n.failures ? `, ${plural(n.failures, "failed span")}` : err ? ", failed" : ""}. ${stateText}${n.ending ? `. ${ENDING[n.ending].text}` : ""}`,
    });
    if (backdrop) g.setAttribute("aria-hidden", "true");
    g.append(svgNode("rect", { x: "-70", y: n.row > 0 ? "-16" : "-36", width: "140", height: "52", rx: "10", class: "kg-flow-hit" }));
    g.append(svgNode("circle", { r: "15", class: "kg-halo" }));
    g.append(svgNode("circle", { r: "13", class: "kg-ring" }));
    g.append(svgNode("circle", { r: n.kind === "group" ? "9" : "7", class: `kg-stop${n.kind === "group" && n.expanded ? " open" : ""}` }));
    if (n.kind === "group" && !n.expanded) { const c = svgNode("text", { y: "3.5", class: "kg-stop-count" }); c.textContent = n.members!.length > 99 ? "99+" : String(n.members!.length); g.append(c); }
    const glyph = backdrop ? "" : state?.state === "collapsed" ? String(state.count > 99 ? "99+" : state.count)
      : state?.state === "expanded" ? "−" : state?.state === "unknown" ? "?" : "·";
    if (glyph || (n.kind === "group" && n.failures)) {
      const mark = svgNode("g", { class: "kg-flow-end", transform: "translate(13,-11)" });
      mark.append(svgNode("circle", { r: state && state.count > 9 && state.state === "collapsed" ? "9" : "7" }));
      const t = svgNode("text", { y: "3.5" }); t.textContent = glyph; mark.append(t);
      g.append(mark);
    }
    const text = svgNode("text", { y: n.row > 0 ? "30" : "-21", class: "kg-flow-label" });
    const LIMIT = 24;
    const times = n.kind === "group" ? n.label.slice(n.label.lastIndexOf(" ×")) : "";
    text.textContent = times ? short(n.label.slice(0, -times.length).replace(/^sqlite\./, "sqlite·"), LIMIT - times.length) + times
      : n.label === n.name && n.label.length > LIMIT && n.label.split(".").length > 2 ? short(`…${n.label.slice(n.label.lastIndexOf(".") + 1)}`, LIMIT) : short(n.label, LIMIT);
    g.append(text);
    const title = svgNode("title", {});
    title.textContent = `${type}: ${n.label}${n.name && n.name !== n.label ? ` (${n.name})` : ""}${n.kind === "span" && n.span ? ` · ${categoryBasis(n.span)}` : ""}${n.parentName ? ` · recorded parent: ${n.parentName}` : ""}${typeof n.span?.duration_us === "number" && n.kind === "span" ? ` · ${formatRecordedDuration(n.span.duration_us)}` : ""}${n.status ? ` · ${n.status}` : ""}${n.failures && n.kind === "group" ? ` · ${plural(n.failures, "failed span")} inside` : ""} · ${stateText}${n.ending ? ` · ${ENDING[n.ending].text}` : ""}`;
    g.append(title);
    const pick = () => {
      cardOn = true; flowSel = n.id;
      deps.showTraceInspector?.();
      if (state?.state === "collapsed" || state?.state === "expanded") {
        if (branches.has(n.id)) { branches.delete(n.id); if (n.kind === "group") expanded.delete(n.id); }
        else { branches.add(n.id); if (n.kind === "group") expanded.add(n.id); }
        draw();
      } else if (deps.setTraceInspector && refreshSelection) {
        refreshSelection();
      } else {
        draw();
      }
    };
    g.addEventListener("click", pick);
    g.addEventListener("keydown", (ev) => { const k = (ev as KeyboardEvent).key; if (k === "Enter" || k === " ") { ev.preventDefault(); pick(); } else if (k.startsWith("Arrow")) ev.stopPropagation(); });
    return g;
  }

  /** Detail level, failure navigation and restore: header controls, so they never sit over the flow. */
  function flowTools(flow: Flow | null): HTMLElement | null {
    if (!flow?.nodes.length) return null;
    const tools = el("div", "", "kg-flow-tools");
    const collapse = btn("Collapse all", () => { branches.clear(); expanded.clear(); disconnected = false; draw(); }, "kg-seg-btn");
    collapse.title = "Fold internal steps (storage, messaging, bookkeeping) back into groups";
    const expand = btn("Expand all", () => {
        const data = loadedTrace?.data;
        if (!data) return;
        for (const s of data.spans) expanded.add(`group:${s.id}`);
        const full = buildFlow(data, expanded, level);
        for (const n of full.nodes) branches.add(n.id);
        disconnected = true; draw();
      }, "kg-seg-btn");
    expand.title = "Show every recorded span";
    tools.append(
      collapse,
      expand,
      btn("Reset view", () => { branches.clear(); expanded.clear(); disconnected = false; flowSel = null; view = null; draw(); }, "kg-seg-btn"),
    );
    if (flow.failed.length) {
      const nav = el("div", "", "kg-fail-nav"); nav.setAttribute("role", "group"); nav.setAttribute("aria-label", "Failed spans");
      const cur = flowSel ? flow.failed.indexOf(flowSel.replace(/^span:/, "")) : -1;
      if (cur >= 0) failIdx = cur;
      const go = (d: number) => { const n = flow.failed.length; failIdx = ((failIdx < 0 ? (d > 0 ? -1 : 0) : failIdx) + d + n) % n; reveal(flow.failed[failIdx], true); };
      const prev = btn("‹", () => go(-1), "kg-seg-btn"), next = btn("›", () => go(1), "kg-seg-btn");
      prev.setAttribute("aria-label", "Previous failed span"); next.setAttribute("aria-label", "Next failed span");
      nav.append(prev, el("span", cur >= 0 ? `Failure ${cur + 1} of ${flow.failed.length}` : `${plural(flow.failed.length, "failure")}`, "kg-fail-count"), next);
      tools.append(nav);
    }
    if (flowSel) tools.append(btn("Clear selection", () => { flowSel = null; draw(); }, "kg-seg-btn kg-restore"));
    tools.setAttribute("role", "group"); tools.setAttribute("aria-label", "Trace detail");
    return tools;
  }

  /** Status chip (top right) and colour legend (bottom left) over the stage. */
  function flowOverlay(flow: Flow | null) {
    const frag = document.createDocumentFragment();
    const chip = el("span", "", "kg-flow-chip");
    chip.setAttribute("role", "status");
    if (!loadedTrace || loadedTrace.state === "loading") { chip.textContent = "Loading trace…"; chip.dataset.state = "loading"; }
    else if (loadedTrace.state === "error") {
      // Failure stays on the canvas with its own retry, so the opt-in card never has to open for it.
      chip.textContent = "Trace unavailable"; chip.dataset.state = "failed";
      chip.title = classifySpanError(loadedTrace.error ?? "").text;
      const retry = btn("Try again", () => { loadedTrace = null; draw(); }, "kg-flow-retry");
      retry.setAttribute("aria-label", "Try loading the trace again");
      chip.append(retry);
    }
    else if (flow) {
      chip.dataset.state = flow.status;
      chip.textContent = flow.status === "failed" ? `${plural(flow.errors, "span")} failed` : "No span errors recorded";
      chip.title = flow.status === "failed" ? "Recorded span status error." : "No recorded span has an error status; the trace outcome is unknown.";
    }
    frag.append(chip);
    if (flow?.nodes.length) {
      const legend = el("ul", "", "kg-flow-legend"); legend.setAttribute("aria-label", "Legend");
      const present = new Set(flow.nodes.map((n) => n.type));
      for (const t of FLOW_TYPES) if (present.has(t)) { const li = el("li"); li.dataset.type = t; li.append(el("span", "", "kg-swatch"), el("span", FLOW_TYPE_LABEL[t])); legend.append(li); }
      const rels = new Set<string>(flow.edges.map((e) => (e.kind === "link" ? "link" : e.rel)));
      const REL: [string, string, string][] = [["contains", "Contains", "Recorded parent → child"], ["membership", "Group member", "Recorded span within an aggregated group"], ["order", "Layout only", "No recorded parent link; position does not show elapsed time or overlap"], ["data", "Recorded value", "input.value / output.value of the span"], ["link", "Call ID link", "Spans share a recorded tool call ID"]];
      for (const [k, label, tip] of REL) if (rels.has(k)) { const li = el("li", "", "kg-legend-rel"); li.dataset.rel = k; li.title = tip; li.append(el("span", "", "kg-rel-swatch"), el("span", label)); legend.append(li); }
      if (flow.nodes.some((n) => n.ending === "consumer-unknown")) { const li = el("li", "", "kg-legend-rel"); li.title = ENDING["consumer-unknown"].text; li.append(el("span", "?", "kg-end-swatch"), el("span", "Consumer unknown")); legend.append(li); }
      frag.append(legend);
    } else if (loadedTrace?.state === "ready") frag.append(el("p", "This trace has no recorded spans.", "knowledge-empty kg-flow-msg"));
    return frag;
  }

  function flowPanel(flow: Flow | null) {
    const side = el("aside", "", "kg-panel"); side.setAttribute("aria-label", "Selected stop");
    const close = btn("Close trace", closeTrace);
    if (!loadedTrace || loadedTrace.state === "loading") {
      side.append(el("span", "Trace", "kg-kind"), el("h3", trace!.id), el("p", `Reading from ${source || "the connected Loom"}…`, "kg-hint"));
      return side;
    }
    if (loadedTrace.state === "error") {
      const p = classifySpanError(loadedTrace.error ?? "");
      const actions = el("div", "", "kg-actions");
      actions.append(btn("Try again", () => { loadedTrace = null; draw(); }), close);
      side.append(el("span", "Trace", "kg-kind"), el("h3", "Trace unavailable"), el("p", p.text, "kg-hint error"), actions);
      return side;
    }
    const data = loadedTrace.data!;
    const n = flow?.nodes.find((x) => x.id === flowSel);
    const actions = el("div", "", "kg-actions");
    if (!n) {
      const root = flow ? flowRootSpan(data, flow) : data.root_span;
      side.append(el("span", "Trace", "kg-kind"), el("h3", root?.name ?? trace!.id));
      const facts = el("dl", "", "kg-facts");
      const fact = (k: string, v: string) => { if (v) facts.append(el("dt", k), el("dd", v)); };
      fact("Trace", data.id || trace!.id);
      fact("Session", data.session_id);
      if (root) fact("Started", formatTraceStart(root.start_time_us));
      fact("Span time sum", formatTraceSumDuration(recordedTraceDurationUs(data)));
      fact("Spans", (flow?.spans ?? 0).toLocaleString());
      if (flow) {
        const integrity = flowIntegrity(data, flow);
        if (integrity.missingParents.length) fact("Missing recorded parents",
          `${integrity.missingParents.length} spans refer to parent IDs absent from this loaded trace; no links invented`);
        if (integrity.invalidAncestry.length) fact("Invalid recorded ancestry",
          `${integrity.invalidAncestry.length} self/cyclic or cycle-dependent parent links not drawn`);
      }
      if (liveTraceRootOnly(data, source)) {
        fact("Trace completeness", "Incomplete — only the root span was returned; no child spans were recorded for this execution.");
      }
      if (flow?.duplicates.length) {
        const shown = flow.duplicates.slice(0, 3).join(", ");
        fact("Duplicate span records", `${flow.duplicates.length} ignored, first occurrence shown${shown ? `: ${shown}` : ""}${flow.duplicates.length > 3 ? ` (+${flow.duplicates.length - 3} more)` : ""}`);
      }
      const otherRoots = flow ? disconnectedRootIds(flow, root?.id) : [];
      if (otherRoots.length) fact("Disconnected roots", `${otherRoots.length} with no recorded parent — Expand all shows them as separate roots`);
      fact("Active stops", (flow?.nodes.length ?? 0).toLocaleString());
      if (flow?.errors) fact("Failed spans", String(flow.errors));
      fact("Experiment reference", experimentReference(trace!.info));
      fact("Read from", data.read_from || source || "connected Loom");
      side.append(facts, el("p", "Loom sums each span's whole milliseconds, including nested or overlapping spans; this is not elapsed time.", "kg-hint"), el("p", "Muted stops show recorded context. Select an active stop to inspect it and activate its immediate connections.", "kg-hint"));
      actions.append(close); side.append(actions);
      return side;
    }
    const back = btn("Trace summary", () => { flowSel = null; draw(); });
    side.append(el("span", n.kind === "group" ? `${FLOW_TYPE_LABEL[n.type]} · ${n.expanded ? "expanded" : "folded"}` : n.kind === "span" ? FLOW_TYPE_LABEL[n.type] : n.label, "kg-kind"));
    if (n.kind === "group") {
      side.append(el("h3", n.label));
      if (n.name && !n.label.startsWith(n.name)) side.append(el("p", `Recorded families: ${n.name}`, "kg-hint"));
      const facts = el("dl", "", "kg-facts");
      facts.append(el("dt", "Spans"), el("dd", `${n.members!.length} siblings${n.hidden > n.members!.length ? ` + ${n.hidden - n.members!.length} nested` : ""}`), el("dt", "Status"), el("dd", n.status));
      if (n.failures) facts.append(el("dt", "Failed inside"), el("dd", plural(n.failures, "span")));
      if (n.parentName) facts.append(el("dt", "Recorded parent"), el("dd", n.parentName));
      side.append(facts);
      actions.append(btn(n.expanded ? "Fold group" : `Expand ${n.members!.length} spans`, () => {
        if (n.expanded) { expanded.delete(n.id); branches.delete(n.id); }
        else { expanded.add(n.id); branches.add(n.id); }
        draw();
      }, "btn"), back);
      side.append(actions);
      const list = el("ol", "", "kg-list");
      for (const m of n.members!) {
        const li = el("li");
        const label = `${semanticLabel(m)}${/error|fail/i.test(m.status) ? " · error" : ""}`;
        li.append(btn(label, () => reveal(m.id), "kg-link"));
        li.title = m.name;
        list.append(li);
      }
      side.append(list);
      return side;
    }
    const span = n.span!;
    if (n.kind !== "span") {
      const attr = n.kind === "input" ? "input.value" : "output.value";
      const owner = semanticLabel(span);
      side.append(el("h3", `${n.label} of ${owner}`), el("p", `Recorded as ${attr} on ${span.name}.`, "kg-hint"));
      if (n.ending) side.append(el("p", ENDING[n.ending].text, `kg-ending${n.ending === "consumer-unknown" ? " unknown" : ""}`));
      const value = span.attributes?.[attr];
      const pre = value === "" ? el("p", "Recorded empty value.", "kg-hint") : el("pre", value ?? "", "exec-pre");
      actions.append(btn(`Inspect ${short(owner, 24)}`, () => { flowSel = `span:${span.id}`; draw(); }), back);
      side.append(pre);
      if (n.kind === "result") { const r = relationsEl(span, flow!, data, true); if (r) side.append(r); }
      side.append(actions);
      return side;
    }
    side.append(el("h3", n.label));
    side.append(el("p", categoryBasis(span), "kg-hint"));
    if (n.label !== span.name) side.append(el("p", `Recorded span: ${span.name}`, "kg-hint kg-span-name"));
    if (n.parentName) side.append(el("p", `Recorded parent: ${n.parentName}.`, "kg-hint"));
    if (n.ending && n.ending !== "leaf") side.append(el("p", ENDING[n.ending].text, `kg-ending${n.ending === "failed" ? " failed" : ""}`));
    const call = toolCallFacts(span, n.type === "tool");
    if (call) {
      const sec = el("section", "", "kg-tool"); sec.setAttribute("aria-label", "Tool call");
      const facts = el("dl", "", "kg-facts");
      facts.append(el("dt", "Tool"), el("dd", call.name));
      if (call.outcome) facts.append(el("dt", "Outcome"), el("dd", call.outcome));
      facts.append(el("dt", "Duration"), el("dd", formatRecordedDuration(span.duration_us)));
      sec.append(facts, el("h4", "Arguments"), call.args ? el("pre", call.args, "exec-pre kg-tool-pre") : el("p", call.args === "" ? "Recorded empty arguments." : "No arguments recorded on this span.", "kg-hint"));
      sec.append(el("h4", "Result"), call.result ? el("pre", call.result, "exec-pre kg-tool-pre") : el("p", call.result === "" ? "Recorded an empty result." : "No result recorded on this span.", "kg-hint"));
      side.append(sec);
    }
    const r = relationsEl(span, flow!, data, false);
    if (r) side.append(r);
    const tabs = el("div", "", "exec-tabs");
    const body = el("div", "", "kg-tab-body");
    // Attributes are inspected semantically; Raw keeps every original key and value.
    const fill = () => body.replaceChildren(tab === "Attributes" ? semanticInspector(span) : el("pre", inspectSpan(span, data, tab), "exec-pre"));
    const setTab = (t: SpanTab) => { tab = t; renderInspectorTabs(tabs, TABS, tab, setTab); fill(); tabs.querySelector<HTMLElement>('[aria-selected="true"]')?.focus(); };
    renderInspectorTabs(tabs, TABS, tab, setTab);
    fill();
    actions.append(back);
    side.append(tabs, body, actions);
    return side;
  }

  /** Recorded parent, children and (for tools) requester and consumer, with unknowns stated plainly. */
  function relationsEl(span: TraceSpan, flow: Flow, data: Trace, resultOnly: boolean): HTMLElement | null {
    const sec = el("section", "", "kg-rels"); sec.setAttribute("aria-label", "Relationships");
    sec.append(el("h4", resultOnly ? "Where this result went" : "Relationships"));
    const dl = el("dl", "", "kg-facts");
    const go = (s: TraceSpan, prefix = "") => { const b = btn(`${prefix}${semanticLabel(s)}`, () => reveal(s.id), "kg-link"); b.title = s.name; return b; };
    if (!resultOnly) {
      const parent = recordedParent(span, data, flow);
      const dd = el("dd");
      if (parent.state === "recorded") {
        dd.append(go(parent.span));
        if (parent.hiddenByCycle) dd.append(el("span", "Not connected in the layout because its ancestry contains a cycle.", "kg-hint"));
      }
      else if (parent.state === "none") dd.append(el("span", "No parent recorded", "kg-hint"));
      else if (parent.state === "missing") dd.append(el("span", `Recorded parent ${parent.id} is not in the loaded trace.`, "kg-hint"));
      else dd.append(el("span", `Recorded parent ${parent.id} forms a self-reference or cycle.`, "kg-hint"));
      dl.append(el("dt", "Recorded parent"), dd);
      const kids = data.spans.filter((s) => s.parent_id === span.id && recordedParent(s, data, flow).state === "recorded").sort((a, b) => a.start_time_us - b.start_time_us);
      const kd = el("dd", "", "kg-rel-list");
      const appendChild = (k: TraceSpan) => {
        const link = go(k);
        kd.append(link);
        if (flow.parents.get(k.id) !== span.id) kd.append(el("span", "Not connected in the layout because its ancestry contains a cycle.", "kg-hint"));
        return link;
      };
      for (const k of kids.slice(0, 8)) appendChild(k);
      if (kids.length > 8) {
        const more = btn(`Show ${kids.length - 8} more children`, () => {
          more.remove();
          const first = appendChild(kids[8]);
          for (const k of kids.slice(9)) appendChild(k);
          first.focus();
        }, "kg-link");
        kd.append(more);
      }
      if (!kids.length) kd.append(el("span", "None in the loaded trace", "kg-hint"));
      dl.append(el("dt", "Children"), kd);
      if (flow.nodes.some((x) => x.id === `result:${span.id}`)) { const rd = el("dd"); rd.append(btn("Result (output.value)", () => { flowSel = `result:${span.id}`; draw(); }, "kg-link")); dl.append(el("dt", "Produced"), rd); }
      const queueRelations = queuePersistenceRelations(span, data);
      if (queueRelations.length) {
        const qd = el("dd", "", "kg-rel-list");
        for (const related of queueRelations) qd.append(go(related));
        qd.append(el("span", "Same recorded message ID and parent relationship; completion is not inferred.", "kg-hint"));
        dl.append(el("dt", span.name === "queue.enqueue" ? "Persistence operation" : "Enqueue operation"), qd);
      }
    }
    const tr = toolRelations(span, data);
    const relDd = (rel: Relation) => {
      const dd = el("dd", "", "kg-rel-list");
      if (rel.state === "recorded") { for (const s of rel.spans) dd.append(go(s)); return dd; }
      dd.append(el("span", "Unknown", "kg-unknown"), el("span", rel.missing ?? "", "kg-hint"));
      for (const h of rel.hints) { const b = go(h.span, "Unverified: "); b.title = `${h.reason} · ${h.span.name}`; dd.append(b, el("span", h.reason, "kg-hint")); }
      return dd;
    };
    if (tr) {
      if (tr.callId) dl.append(el("dt", "Call ID"), el("dd", tr.callId));
      if (!resultOnly) dl.append(el("dt", "Requested by"), relDd(tr.requester));
      dl.append(el("dt", "Consumed by"), relDd(tr.consumer));
    } else if (resultOnly) return null;
    sec.append(dl);
    return sec;
  }

  /** A conversation recorded a new trace: reload what the graph shows now if
      it is on screen, else on its next showing. */
  function tracesChanged() {
    if (!host?.isConnected || host.closest("[hidden]")) { stale = true; return; }
    if (path.length) { stale = true; void loadProject(); return; }
    if (loading) { stale = true; return; }
    load(true);
  }

  return { render, reload: () => load(true), openRecordedTrace, tracesChanged };
}
