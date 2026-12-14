import { describe, expect, it, vi } from "vitest";
import type { HistoryMessage, Trace, TraceSpan } from "./api";
import { buildFlow, classifySpan, discloseFlow, disconnectedRootIds, flowIntegrity, flowRelated, flowRootSpan, hiddenBy, recordedParent, revealFlowPath, spanCategorySource } from "./trace-flow";
import { conversationTurns, historyExtras, prettyJson, sessionCostTotal, sessionLabel, toolCallFacts, toolResultView, turnCostLabel } from "./session-conversation";

let t = 0;
const span = (id: string, parent: string, name: string, attributes: Record<string, string> = {}, status = "unset"): TraceSpan =>
  ({ id, parent_id: parent, name, start_time_us: ++t * 10, end_time_us: t * 10 + 5, duration_us: 5, status, attributes });
const trace = (spans: TraceSpan[]): Trace => ({ id: "t1", session_id: "s1", spans, total_duration_ms: 1 });
const ids = (f: ReturnType<typeof buildFlow>) => f.nodes.map((n) => n.id);

describe("session labels", () => {
  it("shows only a Loom-recorded project ID and keeps unattributed sessions unchanged", () => {
    const session = { id: "session-123", name: "Chat", state: "active", agent_id: "a", agent_name: "Guide", updated_at: 0, conversation_count: 1 };
    expect(sessionLabel({ ...session, project_id: "p-1" })).toBe("Chat — Guide (Loom project ID: p-1)");
    expect(sessionLabel(session)).toBe("Chat — Guide");
    expect(sessionLabel({ ...session, name: "", project_id: null })).toBe("Session session-");
  });
});

describe("classifySpan", () => {
  it("recognizes the exact Loom tool name without a specific recorded kind", () => {
    expect(classifySpan({ name: "agent.tool_execution", attributes: {} })).toBe("tool");
  });

  it("recognizes the exact shared-memory name without a specific recorded kind", () => {
    expect(classifySpan({ name: "shared_memory.get", attributes: {} })).toBe("memory");
    expect(classifySpan({ name: "shared_memory.get", attributes: { "openinference.span.kind": "CHAIN" } })).toBe("memory");
    expect(classifySpan({ name: "mystery.operation", attributes: {} })).toBe("other");
  });

  it("prefers a specific recorded kind over an operation-name fallback", () => {
    expect(classifySpan({ name: "agent.tool_execution", attributes: { "openinference.span.kind": "AGENT" } })).toBe("agent");
    expect(classifySpan({ name: "shared_memory.get", attributes: { "openinference.span.kind": "TOOL" } })).toBe("tool");
  });

  it("distinguishes recorded kind from inferred and unknown display categories", () => {
    expect(spanCategorySource({ name: "shared_memory.get", attributes: { "openinference.span.kind": "RETRIEVER" } })).toBe("recorded-kind");
    expect(spanCategorySource({ name: "shared_memory.get", attributes: { "openinference.span.kind": "CHAIN" } })).toBe("name");
    expect(spanCategorySource({ name: "vendor.unknown", attributes: {} })).toBe("unknown");
  });

  it("does not classify unrelated operation names merely containing recall or prompt", () => {
    expect(classifySpan({ name: "unrelated.recall_policy", attributes: {} })).toBe("other");
    expect(classifySpan({ name: "unrelated.prompt_cache", attributes: {} })).toBe("other");
  });

  it("prefers the recorded span kind, then the name", () => {
    expect(classifySpan({ name: "agent.tool_execution", attributes: { "openinference.span.kind": "TOOL" } })).toBe("tool");
    expect(classifySpan({ name: "graph_memory.recall", attributes: { "openinference.span.kind": "RETRIEVER" } })).toBe("memory");
    expect(classifySpan({ name: "llm.completion", attributes: {} })).toBe("llm");
    expect(classifySpan({ name: "agent.conversation_loop", attributes: { "openinference.span.kind": "CHAIN" } })).toBe("agent");
    expect(classifySpan({ name: "sqlite.graph_memory.get_entity", attributes: {} })).toBe("memory");
    expect(classifySpan({ name: "sqlite.task.get", attributes: {} })).toBe("tool");
    expect(classifySpan({ name: "task_manager.close", attributes: {} })).toBe("tool");
    expect(classifySpan({ name: "build_prompt", attributes: {} })).toBe("prompt");
    expect(classifySpan({ name: "session_store.save_message", attributes: {} })).toBe("other");
  });
});

