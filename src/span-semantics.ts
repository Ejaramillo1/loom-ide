// Span semantics: readable labels, type-aware inspector sections and the
// relationships a trace actually records. Pure functions over recorded span
// attributes. Equivalent OpenInference / OpenTelemetry GenAI / Loom keys are
// merged into one row that keeps its source keys; distinct recorded fields
// remain separate. A tool call ID in replayed
// conversation history alone does not establish a consumer relationship.
import type { Trace, TraceSpan } from "./api";

type Attrs = Record<string, string>;
const attrs = (s: Pick<TraceSpan, "attributes">): Attrs => s.attributes ?? {};

const LLM_ROLE: Record<string, string> = {
  agent: "Agent reasoning", memory_query: "Memory query", memory_extract: "Memory extraction",
  memory_rerank: "Memory rerank", skills_router: "Skills routing",
};
const humanize = (s: string) => {
  const t = s.replace(/[_.-]+/g, " ").trim();
  return t ? t[0].toUpperCase() + t.slice(1) : s;
};
const first = (a: Attrs, ...keys: string[]) => { for (const k of keys) if (a[k]?.trim()) return a[k].trim(); return ""; };
export const toolNameOf = (s: Pick<TraceSpan, "attributes">) => first(attrs(s), "tool.name", "gen_ai.tool.name", "loom.tool_name");
export const toolCallIdOf = (s: Pick<TraceSpan, "attributes">) => first(attrs(s), "gen_ai.tool.call.id", "tool.id");
export const agentOf = (s: Pick<TraceSpan, "attributes">) => first(attrs(s), "agent.name", "gen_ai.agent.name");

/** A queue persistence operation is related only to its recorded enqueue parent with the same message ID. */
export function queuePersistenceRelations(span: TraceSpan, trace: Trace): TraceSpan[] {
  const id = attrs(span)["loom.message_id"];
  if (!id || !id.trim()) return [];
  const spans = [...trace.spans];
  if (trace.root_span && !spans.some((s) => s.id === trace.root_span!.id)) spans.unshift(trace.root_span);
  if (span.name === "queue.enqueue") {
    return spans.filter((s) => s.id !== span.id && s.name === "queue.persist" && s.parent_id === span.id && attrs(s)["loom.message_id"] === id);
  }
  if (span.name === "queue.persist" && span.parent_id !== span.id) {
    const parent = spans.find((s) => s.id === span.parent_id);
    if (parent?.name === "queue.enqueue" && attrs(parent)["loom.message_id"] === id) return [parent];
  }
  return [];
}

/** Specific categories recorded by supported span-kind attributes. */
export function recordedSpanKind(span: Pick<TraceSpan, "attributes">): "llm" | "tool" | "memory" | "agent" | "prompt" | null {
  const a = attrs(span);
  switch ((a["openinference.span.kind"] || a["phoenix.span_kind"] || "").toUpperCase()) {
    case "LLM": return "llm";
    case "TOOL": return "tool";
    case "RETRIEVER": return "memory";
    case "AGENT": return "agent";
    case "PROMPT": return "prompt";
    default: return null;
  }
}

/** Categories for exact Loom operation names when no more specific kind is recorded. */
export function loomOperationKind(name: string): "tool" | "memory" | null {
  const n = name.toLowerCase();
  if (n === "agent.tool_execution") return "tool";
  if (/^shared_memory\.(get|put|set|write)$/.test(n)) return "memory";
  return null;
}

/**
 * Human-readable label from recorded attributes, e.g. an llm.completion with
 * loom.llm.role=memory_extract reads "Memory extraction". Falls back to the
 * span name; the caller keeps the original name for inspection.
 */
