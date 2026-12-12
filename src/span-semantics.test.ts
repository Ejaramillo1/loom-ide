import { afterEach, describe, expect, it, vi } from "vitest";
import type { Trace, TraceSpan } from "./api";
import { inspectSemantics, queuePersistenceRelations, recordedLinks, semanticLabel, spanEvents, toolRelations } from "./span-semantics";
import { jsonTree } from "./span-inspector-view";

class JsonNode {
  children: JsonNode[] = [];
  textContent = "";
  className = "";
  open = false;
  hidden = false;
  type = "";
  attrs: Record<string, string> = {};
  events: Record<string, () => void> = {};
  tag: string;
  constructor(tag: string) { this.tag = tag; }
  append(...nodes: JsonNode[]) { this.children.push(...nodes); }
  insertBefore(node: JsonNode, before: JsonNode) { this.children.splice(this.children.indexOf(before), 0, node); }
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
  addEventListener(type: string, handler: () => void) { this.events[type] = handler; }
  fire(type: string) { this.events[type]?.(); }
  focus() {}
  descendants(): JsonNode[] { return this.children.flatMap((child) => [child, ...child.descendants()]); }
}

describe("structured JSON inspector", () => {
  afterEach(() => vi.unstubAllGlobals());
  const setup = () => vi.stubGlobal("document", { createElement: (tag: string) => new JsonNode(tag) });

  it("keeps a deeply nested closed tree bounded on initial render", () => {
    setup();
    let value: unknown = "end";
    for (let i = 0; i < 5000; i++) value = { child: value };
    const root = jsonTree(value) as unknown as JsonNode;
    expect(root.descendants().length).toBeLessThan(20);
    expect(root.descendants().filter((node) => node.tag === "details")).toHaveLength(2);
  });

  it("exposes all array entries through a continuation control", () => {
    setup();
    const root = jsonTree(Array.from({ length: 401 }, (_, i) => `item-${i}`), "items") as unknown as JsonNode;
    const closedCount = root.children.length;
    root.fire("toggle");
    expect(root.children).toHaveLength(closedCount);
    root.open = true;
    root.fire("toggle");
    const button = root.children.find((node) => node.tag === "button");
    expect(button).toBeDefined();
    expect(button!.attrs["aria-label"]).toContain('"items"');
    expect(root.descendants().some((node) => node.textContent === '"item-200"')).toBe(false);
    button!.fire("click");
    expect(root.descendants().some((node) => node.textContent === '"item-200"')).toBe(true);
    expect(root.descendants().some((node) => node.textContent === '"item-400"')).toBe(false);
    button!.fire("click");
    expect(root.descendants().some((node) => node.textContent === '"item-400"')).toBe(true);
    expect(button!.hidden).toBe(true);
    const count = root.children.length;
    root.open = false; root.fire("toggle"); root.open = true; root.fire("toggle");
    expect(root.children).toHaveLength(count);
  });

  it("expands deeper nodes on demand and preserves recorded string values", () => {
    setup();
    const root = jsonTree({ child: { child: { child: { value: '{"broken":', redacted: "[REDACTED] 世界" } } } }) as unknown as JsonNode;
    const initialCount = root.children.length;
    root.fire("toggle");
    expect(root.children).toHaveLength(initialCount);
    const deep = root.descendants().find((node) => node.tag === "details" && !node.open)!;
    expect(deep.descendants().some((node) => node.textContent.includes("REDACTED"))).toBe(false);
    deep.open = true; deep.fire("toggle");
    const deeper = deep.children.find((node) => node.tag === "details")!;
    deeper.open = true; deeper.fire("toggle");
    expect(deeper.descendants().some((node) => node.textContent === '"{\\"broken\\":"')).toBe(true);
    expect(deeper.descendants().some((node) => node.textContent === '"[REDACTED] 世界"')).toBe(true);
  });

  it("exposes object entries beyond the first page without changing key order", () => {
    setup();
    const value = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`key-${i}`, i]));
    const root = jsonTree(value) as unknown as JsonNode;
    root.open = true; root.fire("toggle");
    expect(root.descendants().some((node) => node.textContent === "key-200: ")).toBe(false);
    root.children.find((node) => node.tag === "button")!.fire("click");
    const keys = root.descendants().filter((node) => node.className === "kg-json-key");
    expect(keys).toHaveLength(201);
    expect(keys.at(-1)?.textContent).toBe("key-200: ");
  });
});

