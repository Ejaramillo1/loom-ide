import { describe, expect, it } from "vitest";
import type { Trace, TraceSpan } from "./api";
import { buildFlow, classifySpan, flowRelated, recordedParent } from "./trace-flow";
import { inspectSemantics, recordedLinks, toolRelations } from "./span-semantics";
import { conversationTurns, toolCallFacts } from "./session-conversation";
import { renderChatMarkdown } from "./chat-markdown";

const s = (id: string, parent_id = "", start_time_us = 10, attributes: Record<string, string> = {}, name = "llm.completion", status = "unset"): TraceSpan =>
  ({ id, parent_id, name, start_time_us, end_time_us: start_time_us + 5, duration_us: 5, status, attributes });
const tr = (spans: TraceSpan[]): Trace => ({ id: "review", session_id: "", spans, total_duration_ms: 0 });
const rows = (span: TraceSpan) => inspectSemantics(span).sections.flatMap(x => x.items);
const tool = (id = "tool", attrs: Record<string, string> = {}) => s(id, "", 20, {
  "openinference.span.kind": "TOOL", "tool.name": "same_tool", "gen_ai.tool.call.id": "call_1", ...attrs,
}, "agent.tool_execution");

describe("synthetic trace adversarial regressions", () => {
  it("TR-ADV-02: call ID comparison is exact, not a substring match", () => {
    const t = tool();
    const r = toolRelations(t, tr([s("request", "", 1, { "loom.llm.tool_calls.ids": '["call_10"]' }), t]));
    expect(r?.requester.state).toBe("unknown");
  });
  it("TR-ADV-03: tool call IDs reused in another recorded session are not verified links", () => {
    const t = tool("tool", { "session.id": "one" });
    const r = toolRelations(t, tr([t, s("other-session", "", 30, { "session.id": "two", "llm.input_messages.0.message.tool_call_id": "call_1" })]));
    expect(r?.consumer.state).toBe("unknown");
  });
  it("TR-ADV-04: a later output-only generic tool_calls field is not result consumption", () => {
    const t = tool();
    const r = toolRelations(t, tr([t, s("next-request", "", 30, { "gen_ai.tool_calls": '[{"id":"call_1"}]' })]));
    expect(r?.consumer.state).toBe("unknown");
  });
  it("TR-ADV-05: reused call IDs on parallel tool executions do not prove which result was consumed", () => {
    const f = recordedLinks(tr([tool("a"), tool("b"), s("consumer", "", 30, { "llm.input_messages.0.message.tool_call_id": "call_1" })]));
    expect(f).toEqual([]);
  });
  it("TR-ADV-06: generic tool_call_id does not create an unverified relationship when timestamps tie", () => {
    const t = tool();
    const r = toolRelations(t, tr([t, s("consumer", "", 20, { "tool_call_id": "call_1" })]));
    expect(r?.requester.state).toBe("unknown");
    expect(r?.consumer.state).toBe("unknown");
  });
  it("TR-ADV-07: explicit empty result is different from an unrecorded result on a root tool", () => {
    const f = buildFlow(tr([tool("a", { "output.value": "" })]), new Set(), "all");
    expect(f.nodes.filter(n => n.kind === "result")).toHaveLength(1);
    expect(f.nodes.some(n => n.kind === "output")).toBe(false);
  });
  it("TR-ADV-08: fallback classifies the exact Loom tool span name as tool without Phoenix", () => {
    expect(classifySpan(s("t", "", 1, {}, "agent.tool_execution"))).toBe("tool");
  });
  it("TR-ADV-09: fallback classifies shared memory operations as memory", () => {
    expect(classifySpan(s("m", "", 1, {}, "shared_memory.get"))).toBe("memory");
  });
  it("TR-ADV-10: does not claim completion from one ok child while the root is still open", () => {
    const root = s("root", "", 0, {}, "agent.chat"); root.end_time_us = 0;
    expect(buildFlow(tr([root, s("child", "root", 1, {}, "llm.completion", "ok")])).status).not.toBe("completed");
  });
  it("TR-ADV-11/R01: preserves sibling tool and LLM containment at full detail", () => {
    const f = buildFlow(tr([
      s("p", "", 0, {}, "agent.chat"),
      s("a", "p", 10, { "openinference.span.kind": "TOOL" }, "agent.tool_execution"),
      s("b", "p", 20, {}, "llm.completion"),
    ]), new Set(), "all");
    expect(f.edges).toContainEqual(expect.objectContaining({ from: "span:p", to: "span:a", rel: "contains" }));
    expect(f.edges).toContainEqual(expect.objectContaining({ from: "span:p", to: "span:b", rel: "contains" }));
  });
  it("TR-ADV-12/R04: start-order spine is monotonic even with overlapping nested spans", () => {
    const f = buildFlow(tr([s("p", "", 0, {}, "agent.chat"), s("a", "p", 10), s("nested-later", "a", 100), s("sibling-earlier", "p", 20)]));
    const starts = f.nodes.filter(n => n.row === 0 && n.kind === "span").map(n => n.span!.start_time_us);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });
  it("TR-ADV-13: selection highlights all recorded children rather than the next chronological sibling", () => {
    const f = buildFlow(tr([s("p", "", 0, {}, "agent.chat"), s("a", "p", 10), s("b", "p", 20)]), new Set(), "all");
    expect(flowRelated(f, "span:p").nodes.has("span:b")).toBe(true);
  });
  it("TR-ADV-14/R07: inspector semantics preserve a missing external parent as unknown", () => {
    const data = tr([s("orphan", "outside", 10)]);
    expect(recordedParent(data.spans[0], data, buildFlow(data))).toEqual({ state: "missing", id: "outside" });
  });
  it("TR-ADV-15: provider family and qualified service are not treated as contradictory aliases", () => {
    expect(rows(s("l", "", 1, { "llm.provider": "aws", "gen_ai.provider.name": "aws.bedrock" })).find(i => i.label === "Provider")?.conflicts).toBeUndefined();
  });
  it("TR-ADV-16: arithmetic alone does not establish cache semantics for an unidentified provider", () => {
    const r = rows(s("l", "", 1, { "gen_ai.usage.input_tokens": "3", "llm.token_count.prompt": "110", "gen_ai.usage.cache_read_input_tokens": "100", "gen_ai.usage.cache_creation_input_tokens": "7" }));
    expect(r.some(i => /including cache|excluding cache/.test(i.label))).toBe(false);
  });
  it("TR-ADV-17: empty input and GenAI prompt remain distinct recorded fields", () => {
    const r = rows(s("l", "", 1, { "input.value": "", "gen_ai.prompt": "different" }));
    expect(r.find(i => i.label === "Input")).toMatchObject({ value: "", keys: ["input.value"] });
    expect(r.find(i => i.label === "GenAI prompt")).toMatchObject({ value: "different", keys: ["gen_ai.prompt"] });
  });
  it("TR-ADV-18: explicit zero duration is visible as recorded zero", () => {
    const span = s("z"); span.duration_us = 0;
    expect(rows(span).some(i => i.label === "Span duration")).toBe(true);
  });
  it("TR-ADV-19: explicit zero conversation tokens are not converted to unknown", () => {
    const t = conversationTurns([{ role: "assistant", content: "", cost: { total_cost_usd: 0, llm_cost: { total_tokens: 0, input_tokens: 0, output_tokens: 0 } } }]);
    expect(t[0].tokens).toBe(0);
  });
});

