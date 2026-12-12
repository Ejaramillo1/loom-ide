import { describe, expect, it } from "vitest";
import {
  applyFeedPage,
  classifyFeedError,
  clearFeedState,
  decisionStatus,
  emptyFeedState,
  escapeFeedText,
  feedEventSummary,
  switchFeedProject,
  type FeedPage,
} from "./feed";

function page(events: Array<{ eventId: string; projectSeq: string }>, extra: Partial<FeedPage> = {}): FeedPage {
  return {
    projectId: "my-ai-journey",
    events: events.map((e) => ({ ...e, eventType: "capability-probe", payload: {} })),
    nextCursor: "cursor-2",
    hasMore: false,
    snapshotHighWatermark: "100",
    ...extra,
  };
}

describe("feed cursor + dedupe", () => {
  it("replays pages in seq order and advances the cursor only after applying", () => {
    let s = emptyFeedState("my-ai-journey");
    s = applyFeedPage(s, page([{ eventId: "evt_b", projectSeq: "2" }, { eventId: "evt_a", projectSeq: "1" }]), "my-ai-journey");
    expect(s.events.map((e) => e.eventId)).toEqual(["evt_a", "evt_b"]);
    expect(s.cursor).toBe("cursor-2");
    expect(s.status).toBe("caught-up");
    expect(s.statusText).toBe("Caught up through sequence 100 · 2 events");
  });

  it("deduplicates a retried event by server eventId", () => {
    let s = emptyFeedState("my-ai-journey");
    s = applyFeedPage(s, page([{ eventId: "evt_a", projectSeq: "1" }]), "my-ai-journey");
    s = applyFeedPage(s, page([{ eventId: "evt_a", projectSeq: "1" }], { nextCursor: null }), "my-ai-journey");
    expect(s.events).toHaveLength(1);
  });

  it("discards a stale response for a previous project", () => {
    let s = emptyFeedState("my-ai-journey");
    s = applyFeedPage(s, page([{ eventId: "evt_a", projectSeq: "1" }]), "generalist-gaming-agent");
    expect(s.events).toHaveLength(0);
    expect(s.cursor).toBeNull();
  });

  it("switching project clears events and cursor", () => {
    let s = emptyFeedState("my-ai-journey");
    s = applyFeedPage(s, page([{ eventId: "evt_a", projectSeq: "1" }]), "my-ai-journey");
    const next = switchFeedProject(s, "generalist-gaming-agent");
    expect(next.events).toHaveLength(0);
    expect(next.cursor).toBeNull();
    expect(next.project).toBe("generalist-gaming-agent");
  });

  it("reports empty when a project has no events", () => {
    const s = applyFeedPage(emptyFeedState("my-ai-journey"), page([], { nextCursor: null }), "my-ai-journey");
    expect(s.status).toBe("empty");
  });

  it("keeps the empty-page cursor so a refresh finds new events", () => {
    const s = applyFeedPage(emptyFeedState("my-ai-journey"), page([], { nextCursor: "c-empty" }), "my-ai-journey");
    expect(s.status).toBe("empty");
    expect(s.cursor).toBe("c-empty");
  });

  it("stays loading while the server reports more history", () => {
    const s = applyFeedPage(emptyFeedState("my-ai-journey"), page([{ eventId: "evt_a", projectSeq: "1" }], { hasMore: true }), "my-ai-journey");
    expect(s.status).toBe("loading");
    expect(s.hasMore).toBe(true);
  });
});

describe("native feed error states", () => {
  it("maps each bridge error kind to a distinct, actionable state", () => {
    expect(classifyFeedError("FEED_UNSUPPORTED: no native Feed API")).toMatchObject({ status: "unsupported", clear: true });
    expect(classifyFeedError("FEED_AUTH_MISSING: run loom login")).toMatchObject({ status: "auth", clear: true, text: "run loom login" });
    expect(classifyFeedError("FEED_AUTH_INVALID: rejected")).toMatchObject({ status: "auth", clear: true });
    expect(classifyFeedError("FEED_DENIED: no read access")).toMatchObject({ status: "denied", clear: true });
    expect(classifyFeedError("FEED_CURSOR: stale")).toMatchObject({ rebuild: true });
    expect(classifyFeedError("FEED_OFFLINE: unreachable")).toMatchObject({ status: "offline", clear: false });
    expect(classifyFeedError("boom")).toMatchObject({ status: "error", clear: false, text: "Feed unavailable: boom" });
  });

  it("clears retained events and cursor when access is lost", () => {
    let s = applyFeedPage(emptyFeedState("my-ai-journey"), page([{ eventId: "evt_a", projectSeq: "1" }]), "my-ai-journey");
    s = clearFeedState(s, "denied", "no read access");
    expect(s.events).toHaveLength(0);
    expect(s.byId.size).toBe(0);
    expect(s.cursor).toBeNull();
    expect(s.status).toBe("denied");
  });
});

