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
