// Knowledge → Graph model: notes plus the execution entities Loom recorded
// (agents, sessions, imported-trace projects). Edges come only from
// recorded fields — a Loom session's agent_id, an imported span's
// project/agent/session attributes, a synced note's "Loom ID:" marker and
// the vault's own note links. Nothing is inferred from names or timing.
import type { ImportedTraceGroup, ImportedTraceQuery, KnowledgeEdge, KnowledgeNote, Session, SessionLineageLookup } from "./api";

/** What Loom's lineage lookup says about one session ID. Only `parent` is a relationship:
    `none` is not proof of a root, `unavailable` is Loom's missing/inaccessible answer,
    `unknown` means no answer (older Loom, failed or unrecognised lookup). */
export type LineageState =
  | { state: "parent"; parent: string }
  | { state: "none" }
  | { state: "unavailable" }
  | { state: "unknown"; reason: string };

/** Per-session states for the requested IDs; anything Loom did not answer stays unknown, with why. */
export function lineageStates(requested: readonly string[], lookup: SessionLineageLookup | null, failure = ""): Map<string, LineageState> {
  const out = new Map<string, LineageState>();
  const why = !lookup ? `lineage lookup failed: ${failure || "no response"}`
    : !lookup.supported ? "the connected Loom has no lineage lookup (needs POST /v1/sessions:lookupLineage)"
    : `lineage lookup failed: ${lookup.error ?? "no answer"}`;
  for (const r of lookup?.records ?? []) {
    out.set(r.session_id,
      r.status === "parent_recorded" && r.parent_session_id ? { state: "parent", parent: r.parent_session_id }
      : r.status === "no_parent_recorded" ? { state: "none" }
      : r.status === "unavailable" ? { state: "unavailable" }
      : { state: "unknown", reason: "Loom returned an unrecognised lineage status" });
  }
  for (const id of lookup?.rejected ?? []) out.set(id, { state: "unknown", reason: "this ID is not a lookup-able session ID (empty or over 512 bytes)" });
  for (const id of requested) if (!out.has(id)) out.set(id, { state: "unknown", reason: why });
  return out;
}

export type GraphKind = "project" | "agent" | "session" | "note" | "more";
export interface GraphNode {
  id: string;
  kind: GraphKind;
  label: string;
  /** Where the node is recorded: the connected Loom, the imported index, the vault. */
  sources: string[];
  /** Imported traces recorded for this node (0 = none recorded). */
  traces: number;
  noteId?: string;
  session?: Session;
  /** Query that pages this node's imported traces, when it has any. */
  query?: ImportedTraceQuery;
  /** Hidden sessions summarised by a "more" node. */
  hidden?: string[];
  /** Loom's lineage answer for this session, once looked up. */
  lineage?: LineageState;
  /** A recorded parent session known only from lineage: no imported traces or loaded Loom session here. */
  lineageOnly?: boolean;
  /** A recorded parent session that has imported traces but lies outside the current drill-down scope. */
  outOfScope?: boolean;
}
export interface GraphEdge { from: string; to: string; kind: string; count?: number }
export interface GraphModel { nodes: GraphNode[]; edges: GraphEdge[] }
export interface GraphInput {
  notes: KnowledgeNote[];
  edges: KnowledgeEdge[];
  sessions?: Session[] | null;
  groups?: ImportedTraceGroup[] | null;
  /** Imported-only sessions drawn per project before the rest fold into one node. */
  sessionCap?: number;
  /** Drill-down scope: only this project / agent / session lineage is drawn. */
  scope?: GraphScope;
  /** Loom's lineage answers by raw session ID. */
  lineage?: ReadonlyMap<string, LineageState>;
  /** Session IDs with imported traces beyond `groups` (e.g. the overview while a scope is loaded). */
  knownSessions?: Iterable<string>;
}
export interface GraphScope { project?: string; agent?: string; session?: string }
/** Node ID of the deepest scoped entity. */
export function scopeKey(s: GraphScope | null | undefined): string | null {
  if (!s) return null;
  return s.session !== undefined ? `session:${s.session}` : s.agent !== undefined ? `agent:${s.agent}` : s.project !== undefined ? `project:${s.project}` : null;
}