const span = (id: string, name: string, attributes: Record<string, string>, start = 10): TraceSpan =>
  ({ id, parent_id: "", name, start_time_us: start, end_time_us: start + 5, duration_us: 5, status: "ok", attributes });
const item = (s: TraceSpan, label: string) => inspectSemantics(s).sections.flatMap((x) => x.items).find((i) => i.label === label);

describe("queue persistence relations", () => {
  it("uses only the recorded parent and matching message ID, in both directions", () => {
    const enqueue = span("enqueue", "queue.enqueue", { "loom.message_id": "message" });
    const persisted = { ...span("persist", "queue.persist", { "loom.message_id": "message" }), parent_id: enqueue.id };
    const different = { ...span("different", "queue.persist", { "loom.message_id": "other" }), parent_id: enqueue.id };
    const unrelated = { ...span("unrelated", "queue.persist", { "loom.message_id": "message" }), parent_id: "other-parent" };
    const missing = { ...span("missing", "queue.persist", {}), parent_id: enqueue.id };
    const trace: Trace = { id: "trace", session_id: "", root_span: enqueue, spans: [enqueue, persisted, different, unrelated, missing], total_duration_ms: null };
    expect(queuePersistenceRelations(enqueue, trace).map((s) => s.id)).toEqual(["persist"]);
    expect(queuePersistenceRelations(persisted, trace).map((s) => s.id)).toEqual(["enqueue"]);
    expect(queuePersistenceRelations(different, trace)).toEqual([]);
    expect(queuePersistenceRelations(unrelated, trace)).toEqual([]);
    expect(queuePersistenceRelations(missing, trace)).toEqual([]);
  });
});

describe("semanticLabel", () => {
  it("names spans from recorded purpose, tool and key", () => {
    expect(semanticLabel(span("a", "llm.completion", { "loom.llm.role": "memory_extract" }))).toBe("Memory extraction");
    expect(semanticLabel(span("b", "agent.tool_execution", { "tool.name": "shell_execute" }))).toBe("shell_execute");
    expect(semanticLabel(span("c", "shared_memory.get", { "loom.key": "plan" }))).toBe("Read shared memory · plan");
    expect(semanticLabel(span("d", "unknown.op", {}))).toBe("unknown.op");
  });
});