describe("buildFlow", () => {
  it("does not repeatedly replace family buckets for a wide folded group", () => {
    const root = span("f22-family-root", "", "agent.chat");
    const spans = [root, ...Array.from({ length: 400 }, (_, i) =>
      span(`f22-family-${i}`, root.id, "sqlite.task.get"))];
    let bucketWrites = 0;
    const set = Map.prototype.set;
    const spy = vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key, value) {
      if (key === `sqlite.task\0${root.id}` && Array.isArray(value)) bucketWrites++;
      return set.call(this, key, value);
    });
    try {
      const flow = buildFlow(trace(spans), new Set(), "operations");
      const group = flow.nodes.find((node) => node.kind === "group");
      expect(group?.members).toHaveLength(400);
      expect(spans.slice(1).every((s) => flow.owner.get(s.id) === group?.id)).toBe(true);
      expect(bucketWrites).toBeLessThan(10);
      bucketWrites = 0;
      const expanded = buildFlow(trace(spans), new Set([group!.id]), "operations");
      expect(expanded.nodes.find((node) => node.id === group!.id)?.expanded).toBe(true);
      expect(spans.slice(1).every((s) => expanded.owner.get(s.id) === `span:${s.id}`)).toBe(true);
      expect(bucketWrites).toBeLessThan(10);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not repeatedly replace sibling buckets for a wide trace", () => {
    const root = span("f22-root", "", "agent.chat");
    const spans = [root, ...Array.from({ length: 400 }, (_, i) =>
      span(`f22-${i}`, root.id, "agent.tool_execution"))];
    let bucketWrites = 0;
    const set = Map.prototype.set;
    const spy = vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key, value) {
      if (key === root.id && Array.isArray(value) && value[0]?.parent_id === root.id) bucketWrites++;
      return set.call(this, key, value);
    });
    try {
      const flow = buildFlow(trace(spans), new Set(), "all");
      expect(flow.nodes).toHaveLength(spans.length);
      expect(flow.edges.filter((edge) => edge.rel === "contains")).toHaveLength(spans.length - 1);
      expect(bucketWrites).toBeLessThan(10);
    } finally {
      spy.mockRestore();
    }
  });

  it("bounds map lookups when laying out increasingly deep recorded parent chains", () => {
    const measure = (count: number) => {
      const spans = Array.from({ length: count }, (_, i) =>
        span(String(i), i ? String(i - 1) : "", i ? "sqlite.task.get" : "agent.chat"));
      let lookups = 0;
      const get = Map.prototype.get;
      const spy = vi.spyOn(Map.prototype, "get").mockImplementation(function (this: Map<unknown, unknown>, key) {
        lookups++;
        return get.call(this, key);
      });
      try {
        const flow = buildFlow(trace(spans), new Set(), "all");
        expect(flow.nodes).toHaveLength(count);
        expect(flow.edges.filter((edge) => edge.rel === "contains")).toHaveLength(count - 1);
        expect(flow.owner.size).toBe(count);
        return lookups;
      } finally {
        spy.mockRestore();
      }
    };
    const small = measure(400);
    const large = measure(800);
    expect(large).toBeLessThan(small * 3);
  });

  it("preserves every containment edge in large deep and wide traces", () => {
    for (const shape of ["deep", "wide"] as const) {
      const spans = Array.from({ length: 1500 }, (_, i) =>
        span(String(i), i ? shape === "deep" ? String(i - 1) : "0" : "", i ? "sqlite.task.get" : "agent.chat"));
      const flow = buildFlow(trace(spans), new Set(), "all");
      expect(flow.nodes).toHaveLength(spans.length);
      expect(flow.owner.size).toBe(spans.length);
      expect(flow.edges.filter((edge) => edge.rel === "contains")).toHaveLength(spans.length - 1);
      for (const child of spans.slice(1)) expect(flow.parents.get(child.id)).toBe(child.parent_id);
    }
  });

  it("lays out 10,000 nested recorded spans without overflowing", () => {
    const spans = Array.from({ length: 10_000 }, (_, i) =>
      span(String(i), i ? String(i - 1) : "", i ? "sqlite.task.get" : "agent.chat"));
    const flow = buildFlow(trace(spans), new Set(), "all");
    expect(flow.nodes).toHaveLength(spans.length);
    expect(flow.owner.size).toBe(spans.length);
    expect(flow.edges.filter((edge) => edge.rel === "contains")).toHaveLength(spans.length - 1);
    expect(flow.parents.get("9999")).toBe("9998");
  });

  it("preserves outputs, sibling branches and expanded group handles deep in a trace", () => {
    const spans = Array.from({ length: 10_000 }, (_, i) =>
      span(String(i), i ? String(i - 1) : "", i ? "sqlite.task.get" : "agent.chat",
        i === 5000 ? { "output.value": "recorded result" } : {}));
    spans.push(span("sibling", "9998", "sqlite.task.get"));
    const flow = buildFlow(trace(spans), new Set(["group:9999"]), "operations");
    expect(flow.nodes).toHaveLength(10_003);
    expect(flow.owner.size).toBe(spans.length);
    expect(flow.nodes.find((node) => node.id === "group:9999")?.expanded).toBe(true);
    expect(flow.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: "span:5000", to: "result:5000", rel: "data" }),
      expect.objectContaining({ from: "span:5000", to: "span:5001", rel: "contains" }),
      expect.objectContaining({ from: "span:9998", to: "span:9999", rel: "contains" }),
      expect.objectContaining({ from: "span:9998", to: "span:sibling", rel: "contains" }),
      expect.objectContaining({ from: "span:9998", to: "group:9999", rel: "contains" }),
    ]));
  });

  it("lays out a 10,000-span agent spine without overflowing", () => {
    const spans = Array.from({ length: 10_000 }, (_, i) =>
      span(String(i), i ? String(i - 1) : "", "agent.chat"));
    const flow = buildFlow(trace(spans), new Set(), "all");
    expect(flow.nodes).toHaveLength(spans.length);
    expect(flow.owner.size).toBe(spans.length);
    expect(flow.edges.filter((edge) => edge.rel === "contains")).toHaveLength(spans.length - 1);
    expect(flow.nodes.at(-1)?.id).toBe("span:9999");
  });

  it("folds a group with 10,000 nested spans without losing failure or ownership", () => {
    const spans = Array.from({ length: 10_000 }, (_, i) =>
      span(String(i), i === 0 ? "" : i <= 2 ? "0" : i === 3 ? "1" : String(i - 1),
        i ? "sqlite.task.get" : "agent.chat", {}, i === 9999 ? "error" : "ok"));
    const flow = buildFlow(trace(spans), new Set(), "operations");
    const group = flow.nodes.find((node) => node.kind === "group");
    expect(group?.hidden).toBe(9999);
    expect(group?.failures).toBe(1);
    expect(flow.owner.size).toBe(spans.length);
    expect(flow.owner.get("9999")).toBe(group?.id);
  });

  it("rejects every ancestry leading into a cycle, but keeps links above a missing parent", () => {
    const data = [
      span("cycle-tail", "cycle-a", "sqlite.task.get"),
      span("cycle-a", "cycle-b", "sqlite.task.get"),
      span("cycle-b", "cycle-a", "sqlite.task.get"),
      span("self-tail", "self", "sqlite.task.get"),
      span("self", "self", "sqlite.task.get"),
      span("orphan-child", "orphan", "sqlite.task.get"),
      span("orphan", "missing", "agent.chat"),
    ];
    for (const spans of [data, [...data].reverse()]) {
      const flow = buildFlow(trace(spans), new Set(), "all");
      for (const id of ["cycle-tail", "cycle-a", "cycle-b", "self-tail", "self", "orphan"]) expect(flow.parents.get(id)).toBeUndefined();
      expect(flow.parents.get("orphan-child")).toBe("orphan");
    }
  });

  it("reports true missing parents and invalid ancestry independent of layout and disclosure", () => {
    const root = span("root", "", "agent.chat");
    const child = span("child", "root", "llm.completion");
    const orphan = span("orphan", "not-recorded", "tool.execute");
    const a = span("a", "b", "agent.chat");
    const b = span("b", "a", "llm.completion");
    const self = span("self", "self", "tool.execute");
    const tail = span("tail", "a", "tool.execute");
    const data = trace([root, child, orphan, a, b, self, tail]);
    const flow = buildFlow(data, new Set(), "all");
    const integrity = flowIntegrity(data, flow);
    expect(integrity.missingParents).toEqual(["orphan"]);
    expect(integrity.invalidAncestry).toEqual(["a", "b", "self", "tail"]);
    expect(integrity.missingParents).not.toContain("child");
    // The same raw trace has the same integrity regardless of visible nodes.
    const filtered = discloseFlow(flow, flow.start!, new Set(), false).flow;
    expect(flowIntegrity(data, filtered)).toEqual(integrity);
    const separateRoot = { ...trace([child]), root_span: root };
    expect(flowIntegrity(separateRoot, buildFlow(separateRoot))).toEqual({ missingParents: [], invalidAncestry: [] });
  });

  it("distinguishes recorded empty input and output from missing attributes", () => {
    const root = span("root", "", "agent.chat", { "input.value": "", "output.value": "" });
    const tool = span("tool", "root", "agent.tool_execution", { "openinference.span.kind": "TOOL", "output.value": "" });
    const flow = buildFlow(trace([root, tool]), new Set(), "all");
    expect(flow.nodes.map((n) => n.id)).toEqual(expect.arrayContaining(["input", "output", "result:tool"]));
    const absent = buildFlow(trace([span("bare", "", "agent.chat")]), new Set(), "all");
    expect(absent.nodes.map((n) => n.id)).not.toContain("input");
    expect(absent.nodes.map((n) => n.id)).not.toContain("output");
  });

  it("dedupes repeated span IDs by identity and reports them instead of silently dropping them", () => {
    t = 0;
    const first = span("dup", "", "agent.chat");
    const second = { ...span("dup", "other", "llm.call"), status: "error" };
    const flow = buildFlow(trace([first, second, span("other", "", "agent.chat")]), new Set(), "all");
    expect(flow.duplicates).toEqual(["dup"]);
    expect(flow.spans).toBe(2);
    expect(flow.nodes.filter((n) => n.id === "span:dup")).toHaveLength(1);
    // The first occurrence wins: the dropped copy's parent and error status do not leak in.
    expect(flow.parents.get("dup")).toBeUndefined();
    expect(flow.errors).toBe(0);
    expect(buildFlow(trace([span("a", "", "agent.chat")]), new Set(), "all").duplicates).toEqual([]);
  });

  it("names disconnected roots other than the main one, so the summary can point at them", () => {
    t = 0;
    const root = span("root", "", "agent.chat");
    const orphan = span("orphan", "missing", "agent.chat");
    const a = span("a", "b", "agent.chat");
    const b = span("b", "a", "llm.call");
    const data = trace([root, orphan, a, b]);
    const flow = buildFlow(data, new Set(), "all");
    expect(disconnectedRootIds(flow, flowRootSpan(data, flow)?.id)).toEqual(["orphan", "a", "b"]);
    expect(disconnectedRootIds(flow, undefined)).toEqual(["root", "orphan", "a", "b"]);
    expect(disconnectedRootIds(buildFlow(trace([root]), new Set(), "all"), "root")).toEqual([]);
  });

  it("names a cut recorded parent on a spine stop, the way branch stops already do", () => {
    t = 0;
    const a = span("a", "b", "agent.chat");
    const b = span("b", "a", "llm.call");
    const flow = buildFlow(trace([a, b]), new Set(), "all");
    expect(flow.nodes.find((n) => n.id === "span:a")?.parentName).toBe("llm.call");
    expect(flow.nodes.find((n) => n.id === "span:b")?.parentName).toBe("agent.chat");
    // A missing parent has no name to show; an ordinary root has no cut parent.
    const orphan = buildFlow(trace([span("orphan", "gone", "agent.chat"), span("root", "", "agent.chat")]), new Set(), "all");
    expect(orphan.nodes.find((n) => n.id === "span:orphan")?.parentName).toBeUndefined();
    expect(orphan.nodes.find((n) => n.id === "span:root")?.parentName).toBeUndefined();
  });

  it("distinguishes recorded parents from missing, absent, and invalid parents", () => {
    const orphan = span("orphan", "outside", "agent.chat");
    const root = span("root", "", "agent.chat");
    const child = span("child", "root", "sqlite.task.one");
    const sibling = span("sibling", "root", "sqlite.task.two");
    const self = span("self", "self", "agent.chat");
    const a = span("a", "b", "agent.chat");
    const b = span("b", "a", "agent.chat");
    const data = trace([orphan, root, child, sibling, self, a, b]);
    const flow = buildFlow(data);
    expect(flow.parents.get("orphan")).toBeUndefined();
    expect(recordedParent(orphan, data, flow)).toEqual({ state: "missing", id: "outside" });
    expect(recordedParent(root, data, flow)).toEqual({ state: "none" });
    expect(recordedParent(child, data, flow)).toEqual({ state: "recorded", span: root });
    expect(flow.owner.get(child.id)).toBe(flow.owner.get(sibling.id));
    expect(recordedParent(self, data, flow)).toEqual({ state: "invalid", id: "self" });
    expect(recordedParent(a, data, flow)).toEqual({ state: "invalid", id: "b" });
    expect(recordedParent(b, data, flow)).toEqual({ state: "invalid", id: "a" });
    const rootOnly = { ...trace([child]), root_span: root };
    expect(recordedParent(child, rootOnly, buildFlow(rootOnly))).toEqual({ state: "recorded", span: root });
  });

  it("preserves a direct recorded parent when only its ancestry contains a cycle", () => {
    const a = span("a", "b", "agent.chat");
    const b = span("b", "a", "agent.chat");
    const child = span("child", "a", "llm.call");
    const data = trace([a, b, child]);
    const parent = recordedParent(child, data, buildFlow(data));
    expect(parent.state).toBe("recorded");
    if (parent.state === "recorded") {
      expect(parent.span.id).toBe("a");
      expect(parent.hiddenByCycle).toBe(true);
    }
  });

  it("reveals a disconnected cycle descendant through its recorded input", () => {
    const a = span("a", "b", "agent.chat");
    const b = span("b", "a", "agent.chat");
    const child = span("child", "a", "llm.call", { "input.value": "request" });
    const flow = buildFlow(trace([a, b, child]), new Set(), "all");
    const branches = new Set<string>();
    revealFlowPath(flow, child.id, branches);
    const projected = discloseFlow(flow, "span:a", branches, true).flow;
    expect(projected.nodes.map((n) => n.id)).toContain("span:child");
    expect(projected.edges).toContainEqual(expect.objectContaining({ from: "input", to: "span:child", rel: "data" }));
  });

  it("reveals a disconnected cycle descendant with an incoming recorded tool link", () => {
    const request = { ...span("request", "", "llm.call", { "session.id": "s", "loom.llm.tool_calls.ids": '["call_1"]' }), start_time_us: 0, end_time_us: 5 };
    const a = span("a", "b", "agent.chat");
    const b = span("b", "a", "agent.chat");
    const child = { ...span("child", "a", "agent.tool_execution", { "session.id": "s", "gen_ai.tool.call.id": "call_1" }), start_time_us: 100 };
    const flow = buildFlow(trace([request, a, b, child]), new Set(), "all");
    expect(flow.edges).toContainEqual(expect.objectContaining({ from: "span:request", to: "span:child", kind: "link" }));
    const branches = new Set<string>();
    revealFlowPath(flow, child.id, branches);
    const projected = discloseFlow(flow, "span:request", branches, true).flow;
    expect(projected.nodes.map((n) => n.id)).toContain("span:child");
  });

  it("does not group operations with different recorded parents as siblings", () => {
    t = 0;
    const root = span("root", "", "agent.chat");
    const agent = span("agent", "root", "agent.chat");
    const first = span("first", "root", "sqlite.task.one");
    const second = span("second", "agent", "sqlite.task.two");
    const flow = buildFlow(trace([root, agent, first, second]));
    expect(flow.nodes.some((n) => n.kind === "group" && n.members?.some((s) => s.id === "first") && n.members.some((s) => s.id === "second"))).toBe(false);
  });

  it("does not claim trace completion or return from successful child spans and recorded output", () => {
    t = 0;
    const root = { ...span("root", "", "agent.chat"), end_time_us: null, duration_us: null };
    const child = span("child", "root", "llm.call", { "output.value": "partial" }, "ok");
    const flow = buildFlow(trace([root, child]), new Set(), "all");
    expect(flow.status).toBe("no-errors");
    expect(flow.nodes.find((n) => n.id === "output")?.span?.id).toBe("child");
    expect(flow.nodes.find((n) => n.id === "output")?.ending).toBe("consumer-unknown");
    expect(flow.nodes.find((n) => n.id === "output")?.label).toBe("Recorded output");
    const closed = { ...root, status: "ok", end_time_us: 0 };
    expect(buildFlow(trace([closed, child])).status).toBe("no-errors");
    const failed = { ...child, status: "error" };
    const failedFlow = buildFlow(trace([root, failed]));
    expect(failedFlow.status).toBe("failed");
    expect(failedFlow.errors).toBe(1);
  });

  it("orders the main-line starts across nested and overlapping branches without losing containment", () => {
    t = 0;
    const root = { ...span("root", "", "agent.chat"), start_time_us: 0, end_time_us: 200 };
    const child = { ...span("child", "root", "llm.call"), start_time_us: 10, end_time_us: 150 };
    const nested = { ...span("nested", "child", "llm.call"), start_time_us: 100, end_time_us: 140 };
    const sibling = { ...span("sibling", "root", "llm.call"), start_time_us: 20, end_time_us: 120 };
    const tied = { ...span("tied", "root", "llm.call"), start_time_us: 20, end_time_us: 25 };
    const data = trace([nested, tied, child, root, sibling]);
    for (const level of ["overview", "operations", "all"] as const) {
      const flow = buildFlow(data, new Set(), level);
      const spine = flow.nodes.filter((n) => n.row === 0 && n.kind === "span").sort((a, b) => a.col - b.col);
      expect(spine.map((n) => n.span!.start_time_us)).toEqual([0, 10, 20, 20, 100]);
      for (const [parent, childId] of [["root", "child"], ["child", "nested"], ["root", "sibling"], ["root", "tied"]]) {
        expect(flow.edges).toContainEqual(expect.objectContaining({ from: `span:${parent}`, to: `span:${childId}`, rel: "contains" }));
      }
    }
  });

  it("orders equal start times by the server's recorded span order, not by span ID", () => {
    t = 0;
    const root = { ...span("z-root", "", "agent.chat"), start_time_us: 10 };
    const child = { ...span("a-child", "z-root", "llm.call"), start_time_us: 10 };
    const other = { ...span("m-other", "z-root", "llm.call"), start_time_us: 10 };
    const flow = buildFlow(trace([root, child, other]), new Set(), "all");
    const spine = flow.nodes.filter((n) => n.row === 0 && n.kind === "span").sort((a, b) => a.col - b.col);
    expect(spine.map((n) => n.span!.id)).toEqual(["z-root", "a-child", "m-other"]);
  });

  it("keeps the recorded root in the trace summary even when a tied child sorts first", () => {
    const root = { ...span("z", "", "agent.root"), start_time_us: 10 };
    const child = { ...span("a", "z", "llm.child"), start_time_us: 10 };
    const data = { ...trace([child, root]), root_span: root };
    const flow = buildFlow(data, new Set(), "all");
    expect(flow.nodes.find((n) => n.kind === "span")?.id).toBe("span:a");
    expect(flowRootSpan(data, flow)).toEqual(root);
    expect(flowRootSpan(trace([child, root]), flow)).toEqual(root);
  });

  it("keeps recorded input and output attached to the same spans when start order changes", () => {
    t = 0;
    const root = { ...span("root", "", "agent.chat"), start_time_us: 0 };
    const child = { ...span("child", "root", "llm.call"), start_time_us: 10 };
    const nested = { ...span("nested", "child", "llm.call", { "input.value": "nested input", "output.value": "partial" }), start_time_us: 100 };
    const sibling = { ...span("sibling", "root", "llm.call", { "input.value": "sibling input", "output.value": "final" }), start_time_us: 20 };
    const flow = buildFlow(trace([root, child, nested, sibling]), new Set(), "all");
    expect(flow.nodes.find((n) => n.id === "input")?.span?.id).toBe("nested");
    expect(flow.nodes.find((n) => n.id === "output")?.span?.id).toBe("sibling");
    expect(flow.edges).toContainEqual(expect.objectContaining({ from: "input", to: "span:nested", rel: "data" }));
    expect(flow.edges).not.toContainEqual(expect.objectContaining({ from: "input", to: "span:root", rel: "data" }));
    expect(flow.edges).toContainEqual(expect.objectContaining({ from: "span:sibling", to: "output", rel: "data" }));
    expect(flow.edges).not.toContainEqual(expect.objectContaining({ from: "span:nested", to: "output", rel: "data" }));
  });

  it("does not interpret different recorded agent identities as delegation", () => {
    t = 0;
    const data = trace([
      span("root", "", "agent.chat", { "agent.name": "a" }),
      span("child", "root", "agent.chat", { "agent.name": "b" }),
      span("one", "child", "sqlite.task.one", { "agent.name": "c" }),
      span("two", "child", "sqlite.task.two", { "agent.name": "d" }),
    ]);
    for (const level of ["overview", "operations", "all"] as const) {
      const full = buildFlow(data, new Set(), level);
      expect(full.edges).toContainEqual(expect.objectContaining({ from: "span:root", to: "span:child", rel: "contains" }));
      expect(full.edges.map((e) => e.rel)).not.toContain("delegates");
      const disclosed = discloseFlow(full, "span:root", new Set(full.nodes.map((n) => n.id)), true);
      expect(disclosed.flow.edges.map((e) => e.rel)).not.toContain("delegates");
      expect(disclosed.flow.edges).toContainEqual(expect.objectContaining({ from: "span:root", to: "span:child", rel: "contains" }));
    }
    const expanded = buildFlow(data, new Set(["group:one"]), "operations");
    const disclosed = discloseFlow(expanded, "span:root", new Set(expanded.nodes.map((n) => n.id)), true);
    expect(disclosed.flow.edges.map((e) => e.rel)).not.toContain("delegates");
    expect(disclosed.flow.edges).toContainEqual(expect.objectContaining({ from: "span:child", to: "group:one", rel: "contains" }));
  });

  it("puts agent and LLM spans on the main line in start order and branches tools off the latest stop", () => {
    t = 0;
    const f = buildFlow(trace([
      span("a", "", "agent.chat", {}, "ok"),
      span("l1", "a", "llm.completion"),
      span("tool", "a", "agent.tool_execution", { "openinference.span.kind": "TOOL" }),
      span("l2", "a", "llm.completion"),
    ]));
    expect(f.nodes.filter((n) => n.row === 0).sort((x, y) => x.col - y.col).map((n) => n.id)).toEqual(["span:a", "span:l1", "span:l2"]);
    const tool = f.nodes.find((n) => n.id === "span:tool")!;
    expect(tool.row).not.toBe(0);
    expect(f.edges).toContainEqual({ from: "span:l1", to: "span:tool", kind: "branch", rel: "order" });
    expect(f.edges).toContainEqual({ from: "span:a", to: "span:l1", kind: "sequence", rel: "contains" });
    expect(tool.parentName).toBe("agent.chat");
    expect(f.status).toBe("no-errors");
  });

  it("invents no Input, Output or Result stops without recorded values", () => {
    t = 0;
    const bare = buildFlow(trace([span("a", "", "agent.chat"), span("x", "a", "agent.tool_execution", { "openinference.span.kind": "TOOL" })]));
    expect(ids(bare)).toEqual(["span:a", "span:x"]);
    expect(bare.status).toBe("no-errors");
    t = 0;
    const full = buildFlow(trace([
      span("a", "", "agent.chat", { "input.value": "hi", "output.value": "bye" }),
      span("x", "a", "agent.tool_execution", { "openinference.span.kind": "TOOL", "output.value": "42" }),
    ]));
    expect(ids(full)).toEqual(["input", "span:a", "span:x", "result:x", "output"]);
    expect(full.start).toBe("input");
  });

  it("folds repeated plumbing into one counted stop that expands", () => {
    t = 0;
    const spans = [
      span("a", "", "agent.chat"),
      span("q1", "a", "sqlite.graph_memory.get_entity"),
      span("q1c", "q1", "sqlite.graph_memory.recall"),
      span("q2", "a", "sqlite.graph_memory.update_entity", {}, "error"),
      span("q3", "a", "sqlite.graph_memory.remember"),
    ];
    const folded = buildFlow(trace(spans));
    const g = folded.nodes.find((n) => n.kind === "group")!;
    expect(g.label).toBe("sqlite.graph_memory ×3");
    expect(g.hidden).toBe(4);
    expect(g.status).toBe("error");
    expect(folded.nodes.some((n) => n.id === "span:q2")).toBe(false);
    const open = buildFlow(trace(spans), new Set([g.id]));
    expect(open.nodes.find((n) => n.id === g.id)?.expanded).toBe(true);
    expect(["span:q1", "span:q1c", "span:q2", "span:q3"].every((id) => open.nodes.some((n) => n.id === id))).toBe(true);
    expect(open.errors).toBe(1);
    expect(open.status).toBe("failed");
  });

  it("never stacks two stops on the same cell", () => {
    t = 0;
    const spans = [span("a", "", "agent.chat")];
    for (let i = 0; i < 6; i++) spans.push(span(`x${i}`, "a", "agent.tool_execution", { "openinference.span.kind": "TOOL", "output.value": "v" }));
    const f = buildFlow(trace(spans));
    const cells = f.nodes.map((n) => `${n.col},${n.row}`);
    expect(new Set(cells).size).toBe(cells.length);
    expect(f.minRow).toBeLessThan(0);
    expect(f.maxRow).toBeGreaterThan(0);
  });

  it("survives parent cycles and an empty trace", () => {
    expect(buildFlow(trace([])).nodes).toEqual([]);
    t = 0;
    const f = buildFlow(trace([span("a", "b", "agent.chat"), span("b", "a", "llm.completion")]));
    expect(f.nodes.length).toBe(2);
  });
});