export function semanticLabel(span: Pick<TraceSpan, "name" | "attributes">): string {
  const a = attrs(span), name = span.name || "";
  if (/^llm\./.test(name)) {
    const role = a["loom.llm.role"];
    if (role) return LLM_ROLE[role] ?? humanize(role);
    return name;
  }
  const tool = toolNameOf(span);
  if (name === "agent.tool_execution" && tool) return tool;
  if (/^shared_memory\.get$/.test(name)) return a["loom.key"] ? `Read shared memory · ${a["loom.key"]}` : "Read shared memory";
  if (/^shared_memory\.(put|set|write)$/.test(name)) return a["loom.key"] ? `Write shared memory · ${a["loom.key"]}` : "Write shared memory";
  if (name === "session_store.save_message") return a["loom.role"] ? `Save ${a["loom.role"]} message` : "Save message";
  if (name === "session_store.save_tool_execution") return tool ? `Save ${tool} record` : "Save tool record";
  if (name === "bus.publish" && a["loom.topic"]) return `Publish ${a["loom.topic"]}`;
  if (name === "queue.enqueue" && a["loom.to_agent"]) return `Send to ${a["loom.to_agent"]}`;
  if (name === "graph_memory.recall") return "Memory recall";
  if (name === "graph_memory.extract") return "Extract to graph memory";
  if (name === "agent.conversation_loop") return "Conversation loop";
  if (name === "server.StreamWeave") return "Weave stream request";
  if (name === "server.Weave") return "Weave request";
  if (/^agent\.chat/.test(name) && agentOf(span)) return `Agent · ${agentOf(span)}`;
  return name || "(unnamed span)";
}

// ---- Inspector sections -------------------------------------------------

export type SemFormat = "text" | "prose" | "json" | "messages" | "list";
export interface SemMessage { role: string; content: string | null }
export interface SemItem {
  label: string;
  value: string;
  /** Source attribute keys merged into this row (empty for span fields). */
  keys: string[];
  format: SemFormat;
  /** Present when merged keys record different values. */
  conflicts?: { key: string; value: string }[];
  note?: string;
  messages?: SemMessage[];
}
export interface SemSection { title: string; items: SemItem[] }
export type SemKind = "llm" | "tool" | "memory" | "agent" | "prompt" | "store" | "generic";
export interface SpanSemantics { kind: SemKind; purpose: string; sections: SemSection[] }

