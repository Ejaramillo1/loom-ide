import { describe, expect, it } from "vitest";
import type { ImportedTrace, ImportedTracePage, ImportedTraceQuery, Session, Trace, TraceSpan } from "./api";
import { describeIndexError, exactIndexedTrace, experimentReference, formatIndexedTraceDuration, formatRecordedDuration, formatTraceDuration, formatTraceNodeDuration, formatTraceSumDuration, linkSessions, liveTraceRootOnly, liveTraceSessionId, lookupIndexedTrace, normalizeTraceSource, recordedTraceDurationUs, recordedTraceScope } from "./trace-browser";

const indexed = (o: Partial<ImportedTrace>): ImportedTrace => ({ trace_id: "t", root_name: "", start_us: 0, duration_us: 0, span_count: 0, project: "", agent: "", session: "", has_error: false, referenced: false, ...o });

describe("opening an Executions trace on the graph", () => {
  it("uses only the recorded index metadata for its lineage", () => {
    expect(recordedTraceScope(indexed({ project: "p", agent: "a", session: "s" }))).toEqual({
      levels: [{ kind: "project", value: "p" }, { kind: "agent", value: "a" }, { kind: "session", value: "s" }], from: "session:s",
    });
    // A missing level is skipped, not filled in; the flow hangs off the deepest recorded one.
    expect(recordedTraceScope(indexed({ project: "p", agent: " " }))).toEqual({ levels: [{ kind: "project", value: "p" }], from: "project:p" });
    expect(recordedTraceScope(indexed({ agent: "a", session: "s" })).levels.map((l) => l.kind)).toEqual(["agent", "session"]);
  });

  it("leaves an unassociated or unindexed trace without any graph edge", () => {
    expect(recordedTraceScope(indexed({}))).toEqual({ levels: [], from: null });
    expect(recordedTraceScope(null)).toEqual({ levels: [], from: null });
  });

  it("resolves a live trace to exactly the session its own GetTrace record names", () => {
    const live = (session_id: string): Trace => ({ id: "t", session_id, spans: [], total_duration_ms: null });
    expect(liveTraceSessionId(live("sess-9"))).toBe("sess-9");
    expect(liveTraceSessionId(live("  sess-9  "))).toBe("sess-9");
    // Blank or absent: no session is recorded, and no other session is substituted.
    expect(liveTraceSessionId(live(""))).toBeNull();
    expect(liveTraceSessionId(live("   "))).toBeNull();
    expect(liveTraceSessionId(null)).toBeNull();
    expect(liveTraceSessionId(undefined)).toBeNull();
  });

  it("flags a live trace that arrived with only its root span, and never an imported one", () => {
    const span = (id: string, parent_id = ""): TraceSpan => ({ id, parent_id, name: id, start_time_us: 0, end_time_us: 10, duration_us: 10, status: "ok", attributes: {}, events: [] });
    const root = span("root");
    const live = (o: Partial<Trace>): Trace => ({ id: "t", session_id: "s", spans: [root], total_duration_ms: 1, ...o });
    // Live origin, root only — in the spans list, or only as root_span.
    expect(liveTraceRootOnly(live({ read_from: "connected Loom (127.0.0.1:5006)" }), "")).toBe(true);
    expect(liveTraceRootOnly(live({ spans: [], root_span: root, read_from: "connected Loom (127.0.0.1:5006)" }), "")).toBe(true);
    // A stored live capture keeps showing it: it must not masquerade as complete.
    expect(liveTraceRootOnly(live({ read_from: "trace database (live capture from 127.0.0.1:5006; Loom could not serve it)" }), "")).toBe(true);
    // Duplicate copies of the root still count as one span.
    expect(liveTraceRootOnly(live({ spans: [root, root], read_from: "connected Loom (127.0.0.1:5006)" }), "")).toBe(true);
    // More than one span, or a lone orphan, is not this case.
    expect(liveTraceRootOnly(live({ spans: [root, span("child", "root")], read_from: "connected Loom (127.0.0.1:5006)" }), "")).toBe(false);
    expect(liveTraceRootOnly(live({ spans: [span("orphan", "gone")], read_from: "connected Loom (127.0.0.1:5006)" }), "")).toBe(false);
    expect(liveTraceRootOnly(live({ spans: [], root_span: null, read_from: "connected Loom (127.0.0.1:5006)" }), "")).toBe(false);
    // Imported traces are historical records, not backend returns.
    expect(liveTraceRootOnly(live({ read_from: "saved archive (JSONL)" }), "archive")).toBe(false);
    expect(liveTraceRootOnly(live({ read_from: "trace database (saved archive)" }), "archive")).toBe(false);
    // read_from absent (older backend/capture): the open source decides.
    expect(liveTraceRootOnly(live({ read_from: undefined }), "archive")).toBe(false);
    expect(liveTraceRootOnly(live({ read_from: undefined }), "")).toBe(true);
    expect(liveTraceRootOnly(live({ read_from: undefined }), "127.0.0.1:5006")).toBe(true);
    expect(liveTraceRootOnly(null, "")).toBe(false);
  });

  it("carries only the recorded experiment reference, and an unindexed trace's stays unknown", () => {
    expect(experimentReference(indexed({ referenced: true }))).toBe("Referenced in loom-experiments");
    expect(experimentReference(indexed({ referenced: false }))).toBe("No reference found in loom-experiments");
    expect(experimentReference(null)).toBe("Unknown: not in the imported index");
    expect(experimentReference({})).toBe("Unknown: not in the imported index");
  });

  it("finds a typed ID's exact entry even when a page of substring hits comes first", async () => {
    const target = "00000000000000000000000000abc123";
    const near = Array.from({ length: 30 }, (_, i) => indexed({ trace_id: `${i.toString(16).padStart(2, "0")}${target}`, session: "near" }));
    const all = [...near, indexed({ trace_id: target, session: "exact" })];
    const calls: ImportedTraceQuery[] = [];
    // Mirrors trace_index::query_index: filter (exact ID or substring), then page.
    const list = async (q: ImportedTraceQuery): Promise<ImportedTracePage> => {
      calls.push(q);
      const hits = all.filter((t) => (q.traceId ? t.trace_id === q.traceId.trim().toLowerCase() : !q.search || t.trace_id.includes(q.search)));
      return { matched: hits.length, offset: q.offset ?? 0, limit: q.limit ?? 50, items: hits.slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 50)) } as ImportedTracePage;
    };
    // The old lookup (first 12 substring hits) never reaches the exact entry.
    expect(exactIndexedTrace((await list({ search: target, offset: 0, limit: 12 })).items, target)).toBeNull();
    calls.length = 0;
    expect((await lookupIndexedTrace(list, ` ${target.toUpperCase()} `))?.session).toBe("exact");
    expect(calls).toEqual([{ traceId: target.toUpperCase(), offset: 0, limit: 1 }]);
    // A non-exact entry returned by the index is still not attached.
    expect(await lookupIndexedTrace(async () => ({ items: [near[0]] }) as ImportedTracePage, target)).toBeNull();
    expect(await lookupIndexedTrace(list, "  ")).toBeNull();
  });

  it("matches a submitted ID exactly, not by the index's substring search", () => {
    const id = "abcdef0123456789abcdef0123456789";
    const items = [indexed({ trace_id: "abc123", session: "near" }), indexed({ trace_id: id, session: "exact" })];
    expect(exactIndexedTrace(items, ` ${id.toUpperCase()} `)?.session).toBe("exact");
    expect(exactIndexedTrace(items, "bc12")).toBeNull();
    expect(exactIndexedTrace([], "abc")).toBeNull();
    expect(exactIndexedTrace([indexed({ trace_id: "custom-ID" })], "custom-id")).toBeNull();
    expect(exactIndexedTrace([indexed({ trace_id: "custom-ID" })], "custom-ID")?.trace_id).toBe("custom-ID");
  });
});