describe("inspectSemantics", () => {
  it("does not infer cache semantics from matching input or total token arithmetic", () => {
    const s = span("l", "llm.call", {
      "gen_ai.usage.input_tokens": "3", "llm.token_count.prompt": "110",
      "gen_ai.usage.total_tokens": "13", "llm.token_count.total": "120",
      "gen_ai.usage.cache_read_input_tokens": "100", "gen_ai.usage.cache_creation_input_tokens": "7",
    });
    const rows = inspectSemantics(s).sections.find((x) => x.title === "Token usage")!.items;
    for (const [key, value] of [["gen_ai.usage.input_tokens", "3"], ["llm.token_count.prompt", "110"],
      ["gen_ai.usage.total_tokens", "13"], ["llm.token_count.total", "120"]]) {
      expect(rows.find((i) => i.keys.includes(key))).toMatchObject({ value, keys: [key] });
    }
    expect(rows.some((i) => /including cache|excluding cache/i.test(`${i.label} ${i.note ?? ""}`))).toBe(false);
    expect(rows.some((i) => i.conflicts)).toBe(false);
  });

  it("recognizes current cache-write telemetry including explicit zero", () => {
    const s = span("l", "llm.call", { "gen_ai.usage.cache_write.input_tokens": "0" });
    expect(item(s, "Cache write")).toMatchObject({ value: "0", keys: ["gen_ai.usage.cache_write.input_tokens"] });
  });

  it("does not claim differently sourced token counters conflict when arithmetic differs", () => {
    const s = span("l", "llm.call", {
      "gen_ai.usage.input_tokens": "3", "llm.token_count.prompt": "110",
      "gen_ai.usage.cache_read.input_tokens": "4",
    });
    const rows = inspectSemantics(s).sections.find((x) => x.title === "Token usage")!.items;
    expect(rows.filter((i) => i.keys.includes("gen_ai.usage.input_tokens") || i.keys.includes("llm.token_count.prompt"))).toHaveLength(2);
    expect(rows.some((i) => i.conflicts)).toBe(false);
  });

  it("shows a Loom input cache declaration only as recorded for the Loom counter", () => {
    for (const declaration of ["true", "false"]) {
      const s = span("l", "llm.call", {
        "llm.tokens.input": "0", "llm.tokens.input_includes_cache": declaration, "gen_ai.usage.input_tokens": "3",
      });
      expect(item(s, "Input tokens (Loom)")).toMatchObject({ value: "0", keys: ["llm.tokens.input"] });
      expect(item(s, "Loom input includes cache")).toMatchObject({ value: declaration, keys: ["llm.tokens.input_includes_cache"] });
      expect(item(s, "Input tokens (GenAI)")?.note).toBeUndefined();
    }
    expect(item(span("l", "llm.call", { "llm.tokens.input": "0" }), "Loom input includes cache")).toBeUndefined();
  });

  it("retains provenance and genuine differences among cache-write aliases", () => {
    const s = span("l", "llm.call", {
      "gen_ai.usage.cache_write.input_tokens": "2",
      "gen_ai.usage.cache_creation.input_tokens": "3",
    });
    expect(item(s, "Cache write")?.conflicts).toEqual([
      { key: "gen_ai.usage.cache_write.input_tokens", value: "2" },
      { key: "gen_ai.usage.cache_creation.input_tokens", value: "3" },
    ]);
  });

  it("keeps provider family and service as separate recorded identities", () => {
    const s = span("l", "llm.call", { "llm.provider": "aws", "gen_ai.provider.name": "aws.bedrock" });
    expect(item(s, "Provider")).toMatchObject({ value: "aws", keys: ["llm.provider"] });
    expect(item(s, "GenAI provider")).toMatchObject({ value: "aws.bedrock", keys: ["gen_ai.provider.name"] });
    expect(item(s, "Provider")?.conflicts).toBeUndefined();
  });

  it("keeps input/output and GenAI previews separate even when empty or different", () => {
    const s = span("l", "llm.call", { "input.value": "", "gen_ai.prompt": "earlier prompt", "output.value": "tool call", "gen_ai.completion": "preview" });
    expect(item(s, "Input")).toMatchObject({ value: "", keys: ["input.value"] });
    expect(item(s, "GenAI prompt")).toMatchObject({ value: "earlier prompt", keys: ["gen_ai.prompt"] });
    expect(item(s, "Output")).toMatchObject({ value: "tool call", keys: ["output.value"] });
    expect(item(s, "GenAI completion")).toMatchObject({ value: "preview", keys: ["gen_ai.completion"] });
    expect(item(s, "Input")?.conflicts).toBeUndefined();
  });

  it("preserves disagreeing flattened and array message representations", () => {
    const s = span("l", "llm.call", {
      "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": "flat",
      "llm.input_messages": JSON.stringify([{ role: "user", content: "array" }]),
    });
    const rows = inspectSemantics(s).sections.flatMap((section) => section.items);
    expect(rows.find((i) => i.label === "Messages (flattened)")?.messages?.[0].content).toBe("flat");
    expect(rows.find((i) => i.label === "Messages (array)")?.messages?.[0].content).toBe("array");
    expect(rows.some((i) => i.note?.includes("roles or content differ"))).toBe(true);
  });

  it("does not claim message disagreement from partial or sparse flattened data", () => {
    const cases: Record<string, string>[] = [
      { "llm.input_messages.0.message.role": "user" },
      { "llm.input_messages.1.message.role": "user", "llm.input_messages.1.message.content": "different" },
    ];
    for (const attrs of cases) {
      const s = span("l", "llm.call", {
        ...attrs, "llm.input_messages": JSON.stringify([{ role: "user", content: "array" }]),
      });
      const rows = inspectSemantics(s).sections.flatMap((section) => section.items);
      expect(rows.filter((i) => i.label.startsWith("Messages ("))).toHaveLength(2);
      expect(rows.some((i) => i.note?.includes("roles or content differ"))).toBe(false);
    }
  });

  it("reports differing recorded roles even when content is absent", () => {
    const s = span("l", "llm.call", {
      "llm.input_messages.0.message.role": "assistant",
      "llm.input_messages": JSON.stringify([{ role: "user" }]),
    });
    const rows = inspectSemantics(s).sections.flatMap((section) => section.items);
    expect(rows.some((i) => i.note?.includes("roles or content differ"))).toBe(true);
  });

  it("does not compare compressed sparse message positions as recorded indexes", () => {
    const s = span("l", "llm.call", {
      "llm.input_messages.1.message.role": "assistant", "llm.input_messages.1.message.content": "second",
      "llm.input_messages.2.message.role": "user", "llm.input_messages.2.message.content": "third",
      "llm.input_messages": JSON.stringify([{ role: "user", content: "first" }, { role: "assistant", content: "second" }]),
    });
    const rows = inspectSemantics(s).sections.flatMap((section) => section.items);
    expect(rows.some((i) => i.note?.includes("roles or content differ"))).toBe(false);
  });

  it("reports differing recorded roles at shared indexes when message counts differ", () => {
    const s = span("l", "llm.call", {
      "llm.input_messages.0.message.role": "assistant",
      "llm.input_messages": JSON.stringify([{ role: "user" }, { role: "assistant", content: "later" }]),
    });
    const rows = inspectSemantics(s).sections.flatMap((section) => section.items);
    expect(rows.some((i) => i.note?.includes("roles or content differ"))).toBe(true);
  });

  it("preserves explicitly empty semantic values and their source keys", () => {
    const recorded = item(span("empty", "llm.completion", { "input.value": "" }), "Input");
    expect(recorded).toMatchObject({ value: "", keys: ["input.value"] });
    expect(item(span("missing", "llm.completion", {}), "Input")).toBeUndefined();
  });

  it("distinguishes zero from a positive microsecond duration", () => {
    const zero = { ...span("zero", "llm.call", {}), duration_us: 0 };
    const one = { ...span("one", "llm.call", {}), duration_us: 1 };
    expect(item(zero, "Span duration")?.value).not.toBe(item(one, "Span duration")?.value);
  });

  it("distinguishes empty from absent recorded message content", () => {
    const data = span("m", "llm.call", {
      "llm.input_messages.0.message.role": "user",
      "llm.input_messages.1.message.role": "assistant",
      "llm.input_messages.1.message.content": "",
    });
    const messages = item(data, "Messages")?.messages;
    expect(messages).toEqual([{ role: "user", content: null }, { role: "assistant", content: "" }]);
    const structured = span("s", "llm.call", {
      "llm.input_messages": JSON.stringify([{ role: "user" }, { role: "assistant", content: "" }, { role: "tool", content: null }]),
    });
    expect(item(structured, "Messages")?.messages).toEqual([
      { role: "user", content: null }, { role: "assistant", content: "" }, { role: "tool", content: null },
    ]);
  });

  it("merges equal aliases, surfaces conflicts and keeps every source key", () => {
    const s = span("l", "llm.completion", { "llm.model_name": "claude", "gen_ai.request.model": "claude" });
    const model = item(s, "Model")!;
    expect(model.value).toBe("claude");
    expect(model.conflicts).toBeFalsy();
    expect(model.keys).toEqual(expect.arrayContaining(["llm.model_name", "gen_ai.request.model"]));
    const conflict = span("conflict", "llm.completion", { "llm.model_name": "claude", "gen_ai.request.model": "other" });
    expect(item(conflict, "Model")!.conflicts?.length).toBeGreaterThan(1);
  });

  it("retains differing token sources without inferring their cache conventions", () => {
    const s = span("l", "llm.completion", { "llm.token_count.prompt": "110", "gen_ai.usage.input_tokens": "3", "gen_ai.usage.cache_read_input_tokens": "100", "gen_ai.usage.cache_creation_input_tokens": "7" });
    const items = inspectSemantics(s).sections.find((x) => x.title === "Token usage")!.items;
    expect(items.some((i) => i.conflicts?.length)).toBe(false);
    expect(items.some((i) => /including cache|excluding cache/i.test(`${i.label} ${i.note ?? ""}`))).toBe(false);
    expect(items.filter((i) => i.keys.includes("gen_ai.usage.input_tokens") || i.keys.includes("llm.token_count.prompt"))).toHaveLength(2);
  });

  it("does not treat an empty cache count as zero when reconciling token counts", () => {
    for (const [read, write] of [["", "1"], ["1", ""]]) {
      const s = span("l", "llm.call", {
        "gen_ai.usage.input_tokens": "10", "llm.token_count.prompt": "11",
        "gen_ai.usage.cache_read_input_tokens": read, "gen_ai.usage.cache_creation_input_tokens": write,
      });
      const items = inspectSemantics(s).sections.find((x) => x.title === "Token usage")!.items;
      expect(items.some((i) => i.note?.includes("Recorded values add up"))).toBe(false);
    }
  });

  it("keeps recorded message roles and invents none", () => {
    const s = span("l", "llm.completion", { "llm.input_messages.0.message.role": "system", "llm.input_messages.0.message.content": "rules", "llm.input_messages.1.message.role": "user", "llm.input_messages.1.message.content": "hi" });
    const msgs = inspectSemantics(s).sections.flatMap((x) => x.items).find((i) => i.format === "messages")!;
    expect(msgs.messages).toEqual([{ role: "system", content: "rules" }, { role: "user", content: "hi" }]);
    const flat = inspectSemantics(span("m", "llm.completion", { "input.value": "user: hi" })).sections.flatMap((x) => x.items);
    expect(flat.some((i) => i.format === "messages")).toBe(false);
  });
});