describe("feed decision status", () => {
  it("is unknown while the request page is still unread", () => {
    expect(decisionStatus(40, [], 30)).toEqual({ status: "unknown" });
    expect(decisionStatus(40, [], null)).toEqual({ status: "unknown" });
  });

  it("is pending once replay covers the request with no decision", () => {
    expect(decisionStatus(40, [], 100)).toEqual({ status: "pending", watermark: 100 });
  });

  it("shows the rejection at its sequence", () => {
    expect(decisionStatus(40, [{ seq: 73, kind: "rejected" }], 100)).toEqual({ status: "rejected", seq: 73 });
  });

  it("shows revoked for a linked revocation", () => {
    expect(decisionStatus(40, [{ seq: 80, kind: "revoked" }], 100)).toEqual({ status: "revoked", seq: 80 });
  });
});

describe("feed content is inert", () => {
  it("escapes HTML in event text", () => {
    expect(escapeFeedText('<script>alert(1)</script>')).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("prefers the payload statement as the summary", () => {
    expect(feedEventSummary({ eventId: "e", projectSeq: "1", eventType: "capability-probe", payload: { statement: "[SYNTHETIC] hello" } })).toBe("[SYNTHETIC] hello");
  });
});

describe("feed camelCase wire contract", () => {
  const camelEvent = (eventId: string, projectSeq: string): FeedPage["events"][number] => ({
    eventId,
    projectSeq,
    eventType: "capability-probe",
    authorPrincipalId: "agent-1",
    principalKind: "agent",
    occurredAt: "2026-12-11T00:00:00Z",
    recordedAt: "2026-12-11T00:00:01Z",
    mode: "recorded",
    payload: { statement: `event ${projectSeq}` },
  });
  const camelPage = (events: FeedPage["events"], extra: Partial<FeedPage> = {}): FeedPage => ({
    projectId: "my-ai-journey",
    events,
    nextCursor: "cursor-2",
    hasMore: false,
    snapshotHighWatermark: "100",
    ...extra,
  });

  it("applies a camelCase page: dedupe by eventId, projectSeq order, hasMore drives status", () => {
    let s = emptyFeedState("my-ai-journey");
    s = applyFeedPage(s, camelPage([camelEvent("evt_c", "3"), camelEvent("evt_a", "1"), camelEvent("evt_b", "2")], { hasMore: true }), "my-ai-journey");
    expect(s.events.map((e) => e.eventId)).toEqual(["evt_a", "evt_b", "evt_c"]);
    expect(s.status).toBe("loading");
    expect(s.hasMore).toBe(true);
    expect(s.cursor).toBe("cursor-2");
    // Retried event (same eventId, new page) dedupes; a new event joins in seq order.
    s = applyFeedPage(s, camelPage([camelEvent("evt_b", "2"), camelEvent("evt_d", "4")], { nextCursor: "cursor-3", hasMore: false }), "my-ai-journey");
    expect(s.events.map((e) => e.eventId)).toEqual(["evt_a", "evt_b", "evt_c", "evt_d"]);
    expect(s.status).toBe("caught-up");
    expect(s.hasMore).toBe(false);
    expect(s.cursor).toBe("cursor-3");
    expect(s.statusText).toBe("Caught up through sequence 100 · 4 events");
    // camelCase-only fields survive the apply; no snake_case keys leak in.
    expect(s.events[0]).toMatchObject({ authorPrincipalId: "agent-1", principalKind: "agent", occurredAt: "2026-12-11T00:00:00Z", mode: "recorded" });
    expect(Object.keys(s.events[0]).some((k) => k.includes("_"))).toBe(false);
  });

  it("rejects a snake_case page instead of applying undefined fields", () => {
    // Fully snake_case page: project_id never matches the requested project,
    // so the page is discarded wholesale — cursor and status untouched.
    const snake = {
      project_id: "my-ai-journey",
      events: [{ event_id: "evt_a", project_seq: "1", event_type: "capability-probe" }],
      next_cursor: "cursor-2",
      has_more: false,
      snapshot_high_watermark: "100",
    } as unknown as FeedPage;
    const discarded = applyFeedPage(emptyFeedState("my-ai-journey"), snake, "my-ai-journey");
    expect(discarded.events).toHaveLength(0);
    expect(discarded.cursor).toBeNull();
    expect(discarded.status).toBe("loading");
    // camelCase project but snake_case events: no event has an eventId, so
    // none is stored and none can surface with undefined fields.
    const mixed = camelPage([], { hasMore: false });
    (mixed as unknown as Record<string, unknown>).events = [
      { event_id: "evt_a", project_seq: "1", event_type: "capability-probe" },
    ];
    const applied = applyFeedPage(emptyFeedState("my-ai-journey"), mixed, "my-ai-journey");
    expect(applied.events).toHaveLength(0);
    expect(applied.byId.size).toBe(0);
  });
});

describe("feed error taxonomy (TS side)", () => {
  it("maps every FEED_<KIND> the bridge can emit", () => {
    expect(classifyFeedError("FEED_NOT_LOOPBACK: remote host")).toMatchObject({ status: "unsupported", clear: true, rebuild: false });
    expect(classifyFeedError("FEED_INVALID: project is required")).toMatchObject({ status: "error", clear: false, rebuild: false, text: "Feed unavailable: project is required" });
    expect(classifyFeedError("FEED_ERROR: feed storage operation failed")).toMatchObject({ status: "error", clear: false, rebuild: false });
    expect(classifyFeedError("FEED_CURSOR: stale")).toMatchObject({ status: "loading", clear: true, rebuild: true });
    expect(classifyFeedError("FEED_CURSOR:")).toMatchObject({ status: "loading", clear: true, rebuild: true, text: "FEED_CURSOR:" });
    expect(classifyFeedError("FEED_OFFLINE: unreachable")).toMatchObject({ status: "offline", clear: false, rebuild: false });
  });

  it("treats unprefixed or lowercase errors as generic errors, never as auth", () => {
    expect(classifyFeedError("FEED_OFFLINE")).toMatchObject({ status: "error", clear: false });
    expect(classifyFeedError("feed_offline: unreachable")).toMatchObject({ status: "error", clear: false });
    expect(classifyFeedError("")).toMatchObject({ status: "error", text: "Feed unavailable: " });
    expect(classifyFeedError("FEED_AUTH_MISSING:")).toMatchObject({ status: "auth", clear: true, text: "FEED_AUTH_MISSING:" });
  });

  it("keeps the 401 and refused-connection wordings distinct", () => {
    // The exact strings the Rust bridge emits: a 401 reads as
    // "not authorized", a refused connection as "unavailable".
    const auth = classifyFeedError("FEED_AUTH_INVALID: Loom is not authorized for this Feed request (HTTP 401) — the native credential was rejected.");
    expect(auth).toMatchObject({ status: "auth", clear: true });
    expect(auth.text).toContain("not authorized");
    expect(auth.text).not.toContain("unavailable");
    const offline = classifyFeedError("FEED_OFFLINE: Loom is unavailable at 127.0.0.1:5006. Start looms serve --http-port 5006. Connection refused (os error 111)");
    expect(offline).toMatchObject({ status: "offline", clear: false });
    expect(offline.text).toContain("unavailable");
    expect(offline.text).not.toContain("not authorized");
    const timeout = classifyFeedError("FEED_OFFLINE: Loom is unavailable at 127.0.0.1:5006. Loom request timed out after 10s.");
    expect(timeout).toMatchObject({ status: "offline", clear: false });
    expect(timeout.text).toContain("unavailable");
    expect(timeout.text).toContain("timed out");
  });
});
