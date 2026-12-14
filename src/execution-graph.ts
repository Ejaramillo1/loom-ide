// Pure projection of recorded execution data into a chronological graph.
// Every visible node stands for one or more authoritative source records
// (a span, a trajectory event, or a matched call/result pair). The only
// derived node is a collapsed group, which names the records it hides.
import type { Trace, TraceSpan } from "./api";
import { eventLabel, pairedRecords, type TraceEvent, type TraceMeta } from "./trajectory";

export type ExecKind = "span" | "model" | "tool" | "event" | "error" | "group";

export interface ExecNode {
  id: string;
  label: string;
  kind: ExecKind;
  /** Position on the axis: µs from trace start, or sequence index. */
  start: number;
  end: number;
  parent?: string;
  /** Unresolved recorded parent: never fabricate a connection. */
  parentIssue?: "missing" | "self" | "cycle";
  recordedParent?: string;
  /** Source record ids this node stands for. */
  records: string[];
  /** Descendant count; a node with any can be collapsed. */
  descendants: number;
  collapsed: boolean;
  inherited: boolean;
  status: string;
}

export interface ExecEdge { from: string; to: string; kind: "sequence" | "child" }

export interface ExecGraph {
  axis: "time" | "sequence";
  nodes: ExecNode[];
  edges: ExecEdge[];
  /** Span IDs recorded more than once in the trace; the first occurrence is drawn, later ones ignored. */
  duplicates: string[];
  /** Collapsible groups (span subtrees or trajectory turns). */
  groups: { id: string; label: string; collapsed: boolean; count: number }[];
}

const failed = (status: string) => /error|fail/i.test(status);

/** Spans → parent/child tree on a time axis. Orphans become roots; cycles are cut. */
export function projectSpans(trace: Trace, collapsed: ReadonlySet<string> = new Set()): ExecGraph {
  const all = [...(trace.spans ?? [])];
  if (trace.root_span && !all.some((s) => s.id === trace.root_span!.id)) all.unshift(trace.root_span);
  const byId = new Map<string, TraceSpan>();
  const duplicateIds = new Set<string>();
  for (const s of all) {
    if (byId.has(s.id)) { duplicateIds.add(s.id); continue; }
    byId.set(s.id, s);
  }
  const duplicates = [...duplicateIds];
  // The server lists spans in recording order (GetTrace returns them
  // unsorted); for equal start times that order is the only execution
  // evidence, so ties keep it instead of sorting by span ID.
  const recordedIndex = new Map([...byId.keys()].map((id, i) => [id, i]));
  const parentOf = (s: TraceSpan): string | undefined => {
    if (!s.parent_id || s.parent_id === s.id || !byId.has(s.parent_id)) return undefined;
    const seen = new Set([s.id]);
    for (let p: string | undefined = s.parent_id; p; p = byId.get(p)?.parent_id) {
      if (seen.has(p)) return undefined;
      seen.add(p);
      if (!byId.has(p)) break;
    }
    return s.parent_id;
  };
  const children = new Map<string | undefined, TraceSpan[]>();
  for (const s of byId.values()) {
    const p = parentOf(s);
    children.set(p, [...(children.get(p) ?? []), s]);
  }
  const order = (a: TraceSpan, b: TraceSpan) => a.start_time_us - b.start_time_us || (recordedIndex.get(a.id)! - recordedIndex.get(b.id)!);
  for (const list of children.values()) list.sort(order);
  const t0 = Math.min(...[...byId.values()].map((s) => s.start_time_us));
  const count = (id: string): number => (children.get(id) ?? []).reduce((n, c) => n + 1 + count(c.id), 0);
  const nodes: ExecNode[] = [], edges: ExecEdge[] = [], groups: ExecGraph["groups"] = [];
  const visit = (s: TraceSpan, parent?: string) => {
    const descendants = count(s.id);
    const isCollapsed = descendants > 0 && collapsed.has(s.id);
    const start = s.start_time_us - t0;
    nodes.push({
      id: s.id, label: s.name || "(unnamed span)", kind: failed(s.status) ? "error" : "span",
      start, end: Math.max(start, (s.end_time_us ?? s.start_time_us) - t0), parent,
      recordedParent: s.parent_id || undefined,
      parentIssue: parent || !s.parent_id ? undefined : s.parent_id === s.id ? "self" : byId.has(s.parent_id) ? "cycle" : "missing",
      records: [s.id], descendants, collapsed: isCollapsed, inherited: false, status: s.status,
    });
    if (parent) edges.push({ from: parent, to: s.id, kind: "child" });
    if (descendants) groups.push({ id: s.id, label: s.name || s.id, collapsed: isCollapsed, count: descendants });
    if (!isCollapsed) for (const c of children.get(s.id) ?? []) visit(c, s.id);
  };
  for (const root of children.get(undefined) ?? []) visit(root);
  return { axis: "time", nodes, edges, duplicates, groups };
}

