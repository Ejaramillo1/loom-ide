import { describe, expect, it } from "vitest";
import type { Trace, TraceSpan } from "./api";
import { classifySpanError, classifyTrajectoryError, focusGraph, initialSpanCollapse, inspectSpan, layoutGraph, projectSpans, projectTrajectory } from "./execution-graph";
import type { TraceEvent, TraceMeta } from "./trajectory";

const span = (id: string, parent: string, start: number, end: number, extra: Partial<TraceSpan> = {}): TraceSpan => ({
  id, parent_id: parent, name: id, start_time_us: start, end_time_us: end, duration_us: end - start, status: "ok", attributes: {}, ...extra,
});
const trace = (spans: TraceSpan[]): Trace => ({ id: "t", session_id: "s", spans, total_duration_ms: 1 });

const ev = (seq: string, type: string, data: Record<string, unknown>): TraceEvent => ({
  eventId: `trj:${seq}`, sourceSeq: seq, eventType: type, occurredAtMs: "1",
  eventJson: JSON.stringify({ type, seq: Number(seq), data }), contentHash: seq,
});
const meta = (inherited = "0"): TraceMeta => ({
  project: "p", traceId: "trj", rootTraceId: "trj", sourceSessionId: "s", nextSeq: "9", headerJson: "{}", inheritedEventCount: inherited,
});

describe("projectSpans", () => {
  it("builds the parent tree, makes orphans roots and cuts cycles", () => {
    const g = projectSpans(trace([span("root", "", 0, 100), span("child", "root", 10, 50), span("orphan", "gone", 60, 70), span("a", "b", 1, 2), span("b", "a", 3, 4)]));
    expect(g.nodes.find((n) => n.id === "child")?.parent).toBe("root");
    expect(g.nodes.find((n) => n.id === "orphan")?.parent).toBeUndefined();
    expect(g.nodes.map((n) => n.id).sort()).toEqual(["a", "b", "child", "orphan", "root"]);
    expect(g.edges).toContainEqual({ from: "root", to: "child", kind: "child" });
  });

  it("orders equal start times by recorded span order, not by span ID", () => {
    const g = projectSpans(trace([span("z", "", 10, 20), span("m", "z", 10, 12), span("a", "z", 10, 15)]));
    expect(g.nodes.map((n) => n.id)).toEqual(["z", "m", "a"]);
  });

  it("dedupes repeated span IDs by identity and reports them", () => {
    const g = projectSpans(trace([span("dup", "", 0, 10), span("dup", "", 5, 6, { status: "ERROR" }), span("other", "", 20, 30)]));
    expect(g.duplicates).toEqual(["dup"]);
    expect(g.nodes.map((n) => n.id)).toEqual(["dup", "other"]);
    expect(g.nodes.find((n) => n.id === "dup")?.status).toBe("ok");
  });

  it("places spans in parent-depth columns regardless of their timing", () => {
    const g = projectSpans(trace([span("root", "", 0, 1000), span("x", "root", 0, 400), span("y", "root", 100, 500), span("z", "root", 600, 1000), span("nested", "x", 150, 160)]));
    const at = new Map(layoutGraph(g).placed.map((p) => [p.node.id, p]));
    expect(at.get("root")!.x).toBeLessThan(at.get("x")!.x);
    expect(at.get("x")!.x).toBe(at.get("y")!.x);
    expect(at.get("nested")!.x).toBeGreaterThan(at.get("x")!.x);
    expect(new Set(["x", "y", "z"].map((id) => at.get(id)!.y)).size).toBe(3);
    // The visible hierarchy never uses a millisecond scale.
    expect(layoutGraph(g).pxPerUnit).toBe(0);
  });

  it("opens only the first generation on entry and discloses deeper spans step by step", () => {
    const data = trace([span("r", "", 0, 40), span("a", "r", 1, 30), span("b", "a", 2, 25), span("c", "b", 3, 4), span("orphan", "gone", 1, 5)]);
    const folded = initialSpanCollapse(data);
    expect([...folded].sort()).toEqual(["a", "b"]);
    const initial = projectSpans(data, folded);
    expect(initial.nodes.map((n) => n.id)).toEqual(["r", "a", "orphan"]);
    folded.delete("a");
    expect(projectSpans(data, folded).nodes.map((n) => n.id)).toEqual(["r", "a", "b", "orphan"]);
  });

  it("shows invalid recorded parents as disconnected roots without invented links", () => {
    const g = projectSpans(trace([span("r", "", 0, 10), span("good", "r", 1, 9), span("orphan", "absent", 2, 4), span("self", "self", 2, 4), span("a", "b", 4, 6), span("b", "a", 5, 7)]));
    expect(g.nodes.find((n) => n.id === "orphan")).toMatchObject({ parentIssue: "missing", recordedParent: "absent", parent: undefined });
    expect(g.nodes.find((n) => n.id === "self")).toMatchObject({ parentIssue: "self", recordedParent: "self", parent: undefined });
    expect(g.nodes.find((n) => n.id === "a")).toMatchObject({ parentIssue: "cycle", parent: undefined });
    expect(g.edges).toEqual([{ from: "r", to: "good", kind: "child" }]);
    expect(new Set(layoutGraph(g).placed.map((p) => p.node.id)).size).toBe(g.nodes.length);
  });

  it("lays out large real-shaped branched traces without collisions or invented edges", () => {
    const spans = [span("root", "", 0, 100000)];
    for (let i = 0; i < 150; i++) spans.push(span("s" + i, i < 30 ? "root" : "s" + (i % 30), 100 + i, 200 + i));
    const g = projectSpans(trace(spans));
    const placed = layoutGraph(g).placed;
    expect(placed).toHaveLength(151);
    expect(new Set(placed.map((p) => p.node.id)).size).toBe(151);
    expect(g.edges).toHaveLength(150);
    const perColumn = new Map<number, number[]>();
    for (const p of placed) perColumn.set(p.x, [...(perColumn.get(p.x) ?? []), p.y]);
    for (const ys of perColumn.values()) expect(new Set(ys).size).toBe(ys.length);
  });

  it("collapses a subtree into its parent and reports the hidden count", () => {
    const spans = [span("root", "", 0, 100), span("c", "root", 1, 50), span("g", "c", 2, 3)];
    const g = projectSpans(trace(spans), new Set(["root"]));
    expect(g.nodes.map((n) => n.id)).toEqual(["root"]);
    expect(g.nodes[0]).toMatchObject({ collapsed: true, descendants: 2 });
  });

  it("marks failed spans as errors without inventing a kind", () => {
    expect(projectSpans(trace([span("r", "", 0, 1, { status: "ERROR" })])).nodes[0].kind).toBe("error");
  });
});

