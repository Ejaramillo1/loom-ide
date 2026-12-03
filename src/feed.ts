// Track B pilot — read-only feed view logic (Phase 3, local only).
//
// Pure functions only: no Tauri invoke, no network, no token here.
// The view calls `feed.read` through the Rust `feed_read_page` command
// (see src-tauri/src/feed_reader.rs); this module owns cursor state,
// deduplication by server event_id, stale-response rejection, and
// decision-status rendering per the design revision
// (docs/feed/workbench/workbench-feed-view-design-revision.md, §§2–3).
// Feed content is untrusted data: it is rendered as inert text only.
// No posting, no approval buttons, no execution from this view.

export interface FeedEvent {
  event_id: string;
  project_seq: string;
  author_principal_id?: string;
  event_type: string;
  occurred_at?: string;
  recorded_at?: string;
  mode?: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface FeedPage {
  project_id: string;
  events: FeedEvent[];
  next_cursor: string | null;
  has_more: boolean;
  snapshot_high_watermark?: string;
}

export type FeedStatus =
  | "loading"
  | "caught-up"
  | "empty"
  | "offline"
  | "revoked"
  | "error";

export interface FeedState {
  project: string;
  events: FeedEvent[];
  byId: Map<string, FeedEvent>;
  cursor: string | null;
  hasMore: boolean;
  watermark: number | null;
  status: FeedStatus;
  statusText: string;
}

export function emptyFeedState(project: string): FeedState {
  return {
    project,
    events: [],
    byId: new Map(),
    cursor: null,
    hasMore: true,
    watermark: null,
    status: "loading",
    statusText: "Loading history",
  };
}

function seqOf(e: FeedEvent): number {
  const n = Number.parseInt(e.project_seq, 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Apply one page to the state. Returns a new state object.
 * - A page for a different project is discarded (stale response).
 * - Events deduplicate by server event_id; order is project_seq ascending.
 * - The saved cursor advances only after the page applied successfully.
 * - Status derives from coverage, never from a single page alone.
 */
export function applyFeedPage(
  state: FeedState,
  page: FeedPage,
  requestedProject: string,
): FeedState {
  if (page.project_id !== requestedProject || state.project !== requestedProject) {
    return state; // stale response for a previous project/identity: discard
  }
  const byId = new Map(state.byId);
  for (const e of page.events) {
    if (e.event_id && !byId.has(e.event_id)) byId.set(e.event_id, e);
  }
  const events = [...byId.values()].sort((a, b) => seqOf(a) - seqOf(b));
  const watermark = page.snapshot_high_watermark
    ? Number.parseInt(page.snapshot_high_watermark, 10)
    : state.watermark;
  const caughtUp = !page.has_more;
  return {
    ...state,
    events,
    byId,
    cursor: page.next_cursor,
    hasMore: page.has_more,
    watermark: Number.isFinite(watermark as number) ? (watermark as number) : state.watermark,
    status: events.length === 0 ? "empty" : caughtUp ? "caught-up" : "loading",
    statusText:
      events.length === 0
        ? "No events in this project yet"
        : caughtUp && watermark != null
          ? `Caught up through sequence ${watermark}`
          : `Loading history · through ${events.length} events`,
  };
}

/** Switching project or identity clears all retained state and cursors. */
export function switchFeedProject(_state: FeedState, project: string): FeedState {
  return emptyFeedState(project);
}

export type DecisionStatus =
  | { status: "unknown" }
  | { status: "pending"; watermark: number }
  | { status: "rejected"; seq: number }
  | { status: "revoked"; seq: number };

/**
 * Decision status from replayed events only (design revision §3).
 * Never show a decision as pending while its page is still unread:
 * if the replay watermark has not passed the request, the status is
 * unknown. A rejection that matches the request wins over a later
 * purported execution receipt (both records are preserved; the
 * rejection stands — the receipt is flagged by the caller, not hidden).
 */
export function decisionStatus(
  requestSeq: number,
  decisions: Array<{ seq: number; kind: "rejected" | "revoked" | "approved" }>,
  watermark: number | null,
): DecisionStatus {
  if (watermark == null || watermark < requestSeq) return { status: "unknown" };
  const match = decisions
    .filter((d) => d.seq >= requestSeq)
    .sort((a, b) => a.seq - b.seq)[0];
  if (!match) return { status: "pending", watermark };
  if (match.kind === "rejected") return { status: "rejected", seq: match.seq };
  if (match.kind === "revoked") return { status: "revoked", seq: match.seq };
  return { status: "pending", watermark };
}

/** Render feed content as inert text: escape HTML, never fetch a link. */
export function escapeFeedText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function feedEventSummary(e: FeedEvent): string {
  const payload = e.payload ?? {};
  const statement = payload["statement"];
  if (typeof statement === "string" && statement.length > 0) return statement;
  const summary = (e as Record<string, unknown>)["summary"];
  if (typeof summary === "string" && summary.length > 0) return summary;
  return `${e.event_type} · seq ${e.project_seq}`;
}
