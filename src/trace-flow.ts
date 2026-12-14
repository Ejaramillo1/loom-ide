// Trace flow: one recorded trace as a metro map that grows out of its
// session on the Knowledge graph. Pure model + layout; the view lives in
// knowledge-graph-view.ts. Only recorded spans become nodes. Input, Output
// and Result stops are drawn only where a span records input.value /
// output.value, and always point back to that span.
import type { Trace, TraceSpan } from "./api";
import { loomOperationKind, recordedLinks, recordedSpanKind, semanticLabel } from "./span-semantics";

export type FlowType = "input" | "prompt" | "agent" | "llm" | "tool" | "result" | "memory" | "other";
export const FLOW_TYPE_LABEL: Record<FlowType, string> = {
  input: "Input / Output", prompt: "Prompt", agent: "Agent", llm: "LLM", tool: "Tool", result: "Result", memory: "Memory", other: "Other",
};

/** Semantic type of a span: its recorded OpenInference kind first, then its name. */
export function classifySpan(span: Pick<TraceSpan, "name" | "attributes">): FlowType {
  const kind = recordedSpanKind(span);
  if (kind) return kind;
  const n = (span.name || "").toLowerCase();
  const loomKind = loomOperationKind(n);
  if (loomKind) return loomKind;
  if (/^llm\./.test(n)) return "llm";
  if (n === "build_prompt" || /^prompt\./.test(n)) return "prompt";
  if (/^(agent|server)\.|conversation_loop/.test(n)) return "agent";
  if (/^(?:graph_memory|sqlite\.graph_memory)\./.test(n)) return "memory";
  if (/^(tool|sqlite)\.|^tool_|^task_|task_manager|implicit_task/.test(n)) return "tool";
  return "other";
}

export function spanCategorySource(span: Pick<TraceSpan, "name" | "attributes">): "recorded-kind" | "name" | "unknown" {
  if (recordedSpanKind(span)) return "recorded-kind";
  return classifySpan(span) === "other" ? "unknown" : "name";
}

const failed = (status: string) => /error|fail/i.test(status || "");
const SPINE: ReadonlySet<FlowType> = new Set(["agent", "llm", "prompt"]);
const familyOf = (name: string) => (name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name);
/** Storage, bookkeeping and messaging plumbing; the Overview level folds it per branch. */
const INFRA = /^(sqlite|session_store|task_manager|implicit_task|bus|queue)\./;

/**
 * Progressive disclosure. overview: agent, LLM, tool and memory operations
 * with every run of internal steps folded; operations: repeated low-level
 * families folded; all: every recorded span.
 */
export type FlowLevel = "overview" | "operations" | "all";
export const FLOW_LEVEL_LABEL: Record<FlowLevel, string> = { overview: "Overview", operations: "Operations", all: "All spans" };

export type FlowNodeKind = "span" | "group" | "input" | "output" | "result";
/**
 * How a stop ends when nothing continues from it. failed: the span recorded
 * an error; folded: spans are hidden in this group; consumed / consumer-unknown:
 * whether a recorded ID ties this result to a later span; open: no end time
 * was recorded; leaf: no recorded child spans.
 */
export type FlowEnding = "failed" | "folded" | "consumed" | "consumer-unknown" | "open" | "leaf";
export interface FlowNode {
  id: string;
  kind: FlowNodeKind;
  type: FlowType;
  /** Readable label from recorded attributes (semanticLabel). */
  label: string;
  /** Recorded span name (or group family) behind the label. */
  name: string;
  status: string;
  /** Failed spans at or beneath this stop (members' descendants for groups). */
  failures: number;
  ending?: FlowEnding;
  /** The span this stop is, or the span whose attribute it shows. */
  span?: TraceSpan;
  /** Group members (sibling spans folded into this stop). */
  members?: TraceSpan[];
  /** Spans hidden beneath this stop (members' descendants included). */
  hidden: number;
  expanded?: boolean;
  /** Real parent span name when the drawn anchor is not the parent. */
  parentName?: string;
  col: number;
  row: number;
}
export type FlowEdgeKind = "sequence" | "branch" | "child" | "result" | "link";
/**
 * What an edge asserts. contains: the target's recorded parent is the source;
 * order: layout-only connection (no recorded parent link between the two
 * stops); data: a recorded value (input/output attribute, or a tool call
 * ID shared by both spans).
 */