describe("flow semantics", () => {
  const example = () => {
    t = 0;
    return trace([
      span("loop", "", "agent.conversation_loop"),
      span("req", "loop", "llm.completion", { "loom.llm.role": "agent", "loom.llm.tool_calls.names": '["shared_memory_read"]' }),
      span("tool", "loop", "agent.tool_execution", { "openinference.span.kind": "TOOL", "tool.name": "shared_memory_read", "gen_ai.tool.call.id": "toolu_1", "output.value": '{"found":false}' }),
      span("get", "tool", "shared_memory.get", { "loom.key": "k" }),
      span("next", "loop", "llm.completion", { "loom.llm.role": "agent", "input.value": 'tool: {"found":false}' }),
    ]);
  };

  it("labels from recorded attributes and keeps a returned result without a recorded consumer as unknown", () => {
    const f = buildFlow(example());
    const tool = f.nodes.find((n) => n.id === "span:tool")!;
    expect(tool.label).toBe("shared_memory_read");
    expect(tool.name).toBe("agent.tool_execution");
    expect(f.nodes.find((n) => n.id === "result:tool")?.ending).toBe("consumer-unknown");
    expect(f.edges.some((e) => e.kind === "link")).toBe(false);
  });

  it("does not turn a call ID in replayable LLM input history into a consumed result", () => {
    const tr = example();
    tr.spans[4].attributes["llm.input_messages.1.message.tool_call_id"] = "toolu_1";
    const f = buildFlow(tr);
    expect(f.nodes.find((n) => n.id === "result:tool")?.ending).toBe("consumer-unknown");
    expect(f.edges.some((e) => e.kind === "link")).toBe(false);
  });

  it("switches disclosure levels without losing failure counts", () => {
    t = 0;
    const tr = trace([
      span("a", "", "agent.chat"),
      span("s1", "a", "session_store.save_message"),
      span("s2", "a", "sqlite.task.get", {}, "error"),
      span("s3", "a", "session_store.save_message"),
    ]);
    const over = buildFlow(tr, new Set(), "overview");
    const g = over.nodes.find((n) => n.kind === "group")!;
    expect(g.failures).toBe(1);
    expect(g.status).toBe("error");
    expect(hiddenBy(over, "s2")).toBe(g.id);
    expect(over.failed).toEqual(["s2"]);
    const all = buildFlow(tr, new Set(), "all");
    expect(all.nodes.some((n) => n.kind === "group")).toBe(false);
    expect(all.nodes.find((n) => n.id === "span:s2")?.ending).toBe("failed");
  });

  it("relates a selected stop to its recorded ancestors and direct edges only", () => {
    const f = buildFlow(example(), new Set(), "all");
    const r = flowRelated(f, "span:get");
    expect([...r.nodes].sort()).toEqual(["span:get", "span:loop", "span:tool"]);
    expect(r.nodes.has("span:next")).toBe(false);
  });

  it("preserves recorded containment separately from placement and selection order", () => {
    t = 0;
    const f = buildFlow(trace([
      span("root", "", "agent.chat"),
      span("first", "root", "llm.first"),
      span("tool", "root", "agent.tool_execution", { "openinference.span.kind": "TOOL" }),
      span("second", "root", "llm.second"),
      span("nested", "first", "llm.nested"),
    ]), new Set(), "all");
    for (const [parent, child] of [["root", "first"], ["root", "tool"], ["root", "second"], ["first", "nested"]]) {
      expect(f.edges).toContainEqual(expect.objectContaining({ from: `span:${parent}`, to: `span:${child}`, rel: "contains" }));
    }
    const related = flowRelated(f, "span:root");
    expect(related.nodes).toEqual(new Set(["span:root", "span:first", "span:tool", "span:second"]));
    expect([...related.edges].every((i) => f.edges[i].rel !== "order")).toBe(true);
    expect(flowRelated(f, "span:first").nodes.has("span:second")).toBe(false);
  });

  it("keeps collapsed groups connected to their recorded parent without duplicating edges", () => {
    t = 0;
    const f = buildFlow(trace([
      span("root", "", "agent.chat"),
      span("llm", "root", "llm.first"),
      span("one", "root", "sqlite.task.one"),
      span("two", "root", "sqlite.task.two"),
    ]));
    const group = f.owner.get("one")!;
    expect(f.owner.get("two")).toBe(group);
    expect(f.edges.filter((e) => e.from === "span:root" && e.to === group && e.rel === "contains")).toHaveLength(1);
    expect(flowRelated(f, "span:root").nodes.has(group)).toBe(true);
  });

  it("marks only a missing end time as open, not an explicitly recorded end of 0", () => {
    t = 0;
    const tr = trace([
      span("a", "", "agent.chat"),
      { ...span("open", "a", "llm.completion"), end_time_us: null, duration_us: null },
      { ...span("epoch", "a", "llm.completion"), end_time_us: 0, duration_us: null },
    ]);
    const f = buildFlow(tr, new Set(), "all");
    expect(f.nodes.find((n) => n.id === "span:open")?.ending).toBe("open");
    expect(f.nodes.find((n) => n.id === "span:epoch")?.ending).not.toBe("open");
  });
});

