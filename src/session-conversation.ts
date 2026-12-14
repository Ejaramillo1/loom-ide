// Session conversation and tool-call facts for Knowledge → Graph cards.
// Built only from what Loom recorded: session history messages and span attributes.
import type { HistoryMessage, HistoryToolCall, Session, TraceSpan } from "./api";

/** Display Loom's project attribution without joining it to other project sources. */
export function sessionLabel(s: Session): string {
  const name = s.name?.trim();
  const agent = s.agent_name?.trim();
  const label = name ? (agent && agent !== name ? `${name} — ${agent}` : name) : `Session ${s.id.slice(0, 8)}`;
  return s.project_id ? `${label} (Loom project ID: ${s.project_id})` : label;
}

export interface ConversationTurn {
  /** Unix seconds of the query (or the reply when the turn has no query); 0 when unrecorded. */
  at: number;
  query: string;
  reply: string;
  toolCalls: HistoryToolCall[];
  /** Contents of role "tool" messages recorded in this turn; "" is a recorded empty result, null means none was recorded. */
  toolResults: (string | null)[];
  /** Summed from messages that report a numeric value; null when none did (unknown, not 0). */
  tokens: number | null;
  costUsd: number | null;
  /** Some message carried a cost object without a numeric total, so costUsd is unknown or partial. */
  costIncomplete: boolean;
}

/** Sum of the sessions whose cost Loom recorded (an explicit 0 included); a
    session without a numeric total is counted as uncosted, never as $0. */
export function sessionCostTotal(sessions: { total_cost_usd?: number | null }[]): { total: number; uncosted: number } {
  let total = 0;
  let uncosted = 0;
  for (const s of sessions) {
    if (typeof s.total_cost_usd === "number" && Number.isFinite(s.total_cost_usd)) total += s.total_cost_usd;
    else uncosted++;
  }
  return { total, uncosted };
}

/** Group history into turns: each user message starts one; assistant and tool messages join it. */
export function conversationTurns(messages: HistoryMessage[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let cur: ConversationTurn | null = null;
  const start = (at: number, query: string) => {
    cur = { at, query, reply: "", toolCalls: [], toolResults: [], tokens: null, costUsd: null, costIncomplete: false };
    turns.push(cur);
    return cur;
  };
  for (const m of messages) {
    const role = (m.role || "").toLowerCase();
    const at = Number(m.timestamp) || 0;
    if (role === "system") continue;
    if (role === "user") { start(at, m.content ?? ""); continue; }
    const t: ConversationTurn = cur ?? start(at, "");
    if (!t.at) t.at = at;
    if (role === "tool") t.toolResults.push(m.content ?? null);
    else if (m.content?.trim()) t.reply = m.content;
    if (m.tool_calls?.length) t.toolCalls.push(...m.tool_calls);
    if (m.cost) {
      const usd = finite(m.cost.total_cost_usd);
      if (usd === null) t.costIncomplete = true;
      else t.costUsd = (t.costUsd ?? 0) + usd;
      const tok = finite(m.cost.llm_cost?.total_tokens);
      if (tok !== null) t.tokens = (t.tokens ?? 0) + tok;
    }
  }
  return turns;
}

/** How a tool message's result displays: its text, or a hint separating a recorded empty result from none. */
export function toolResultView(result: string | null | undefined): { text: string | null; hint: string | null } {
  if (result === null || result === undefined) return { text: null, hint: "No result recorded." };
  if (result === "") return { text: null, hint: "Recorded an empty result." };
  return { text: result, hint: null };
}

/** A turn's cost badge: the summed total (marked partial when some cost object lacked one), "Cost not reported" when cost objects exist but none had a numeric total, or null when no cost was recorded. */
export function turnCostLabel(t: Pick<ConversationTurn, "costUsd" | "costIncomplete">): string | null {
  if (t.costUsd !== null) return `$${t.costUsd.toFixed(4)}${t.costIncomplete ? " (partial)" : ""}`;
  return t.costIncomplete ? "Cost not reported" : null;
}

/** Whether any message carried the proto's optional tool-call or cost fields. A cost object without totals still counts as present (incomplete, not absent). */
export function historyExtras(messages: HistoryMessage[]) {
  return {
    toolCalls: messages.some((m) => (m.tool_calls?.length ?? 0) > 0),
    cost: messages.some((m) => m.cost !== null && typeof m.cost === "object"),
    timestamps: messages.some((m) => Number(m.timestamp) > 0),
  };
}

export interface ToolCallFacts {
  name: string;
  /** null when not recorded; "" when recorded empty. */
  args: string | null;
  /** null when the span recorded no output.value; "" when it recorded an empty result. */
  result: string | null;
  /** "succeeded" / "failed" from loom.success, else the span status; "" when neither says. */
  outcome: string;
}

/** A tool span's recorded call: its name, arguments (input.value) and result (output.value). Null for non-tool spans. */
export function toolCallFacts(span: Pick<TraceSpan, "name" | "status" | "attributes">, isTool: boolean): ToolCallFacts | null {
  const a = span.attributes ?? {};
  const name = a["tool.name"] || a["gen_ai.tool.name"] || a["loom.tool_name"] || "";
  if (!name && !isTool) return null;
  const ok = a["loom.success"];
  const outcome = ok === "true" ? "succeeded" : ok === "false" ? "failed" : /error|fail/i.test(span.status || "") ? "failed" : "";
  return { name: name || span.name, args: "input.value" in a ? prettyJson(a["input.value"]) : null, result: "output.value" in a ? prettyJson(a["output.value"]) : null, outcome };
  }

  /** A recorded finite number, else null: missing, null and non-numeric values stay unknown rather than 0. */
  function finite(v: unknown): number | null {
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Indent JSON for reading; anything else is returned unchanged. */
export function prettyJson(s: string): string {
  const t = s.trim();
  if (!t || !/^[[{]/.test(t)) return s;
  try { return JSON.stringify(JSON.parse(t), null, 2); } catch { return s; }
}