const LOOM_ID = /^Loom ID: (.+)$/m;
/** The entity a synced Loom mirror note stands for, from its recorded marker. */
export function mirrorKey(note: KnowledgeNote): string | null {
  if (note.meta.kind !== "session" && note.meta.kind !== "agent") return null;
  const id = LOOM_ID.exec(note.body)?.[1]?.trim();
  return id ? `${note.meta.kind}:${id}` : null;
}

export function buildGraphModel(input: GraphInput): GraphModel {
  const scope = input.scope;
  if (scope && (scope.project !== undefined || scope.agent !== undefined || scope.session !== undefined)) {
    const groups = (input.groups ?? []).filter((g) =>
      (scope.project === undefined || g.project === scope.project) && (scope.agent === undefined || g.agent === scope.agent) && (scope.session === undefined || g.session === scope.session));
    const target = scopeKey(scope)!;
    const ids = new Set([target, ...groups.flatMap((g) => [g.project ? `project:${g.project}` : "", g.agent ? `agent:${g.agent}` : "", g.session ? `session:${g.session}` : ""])]);
    const scoped = buildGraphModel({
      ...input,
      scope: undefined,
      groups,
      // Agent mirrors stay so a Loom session's agent name still resolves to its synced UUID.
      notes: input.notes.filter((n) => { const k = mirrorKey(n) ?? ""; return ids.has(k) || k.startsWith("agent:"); }),
      sessionCap: Number.MAX_SAFE_INTEGER,
    });
    // The scoped entity's own recorded links (e.g. a Loom agent's sessions
    // or a session's agent) complete its lineage; siblings stay hidden.
    const keep = new Set(ids);
    for (const e of scoped.edges) {
      if (e.from === target && !e.to.startsWith("note:")) keep.add(e.to);
      if (e.to === target && !e.from.startsWith("note:")) keep.add(e.from);
    }
    // A kept session's recorded parent session stays beside it.
    for (const e of scoped.edges) if (e.kind === "parent" && keep.has(e.to)) keep.add(e.from);
    const narrow: ImportedTraceQuery = {
      ...(scope.project !== undefined ? { project: scope.project } : {}),
      ...(scope.agent !== undefined ? { agent: scope.agent } : {}),
      ...(scope.session !== undefined ? { session: scope.session } : {}),
    };
    const known = new Set([...(input.groups ?? []).map((g) => g.session), ...(input.sessions ?? []).map((s) => s.id), ...(input.knownSessions ?? [])].filter(Boolean));
    return {
      nodes: scoped.nodes.filter((n) => keep.has(n.id)).map((n) => {
        // A recorded parent that is in the import but outside this scope is not "parent link only".
        if (n.lineageOnly && known.has(n.id.slice("session:".length))) return { ...n, lineageOnly: false, outOfScope: true };
        return n.query ? { ...n, query: { ...n.query, ...narrow } } : n;
      }),
      edges: scoped.edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
    };
  }
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const node = (id: string, kind: GraphKind, label: string, source: string) => {
    let n = nodes.get(id);
    if (!n) { n = { id, kind, label, sources: [], traces: 0 }; nodes.set(id, n); }
    if (!n.sources.includes(source)) n.sources.push(source);
    return n;
  };
  const edge = (from: string, to: string, kind: string, count?: number) => {
    const key = `${from}>${to}>${kind}`;
    const e = edges.get(key);
    if (e) { if (count) e.count = (e.count ?? 0) + count; } else edges.set(key, { from, to, kind, ...(count ? { count } : {}) });
  };
  const noteNode = new Map<string, string>();
  const loomAgentByName = new Map<string, string>();
  for (const note of input.notes) {
    const key = mirrorKey(note);
    if (key) {
      const [kind, id] = [key.slice(0, key.indexOf(":")) as GraphKind, key.slice(key.indexOf(":") + 1)];
      const n = node(key, kind, note.meta.title || id, "vault");
      n.noteId = note.meta.id;
      noteNode.set(note.meta.id, key);
      if (kind === "agent" && note.meta.title) loomAgentByName.set(note.meta.title, key);
    } else {
      const n = node(`note:${note.meta.id}`, "note", note.meta.title, "vault");
      n.noteId = note.meta.id;
      noteNode.set(note.meta.id, n.id);
    }
  }
  for (const e of input.edges) {
    const a = noteNode.get(e.from), b = noteNode.get(e.to);
    if (a && b && a !== b) edge(a, b, e.kind);
  }
  for (const s of input.sessions ?? []) {
    const n = node(`session:${s.id}`, "session", s.name || s.id, "loom");
    n.session = s;
    if (s.agent_id) {
      // Loom records a session's agent by registry name (e.g. "weaver") while
      // /v1/agents keys the same agent by UUID; resolve exact-name matches
      // among synced Loom agents so the same server's agent is one node.
      const key = nodes.has(`agent:${s.agent_id}`) ? `agent:${s.agent_id}` : loomAgentByName.get(s.agent_id) ?? `agent:${s.agent_id}`;
      node(key, "agent", nodes.get(key)?.label ?? (s.agent_name || s.agent_id), "loom");
      edge(key, n.id, "ran");
    }
  }
  const projectSessions = new Map<string, { id: string; count: number; known: boolean }[]>();
  for (const g of input.groups ?? []) {
    const p = g.project ? node(`project:${g.project}`, "project", g.project, "imported") : null;
    if (p) { p.traces += g.count; p.query = { project: g.project }; }
    const a = g.agent ? node(`agent:${g.agent}`, "agent", nodes.get(`agent:${g.agent}`)?.label ?? g.agent, "imported") : null;
    if (a) { a.traces += g.count; a.query = { agent: g.agent }; }
    if (g.session) {
      const id = `session:${g.session}`;
      const known = nodes.has(id);
      const s = node(id, "session", nodes.get(id)?.label ?? g.session, "imported");
      s.traces += g.count; s.query = { session: g.session };
      if (a) edge(a.id, s.id, "ran", g.count);
      // Ownership reads Project → Agent → Session; a project links a session directly only when no agent is recorded.
      if (p && a) edge(p.id, a.id, "traces", g.count);
      else if (p) edge(p.id, s.id, "traces", g.count);
      if (p) {
        const list = projectSessions.get(p.id) ?? [];
        const row = list.find((r) => r.id === s.id);
        if (row) row.count += g.count; else list.push({ id: s.id, count: g.count, known });
        projectSessions.set(p.id, list);
      }
    } else if (a && p) edge(p.id, a.id, "traces", g.count);
  }
  // A session that some of the project's traces attribute to an agent is reached through that agent,
  // even when other traces in it record no agent.
  const agentsOf = new Map<string, string[]>();
  for (const e of edges.values()) if (e.kind === "ran") agentsOf.set(e.to, [...(agentsOf.get(e.to) ?? []), e.from]);
  for (const [k, e] of edges) {
    if (e.kind !== "traces" || !e.from.startsWith("project:") || !e.to.startsWith("session:")) continue;
    if (agentsOf.get(e.to)?.some((a) => edges.has(`${e.from}>${a}>traces`))) edges.delete(k);
  }
  // Parent-session links come only from Loom's lineage lookup, never from names, timing or span parents.
  const linked = new Set<string>();
  if (input.lineage) {
    for (const n of [...nodes.values()]) {
      if (n.kind !== "session") continue;
      const raw = n.id.slice("session:".length);
      const st = input.lineage.get(raw);
      if (!st) continue;
      n.lineage = st;
      if (st.state !== "parent" || st.parent === raw) continue;
      const pid = `session:${st.parent}`;
      if (!nodes.has(pid)) {
        const p = node(pid, "session", st.parent, "lineage");
        p.lineageOnly = true;
        const ps = input.lineage.get(st.parent);
        if (ps) p.lineage = ps;
      }
      edge(pid, n.id, "parent");
      linked.add(pid); linked.add(n.id);
    }
  }
  // Fold the long tail of imported-only sessions per project into one node
  // so a large import stays readable; the hidden IDs stay reachable.
  // Sessions in a recorded parent link stay drawn so the link is never hidden.
  const cap = input.sessionCap ?? 12;
  for (const [pid, list] of projectSessions) {
    const extra = list.filter((r) => !r.known && !nodes.get(r.id)!.noteId && !linked.has(r.id)).sort((x, y) => y.count - x.count).slice(cap);
    if (!extra.length) continue;
    const hidden = new Set(extra.map((r) => r.id));
    for (const id of hidden) nodes.delete(id);
    for (const [k, e] of edges) if (hidden.has(e.from) || hidden.has(e.to)) edges.delete(k);
    const more = node(`more:${pid}`, "more", `+${extra.length} more sessions`, "imported");
    more.hidden = extra.map((r) => r.id.slice("session:".length));
    more.traces = extra.reduce((t, r) => t + r.count, 0);
    edge(pid, more.id, "traces", more.traces);
  }
  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}