describe("projectTrajectory", () => {
  it("draws a mutually matched call and result as one bar and keeps every record", () => {
    const events = [
      ev("0", "turn/start", { turn: 1 }),
      ev("1", "tool/call", { turn: 1, step: 1, callId: "a", name: "grep" }),
      ev("2", "model/delta", { turn: 1 }),
      ev("3", "tool/result", { turn: 1, step: 1, message: { toolCallId: "a" } }),
    ];
    const g = projectTrajectory(events, meta());
    const bar = g.nodes.find((n) => n.records.length === 2)!;
    expect(bar).toMatchObject({ kind: "tool", start: 1, end: 4, records: ["trj:1", "trj:3"] });
    expect(g.nodes.flatMap((n) => n.records).sort()).toEqual(events.map((e) => e.eventId).sort());
    // The bar overlaps seq 2, so packing puts them in different lanes.
    const rows = layoutGraph(g).placed;
    expect(rows.find((p) => p.node.id === "trj:2")!.row).not.toBe(rows.find((p) => p.node.id === "trj:1")!.row);
  });

  it("does not pair ambiguous candidates", () => {
    const events = [
      ev("0", "tool/call", { turn: 1, step: 1, callId: "a" }),
      ev("1", "tool/result", { turn: 1, step: 1, message: { toolCallId: "a" } }),
      ev("2", "tool/result", { turn: 1, step: 1, message: { toolCallId: "a" } }),
    ];
    expect(projectTrajectory(events, meta()).nodes.every((n) => n.records.length === 1)).toBe(true);
  });

  it("collapses a turn into a named group and flags inherited records", () => {
    const events = [ev("0", "a", { turn: 1 }), ev("1", "b", { turn: 1 }), ev("2", "c", { turn: 2 })];
    const open = projectTrajectory(events, meta("1"));
    expect(open.groups).toEqual([{ id: "turn:1:trj:0", label: "Turn 1", collapsed: false, count: 2 }]);
    expect(open.nodes[0].inherited).toBe(true);
    expect(open.nodes[1].inherited).toBe(false);
    const closed = projectTrajectory(events, meta("1"), new Set(["turn:1:trj:0"]));
    expect(closed.nodes.map((n) => n.label)).toEqual(["Turn 1 · 2 records", "c · turn 2"]);
    expect(closed.nodes[0].records).toEqual(["trj:0", "trj:1"]);
  });

  it("is deterministic", () => {
    const events = [ev("0", "a", {}), ev("1", "b", {})];
    expect(projectTrajectory(events, meta())).toEqual(projectTrajectory(events, meta()));
  });
});