/** Start with roots and one level of their children; preserve disconnected roots. */
export function initialSpanCollapse(trace: Trace): Set<string> {
  return new Set(projectSpans(trace).nodes
    .filter((n) => n.parent !== undefined && n.descendants > 0)
    .map((n) => n.id));
}

const dataOf = (e: TraceEvent): Record<string, unknown> => {
  const raw: unknown = JSON.parse(e.eventJson);
  const d = raw && typeof raw === "object" ? (raw as Record<string, unknown>).data : undefined;
  return d && typeof d === "object" && !Array.isArray(d) ? d as Record<string, unknown> : {};
};

const kindOf = (type: string): ExecKind =>
  /error|fail/i.test(type) ? "error" : type.startsWith("model/") ? "model" : type.startsWith("tool/") ? "tool" : "event";

/**
 * Trajectory events (already merged and gap-checked) → sequence axis.
 * A call and its result become one bar only when each side resolves to
 * the other unambiguously; overlapping bars are what reveal concurrency.
 * Consecutive events sharing a recorded `turn` form a collapsible group.
 */
export function projectTrajectory(events: TraceEvent[], meta: TraceMeta | undefined, collapsed: ReadonlySet<string> = new Set()): ExecGraph {
  const index = new Map(events.map((e, i) => [e.eventId, i]));
  const inheritedBelow = meta ? BigInt(meta.inheritedEventCount) : 0n;
  const consumed = new Set<string>();
  type Unit = { node: ExecNode; turn?: number };
  const units: Unit[] = [];
  for (const e of events) {
    if (consumed.has(e.eventId)) continue;
    const pair = pairedRecords(e, events);
    const mutual = pair.length === 2 && pairedRecords(pair[1] === e ? pair[0] : pair[1], events).length === 2;
    const records = mutual ? pair : [e];
    for (const r of records) consumed.add(r.eventId);
    const first = records[0], last = records[records.length - 1];
    const d = dataOf(first);
    units.push({
      turn: typeof d.turn === "number" ? d.turn : undefined,
      node: {
        id: first.eventId,
        label: mutual ? `${eventLabel(first)} → ${last.eventType}` : eventLabel(first),
        kind: kindOf(records.some((r) => kindOf(r.eventType) === "error") ? "error" : first.eventType),
        start: index.get(first.eventId)!, end: index.get(last.eventId)! + 1,
        records: records.map((r) => r.eventId), descendants: 0, collapsed: false,
        inherited: BigInt(first.sourceSeq) < inheritedBelow, status: "",
      },
    });
  }
  units.sort((a, b) => a.node.start - b.node.start);
  // Runs of consecutive units with the same recorded turn.
  const nodes: ExecNode[] = [], groups: ExecGraph["groups"] = [];
  for (let i = 0; i < units.length;) {
    let j = i + 1;
    if (units[i].turn !== undefined) while (j < units.length && units[j].turn === units[i].turn) j++;
    const run = units.slice(i, j);
    const turn = units[i].turn;
    if (turn !== undefined && run.length > 1) {
      const id = `turn:${turn}:${run[0].node.id}`;
      const records = run.flatMap((u) => u.node.records);
      const isCollapsed = collapsed.has(id);
      groups.push({ id, label: `Turn ${turn}`, collapsed: isCollapsed, count: records.length });
      if (isCollapsed) {
        nodes.push({
          id, label: `Turn ${turn} · ${records.length} records`, kind: "group",
          start: Math.min(...run.map((u) => u.node.start)), end: Math.max(...run.map((u) => u.node.end)),
          records, descendants: records.length, collapsed: true,
          inherited: run.every((u) => u.node.inherited), status: "",
        });
      } else nodes.push(...run.map((u) => u.node));
    } else nodes.push(...run.map((u) => u.node));
    i = j;
  }
  const edges: ExecEdge[] = nodes.slice(1).map((n, i) => ({ from: nodes[i].id, to: n.id, kind: "sequence" as const }));
  // Trajectory events are deduped by event ID in mergeEvents (with a
  // conflict error on differing content), so no span-ID duplicates apply.
  return { axis: "sequence", nodes, edges, duplicates: [], groups };
}

/** Knowledge-style progressive focus: the node plus its one-hop neighbours. */
export function focusGraph(graph: ExecGraph, id: string | null): ExecGraph {
  if (!id || !graph.nodes.some((n) => n.id === id)) return graph;
  const keep = new Set([id]);
  if (graph.axis === "time") {
    // Focus retains the full recorded ancestor path plus immediate children.
    // A one-hop projection could hide the root of a deeply nested span.
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    let current = byId.get(id)?.parent;
    while (current && !keep.has(current) && byId.has(current)) {
      keep.add(current);
      current = byId.get(current)?.parent;
    }
    for (const e of graph.edges) if (e.from === id) keep.add(e.to);
  } else {
    for (const e of graph.edges) {
      if (e.from === id) keep.add(e.to);
      if (e.to === id) keep.add(e.from);
    }
  }
  return {
    ...graph,
    nodes: graph.nodes.filter((n) => keep.has(n.id)),
    edges: graph.edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
  };
}