describe("trace browser helpers", () => {
  it("accepts the saved archive and loopback trace sources", () => {
    expect(normalizeTraceSource(" archive ")).toEqual({ addr: "archive" });
    expect(normalizeTraceSource("ARCHIVE")).toEqual({ addr: "archive" });
    expect(normalizeTraceSource(" http://localhost:15306/ ")).toEqual({ addr: "127.0.0.1:15306" });
    expect(normalizeTraceSource("127.0.0.1:15306")).toEqual({ addr: "127.0.0.1:15306" });
    expect(normalizeTraceSource("[::1]:5006")).toEqual({ addr: "[::1]:5006" });
    expect(normalizeTraceSource("")).toEqual({ addr: "" });
    for (const bad of ["10.0.0.5:15306", "example.com:80", "127.0.0.1", "127.0.0.1:0", "127.0.0.999:1"]) {
      expect(normalizeTraceSource(bad)).toHaveProperty("error");
    }
  });

  it("formats durations by magnitude and hides unknown values", () => {
    expect([0, 21, 4_500, 71_593_000].map(formatTraceDuration)).toEqual(["—", "21 µs", "5 ms", "71.6 s"]);
  });

  it("shows a known recorded zero duration", () => {
    expect(formatRecordedDuration(0)).toBe("0 µs");
    expect(formatRecordedDuration(null)).toBe("not recorded");
    expect(formatRecordedDuration(undefined)).toBe("not recorded");
    expect(formatTraceDuration(0)).toBe("—");
  });

  it("distinguishes indexed span time range from the trace-reported span sum", () => {
    expect(formatTraceNodeDuration(9_363_655, "index", 1_700_000_000_000_000)).toBe("indexed span range 9.4 s");
    expect(formatTraceNodeDuration(43_815_000, "trace")).toBe("span sum 43.8 s");
    expect(formatTraceNodeDuration(0, "index", 1_700_000_000_000_000)).toBe("indexed span range —");
    expect(formatTraceNodeDuration(0, "trace")).toBe("span sum 0 ms");
    expect(formatTraceSumDuration(undefined)).toBe("not recorded");
  });

  it("does not show an epoch-sized indexed range when the start is missing", () => {
    expect(formatIndexedTraceDuration(0, 1_700_000_000_000_000)).toBe("—");
    expect(formatTraceNodeDuration(1_700_000_000_000_000, "index", 0)).toBe("indexed span range —");
    expect(formatIndexedTraceDuration(1_700_000_000_000_000, 9_363_655)).toBe("9.4 s");
  });

  it("does not substitute root duration for a missing trace total", () => {
    const trace: Trace = { id: "t", session_id: "s", spans: [], root_span: { duration_us: 0 } as TraceSpan, total_duration_ms: null };
    expect(recordedTraceDurationUs(trace)).toBeUndefined();
    expect(recordedTraceDurationUs({ ...trace, total_duration_ms: 0 })).toBe(0);
    expect(recordedTraceDurationUs({ ...trace, total_duration_ms: 1.5 })).toBe(1500);
  });

  it("links Loom sessions to imported traces and says when none are linked", () => {
    const s = (id: string, updated_at: number) => ({ id, name: id, state: "", agent_id: "", agent_name: "", updated_at, conversation_count: 0 }) as Session;
    const linked = linkSessions([s("a", 2), s("b", 1), s("c", 3)], [{ value: "b", count: 4 }]);
    expect(linked.map((l) => [l.session.id, l.linked])).toEqual([["b", 4], ["c", 0], ["a", 0]]);
  });

  it("classifies index errors honestly", () => {
    expect(describeIndexError("Loom is unavailable at 127.0.0.1:5006.").state).toBe("missing");
    expect(describeIndexError("Loom is unavailable at 127.0.0.1:5006.").text).toContain("loom.db");
    expect(describeIndexError('"list_imported_traces" needs the Tauri app').state).toBe("desktop");
    expect(describeIndexError("boom").state).toBe("error");
  });
});