/** The focused node and its direct, recorded neighbours. */
export function neighbourhood(model: GraphModel, focus: string | null): GraphModel {
  if (!focus || !model.nodes.some((n) => n.id === focus)) return model;
  const keep = new Set([focus]);
  for (const e of model.edges) { if (e.from === focus) keep.add(e.to); if (e.to === focus) keep.add(e.from); }
  return { nodes: model.nodes.filter((n) => keep.has(n.id)), edges: model.edges.filter((e) => keep.has(e.from) && keep.has(e.to)) };
}

export function filterModel(model: GraphModel, kinds: ReadonlySet<GraphKind>, search: string): GraphModel {
  const q = search.trim().toLowerCase();
  const keep = new Set(model.nodes.filter((n) => kinds.has(n.kind) && (!q || n.label.toLowerCase().includes(q) || n.id.toLowerCase().includes(q))).map((n) => n.id));
  return { nodes: model.nodes.filter((n) => keep.has(n.id)), edges: model.edges.filter((e) => keep.has(e.from) && keep.has(e.to)) };
}

export const COLUMN: Record<GraphKind, number> = { project: 0, agent: 1, session: 2, more: 2, note: 3 };
export const NODE_W = 196, NODE_H = 36, COL_GAP = 300, ROW_GAP = 50, PAD = 28;
export interface Placed { node: GraphNode; x: number; y: number }