export type FlowRel = "contains" | "order" | "data" | "membership";
export interface FlowEdge { from: string; to: string; kind: FlowEdgeKind; rel: FlowRel; via?: string }
export interface Flow {
  nodes: FlowNode[];
  edges: FlowEdge[];
  /** First node on the main line (Input when recorded). */
  start: string | null;
  spans: number;
  /** Span IDs recorded more than once in the trace; the first occurrence is drawn, later ones ignored. */
  duplicates: string[];
  errors: number;
  status: "failed" | "no-errors";
  minRow: number; maxRow: number; cols: number;
  level: FlowLevel;
  /** The stop that shows each span (a folded group for hidden spans). */
  owner: Map<string, string>;
  /** In-trace parent used for layout; missing, invalid, and cyclic ancestry is omitted. */
  parents: Map<string, string | undefined>;
  /** Failed span IDs in start order. */
  failed: string[];
}

export type Continuation = "collapsed" | "expanded" | "terminal" | "unknown";
export interface FlowDisclosure {
  flow: Flow;
  continuation: Map<string, { state: Continuation; count: number }>;
}

export type RecordedParent =
  | { state: "none" }
  | { state: "missing" | "invalid"; id: string }
  | { state: "recorded"; span: TraceSpan; hiddenByCycle?: true };

export function recordedParent(span: TraceSpan, trace: Trace, flow: Flow): RecordedParent {
  const id = span.parent_id;
  if (!id) return { state: "none" };
  if (id === span.id) return { state: "invalid", id };
  const parent = trace.spans.find((s) => s.id === id) ?? (trace.root_span?.id === id ? trace.root_span : undefined);
  if (!parent) return { state: "missing", id };
  if (flow.parents.get(span.id) === id) return { state: "recorded", span: parent };
  const spans = new Map(trace.spans.map((s) => [s.id, s]));
  if (trace.root_span && !spans.has(trace.root_span.id)) spans.set(trace.root_span.id, trace.root_span);
  const seen = new Set<string>();
  for (let current: TraceSpan | undefined = parent; current && !seen.has(current.id); current = spans.get(current.parent_id)) {
    if (current.id === span.id) return { state: "invalid", id };
    seen.add(current.id);
  }
  return { state: "recorded", span: parent, hiddenByCycle: true };
}

/** Integrity of the loaded records, independent of disclosure and layout.
 * An unresolved recorded parent is never repaired by visual proximity.
 */
export function flowIntegrity(trace: Trace, flow: Flow): { missingParents: string[]; invalidAncestry: string[] } {
  const spans = [...(trace.spans ?? [])];
  if (trace.root_span && !spans.some((s) => s.id === trace.root_span!.id)) spans.unshift(trace.root_span);
  const ids = new Set(spans.map((s) => s.id));
  const visited = new Set<string>();
  const missingParents: string[] = [];
  const invalidAncestry: string[] = [];
  for (const s of spans) {
    if (visited.has(s.id)) continue; // first occurrence is the graph's authority
    visited.add(s.id);
    if (!s.parent_id) continue;
    if (!ids.has(s.parent_id)) missingParents.push(s.id);
    else if (flow.parents.get(s.id) !== s.parent_id) invalidAncestry.push(s.id);
  }
  return { missingParents, invalidAncestry };
}

export function flowRootSpan(trace: Trace, flow: Flow): TraceSpan | undefined {
  return trace.root_span ?? flow.nodes.find((n) => n.kind === "span" && n.span && !flow.parents.get(n.span.id))?.span;
}