export interface PlacedNode { node: ExecNode; x: number; y: number; w: number; row: number }
export interface GraphLayout { placed: PlacedNode[]; width: number; height: number; pxPerUnit: number }

export const NODE_H = 34, ROW_GAP = 18, NODE_MIN_W = 132, PAD = 24;

/**
 * Trace-only hierarchy: graph depth is established exclusively by recorded
 * parent links, never by timestamps. Leaf slots follow the recording order
 * preserved by projectSpans; parents are centered over their visible children.
 * Disconnected roots remain independent with no fabricated joining edges.
 */
export function layoutSpanHierarchy(graph: ExecGraph): GraphLayout {
  const COL = 224, LEAF = 56, NODE_W = 194, LEFT = 30, TOP = 18;
  const children = new Map<string, ExecNode[]>();
  const ids = new Set(graph.nodes.map((n) => n.id));
  const roots: ExecNode[] = [];
  for (const n of graph.nodes) {
    if (n.parent && ids.has(n.parent)) {
      const siblings = children.get(n.parent) ?? [];
      siblings.push(n);
      children.set(n.parent, siblings);
    } else roots.push(n);
  }
  const placed: PlacedNode[] = [];
  const visiting = new Set<string>();
  let leaf = 0, maxDepth = 0;
  const walk = (n: ExecNode, depth: number): number => {
    // Defensive only: malformed graph projection must not hang the UI.
    if (visiting.has(n.id)) return TOP + leaf++ * LEAF;
    visiting.add(n.id);
    maxDepth = Math.max(maxDepth, depth);
    const kids = children.get(n.id) ?? [];
    const childYs = kids.map((c) => walk(c, depth + 1));
    const y = childYs.length ? (childYs[0] + childYs[childYs.length - 1]) / 2 : TOP + leaf++ * LEAF;
    placed.push({ node: n, x: LEFT + depth * COL, y, w: NODE_W, row: Math.round((y - TOP) / LEAF) });
    visiting.delete(n.id);
    return y;
  };
  for (const root of roots) walk(root, 0);
  return {
    placed,
    width: LEFT * 2 + maxDepth * COL + NODE_W,
    height: TOP * 2 + Math.max(leaf, 1) * LEAF,
    pxPerUnit: 0, // no time axis exists in a parent/child view
  };
}

/**
 * Chronological lane packing. x follows the axis; each node takes the first
 * row at or below its parent's next row where it overlaps nothing, so
 * concurrent work lands in separate lanes and sequential work shares one.
 */
export function layoutGraph(graph: ExecGraph, targetWidth = 900): GraphLayout {
  if (graph.axis === "time") return layoutSpanHierarchy(graph);
  const extent = Math.max(1, ...graph.nodes.map((n) => n.end));
  const pxPerUnit = graph.axis === "sequence" ? NODE_MIN_W + 12 : Math.max(targetWidth - PAD * 2, 200) / extent;
  const rows: [number, number][][] = [];
  const rowOf = new Map<string, number>();
  const placed: PlacedNode[] = [];
  for (const node of graph.nodes) {
    const x = PAD + node.start * pxPerUnit;
    const w = Math.max(NODE_MIN_W, (node.end - node.start) * pxPerUnit - (graph.axis === "sequence" ? 12 : 0));
    let row = node.parent !== undefined && rowOf.has(node.parent) ? rowOf.get(node.parent)! + 1 : 0;
    while ((rows[row] ?? []).some(([a, b]) => x < b + 8 && a < x + w + 8)) row++;
    (rows[row] ??= []).push([x, x + w]);
    rowOf.set(node.id, row);
    placed.push({ node, x, y: PAD + row * (NODE_H + ROW_GAP), w, row });
  }
  const width = Math.max(...placed.map((p) => p.x + p.w), 0) + PAD;
  const height = PAD * 2 + Math.max(rows.length, 1) * (NODE_H + ROW_GAP) - ROW_GAP;
  return { placed, width, height, pxPerUnit };
}

export type TraceProblemState = "offline" | "unsupported" | "missing" | "revoked" | "unconfigured" | "integrity" | "desktop" | "error";
export interface TraceProblem { state: TraceProblemState; text: string }