describe("progressive flow disclosure", () => {
  it("opens one recorded level at a time and preserves independent branch state", () => {
    t = 0;
    const full = buildFlow(trace([
      span("root", "", "agent.chat"),
      span("left", "root", "llm.left"),
      span("right", "root", "llm.right"),
      span("deep", "left", "llm.deep"),
      span("other", "right", "llm.other"),
    ]), new Set(), "all");
    const root = "span:root", left = "span:left", right = "span:right";
    const collapsed = discloseFlow(full, root, new Set());
    expect(ids(collapsed.flow)).toEqual([root]);
    expect(collapsed.continuation.get(root)).toEqual({ state: "collapsed", count: 2 });
    const first = discloseFlow(full, root, new Set([root]));
    expect(new Set(ids(first.flow))).toEqual(new Set([root, left, right]));
    expect(first.flow.edges.every((e) => e.rel !== "order")).toBe(true);
    const deeper = discloseFlow(full, root, new Set([root, left, right]));
    expect(new Set(ids(deeper.flow))).toEqual(new Set([root, left, right, "span:deep", "span:other"]));
    const leftCollapsed = discloseFlow(full, root, new Set([root, right]));
    expect(new Set(ids(leftCollapsed.flow))).toEqual(new Set([root, left, right, "span:other"]));
    expect(leftCollapsed.continuation.get("span:other")?.state).toBe("terminal");
    expect(new Set(ids(deeper.flow)).size).toBe(deeper.flow.nodes.length);
  });

  it("shows unknown continuations rather than treating them as terminal", () => {
    const s = { ...span("open", "", "agent.chat"), end_time_us: null };
    const full = buildFlow(trace([s]), new Set(), "all");
    expect(discloseFlow(full, "span:open", new Set()).continuation.get("span:open")?.state).toBe("unknown");
  });

  it("reveals folded members only when their group expands, preserving failures", () => {
    t = 0;
    const data = trace([
      span("root", "", "agent.chat"),
      span("a", "root", "sqlite.graph_memory.one", {}, "error"),
      span("b", "root", "sqlite.graph_memory.two"),
    ]);
    const folded = buildFlow(data);
    const group = folded.nodes.find((n) => n.kind === "group")!;
    const rootOpen = discloseFlow(folded, "span:root", new Set(["span:root"]));
    expect(rootOpen.continuation.get(group.id)).toEqual({ state: "collapsed", count: 2 });
    expect(rootOpen.flow.nodes.find((n) => n.id === group.id)?.failures).toBe(1);
    const full = buildFlow(data, new Set([group.id]));
    const opened = discloseFlow(full, "span:root", new Set(["span:root", group.id]));
    expect(new Set(ids(opened.flow))).toEqual(new Set(["span:root", group.id, "span:a", "span:b"]));
    expect(opened.flow.edges.filter((e) => e.rel === "membership")).toHaveLength(2);
  });

  it("uses recorded parents rather than chronology and keeps input upstream", () => {
    t = 0;
    const full = buildFlow(trace([
      span("root", "", "agent.chat", { "input.value": "request" }),
      span("llm", "root", "llm.completion"),
      span("tool", "root", "agent.tool_execution", { "openinference.span.kind": "TOOL" }),
    ]), new Set(), "all");
    const root = discloseFlow(full, "span:root", new Set(["span:root"]));
    expect(new Set(ids(root.flow))).toEqual(new Set(["span:root", "span:llm", "span:tool"]));
    expect(root.flow.edges).toContainEqual(expect.objectContaining({ from: "span:root", to: "span:tool", rel: "contains" }));
    expect(root.flow.edges.some((e) => e.from === "span:llm" && e.to === "span:tool")).toBe(false);
    const all = discloseFlow(full, "span:root", new Set(full.nodes.map((n) => n.id)), true);
    expect(all.flow.edges).toContainEqual(expect.objectContaining({ from: "input", to: "span:root", rel: "data" }));
  });

  it("can expose disconnected recorded roots without inventing a connecting edge", () => {
    t = 0;
    const full = buildFlow(trace([
      span("root", "", "agent.chat"),
      span("orphan", "missing", "agent.chat"),
      span("failed", "orphan", "llm.call", {}, "error"),
    ]), new Set(), "all");
    const projected = discloseFlow(full, "span:root", new Set(["span:orphan"]), true);
    expect(new Set(ids(projected.flow))).toEqual(new Set(["span:root", "span:orphan", "span:failed"]));
    expect(projected.flow.edges).toEqual([expect.objectContaining({ from: "span:orphan", to: "span:failed", rel: "contains" })]);
  });
});