describe("synthetic positive controls", () => {
  it("PC-01: identical tool names alone generate no verified links", () => {
    expect(recordedLinks(tr([tool("a"), tool("b"), s("next", "", 30, { "input.value": "same_tool" })]))).toEqual([]);
  });
  it("PC-02: out-of-order records do not change deterministic full-detail construction", () => {
    const spans = [s("p", "", 0, {}, "agent.chat"), s("a", "p", 10), s("b", "p", 20)];
    expect(buildFlow(tr(spans)).nodes).toEqual(buildFlow(tr([...spans].reverse())).nodes);
  });
  it("PC-03: cycles do not hang, fail counts survive aggregation and all spans are reachable", () => {
    const f = buildFlow(tr([s("a", "b", 1), s("b", "a", 2), s("c", "a", 3, {}, "sqlite.task.get", "error"), s("d", "a", 4, {}, "sqlite.task.get")]), new Set(), "overview");
    expect(f.owner.size).toBe(4);
    expect(f.errors).toBe(1);
    expect(f.failed).toEqual(["c"]);
    expect(f.nodes.some(n => n.failures > 0)).toBe(true);
  });
  it("PC-04: zero token and redaction attributes stay present, malformed JSON stays text", () => {
    const r = rows(s("l", "", 1, { "gen_ai.usage.input_tokens": "0", "output.value": "{invalid", "input.value": "[REDACTED]", "unknown": "日本語" }));
    expect(r.find(i => i.label === "Input tokens (GenAI)")?.value).toBe("0");
    expect(r.find(i => i.label === "Output")?.format).toBe("prose");
    expect(r.find(i => i.label === "Input")?.value).toBe("[REDACTED]");
    expect(r.find(i => i.label === "unknown")?.value).toBe("日本語");
  });
  it("PC-05: no message role is inferred from a flattened prompt prefix", () => {
    expect(rows(s("l", "", 1, { "input.value": "system: NOT A RECORDED ROLE" })).some(i => i.messages)).toBe(false);
  });
  it("PC-06: rendering preserves unsafe HTML as literal text and rejects script links", () => {
    const html = renderChatMarkdown('<img src=x onerror=alert(1)> [x](javascript:alert)');
    expect(html).not.toContain("<img");
    expect(html).not.toContain('href="javascript:');
  });
});

describe("synthetic trace review properties", () => {
  it.todo("TR-ADV-06 pending: attribute semantics for generic tool_call_id as a consumer need an authoritative contract");

  it("keeps a found=false tool result with success=true distinct from an unrecorded consumer", () => {
    const loop = s("loop", "", 1, {}, "agent.conversation_loop");
    const result = s("tool", "loop", 2, {
      "openinference.span.kind": "TOOL",
      "tool.name": "lookup",
      "gen_ai.tool.call.id": "call-a",
      "output.value": '{"found":false}',
      "loom.success": "true",
    }, "agent.tool_execution");
    const consumer = s("next", "loop", 3, { "input.value": "continued without a tool-call ID" }, "llm.completion");
    const data = tr([loop, result, consumer]);
    const flow = buildFlow(data, new Set(), "all");
    expect(toolCallFacts(result, true)).toMatchObject({ result: '{\n  "found": false\n}', outcome: "succeeded" });
    expect(flow.nodes.find(n => n.id === "result:tool")?.ending).toBe("consumer-unknown");
    expect(flow.edges.some(e => e.kind === "link")).toBe(false);
  });

  it("builds deterministic deep 500- and 1500-span chains from synthetic spans", () => {
    for (const count of [500, 1500]) {
      const spans = Array.from({ length: count }, (_, i) =>
        s(String(i), i ? String(i - 1) : "", i, {}, i ? "sqlite.task.get" : "agent.chat"));
      const flow = buildFlow(tr(spans), new Set(), "all");
      expect(flow.spans).toBe(count);
      expect(flow.edges.filter(e => e.rel === "contains")).toHaveLength(count - 1);
    }
  });
});