/** Classify a get_trace failure (`Loom returned HTTP n: …` or a transport error). */
export function classifySpanError(message: string): TraceProblem {
  if (/needs the Tauri app/.test(message)) return { state: "desktop", text: "Traces are read through the desktop app; this preview has no Loom connection." };
  if (/HTTP (401|403)/.test(message)) return { state: "revoked", text: "Loom refused access to this trace. Check the connection's credentials, then try again." };
  if (/HTTP 404/.test(message)) return { state: "missing", text: "Loom has no trace with this id. Loom keeps spans for a limited time, so it may have expired, or it was never recorded." };
  if (/HTTP (405|501)/.test(message)) return { state: "unsupported", text: "This Loom server does not serve traces." };
  if (/Loom is unavailable|Connection refused|timed out|unreachable|os error/i.test(message)) return { state: "offline", text: "Loom is offline. Start the server, then open the trace again." };
  return { state: "error", text: `Could not load the trace: ${message}` };
}

/** Classify a trajectory_read or validation failure. Integrity failures are never patched over. */
export function classifyTrajectoryError(message: string): TraceProblem {
  if (/needs the Tauri app/.test(message)) return { state: "desktop", text: "Trajectories are read through the desktop app; this preview has no Loom connection." };
  if (/HTTP (401|403)/.test(message)) return { state: "revoked", text: "Access revoked — trajectory data cleared." };
  if (/LOOM_TRAJECTORY_GATEWAY_URL|LOOM_TRAJECTORY_TOKEN|must be http:\/\/127\.0\.0\.1|Invalid trajectory token/.test(message))
    return { state: "unconfigured", text: `Trajectory gateway not configured. ${message.replace(/^Error:\s*/, "")}` };
  if (/HTTP 404/.test(message)) return { state: "unsupported", text: "This Loom server does not serve durable trajectories (HTTP 404)." };
  if (/unreachable/i.test(message)) return { state: "offline", text: "Trajectory gateway unreachable. Is Loom running?" };
  if (/Missing history|Conflicting event|Invalid|Wrong trajectory stream|JSON/.test(message))
    return { state: "integrity", text: `Recorded history failed validation (${message.replace(/^Error:\s*/, "")}). Nothing from that page is shown.` };
  return { state: "error", text: `Trajectory unavailable: ${message.replace(/^Error:\s*/, "")}` };
}

export type SpanTab = "Summary" | "Attributes" | "Timing" | "Raw";

/** Span inspector text; attribute values are shown verbatim (redaction markers included). */
export function inspectSpan(span: TraceSpan, trace: Trace, tab: SpanTab): string {
  if (tab === "Raw") return JSON.stringify(span, null, 2);
  if (tab === "Attributes") {
    const entries = Object.entries(span.attributes ?? {});
    return entries.length ? entries.map(([k, v]) => `${k}: ${v}`).join("\n") : "No attributes recorded on this span.";
  }
  if (tab === "Timing") {
    const t0 = Math.min(...(trace.spans ?? [span]).map((s) => s.start_time_us));
    if (span.end_time_us === null || span.end_time_us === undefined) return `Started ${((span.start_time_us - t0) / 1000).toFixed(3)} ms after the trace began. No end time recorded.`;
    const dur = typeof span.duration_us === "number" ? `${(span.duration_us / 1000).toFixed(3)} ms (includes child spans)` : "not recorded";
    const end = span.end_time_us === 0 ? "\nEnd time recorded as 0 µs (Unix epoch); no duration is derived from it." : "";
    return `Started ${((span.start_time_us - t0) / 1000).toFixed(3)} ms after the trace began.${end}\nRecorded duration: ${dur}.`;
  }
  const byId = new Map((trace.spans ?? []).map((s) => [s.id, s]));
  const parent = span.parent_id ? byId.get(span.parent_id) : undefined;
  // A span is not its own parent or child: a self-reference is recorded
  // data, but it is not a relationship. Children also exclude spans that
  // are ancestors of this one — the same cycle the Relationships section
  // refuses to draw — so this count agrees with that list.
  const isCycleChild = (child: TraceSpan): boolean => {
    const seen = new Set<string>();
    for (let current: TraceSpan | undefined = span; current && !seen.has(current.id); current = byId.get(current.parent_id)) {
      if (current.id === child.id) return true;
      seen.add(current.id);
    }
    return false;
  };
  const kids = (trace.spans ?? []).filter((s) => s.parent_id === span.id && s.id !== span.id && !isCycleChild(s)).length;
  return [
    span.name || "(unnamed span)",
    `Status: ${span.status || "unknown"}`,
    `Span ${span.id}`,
    !span.parent_id ? "Root span"
      : span.parent_id === span.id ? "Parent: self-reference (not a recorded parent)"
      : parent ? `Parent: ${parent.name}`
      : `Parent: ${span.parent_id} (not in this trace)`,
    `${kids} direct child span${kids === 1 ? "" : "s"}`,
  ].join("\n");
}