type Field = { section: string; label: string; keys: string[]; format?: SemFormat };
const S = {
  purpose: "Purpose", model: "Model and provider", input: "Input", output: "Output", tokens: "Token usage",
  cost: "Cost", timing: "Timing", status: "Status and errors", tool: "Tool call", memory: "Memory",
  convo: "Conversation", session: "Session", meta: "Technical metadata",
} as const;
const ORDER: string[] = [S.purpose, S.tool, S.model, S.input, S.output, S.tokens, S.cost, S.timing, S.status, S.memory, S.convo, S.session, S.meta];
const FIELDS: Field[] = [
  { section: S.purpose, label: "LLM role", keys: ["loom.llm.role"] },
  { section: S.purpose, label: "Operation", keys: ["gen_ai.operation.name"] },
  { section: S.purpose, label: "Agent", keys: ["agent.name", "gen_ai.agent.name"] },
  { section: S.purpose, label: "Agent ID", keys: ["gen_ai.agent.id"] },
  { section: S.tool, label: "Tool", keys: ["tool.name", "gen_ai.tool.name", "loom.tool_name"] },
  { section: S.tool, label: "Tool call ID", keys: ["gen_ai.tool.call.id", "tool.id"] },
  { section: S.model, label: "Model", keys: ["llm.model_name", "gen_ai.request.model"] },
  { section: S.model, label: "Response model", keys: ["gen_ai.response.model"] },
  { section: S.model, label: "Provider", keys: ["llm.provider"] },
  { section: S.model, label: "GenAI provider", keys: ["gen_ai.provider.name"] },
  { section: S.model, label: "System", keys: ["gen_ai.system", "llm.system"] },
  { section: S.model, label: "Invocation parameters", keys: ["llm.invocation_parameters"], format: "json" },
  { section: S.input, label: "Messages", keys: ["llm.input_messages"], format: "messages" },
  { section: S.input, label: "Input", keys: ["input.value"], format: "prose" },
  { section: S.input, label: "GenAI prompt", keys: ["gen_ai.prompt"], format: "prose" },
  { section: S.input, label: "Input type", keys: ["input.mime_type"] },
  { section: S.input, label: "Messages sent", keys: ["loom.llm.messages.count"] },
  { section: S.input, label: "Tools offered", keys: ["loom.llm.tools.names"], format: "list" },
  { section: S.input, label: "Tools offered (count)", keys: ["loom.llm.tools.count"] },
  { section: S.input, label: "Tool definitions", keys: ["llm.tools"], format: "json" },
  { section: S.output, label: "Messages", keys: ["llm.output_messages"], format: "messages" },
  { section: S.output, label: "Output", keys: ["output.value"], format: "prose" },
  { section: S.output, label: "GenAI completion", keys: ["gen_ai.completion"], format: "prose" },
  { section: S.output, label: "Output type", keys: ["output.mime_type"] },
  { section: S.output, label: "Tool calls requested", keys: ["loom.llm.tool_calls.names"], format: "list" },
  { section: S.output, label: "Tool calls (count)", keys: ["loom.llm.tool_calls.count"] },
  { section: S.output, label: "Finish reason", keys: ["llm.finish_reason", "gen_ai.response.finish_reasons"] },
  { section: S.output, label: "Content length", keys: ["loom.llm.content.length"] },
  { section: S.tokens, label: "Output tokens", keys: ["gen_ai.usage.output_tokens", "llm.token_count.completion"] },
  { section: S.tokens, label: "Tokens (recorded)", keys: ["loom.tokens"] },
  { section: S.cost, label: "Cost (USD)", keys: ["llm.cost.total", "gen_ai.usage.cost"] },
  { section: S.cost, label: "Unpriced", keys: ["llm.cost_unpriced"] },
  { section: S.cost, label: "Estimated", keys: ["llm.cost_estimated"] },
  { section: S.cost, label: "Recorded cost (USD)", keys: ["loom.cost_usd"] },
  { section: S.timing, label: "LLM duration (ms)", keys: ["loom.llm.duration_ms"] },
  { section: S.timing, label: "Time to first token (ms)", keys: ["loom.llm.ttft_ms"] },
  { section: S.timing, label: "Execution time (ms)", keys: ["loom.execution_time_ms"] },
  { section: S.status, label: "Succeeded", keys: ["loom.success"] },
  { section: S.status, label: "Error code", keys: ["loom.error.code"] },
  { section: S.status, label: "Error type", keys: ["error.type", "exception.type"] },
  { section: S.status, label: "Error message", keys: ["status.message", "exception.message"], format: "prose" },
  { section: S.status, label: "Stack trace", keys: ["exception.stacktrace"], format: "prose" },
  { section: S.memory, label: "Key", keys: ["loom.key"] },
  { section: S.memory, label: "Namespace", keys: ["loom.namespace"] },
  { section: S.memory, label: "Scoped key", keys: ["loom.scoped_key"] },
  { section: S.memory, label: "Found", keys: ["loom.found"] },
  { section: S.memory, label: "Retrieved documents", keys: ["retrieval.documents"], format: "json" },
  { section: S.session, label: "Session", keys: ["session.id", "loom.session_id"] },
  { section: S.session, label: "Message role", keys: ["loom.role"] },
  { section: S.session, label: "Topic", keys: ["loom.topic"] },
  { section: S.session, label: "To agent", keys: ["loom.to_agent"] },
];
const PREFIXES: [RegExp, string][] = [
  [/^loom\.recall\./, S.memory], [/^loom\.extract\./, S.memory], [/^loom\.llm\.streaming/, S.timing],
  [/^loom\.conversation\./, S.convo], [/^loom\.usage\./, S.convo], [/^exception\./, S.status],
];