describe("toolRelations", () => {
  it("bounds attribute reads for many independently scoped requester links", () => {
    let reads = 0;
    const spans: TraceSpan[] = [];
    for (let i = 0; i < 100; i++) {
      for (const s of [
        span(`req-${i}`, "llm.completion", { "session.id": "s", "loom.llm.tool_calls.ids": JSON.stringify([`call_${i}`]) }, i * 10),
        span(`tool-${i}`, "agent.tool_execution", { "session.id": "s", "gen_ai.tool.call.id": `call_${i}` }, i * 10 + 5),
      ]) {
        s.end_time_us = s.start_time_us + 1;
        const attributes = s.attributes;
        Object.defineProperty(s, "attributes", { get: () => { reads++; return attributes; } });
        spans.push(s);
      }
    }
    expect(recordedLinks({ spans })).toHaveLength(100);
    expect(reads).toBeLessThan(spans.length * 100);
  });

  it("parses a multi-call request once when building its recorded links", () => {
    const ids = Array.from({ length: 100 }, (_, i) => `call_${i}`);
    const request = span("req", "llm.completion", { "session.id": "s", "loom.llm.tool_calls.ids": JSON.stringify(ids) }, 1);
    const tools = ids.map((id, i) => span(`tool-${i}`, "agent.tool_execution", { "session.id": "s", "gen_ai.tool.call.id": id }, 20 + i));
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(recordedLinks({ spans: [request, ...tools] })).toHaveLength(ids.length);
      expect(parse.mock.calls.length).toBeLessThan(5);
    } finally {
      parse.mockRestore();
    }
  });

  it("does not scan timestamps to compute unused hints when building recorded links", () => {
    let reads = 0;
    const spans = Array.from({ length: 400 }, (_, i) => {
      const s = span(`${i}`, i % 2 ? "agent.tool_execution" : "llm.completion",
        i % 2 ? { "gen_ai.tool.call.id": `call_${i}`, "output.value": "tool result" } : {}, i);
      Object.defineProperty(s, "start_time_us", { get: () => { reads++; return i; } });
      return s;
    });
    expect(recordedLinks({ spans })).toEqual([]);
    expect(reads).toBeLessThan(spans.length * 3);
  });

  it("does not turn a recorded AGENT kind into a tool link based on its operation name", () => {
    const req = span("req", "llm.completion", { "session.id": "s", "loom.llm.tool_calls.ids": '["call_1"]' }, 1);
    const agent = span("agent", "agent.tool_execution", { "session.id": "s", "openinference.span.kind": "AGENT", "gen_ai.tool.call.id": "call_1" }, 10);
    expect(recordedLinks({ spans: [req, agent] })).toEqual([]);
    expect(inspectSemantics(agent).kind).toBe("agent");
    expect(toolRelations(agent, { spans: [req, agent] })).toBeNull();
  });

  it("does not infer memory semantics from an unrelated operation name", () => {
    expect(inspectSemantics(span("x", "vendor.memory_budget", {})).kind).toBe("generic");
  });

  it("reports requester and consumer as unknown with unverified hints when only the tool records the call ID", () => {
    const req = span("req", "llm.completion", { "loom.llm.role": "agent", "loom.llm.tool_calls.names": '["shared_memory_read"]' }, 1);
    const tool = span("tool", "agent.tool_execution", { "tool.name": "shared_memory_read", "gen_ai.tool.call.id": "toolu_1", "output.value": '{"found":false}' }, 2);
    const next = span("next", "llm.completion", { "input.value": 'tool: {"found":false}' }, 3);
    const r = toolRelations(tool, { spans: [req, tool, next] })!;
    expect(r.requester).toMatchObject({ state: "unknown", spans: [] });
    expect(r.requester.hints.map((h) => h.span.id)).toEqual(["req"]);
    expect(r.consumer).toMatchObject({ state: "unknown", spans: [] });
    expect(r.consumer.hints.map((h) => h.span.id)).toEqual(["next"]);
  });

  it("does not mistake substring or output-only matches for consumption", () => {
    const tool = span("tool", "agent.tool_execution", { "session.id": "s", "gen_ai.tool.call.id": "call_1" }, 10);
    const substring = span("substring", "llm.completion", { "session.id": "s", "llm.input_messages.0.message.tool_call_id": "call_10" }, 20);
    const output = span("output", "llm.completion", { "session.id": "s", "gen_ai.tool_calls": '[{"id":"call_1"}]' }, 30);
    expect(toolRelations(tool, { spans: [tool, substring, output] })?.consumer.state).toBe("unknown");
    expect(recordedLinks({ spans: [tool, substring, output] })).toEqual([]);
  });

  it("does not promote input history or repeated replay to a verified consumer", () => {
    const tool = span("tool", "agent.tool_execution", { "session.id": "s", "gen_ai.tool.call.id": "call_1" }, 10);
    const later = (id: string, start: number) => span(id, "llm.completion", {
      "session.id": "s", "llm.input_messages.0.message.role": "tool", "llm.input_messages.0.message.tool_call_id": "call_1",
    }, start);
    for (const following of [[later("one", 20)], [later("one", 20), later("two", 30)]]) {
      const spans = [tool, ...following];
      expect(toolRelations(tool, { spans })?.consumer).toMatchObject({ state: "unknown", spans: [] });
      expect(recordedLinks({ spans })).toEqual([]);
    }
  });

  it("requires a unique scoped exact output call ID for a requester", () => {
    const req = span("req", "llm.completion", { "session.id": "s", "loom.llm.tool_calls.ids": '["call_1"]' }, 1);
    const tool = span("tool", "agent.tool_execution", { "session.id": "s", "gen_ai.tool.call.id": "call_1" }, 10);
    expect(recordedLinks({ spans: [req, tool] })).toEqual([{ from: "req", to: "tool", via: "call_1" }]);
    const unrelated = { ...req, attributes: { ...req.attributes, "session.id": "other" } };
    expect(toolRelations(tool, { spans: [unrelated, tool] })?.requester.state).toBe("unknown");
    const missingScope = { ...req, attributes: { "loom.llm.tool_calls.ids": '["call_1"]' } };
    expect(toolRelations(tool, { spans: [missingScope, tool] })?.requester.state).toBe("unknown");
    const collision = { ...req, attributes: { ...req.attributes, "loom.llm.tool_calls.ids": '["call_10"]' } };
    expect(toolRelations(tool, { spans: [collision, tool] })?.requester.state).toBe("unknown");
    const duplicateTool = { ...tool, id: "another-tool" };
    expect(recordedLinks({ spans: [req, tool, duplicateTool] })).toEqual([]);
    expect(recordedLinks({ spans: [req, { ...req, id: "another-request" }, tool] })).toEqual([]);
    const duplicateIds = { ...req, attributes: { ...req.attributes, "loom.llm.tool_calls.ids": '["call_1","call_1"]' } };
    expect(toolRelations(tool, { spans: [duplicateIds, tool] })?.requester.state).toBe("unknown");
    const overlap = { ...req, end_time_us: 11 };
    expect(toolRelations(tool, { spans: [overlap, tool] })?.requester.state).toBe("unknown");
    const sameStart = { ...req, start_time_us: 10, end_time_us: 10 };
    expect(toolRelations(tool, { spans: [sameStart, tool] })?.requester.state).toBe("unknown");
    expect(toolRelations(tool, { spans: [{ ...req, end_time_us: null }, tool] })?.requester.state).toBe("unknown");
    const differentAgent = { ...req, attributes: { ...req.attributes, "gen_ai.agent.id": "other" } };
    const scopedTool = { ...tool, attributes: { ...tool.attributes, "gen_ai.agent.id": "agent" } };
    expect(toolRelations(scopedTool, { spans: [differentAgent, scopedTool] })?.requester.state).toBe("unknown");
    const history = { ...req, attributes: { "session.id": "s", "llm.input_messages.0.message.tool_call_id": "call_1" } };
    expect(toolRelations(tool, { spans: [history, tool] })?.requester.state).toBe("unknown");
    const genericId = { ...tool, attributes: { "session.id": "s", "tool.id": "call_1" } };
    expect(recordedLinks({ spans: [req, genericId] })).toEqual([]);
    expect(recordedLinks({ spans: [req, missingScope, tool] })).toEqual([]);
  });

  it("does not correlate a saved tool record or conflicting recorded agents", () => {
    const req = span("req", "llm.completion", { "session.id": "s", "agent.name": "alice", "loom.llm.tool_calls.ids": '["call_1"]' }, 1);
    const saved = span("saved", "session_store.save_tool_execution", { "session.id": "s", "tool.name": "read", "gen_ai.tool.call.id": "call_1" }, 10);
    expect(recordedLinks({ spans: [req, saved] })).toEqual([]);
    const tool = span("tool", "agent.tool_execution", { "session.id": "s", "agent.name": "bob", "gen_ai.tool.call.id": "call_1" }, 10);
    expect(toolRelations(tool, { spans: [req, tool] })?.requester.state).toBe("unknown");
    const sameAgent = { ...tool, attributes: { ...tool.attributes, "agent.name": "alice", "gen_ai.conversation.id": "c1" } };
    const otherConversation = { ...req, attributes: { ...req.attributes, "gen_ai.conversation.id": "c2" } };
    expect(recordedLinks({ spans: [otherConversation, sameAgent] })).toEqual([]);
    const sameConversation = { ...req, attributes: { ...req.attributes, "gen_ai.conversation.id": "c1" } };
    expect(recordedLinks({ spans: [sameConversation, sameAgent] })).toEqual([{ from: "req", to: "tool", via: "call_1" }]);
    const savedMessage = span("saved-message", "session_store.save_message", { "session.id": "s", "loom.llm.tool_calls.ids": '["call_1"]' }, 2);
    expect(recordedLinks({ spans: [sameConversation, savedMessage, sameAgent] })).toEqual([{ from: "req", to: "tool", via: "call_1" }]);
  });

  it("scopes reused tool IDs by recorded session and treats unknown scope as ambiguous", () => {
    const req = span("req", "llm.completion", { "session.id": "s", "loom.llm.tool_calls.ids": '["call_1"]' }, 1);
    const tool = span("tool", "agent.tool_execution", { "session.id": "s", "gen_ai.tool.call.id": "call_1" }, 10);
    const elsewhere = span("other", "agent.tool_execution", { "session.id": "other", "gen_ai.tool.call.id": "call_1" }, 20);
    expect(recordedLinks({ spans: [req, tool, elsewhere] })).toEqual([{ from: "req", to: "tool", via: "call_1" }]);
    const unscoped = { ...elsewhere, attributes: { "gen_ai.tool.call.id": "call_1" } };
    expect(recordedLinks({ spans: [req, tool, unscoped] })).toEqual([]);
  });

  it("recognizes OpenTelemetry execute_tool spans and their ID reuse", () => {
    const req = span("req", "llm.completion", { "session.id": "s", "loom.llm.tool_calls.ids": '["call_1"]' }, 1);
    const tool = span("tool", "execute_tool read", { "session.id": "s", "gen_ai.operation.name": "execute_tool", "gen_ai.tool.call.id": "call_1" }, 10);
    expect(recordedLinks({ spans: [req, tool] })).toEqual([{ from: "req", to: "tool", via: "call_1" }]);
    const toolWithCopiedIds = { ...tool, attributes: { ...tool.attributes, "loom.llm.tool_calls.ids": '["call_1"]' } };
    expect(recordedLinks({ spans: [req, toolWithCopiedIds] })).toEqual([{ from: "req", to: "tool", via: "call_1" }]);
    const other = { ...tool, id: "another" };
    expect(recordedLinks({ spans: [req, tool, other] })).toEqual([]);
  });

  it("recognizes OpenTelemetry chat requesters and their duplicate IDs", () => {
    const req = span("req", "chat model", { "session.id": "s", "gen_ai.operation.name": "chat", "loom.llm.tool_calls.ids": '["call_1"]' }, 1);
    const tool = span("tool", "agent.tool_execution", { "session.id": "s", "gen_ai.tool.call.id": "call_1" }, 10);
    expect(recordedLinks({ spans: [req, tool] })).toEqual([{ from: "req", to: "tool", via: "call_1" }]);
    const other = { ...req, id: "another", name: "llm.completion", attributes: { ...req.attributes, "gen_ai.operation.name": "text_completion" } };
    expect(recordedLinks({ spans: [req, other, tool] })).toEqual([]);
    const unknown = { ...req, id: "unknown", name: "vendor.operation", attributes: { "session.id": "s", "loom.llm.tool_calls.ids": '["call_1"]' } };
    expect(recordedLinks({ spans: [req, unknown, tool] })).toEqual([]);
    expect(recordedLinks({ spans: [unknown, tool] })).toEqual([]);
    const possibleTool = { ...tool, id: "unknown-tool", name: "vendor.operation" };
    expect(recordedLinks({ spans: [req, tool, possibleTool] })).toEqual([]);
  });

  it("treats a malformed output-ID list as unknown rather than eliminating a possible requester", () => {
    const req = span("req", "llm.completion", { "session.id": "s", "loom.llm.tool_calls.ids": '["call_1"]' }, 1);
    const malformed = span("malformed", "llm.completion", { "session.id": "s", "loom.llm.tool_calls.ids": '["call_1",null]' }, 2);
    const tool = span("tool", "agent.tool_execution", { "session.id": "s", "gen_ai.tool.call.id": "call_1" }, 10);
    expect(recordedLinks({ spans: [req, malformed, tool] })).toEqual([]);
    expect(recordedLinks({ spans: [malformed, tool] })).toEqual([]);
    const broken = { ...malformed, attributes: { ...malformed.attributes, "loom.llm.tool_calls.ids": '["call_1",' } };
    expect(recordedLinks({ spans: [req, broken, tool] })).toEqual([]);
  });
});