describe("focus and inspection", () => {
  it("narrows to one-hop neighbours like the Knowledge graph", () => {
    const g = projectSpans(trace([span("r", "", 0, 10), span("a", "r", 1, 2), span("b", "a", 1, 2), span("c", "r", 3, 4)]));
    expect(focusGraph(g, "a").nodes.map((n) => n.id).sort()).toEqual(["a", "b", "r"]);
    expect(focusGraph(g, null)).toBe(g);
  });

  it("retains the full recorded ancestor path for a focused nested span", () => {
    const g = projectSpans(trace([span("root", "", 0, 10), span("a", "root", 1, 9), span("b", "a", 2, 8), span("c", "b", 3, 7), span("other", "root", 1, 2)]));
    expect(focusGraph(g, "c").nodes.map((n) => n.id).sort()).toEqual(["a", "b", "c", "root"]);
  });

  it("shows attribute values verbatim and never invents an end time", () => {
    const s = span("r", "", 0, 0, { end_time_us: null, attributes: { "llm.input": "[REDACTED]", note: "<script>" } });
    const t = trace([s]);
    expect(inspectSpan(s, t, "Attributes")).toContain("llm.input: [REDACTED]");
    expect(inspectSpan(s, t, "Attributes")).toContain("<script>");
    expect(inspectSpan(s, t, "Timing")).toContain("No end time recorded");
  });

  it("reports an unrecorded duration instead of NaN or 0, and keeps events in Raw", () => {
    const s = span("r", "", 0, 50, { duration_us: null, events: [{ name: "custom.kind", timestamp_us: null, attributes: { deep: { x: 1 } } }] });
    const t = trace([s]);
    expect(inspectSpan(s, t, "Timing")).toContain("Recorded duration: not recorded");
    expect(inspectSpan({ ...s, duration_us: 0 }, t, "Timing")).toContain("Recorded duration: 0.000 ms");
    expect(JSON.parse(inspectSpan(s, t, "Raw")).events).toEqual([{ name: "custom.kind", timestamp_us: null, attributes: { deep: { x: 1 } } }]);
  });

  it("does not call a self-reference a parent or count the span as its own child", () => {
    const self = span("self", "self", 0, 10);
    const summary = inspectSpan(self, trace([self]), "Summary");
    expect(summary).toContain("Parent: self-reference (not a recorded parent)");
    expect(summary).toContain("0 direct child spans");
    // A cycle partner is a recorded parent by name, but not a child:
    // it is also an ancestor, so the count agrees with Relationships.
    const a = span("a", "b", 0, 10);
    const b = span("b", "a", 1, 2);
    const child = span("child", "a", 3, 4);
    const t = trace([a, b, child]);
    expect(inspectSpan(a, t, "Summary")).toContain("Parent: b");
    expect(inspectSpan(a, t, "Summary")).toContain("1 direct child span");
    expect(inspectSpan(a, t, "Summary")).not.toContain("2 direct child spans");
  });

  it("treats an explicit end time of 0 as recorded and an absent one as not recorded", () => {
    const absent = span("r", "", 40, 0, { end_time_us: null, duration_us: null });
    const epoch = span("r", "", 40, 0, { end_time_us: 0, duration_us: null });
    expect(inspectSpan(absent, trace([absent]), "Timing")).toContain("No end time recorded");
    const timing = inspectSpan(epoch, trace([epoch]), "Timing");
    expect(timing).not.toContain("No end time recorded");
    expect(timing).toContain("End time recorded as 0 µs (Unix epoch); no duration is derived from it.");
    expect(timing).toContain("Recorded duration: not recorded");
  });
});

describe("honest error states", () => {
  it("classifies trace failures without guessing", () => {
    expect(classifySpanError("Loom returned HTTP 404: no trace").state).toBe("missing");
    expect(classifySpanError("error sending request: Connection refused (os error 10061)").state).toBe("offline");
    expect(classifySpanError("Loom returned HTTP 403: forbidden").state).toBe("revoked");
    expect(classifySpanError("Loom returned HTTP 500: boom").state).toBe("error");
  });
  it("classifies trajectory failures, keeping integrity errors distinct", () => {
    expect(classifyTrajectoryError("Set LOOM_TRAJECTORY_GATEWAY_URL to the local Loom trajectory gateway.").state).toBe("unconfigured");
    expect(classifyTrajectoryError("Trajectory gateway unreachable.").state).toBe("offline");
    expect(classifyTrajectoryError("Trajectory HTTP 404").state).toBe("unsupported");
    expect(classifyTrajectoryError("Trajectory HTTP 401").state).toBe("revoked");
    expect(classifyTrajectoryError("Missing history").state).toBe("integrity");
    expect(classifyTrajectoryError("Conflicting event").state).toBe("integrity");
  });
});