describe("session conversation and tool-call facts", () => {
  it("groups history into turns, keeps timestamps and reports only recorded tool calls and cost", () => {
    const turns = conversationTurns([
      { role: "system", content: "rules", timestamp: 1 },
      { role: "user", content: "find x", timestamp: 100 },
      { role: "assistant", content: "", timestamp: 101, tool_calls: [{ name: "search", args_json: "{}", result_json: "[]", duration_ms: 3, success: true, error: "" }] },
      { role: "tool", content: "[]", timestamp: 102 },
      { role: "assistant", content: "found x", timestamp: 103, cost: { total_cost_usd: 0.5, llm_cost: { total_tokens: 40, input_tokens: 30, output_tokens: 10 } } },
      { role: "user", content: "thanks" },
    ]);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ at: 100, query: "find x", reply: "found x", toolResults: ["[]"], tokens: 40, costUsd: 0.5 });
    expect(turns[0].toolCalls.map((c) => c.name)).toEqual(["search"]);
    expect(turns[1]).toMatchObject({ at: 0, query: "thanks", reply: "", tokens: null, costUsd: null });
    // Live Loom today: timestamps only.
    expect(historyExtras([{ role: "user", content: "a", timestamp: 5 }])).toEqual({ toolCalls: false, cost: false, timestamps: true });
  });

  it("reads a tool span's recorded arguments, result and outcome without inventing them", () => {
    const tool = span("x", "p", "agent.tool_execution", { "tool.name": "shell_execute", "input.value": '{"cmd":"ls"}', "output.value": "ok", "loom.success": "false" });
    expect(toolCallFacts(tool, true)).toEqual({ name: "shell_execute", args: '{\n  "cmd": "ls"\n}', result: "ok", outcome: "failed" });
    // WP01 N2: no output.value means no result was recorded (null), not an empty result ("").
    expect(toolCallFacts(span("y", "p", "sqlite.task.get"), true)).toEqual({ name: "sqlite.task.get", args: null, result: null, outcome: "" });
    expect(toolCallFacts(span("empty-input", "p", "agent.tool_execution", { "input.value": "" }), true)?.args).toBe("");
    expect(toolCallFacts(span("e", "p", "agent.tool_execution", { "tool.name": "noop", "output.value": "" }), true)?.result).toBe("");
    expect(toolCallFacts(span("z", "p", "llm.completion"), false)).toBeNull();
    expect(prettyJson("{bad")).toBe("{bad");
  });
});