describe("WP01 span events and unrecorded timing", () => {
  it("lists events in recorded order with offsets, keeping unknown names, nested and empty attributes", () => {
    const s: TraceSpan = { ...span("e", "llm.completion", {}, 1_000), events: [
      { name: "llm.call.started", timestamp_us: 1_250, attributes: { "llm.model": "m", empty: "" } },
      { name: "vendor.custom_kind", timestamp_us: null, attributes: { nested: { a: [1, { b: null }] } } },
      { name: "", timestamp_us: 1_000, attributes: {} },
    ] };
    const ev = spanEvents(s);
    expect(ev.map((e) => e.name)).toEqual(["llm.call.started", "vendor.custom_kind", "(unnamed event)"]);
    expect(ev.map((e) => e.offsetUs)).toEqual([250, null, 0]);
    expect(ev[0].attributes).toEqual([["llm.model", "m"], ["empty", ""]]);
    expect(ev[1].attributes).toEqual([["nested", { a: [1, { b: null }] }]]);
    expect(spanEvents(span("n", "x", {}))).toEqual([]);
    expect(spanEvents({ ...span("n", "x", {}), events: null as unknown as [] })).toEqual([]);
  });

  it("says duration and end are not recorded when absent, and shows an explicit 0 as 0", () => {
    const missing: TraceSpan = { ...span("m", "op", {}), end_time_us: null, duration_us: null };
    expect(item(missing, "Span duration")?.value).toBe("not recorded");
    expect(item(missing, "End")?.value).toBe("not recorded");
    const zero: TraceSpan = { ...span("z", "op", {}, 10), end_time_us: 10, duration_us: 0 };
    expect(item(zero, "Span duration")?.value).toBe("0 ms");
    expect(item(zero, "End")).toBeUndefined();
  });

  it("shows an explicitly recorded end of 0 as recorded, never as not recorded or as a duration", () => {
    const absent: TraceSpan = { ...span("a", "op", {}, 10), end_time_us: null, duration_us: null };
    const epoch: TraceSpan = { ...span("e", "op", {}, 10), end_time_us: 0, duration_us: null };
    expect(item(absent, "End")?.value).toBe("not recorded");
    expect(item(epoch, "End")?.value).toMatch(/^recorded as 0 µs \(Unix epoch\), earlier than the span start, so no duration is derived from it$/);
    expect(item(epoch, "Span duration")?.value).toBe("not recorded");
    expect(item({ ...epoch, start_time_us: 0 }, "End")?.value).toBe("recorded as 0 µs (Unix epoch)");
  });
});