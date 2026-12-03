import { describe, expect, it } from "vitest";
import {
  applyFeedPage,
  decisionStatus,
  emptyFeedState,
  escapeFeedText,
  feedEventSummary,
  switchFeedProject,
  type FeedPage,
} from "./feed";

function page(events: Array<{ event_id: string; project_seq: string }>, extra: Partial<FeedPage> = {}): FeedPage {
  return {
    project_id: "my-ai-journey",
    events: events.map((e) => ({ ...e, event_type: "capability-probe", payload: {} })),
    next_cursor: "cursor-2",
    has_more: false,
    snapshot_high_watermark: "100",
    ...extra,
  };
}

describe("feed cursor + dedupe", () => {
  it("replays pages in seq order and advances the cursor only after applying", () => {
    let s = emptyFeedState("my-ai-journey");
    s = applyFeedPage(s, page([{ event_id: "evt_b", project_seq: "2" }, { event_id: "evt_a", project_seq: "1" }]), "my-ai-journey");
    expect(s.events.map((e) => e.event_id)).toEqual(["evt_a", "evt_b"]);
    expect(s.cursor).toBe("cursor-2");
    expect(s.status).toBe("caught-up");
    expect(s.statusText).toBe("Caught up through sequence 100");
  });

  it("deduplicates a retried event by server event_id", () => {
    let s = emptyFeedState("my-ai-journey");
    s = applyFeedPage(s, page([{ event_id: "evt_a", project_seq: "1" }]), "my-ai-journey");
    s = applyFeedPage(s, page([{ event_id: "evt_a", project_seq: "1" }], { next_cursor: null }), "my-ai-journey");
    expect(s.events).toHaveLength(1);
  });

  it("discards a stale response for a previous project", () => {
    let s = emptyFeedState("my-ai-journey");
    s = applyFeedPage(s, page([{ event_id: "evt_a", project_seq: "1" }]), "generalist-gaming-agent");
    expect(s.events).toHaveLength(0);
    expect(s.cursor).toBeNull();
  });

  it("switching project clears events and cursor", () => {
    let s = emptyFeedState("my-ai-journey");
    s = applyFeedPage(s, page([{ event_id: "evt_a", project_seq: "1" }]), "my-ai-journey");
    const next = switchFeedProject(s, "generalist-gaming-agent");
    expect(next.events).toHaveLength(0);
    expect(next.cursor).toBeNull();
    expect(next.project).toBe("generalist-gaming-agent");
  });

  it("reports empty when a project has no events", () => {
    const s = applyFeedPage(emptyFeedState("my-ai-journey"), page([], { next_cursor: null }), "my-ai-journey");
    expect(s.status).toBe("empty");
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
    expect(feedEventSummary({ event_id: "e", project_seq: "1", event_type: "capability-probe", payload: { statement: "[SYNTHETIC] hello" } })).toBe("[SYNTHETIC] hello");
  });
});