describe("WP01 telemetry fidelity: unknown is not zero, empty is not missing", () => {
  it("leaves turn cost unknown when a cost object has no total, and keeps an explicit zero", () => {
    const [noTotal] = conversationTurns([
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2, cost: { total_cost_usd: null, llm_cost: null } },
    ]);
    expect(noTotal).toMatchObject({ costUsd: null, costIncomplete: true, tokens: null });
    const [zero] = conversationTurns([
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2, cost: { total_cost_usd: 0, llm_cost: { total_tokens: 0, input_tokens: 0, output_tokens: 0 } } },
    ]);
    expect(zero).toMatchObject({ costUsd: 0, costIncomplete: false, tokens: 0 });
    const [partial] = conversationTurns([
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2, cost: { total_cost_usd: 0.25 } },
      { role: "assistant", content: "b", timestamp: 3, cost: { total_cost_usd: null } },
    ]);
    expect(partial).toMatchObject({ costUsd: 0.25, costIncomplete: true });
    // Replaced: this asserted `false`, describing a recorded-but-incomplete cost object as absent.
    expect(historyExtras([{ role: "assistant", content: "a", cost: { total_cost_usd: null } }]).cost).toBe(true);
    expect(historyExtras([{ role: "assistant", content: "a", cost: { total_cost_usd: 0 } }]).cost).toBe(true);
    expect(historyExtras([{ role: "assistant", content: "a" }, { role: "assistant", content: "b", cost: null }]).cost).toBe(false);
  });

  it("labels a turn's cost as not reported, partial or an explicit zero, never as absent or $0 when unknown", () => {
    const turn = (msgs: HistoryMessage[]) => conversationTurns([{ role: "user", content: "q", timestamp: 1 }, ...msgs])[0];
    expect(turnCostLabel(turn([{ role: "assistant", content: "a", timestamp: 2, cost: { total_cost_usd: null, llm_cost: null } }]))).toBe("Cost not reported");
    expect(turnCostLabel(turn([{ role: "assistant", content: "a", timestamp: 2, cost: { total_cost_usd: 0 } }]))).toBe("$0.0000");
    expect(turnCostLabel(turn([
      { role: "assistant", content: "a", timestamp: 2, cost: { total_cost_usd: 0.25 } },
      { role: "assistant", content: "b", timestamp: 3, cost: { total_cost_usd: null } },
    ]))).toBe("$0.2500 (partial)");
    expect(turnCostLabel(turn([{ role: "assistant", content: "a", timestamp: 2 }]))).toBeNull();
  });

  it("sums only sessions with a recorded cost (explicit 0 included) and counts the rest as uncosted", () => {
    expect(sessionCostTotal([{ total_cost_usd: 0 }, { total_cost_usd: 1.5 }, { total_cost_usd: null }, {}])).toEqual({ total: 1.5, uncosted: 2 });
    expect(sessionCostTotal([{ total_cost_usd: 0 }])).toEqual({ total: 0, uncosted: 0 });
  });

  it("keeps a recorded empty tool result distinct from no result", () => {
    const [turn] = conversationTurns([
      { role: "user", content: "q", timestamp: 1 },
      { role: "tool", content: "", timestamp: 2 },
      { role: "tool", content: "rows", timestamp: 3 },
    ]);
    expect(turn.toolResults).toEqual(["", "rows"]);
  });

  it("keeps a missing or null tool message content as no result, distinct from a recorded empty one", () => {
    const [turn] = conversationTurns([
      { role: "user", content: "q", timestamp: 1 },
      { role: "tool", timestamp: 2 } as unknown as HistoryMessage,
      { role: "tool", content: null, timestamp: 3 },
      { role: "tool", content: "", timestamp: 4 },
      { role: "tool", content: "rows", timestamp: 5 },
    ]);
    expect(turn.toolResults).toEqual([null, null, "", "rows"]);
    expect(turn.toolResults.map(toolResultView)).toEqual([
      { text: null, hint: "No result recorded." },
      { text: null, hint: "No result recorded." },
      { text: null, hint: "Recorded an empty result." },
      { text: "rows", hint: null },
    ]);
  });
});