export function revealFlowPath(flow: Flow, spanId: string, branches: Set<string>): string {
  let ancestor = spanId;
  for (let p = flow.parents.get(spanId), guard = 0; p && guard < flow.parents.size; p = flow.parents.get(p), guard++) {
    const owner = flow.owner.get(p);
    if (owner) branches.add(owner);
    ancestor = p;
  }
  for (const n of flow.nodes) if (n.kind === "input" && n.span?.id === ancestor) branches.add(n.id);
  for (const n of flow.nodes) if (n.kind === "group" && n.expanded && n.members?.some((m) => m.id === spanId || branches.has(`span:${m.id}`))) branches.add(n.id);
  return ancestor;
}

/**
 * Project the already-laid-out metro flow through recorded relationships.
 * The layout's order-only edges are deliberately not expansion relationships.
 */
export function discloseFlow(full: Flow, root: string, expanded: ReadonlySet<string>, showDisconnected = false): FlowDisclosure {
  const byId = new Map(full.nodes.map((n) => [n.id, n]));
  const edges: FlowEdge[] = [], seen = new Set<string>();
  const add = (edge: FlowEdge) => {
    if (!byId.has(edge.from) || !byId.has(edge.to) || edge.from === edge.to) return;
    const key = `${edge.from}\0${edge.to}\0${edge.rel}\0${edge.via ?? ""}`;
    if (!seen.has(key)) { seen.add(key); edges.push(edge); }
  };
  const owner = (spanId: string) => full.owner.get(spanId);
  const recordedEdges = new Map(
    full.edges.filter((e) => e.rel === "contains")
      .map((e) => [`${e.from}\0${e.to}`, e]),
  );
  const expandedGroups = new Map<string, string>();
  for (const n of full.nodes) if (n.kind === "group" && n.expanded) {
    for (const member of n.members ?? []) expandedGroups.set(member.id, n.id);
  }
  for (const [child, parent] of full.parents) {
    if (!parent) continue;
    const from = owner(parent), actual = owner(child);
    const to = expandedGroups.get(child) ?? actual;
    if (!from || !to || from === to) continue;
    const original = recordedEdges.get(`${from}\0${to}`);
    add(original ?? { from, to, kind: "child", rel: "contains" });
  }
  for (const [member, group] of expandedGroups) {
    const to = owner(member);
    if (to) add({ from: group, to, kind: "child", rel: "membership" });
  }
  for (const n of full.nodes) {
    if (!n.span || !["input", "output", "result"].includes(n.kind)) continue;
    const span = owner(n.span.id);
    if (!span) continue;
    add(n.kind === "input"
      ? { from: n.id, to: span, kind: "sequence", rel: "data" }
      : { from: span, to: n.id, kind: n.kind === "result" ? "result" : "sequence", rel: "data" });
  }
  for (const e of full.edges) if (e.kind === "link") {
    const source = byId.get(e.from);
    if (source?.kind !== "group" || source.expanded) add(e);
  }
  const outgoing = new Map<string, Set<string>>();
  const connectionCounts = new Map<string, number>();
  for (const e of edges) {
    if (!outgoing.has(e.from)) outgoing.set(e.from, new Set());
    outgoing.get(e.from)!.add(e.to);
    connectionCounts.set(e.from, (connectionCounts.get(e.from) ?? 0) + 1);
  }
  const seeds = new Set<string>();
  if (byId.has(root)) seeds.add(root);
  if (showDisconnected) {
    const incoming = new Set([...outgoing.values()].flatMap((ids) => [...ids]));
    for (const n of full.nodes) if (!incoming.has(n.id)) seeds.add(n.id);
    for (const n of full.nodes) if (n.kind === "span" && n.span && !full.parents.get(n.span.id)) seeds.add(n.id);
  }
  const visible = new Set(seeds), queue = [...seeds];
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    if (!expanded.has(id)) continue;
    for (const next of outgoing.get(id) ?? []) if (!visible.has(next)) { visible.add(next); queue.push(next); }
  }
  const continuation = new Map<string, { state: Continuation; count: number }>();
  for (const id of visible) {
    const node = byId.get(id)!;
    const count = node.kind === "group" && !node.expanded ? node.members?.length ?? 0 : connectionCounts.get(id) ?? 0;
    const unknown = node.ending === "consumer-unknown" || node.ending === "open" || node.ending === "folded";
    continuation.set(id, { state: count ? (expanded.has(id) ? "expanded" : "collapsed") : unknown ? "unknown" : "terminal", count });
  }
  const nodes = full.nodes.filter((n) => visible.has(n.id));
  const shownEdges = edges.filter((e) => visible.has(e.from) && visible.has(e.to) && expanded.has(e.from));
  const rows = nodes.map((n) => n.row);
  return {
    flow: { ...full, nodes, edges: shownEdges, start: root, minRow: Math.min(0, ...rows), maxRow: Math.max(0, ...rows), cols: Math.max(0, ...nodes.map((n) => n.col + 1)) },
    continuation,
  };
}