const num = (v: string) => (/^-?\d+(\.\d+)?(e-?\d+)?$/i.test(v.trim()) ? Number(v) : NaN);
/** Normalized form for equality: numbers by value, single-item JSON arrays as their item. */
function norm(v: string): string {
  const t = v.trim(), n = num(t);
  if (!Number.isNaN(n)) return `#${n}`;
  if (t.startsWith("[")) { try { const j = JSON.parse(t); if (Array.isArray(j) && j.length === 1 && typeof j[0] === "string") return j[0]; } catch { /* not JSON */ } }
  return t;
}
const parseJson = (v: string): unknown => { const t = v.trim(); if (!/^[[{]/.test(t)) return undefined; try { return JSON.parse(t); } catch { return undefined; } };

function asMessages(v: string): SemMessage[] | null {
  const j = parseJson(v);
  if (!Array.isArray(j)) return null;
  const out: SemMessage[] = [];
  for (const m of j) {
    const msg = m && typeof m === "object" ? ((m as { message?: unknown }).message ?? m) as Record<string, unknown> : null;
    if (!msg || typeof msg !== "object") return null;
    const role = typeof msg["message.role"] === "string" ? msg["message.role"] : msg.role;
    const content = msg["message.content"] ?? msg.content;
    if (typeof role !== "string") return null;
    out.push({ role, content: typeof content === "string" ? content : content == null ? null : JSON.stringify(content, null, 2) });
  }
  return out;
}

/** OpenInference flattened messages: llm.input_messages.0.message.role / .content. */
function flatMessages(a: Attrs, dir: "input" | "output", used: Set<string>): SemItem | null {
  const re = new RegExp(`^llm\\.${dir}_messages\\.(\\d+)\\.message\\.(role|content)$`);
  const by = new Map<number, Partial<SemMessage>>(), keys: string[] = [];
  for (const [k, v] of Object.entries(a)) {
    const m = re.exec(k);
    if (!m) continue;
    keys.push(k);
    const e = by.get(+m[1]) ?? {};
    e[m[2] as "role" | "content"] = v;
    by.set(+m[1], e);
  }
  if (!keys.length) return null;
  keys.forEach((k) => used.add(k));
  const messages = [...by.entries()].sort((x, y) => x[0] - y[0]).map(([, e]) => ({ role: e.role ?? "(role not recorded)", content: e.content ?? null }));
  return { label: "Messages", value: "", keys: keys.sort(), format: "messages", messages };
}

function merge(a: Attrs, f: Field, used: Set<string>): SemItem | null {
  const present = f.keys.filter((k) => a[k] !== undefined);
  if (!present.length) return null;
  present.forEach((k) => used.add(k));
  const groups = new Map<string, string[]>();
  for (const k of present) { const n = norm(a[k]); groups.set(n, [...(groups.get(n) ?? []), k]); }
  let format = f.format ?? "text";
  const value = a[present[0]];
  if (format === "prose" && parseJson(value) !== undefined) format = "json";
  if (format === "list" && !Array.isArray(parseJson(value))) format = "text";
  const item: SemItem = { label: f.label, value, keys: present, format };
  if (format === "messages") {
    const msgs = asMessages(value);
    if (msgs) item.messages = msgs; else item.format = parseJson(value) !== undefined ? "json" : "prose";
  }
  if (groups.size > 1) item.conflicts = present.map((key) => ({ key, value: a[key] }));
  return item;
}

function tokenItems(a: Attrs, used: Set<string>): SemItem[] {
  const out: SemItem[] = [];
  const cacheRead = merge(a, { section: S.tokens, label: "Cache read", keys: ["gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_read_input_tokens", "llm.token_count.prompt_details.cache_read"] }, used);
  const cacheWrite = merge(a, { section: S.tokens, label: "Cache write", keys: ["gen_ai.usage.cache_write.input_tokens", "gen_ai.usage.cache_creation.input_tokens", "gen_ai.usage.cache_creation_input_tokens", "llm.token_count.prompt_details.cache_write"] }, used);
  const recorded = (label: string, key: string) => {
    const m = merge(a, { section: S.tokens, label, keys: [key] }, used);
    if (m) out.push(m);
  };
  recorded("Input tokens (GenAI)", "gen_ai.usage.input_tokens");
  recorded("Prompt tokens (OpenInference)", "llm.token_count.prompt");
  const outTok = merge(a, FIELDS.find((f) => f.label === "Output tokens")!, used);
  if (outTok) out.push(outTok);
  recorded("Total tokens (GenAI)", "gen_ai.usage.total_tokens");
  recorded("Total tokens (OpenInference)", "llm.token_count.total");
  recorded("Input tokens (Loom)", "llm.tokens.input");
  recorded("Loom input includes cache", "llm.tokens.input_includes_cache");
  if (cacheRead) out.push(cacheRead);
  if (cacheWrite) out.push(cacheWrite);
  return out;
}

function kindOf(span: Pick<TraceSpan, "name" | "attributes">): SemKind {
  const recorded = recordedSpanKind(span);
  if (recorded) return recorded;
  const n = (span.name || "").toLowerCase(), loomKind = loomOperationKind(n);
  if (loomKind) return loomKind;
  if (/^llm\./.test(n)) return "llm";
  if (/^(?:graph_memory|sqlite\.graph_memory)\./.test(n)) return "memory";
  if (/^(agent|server)\./.test(n)) return "agent";
  if (/^(session_store|sqlite|task_manager|implicit_task|bus|queue)\./.test(n)) return "store";
  return "generic";
}

function purposeOf(span: TraceSpan, kind: SemKind): string {
  const a = attrs(span), label = semanticLabel(span);
  if (kind === "llm") return a["loom.llm.role"] ? `LLM call · ${label}` : "LLM call (no purpose recorded)";
  if (kind === "tool") return toolNameOf(span) ? `Tool call · ${toolNameOf(span)}` : `Tool step · ${label}`;
  if (kind === "memory") return `Memory operation · ${label}`;
  if (kind === "agent") return label === span.name ? `Agent step · ${span.name}` : label;
  if (kind === "store") return `Internal step · ${label}`;
  return label;
}

const ms = (us: number) => `${(us / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 })} ms`;

/** Type-aware sections for one span; every recorded attribute appears once (Technical metadata catches the rest). */
export function inspectSemantics(span: TraceSpan): SpanSemantics {
  const a = attrs(span), used = new Set<string>(), kind = kindOf(span);
  const bySection = new Map<string, SemItem[]>();
  const put = (section: string, item: SemItem | null) => { if (item) bySection.set(section, [...(bySection.get(section) ?? []), item]); };
  const flatIn = flatMessages(a, "input", used), flatOut = flatMessages(a, "output", used);
  for (const f of FIELDS) {
    if (f.section === S.tokens) continue;
    const array = merge(a, f, used);
    const flat = f.format === "messages" ? (f.section === S.input ? flatIn : flatOut) : null;
    if (flat && array) {
      flat.label = "Messages (flattened)";
      array.label = "Messages (array)";
      const direction = f.section === S.input ? "input" : "output";
      if (array.messages && flat.messages &&
          flat.messages.every((_, i) => flat.keys.some((key) => key.startsWith(`llm.${direction}_messages.${i}.message.`))) &&
          flat.messages.some((m, i) => i < array.messages!.length && (
            (flat.keys.includes(`llm.${direction}_messages.${i}.message.role`) && m.role !== array.messages![i].role) ||
            (flat.keys.includes(`llm.${direction}_messages.${i}.message.content`) && m.content !== null &&
              array.messages![i].content !== null && m.content !== array.messages![i].content)))) {
        array.note = flat.note = "Recorded message roles or content differ between representations.";
      }
    }
    put(f.section, array);
  }
  if (flatIn) put(S.input, flatIn);
  if (flatOut) put(S.output, flatOut);
  for (const t of tokenItems(a, used)) put(S.tokens, t);
  const loomTokens = merge(a, FIELDS.find((f) => f.keys[0] === "loom.tokens")!, used);
  if (loomTokens) put(S.tokens, loomTokens);
  const spanFields: SemItem[] = [];
  if (span.duration_us === null || span.duration_us === undefined) spanFields.push({ label: "Span duration", value: "not recorded", keys: [], format: "text" });
  else spanFields.push({ label: "Span duration", value: ms(span.duration_us), keys: [], format: "text" });
  if (span.end_time_us === null || span.end_time_us === undefined) spanFields.push({ label: "End", value: "not recorded", keys: [], format: "text" });
  // An explicit 0 is a recorded value (the Unix epoch), not a missing one; never derive a duration from it.
  else if (span.end_time_us === 0) spanFields.push({ label: "End", value: `recorded as 0 µs (Unix epoch)${span.start_time_us > 0 ? ", earlier than the span start, so no duration is derived from it" : ""}`, keys: [], format: "text" });
  bySection.set(S.timing, [...spanFields, ...(bySection.get(S.timing) ?? [])]);
  bySection.set(S.status, [{ label: "Span status", value: span.status || "unset", keys: [], format: "text" }, ...(bySection.get(S.status) ?? [])]);
  const rest = Object.keys(a).filter((k) => !used.has(k)).sort();
  for (const k of rest) {
    const section = PREFIXES.find(([re]) => re.test(k))?.[1] ?? S.meta;
    const v = a[k], json = parseJson(v) !== undefined;
    const label = section === S.meta ? k : humanize(k.replace(/^loom\.(recall|extract|conversation|usage|llm)\.|^exception\./, ""));
    put(section, { label, value: v, keys: [k], format: json ? "json" : v.length > 120 || v.includes("\n") ? "prose" : "text" });
  }
  const sections = ORDER.filter((t) => bySection.get(t)?.length).map((title) => ({ title, items: bySection.get(title)! }));
  return { kind, purpose: purposeOf(span, kind), sections };
}

export interface SpanEventView {
  name: string;
  /** Microseconds after the span started; null when the event has no recorded timestamp. */
  offsetUs: number | null;
  /** Attributes in recorded order; values keep their JSON shape (nested objects, arrays, "" and null). */
  attributes: [string, unknown][];
}

/** A span's recorded events in order. Unknown event names are kept verbatim; nothing is invented. */
export function spanEvents(span: TraceSpan): SpanEventView[] {
  return (span.events ?? []).map((e) => ({
    name: e.name || "(unnamed event)",
    offsetUs: typeof e.timestamp_us === "number" ? e.timestamp_us - span.start_time_us : null,
    attributes: Object.entries(e.attributes ?? {}),
  }));
}

// ---- Recorded relationships ---------------------------------------------

export interface Relation {
  /** "recorded": an attribute ties the two spans by ID; "unknown": nothing does. */
  state: "recorded" | "unknown";
  spans: TraceSpan[];
  /** Unverified evidence (name or text matches); never drawn as an edge. */
  hints: { span: TraceSpan; reason: string }[];
  /** What correlation is missing when the state is unknown. */
  missing?: string;
}
export interface ToolRelations { callId: string; requester: Relation; consumer: Relation }

const isLlm = (s: TraceSpan) => kindOf(s) === "llm" || (kindOf(s) === "generic" && ["chat", "text_completion", "generate_content"].includes(attrs(s)["gen_ai.operation.name"]));
const isTool = (s: TraceSpan) => !isLlm(s) && (kindOf(s) === "tool" || (kindOf(s) === "generic" && (/^tool[._]/.test(s.name) || attrs(s)["gen_ai.operation.name"] === "execute_tool")));
const outputText = (s: TraceSpan) => (attrs(s)["output.value"] ?? "").trim();
const inputTexts = (s: TraceSpan) => [attrs(s)["input.value"], attrs(s)["gen_ai.prompt"]].filter((v): v is string => !!v);

function sessionId(s: TraceSpan): string | null {
  const a = attrs(s);
  const values = [a["session.id"], a["loom.session_id"]].filter((v): v is string => !!v);
  return values.length && values.every((v) => v === values[0] && v === v.trim()) ? values[0] : null;
}

function requestedIds(s: TraceSpan): string[] | null | undefined {
  const raw = attrs(s)["loom.llm.tool_calls.ids"];
  if (raw === undefined) return undefined;
  const ids = parseJson(raw);
  return Array.isArray(ids) && ids.every((v) => typeof v === "string" && v.length > 0 && v === v.trim()) ? ids : null;
}

function compatibleScope(a: TraceSpan, b: TraceSpan): boolean {
  for (const keys of [["gen_ai.agent.id", "agent.id"], ["agent.name", "gen_ai.agent.name"], ["gen_ai.conversation.id"]]) {
    const values = (s: TraceSpan) => keys.map((k) => attrs(s)[k]).filter((v): v is string => !!v);
    const left = values(a), right = values(b);
    if ([left, right].some((v) => v.some((x) => x !== x.trim()) || new Set(v).size > 1)) return false;
    if (left.length && right.length && left[0] !== right[0]) return false;
  }
  return true;
}

function validRequester(request: TraceSpan, span: TraceSpan, id: string, scope: string, idCount?: number): boolean {
  return isLlm(request) && sessionId(request) === scope && (idCount ?? requestedIds(request)?.filter((v) => v === id).length) === 1 &&
    Number.isFinite(request.start_time_us) && Number.isFinite(span.start_time_us) &&
    request.start_time_us < span.start_time_us && request.end_time_us != null &&
    Number.isFinite(request.end_time_us) && request.end_time_us >= request.start_time_us &&
    request.end_time_us <= span.start_time_us && compatibleScope(request, span);
}

function recordedRequester(span: TraceSpan, spans: TraceSpan[]): TraceSpan[] {
  const id = attrs(span)["gen_ai.tool.call.id"], scope = sessionId(span);
  if (!id || id !== id.trim() || !scope) return [];
  const tools = spans.filter((s) => (isTool(s) || (!isLlm(s) && kindOf(s) === "generic")) &&
    attrs(s)["gen_ai.tool.call.id"] === id && (!sessionId(s) || sessionId(s) === scope));
  if (tools.length !== 1 || tools[0].id !== span.id) return [];
  const possible = spans.filter((s) => {
    if (isTool(s) || (!isLlm(s) && kindOf(s) !== "generic")) return false;
    if (sessionId(s) && sessionId(s) !== scope) return false;
    const ids = requestedIds(s);
    return ids === null || !!ids?.includes(id);
  });
  if (possible.length !== 1) return [];
  const request = possible[0];
  return validRequester(request, span, id, scope) ? [request] : [];
}

type ScopedSpans = Map<string | null, TraceSpan[]>;
type RequesterIndex = { tools: Map<string, ScopedSpans>; requests: Map<string, ScopedSpans>; malformed: ScopedSpans; counts: Map<TraceSpan, Map<string, number>> };

function requesterIndex(spans: TraceSpan[]): RequesterIndex {
  const index: RequesterIndex = { tools: new Map(), requests: new Map(), malformed: new Map(), counts: new Map() };
  const add = (scopes: ScopedSpans, scope: string | null, s: TraceSpan) => {
    const list = scopes.get(scope);
    if (list) list.push(s); else scopes.set(scope, [s]);
  };
  const addId = (byId: Map<string, ScopedSpans>, id: string, scope: string | null, s: TraceSpan) => {
    let scopes = byId.get(id);
    if (!scopes) { scopes = new Map(); byId.set(id, scopes); }
    add(scopes, scope, s);
  };
  for (const s of spans) {
    const tool = isTool(s), llm = isLlm(s), generic = kindOf(s) === "generic";
    const scope = sessionId(s);
    if (tool || (!llm && generic)) {
      const id = attrs(s)["gen_ai.tool.call.id"];
      if (id) addId(index.tools, id, scope, s);
    }
    if (!tool && (llm || generic)) {
      const ids = requestedIds(s);
      if (ids === null) add(index.malformed, scope, s);
      else if (ids) {
        const counts = new Map<string, number>();
        for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
        index.counts.set(s, counts);
        for (const id of counts.keys()) addId(index.requests, id, scope, s);
      }
    }
  }
  return index;
}

function singleScopedCandidate(scope: string, ...sets: (ScopedSpans | undefined)[]): TraceSpan | null {
  let candidate: TraceSpan | null = null;
  for (const set of sets) {
    for (const key of [scope, null]) {
      const list = set?.get(key);
      if (!list?.length) continue;
      if (candidate || list.length !== 1) return null;
      candidate = list[0];
    }
  }
  return candidate;
}

/**
 * The requester needs an exact, uniquely scoped recorded output ID. Input
 * history can replay old tool messages, so it cannot establish a consumer.
 */
export function toolRelations(span: TraceSpan, trace: Pick<Trace, "spans">): ToolRelations | null {
  const callId = toolCallIdOf(span);
  if (!isTool(span) || (!callId && !toolNameOf(span))) return null;
  const spans = trace.spans ?? [];
  const before = spans.filter((s) => s.start_time_us <= span.start_time_us && s.id !== span.id);
  const after = spans.filter((s) => s.start_time_us >= span.start_time_us && s.id !== span.id);
  const name = toolNameOf(span), out = outputText(span);
  const requesters = recordedRequester(span, spans);
  const nameHints = requesters.length || !name ? [] : before.filter(isLlm).filter((s) => {
    const names = parseJson(attrs(s)["loom.llm.tool_calls.names"] ?? "");
    return Array.isArray(names) && names.includes(name);
  }).slice(-1).map((s) => ({ span: s, reason: `Requests a tool named “${name}” (name match only; requester unverified)` }));
  const textHints = out.length < 8 ? [] : after.filter(isLlm).filter((s) => inputTexts(s).some((t) => t.includes(out)))
    .slice(0, 1).map((s) => ({ span: s, reason: "Its recorded input contains this result text (text match, not an ID)" }));
  return {
    callId,
    requester: requesters.length
      ? { state: "recorded", spans: requesters, hints: [] }
      : { state: "unknown", spans: [], hints: nameHints, missing: "No unambiguous scoped requester relationship was recorded." },
    consumer: { state: "unknown", spans: [], hints: textHints, missing: "Input history may replay earlier tool results; the consumer is not established." },
  };
}

/** Recorded requester links; replayed input history does not prove a consumer. */
export function recordedLinks(trace: Pick<Trace, "spans">): { from: string; to: string; via: string }[] {
  const out: { from: string; to: string; via: string }[] = [];
  const spans = trace.spans ?? [];
  let index: RequesterIndex | undefined;
  for (const s of spans) {
    const callId = toolCallIdOf(s);
    if (!callId || !isTool(s)) continue;
    const id = attrs(s)["gen_ai.tool.call.id"], scope = sessionId(s);
    if (!id || id !== id.trim() || !scope) continue;
    index ??= requesterIndex(spans);
    const tool = singleScopedCandidate(scope, index.tools.get(id));
    if (!tool || tool.id !== s.id) continue;
    const request = singleScopedCandidate(scope, index.requests.get(id), index.malformed);
    if (request && validRequester(request, s, id, scope, index.counts.get(request)?.get(id) ?? 0)) out.push({ from: request.id, to: s.id, via: callId });
  }
  return out;
}