describe("one trace view", () => {
  // The Graph shows a trace at the overview level only. Opening every folded
  // group ("Expand all") must reveal exactly the spans the former "All spans"
  // level showed, so dropping the level switch loses nothing.
  it("Expand all at the overview level shows every span the All spans level showed", () => {
    const root = span("root", "", "server.StreamWeave");
    const chat = span("chat", root.id, "agent.chat_with_progress");
    const spans = [
      root, chat,
      span("save1", chat.id, "session_store.save_message"),
      span("save2", chat.id, "session_store.save_message"),
      span("recall", chat.id, "graph_memory.recall"),
      span("q1", "recall", "sqlite.graph_memory.search_entities"),
      span("q2", "recall", "sqlite.graph_memory.list_entities"),
      span("llm", chat.id, "llm.completion"),
      span("tool", chat.id, "agent.tool_execution"),
      span("task", "tool", "task_manager.close"),
      span("bus", "tool", "bus.publish"),
    ];
    const t = trace(spans);
    const everyGroup = new Set(spans.map((s) => `group:${s.id}`));
    const allLevel = buildFlow(t, new Set(), "all");
    const expanded = buildFlow(t, everyGroup, "overview");
    const shown = (f: ReturnType<typeof buildFlow>) => spans.filter((s) => f.owner.get(s.id) === `span:${s.id}`).map((s) => s.id).sort();
    expect(shown(allLevel)).toEqual(spans.map((s) => s.id).sort());
    expect(shown(expanded)).toEqual(shown(allLevel));
    // Folded, the internal steps sit in groups and no span is lost.
    const folded = buildFlow(t, new Set(), "overview");
    expect(folded.nodes.some((n) => n.kind === "group")).toBe(true);
    expect(spans.every((s) => folded.owner.has(s.id))).toBe(true);
  });
});