type Item = { kind: "span"; span: TraceSpan } | { kind: "group"; members: TraceSpan[] };

/**
 * Build the metro map. The main line is the root and every agent, LLM or
 * prompt span reachable through such spans, in start order. Other spans
 * branch off the latest main-line stop (the parent or one of its direct
 * main-line children) that had started when they began; rows alternate
 * below and above the line and never overlap.
 */
export function buildFlow(trace: Trace, expanded: ReadonlySet<string> = new Set(), level: FlowLevel = "operations"): Flow {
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
  const validAncestry = new Map<string, boolean>();
  for (const s of byId.values()) {
    const path: string[] = [], seen = new Set<string>();
    let id: string | undefined = s.id;
    let valid = true;
    while (id && byId.has(id)) {
      const cached = validAncestry.get(id);
      if (cached !== undefined) { valid = cached; break; }
      if (seen.has(id)) { valid = false; break; }
      seen.add(id);
      path.push(id);
      id = byId.get(id)!.parent_id;
    }
    for (const visited of path) validAncestry.set(visited, valid);
  }
  const parents = new Map([...byId.values()].map((s) => [
    s.id, s.parent_id && byId.has(s.parent_id) && validAncestry.get(s.id) ? s.parent_id : undefined,
  ]));
  const parentOf = (s: TraceSpan): string | undefined => parents.get(s.id);
  const order = (a: TraceSpan, b: TraceSpan) => a.start_time_us - b.start_time_us || (recordedIndex.get(a.id)! - recordedIndex.get(b.id)!);
  const children = new Map<string | undefined, TraceSpan[]>();
  for (const s of byId.values()) {
    const p = parentOf(s), siblings = children.get(p);
    if (siblings) siblings.push(s); else children.set(p, [s]);
  }
  for (const list of children.values()) list.sort(order);
  const kids = (id: string) => children.get(id) ?? [];
  const typeOf = new Map([...byId.values()].map((s) => [s.id, classifySpan(s)]));
  const below = (id: string): TraceSpan[] => {
    const result: TraceSpan[] = [], pending = [...kids(id)].reverse();
    while (pending.length) {
      const current = pending.pop()!;
      result.push(current);
      const descendants = kids(current.id);
      for (let i = descendants.length - 1; i >= 0; i--) pending.push(descendants[i]);
    }
    return result;
  };
  const failedSpans = [...byId.values()].filter((s) => failed(s.status)).sort(order);
  const errors = failedSpans.length;
  const groupable = (s: TraceSpan, t: FlowType) => level !== "all" && (t === "other" || /^sqlite\./.test(s.name) || (level === "overview" && INFRA.test(s.name)));
  const famKey = (s: TraceSpan) => `${level === "overview" ? "internal" : familyOf(s.name)}\0${parentOf(s) ?? ""}`;
  const relOf = (parent: string, child: string): FlowRel => {
    return parentOf(byId.get(child)!) === parent ? "contains" : "order";
  };
  const owner = new Map<string, string>();

  const nodes: FlowNode[] = [], edges: FlowEdge[] = [];
  const empty = (): Flow => ({ nodes, edges, start: null, spans: byId.size, duplicates, errors, status: errors ? "failed" : "no-errors", minRow: 0, maxRow: 0, cols: 0, level, owner, parents, failed: failedSpans.map((s) => s.id) });
  const roots = children.get(undefined) ?? [];
  if (!roots.length) return empty();

  // Collect the main-line candidates, then order them independently of containment.
  const spine: TraceSpan[] = [];
  const onSpine = new Set<string>();
  const pendingSpine = [...roots].reverse();
  while (pendingSpine.length) {
    const s = pendingSpine.pop()!;
    spine.push(s); onSpine.add(s.id);
    const descendants = kids(s.id);
    for (let i = descendants.length - 1; i >= 0; i--) if (SPINE.has(typeOf.get(descendants[i].id)!)) pendingSpine.push(descendants[i]);
  }
  const hierarchySpine = [...spine];
  spine.sort(order);

  // Branches hang off the latest main-line stop that had started.
  const branches = new Map<string, TraceSpan[]>();
  for (const s of spine) {
    const anchors = [s, ...kids(s.id).filter((c) => onSpine.has(c.id))];
    for (const c of kids(s.id)) {
      if (onSpine.has(c.id)) continue;
      let at = s;
      for (const a of anchors) if (a.start_time_us <= c.start_time_us) at = a;
      const siblings = branches.get(at.id);
      if (siblings) siblings.push(c); else branches.set(at.id, [c]);
    }
  }

  const items = (list: TraceSpan[]): Item[] => {
    const fam = new Map<string, TraceSpan[]>();
    for (const s of list) if (groupable(s, typeOf.get(s.id)!)) {
      const f = famKey(s), members = fam.get(f);
      if (members) members.push(s); else fam.set(f, [s]);
    }
    const out: Item[] = [], done = new Set<string>();
    for (const s of list) {
      const f = groupable(s, typeOf.get(s.id)!) ? fam.get(famKey(s)) : undefined;
      if (!f || f.length < 2 || expanded.has(`group:${f[0].id}`)) { out.push({ kind: "span", span: s }); continue; }
      if (done.has(f[0].id)) continue;
      done.add(f[0].id); out.push({ kind: "group", members: f });
    }
    return out;
  };
  // Expanded groups keep a visible handle so they can be folded again.
  const handles = (list: TraceSpan[]): Item[] => {
    const fam = new Map<string, TraceSpan[]>();
    for (const s of list) if (groupable(s, typeOf.get(s.id)!)) {
      const f = famKey(s), members = fam.get(f);
      if (members) members.push(s); else fam.set(f, [s]);
    }
    return [...fam.values()].filter((f) => f.length >= 2 && expanded.has(`group:${f[0].id}`)).map((members) => ({ kind: "group", members }));
  };

  // Row occupancy: each row is a list of taken [from, to] column ranges.
  const taken = new Map<number, [number, number][]>();
  const free = (row: number, a: number, b: number) => !(taken.get(row) ?? []).some(([x, y]) => a <= y && x <= b);
  const take = (row: number, a: number, b: number) => taken.set(row, [...(taken.get(row) ?? []), [a, b]]);
  const findRow = (from: number, a: number, b: number, side: 1 | -1 | 0) => {
    for (let d = 1; ; d++) {
      const opts = side ? [from + side * d] : [from + d, from - d];
      for (const r of opts) if (free(r, a, b)) return r;
    }
  };

  const hasResult = (s: TraceSpan) => typeOf.get(s.id) === "tool" && s.attributes?.["output.value"] !== undefined;
  /** Columns a stop needs on its own row: itself plus its same-row continuation. */
  const reach = (it: Item): number => {
    let columns = 0;
    let current: Item | undefined = it;
    while (current) {
      columns++;
      if (current.kind === "group") break;
      if (hasResult(current.span)) { columns++; break; }
      current = items(kids(current.span.id))[0];
    }
    return columns;
  };
  const sideOf = (row: number): 1 | -1 => (row < 0 ? -1 : 1);

  let maxCol = 0;
  const add = (n: Omit<FlowNode, "hidden" | "failures" | "name"> & { hidden?: number; failures?: number; name?: string }) => {
    nodes.push({ hidden: 0, failures: 0, name: n.span?.name ?? n.label, ...n });
    if (n.kind === "span" && n.span) owner.set(n.span.id, n.id);
    maxCol = Math.max(maxCol, n.col);
    return n.id;
  };
  const spanNode = (s: TraceSpan, col: number, row: number, parentName?: string) => add({
    id: `span:${s.id}`, kind: "span", type: typeOf.get(s.id)!, label: semanticLabel(s), name: s.name || "(unnamed span)",
    status: s.status, span: s, failures: failed(s.status) ? 1 : 0, parentName, col, row,
  });

  const placeItem = (it: Item, col: number, row: number, parentName?: string): string => {
    const itemId = (item: Item) => item.kind === "span" ? `span:${item.span.id}` : `group:${item.members[0].id}`;
    const pending: (() => void)[] = [];
    const visit = (item: Item, x: number, y: number, label?: string) => {
      if (item.kind === "group") {
        const first = item.members[0];
        const covered = item.members.flatMap((m) => [m, ...below(m.id)]);
        const failures = covered.filter((m) => failed(m.status)).length;
        const status = failures ? "error" : item.members.every((m) => m.status === "ok") ? "ok" : "unset";
        const gid = `group:${first.id}`, open = expanded.has(gid);
        const fams = new Set(item.members.map((m) => familyOf(m.name)));
        const family = fams.size === 1 ? familyOf(first.name) : "Internal steps";
        if (!open) for (const m of covered) owner.set(m.id, gid);
        add({
          id: gid, kind: "group", type: fams.size === 1 ? typeOf.get(first.id)! : "other", label: `${family} ×${item.members.length}`, name: [...fams].join(", "),
          status, failures, members: item.members, hidden: open ? 0 : covered.length, expanded: open, ending: open ? undefined : "folded", parentName: label, col: x, row: y,
        });
        return;
      }
      const s = item.span;
      const id = spanNode(s, x, y, label);
      const list = items(kids(s.id));
      const childRel = (c: Item) => relOf(s.id, c.kind === "span" ? c.span.id : c.members[0].id);
      const hasOutput = hasResult(s);
      if (hasOutput) {
        const rid = add({ id: `result:${s.id}`, kind: "result", type: "result", label: "Result", name: "output.value", status: s.status, span: s, ending: consumed.has(s.id) ? "consumed" : "consumer-unknown", col: x + 1, row: y });
        edges.push({ from: id, to: rid, kind: "result", rel: "data" });
      }
      const rest = [...(hasOutput ? list : list.slice(1)), ...handles(kids(s.id))];
      const next = (index: number) => {
        if (index >= rest.length) return;
        const child = rest[index], end = x + reach(child);
        const childRow = findRow(y, x + 1, end, sideOf(y));
        take(childRow, x + 1, end);
        pending.push(() => next(index + 1));
        pending.push(() => edges.push({ from: id, to: itemId(child), kind: "child", rel: childRel(child) }));
        pending.push(() => visit(child, x + 1, childRow));
      };
      pending.push(() => next(0));
      if (!hasOutput && list.length) {
        const child = list[0];
        pending.push(() => edges.push({ from: id, to: itemId(child), kind: "child", rel: childRel(child) }));
        pending.push(() => visit(child, x + 1, y));
      }
    };
    pending.push(() => visit(it, col, row, parentName));
    while (pending.length) pending.pop()!();
    return itemId(it);
  };

  const links = recordedLinks({ spans: [...byId.values()] });
  const consumed = new Set(links.filter((l) => typeOf.get(l.from) === "tool").map((l) => l.from));

  // Lay out: optional Input, the main line, optional Output.
  const outer = hierarchySpine.find((s) => s.attributes?.["input.value"] !== undefined);
  const last = [...hierarchySpine].reverse().find((s) => s.attributes?.["output.value"] !== undefined && !hasResult(s));
  let col = 0, prev: string | null = null, prevSpan: string | null = null;
  const link = (id: string, rel: FlowRel) => { if (prev) edges.push({ from: prev, to: id, kind: "sequence", rel }); prev = id; };
  if (outer) { link(add({ id: "input", kind: "input", type: "input", label: "Input", name: "input.value", status: outer.status, span: outer, col, row: 0 }), "data"); col++; }
  const start = outer ? "input" : `span:${spine[0].id}`;
  for (const s of spine) {
    take(0, col, col);
    // A spine stop whose recorded parent was cut (cycle, self-reference,
    // or an ancestry that never terminates) keeps the parent's name, the
    // way branch stops already do — the graph itself must say the link
    // was dropped, not only the inspector's Relationships section.
    const cutParent = s.parent_id && byId.has(s.parent_id) && !parentOf(s) ? byId.get(s.parent_id)!.name : undefined;
    const id = spanNode(s, col, 0, cutParent);
    link(id, prevSpan === null ? (outer?.id === s.id ? "data" : "order") : relOf(prevSpan, s.id));
    prevSpan = s.id;
    if (hasResult(s)) {
      const resultId = add({
        id: `result:${s.id}`, kind: "result", type: "result", label: "Result", name: "output.value",
        status: s.status, span: s, ending: consumed.has(s.id) ? "consumed" : "consumer-unknown", col: col + 1, row: 0,
      });
      edges.push({ from: id, to: resultId, kind: "result", rel: "data" });
      take(0, col + 1, col + 1);
    }
    let side: 1 | -1 = 1;
    for (const it of [...items(branches.get(s.id) ?? []), ...handles(branches.get(s.id) ?? [])]) {
      const a = col + 1, b = col + reach(it);
      let r = findRow(0, a, b, side);
      if (Math.abs(findRow(0, a, b, side === 1 ? -1 : 1)) < Math.abs(r)) r = findRow(0, a, b, side === 1 ? -1 : 1);
      take(r, a, b);
      side = r > 0 ? -1 : 1;
      const realParent = parentOf(it.kind === "span" ? it.span : it.members[0]);
      const target = it.kind === "span" ? it.span.id : it.members[0].id;
      edges.push({ from: id, to: placeItem(it, a, r, realParent && realParent !== s.id ? byId.get(realParent)?.name : undefined), kind: "branch", rel: relOf(s.id, target) });
    }
    col += hasResult(s) ? 2 : 1;
  }
  // Output carries the last recorded output.value; from any later stop the connector is placement only.
  if (last) link(add({ id: "output", kind: "output", type: "input", label: "Recorded output", name: "output.value", status: last.status, span: last, ending: "consumer-unknown", col, row: 0 }), prev === `span:${last.id}` ? "data" : "order");
  if (outer && outer.id !== spine[0].id) edges.push({ from: "input", to: `span:${outer.id}`, kind: "sequence", rel: "data" });
  if (last && last.id !== spine[spine.length - 1].id) edges.push({ from: `span:${last.id}`, to: "output", kind: "sequence", rel: "data" });

  // Layout anchors need not be recorded parents; retain each visible parent relation separately.
  const containment = new Set(edges.filter((e) => e.rel === "contains").map((e) => `${e.from}\0${e.to}`));
  for (const [child, parent] of parents) {
    if (!parent) continue;
    const from = owner.get(parent), to = owner.get(child);
    if (!from || !to || from === to || containment.has(`${from}\0${to}`)) continue;
    edges.push({ from, to, kind: "child", rel: relOf(parent, child) });
    containment.add(`${from}\0${to}`);
  }

  // Recorded ID links (requester → tool, tool result → consumer), drawn between the stops that show them.
  for (const l of links) {
    const from = owner.get(l.from), to = owner.get(l.to);
    if (!from || !to || from === to) continue;
    edges.push({ from: from === `span:${l.from}` && nodes.some((n) => n.id === `result:${l.from}`) ? `result:${l.from}` : from, to, kind: "link", rel: "data", via: l.via });
  }
  // Endings for stops nothing continues from.
  const continues = new Set(edges.filter((e) => e.kind !== "link").map((e) => e.from));
  for (const n of nodes) {
    if (n.kind !== "span" || n.ending || !n.span) continue;
    if (failed(n.span.status)) n.ending = "failed";
    else if (n.span.end_time_us === null || n.span.end_time_us === undefined) n.ending = "open";
    else if (!continues.has(n.id) && !kids(n.span.id).length) n.ending = "leaf";
  }

  const rows = nodes.map((n) => n.row);
  return {
    nodes, edges, start, spans: byId.size, duplicates, errors,
    status: errors ? "failed" : "no-errors",
    minRow: Math.min(0, ...rows), maxRow: Math.max(0, ...rows), cols: maxCol + 1,
    level, owner, parents, failed: failedSpans.map((s) => s.id),
  };
}