/** Columns by kind (projects → agents → sessions → notes); rows ordered so
    linked nodes sit near their parents. Empty columns collapse. */
export function layoutModel(model: GraphModel): { placed: Placed[]; width: number; height: number } {
  const used = [...new Set(model.nodes.map((n) => COLUMN[n.kind]))].sort((a, b) => a - b);
  const rank = new Map<string, number>();
  const placed: Placed[] = [];
  let rows = 0;
  for (const [ci, col] of used.entries()) {
    const inCol = model.nodes.filter((n) => COLUMN[n.kind] === col);
    const parentRank = (n: GraphNode) => {
      const r = model.edges.filter((e) => e.to === n.id && rank.has(e.from)).map((e) => rank.get(e.from)!);
      return r.length ? Math.min(...r) : Number.MAX_SAFE_INTEGER;
    };
    inCol.sort((a, b) => parentRank(a) - parentRank(b) || (a.kind === "more" ? 1 : 0) - (b.kind === "more" ? 1 : 0) || b.traces - a.traces || a.label.localeCompare(b.label));
    for (const [i, n] of inCol.entries()) { rank.set(n.id, i); placed.push({ node: n, x: PAD + ci * COL_GAP, y: PAD + 24 + i * ROW_GAP }); }
    rows = Math.max(rows, inCol.length);
  }
  return { placed, width: PAD * 2 + Math.max(0, used.length - 1) * COL_GAP + NODE_W, height: PAD * 2 + 24 + Math.max(rows, 1) * ROW_GAP };
}