/** The folded group hiding a span, if any (expand it to reveal the span). */
export function hiddenBy(flow: Flow, spanId: string): string | null {
  const o = flow.owner.get(spanId);
  return o && o !== `span:${spanId}` ? o : null;
}

/**
 * Roots of the flow other than the main one: spans with no recorded
 * parent in the layout (orphans, cycle members). They exist in the trace
 * but stay hidden until the flow is expanded to show disconnected stops,
 * so the summary names them instead of letting them pass unnoticed.
 */
export function disconnectedRootIds(flow: Flow, rootId: string | undefined): string[] {
  const roots: string[] = [];
  for (const [id, parent] of flow.parents) if (!parent && id !== rootId) roots.push(id);
  return roots;
}

/**
 * Stops and edges related to a selection: its recorded ancestors, its
 * children, its data stops and ID-linked spans. Everything else can be dimmed.
 */
export function flowRelated(flow: Flow, nodeId: string): { nodes: Set<string>; edges: Set<number> } {
  const nodes = new Set([nodeId]);
  const node = flow.nodes.find((n) => n.id === nodeId);
  if (!node) return { nodes, edges: new Set() };
  const base = node.kind === "group" ? node.members?.[0] : node.span;
  if (base && node.kind !== "span" && node.kind !== "group") { const o = flow.owner.get(base.id); if (o) nodes.add(o); }
  for (let p = base ? flow.parents.get(base.id) : undefined, guard = 0; p && guard < 1000; p = flow.parents.get(p), guard++) {
    const o = flow.owner.get(p);
    if (o) nodes.add(o);
  }
  const edges = new Set<number>();
  flow.edges.forEach((e) => {
    const touches = e.from === nodeId || e.to === nodeId;
    if (touches && e.rel !== "order") { nodes.add(e.from); nodes.add(e.to); }
  });
  // Data stops of any highlighted span (its Input / Result / Output).
  for (const n of flow.nodes) if ((n.kind === "result" || n.kind === "input" || n.kind === "output") && n.span && nodes.has(`span:${n.span.id}`) && (n.span.id === base?.id)) nodes.add(n.id);
  flow.edges.forEach((e, i) => { if (e.rel !== "order" && nodes.has(e.from) && nodes.has(e.to)) edges.add(i); });
  return { nodes, edges };
}

export const FLOW_COL = 150, FLOW_ROW = 66;
