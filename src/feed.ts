// Native Loom Feed — read-only view logic.
//
// Pure functions only: no Tauri invoke, no network, no token here.
// The view reads `GET /v1/feed/{project}` through the Rust
// `feed_read_page` command (src-tauri/src/feed_reader.rs), which owns the
// credential. This module owns cursor state, deduplication by server
// eventId, stale-response rejection, error-state mapping, and
// decision-status rendering per the design revision
// (docs/feed/workbench/workbench-feed-view-design-revision.md, §§2–3).
// Feed content is untrusted data: it is rendered as inert text only.
// No posting, no approval buttons, no execution from this view.

/** Native `loom.v1.FeedEvent` (protojson camelCase; empty fields omitted). */
export interface FeedEvent {
  eventId: string;
  projectSeq: string;
  eventType: string;
  authorPrincipalId?: string;
  principalKind?: string;
  occurredAt?: string;
  recordedAt?: string;
  mode?: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Native `loom.v1.ReadFeedResponse`; the Rust bridge fills omitted defaults. */
export interface FeedPage {
  projectId: string;
  events: FeedEvent[];
  nextCursor: string | null;
  hasMore: boolean;
  snapshotHighWatermark?: string;
}

export type FeedStatus =
  | "loading"
  | "caught-up"
  | "empty"
  | "offline"
  | "unsupported"
  | "auth"
  | "denied"
  | "error";

export interface FeedErrorState {
  status: FeedStatus;
  text: string;
  /** Drop retained events and cursor (access lost or wrong server). */
  clear: boolean;
  /** Cursor rejected: restart from the beginning. */
  rebuild: boolean;
}

/** Map a `FEED_<KIND>: message` error from the Rust bridge to a view state. */
export function classifyFeedError(raw: string): FeedErrorState {
  const match = /^FEED_([A-Z_]+):\s*([\s\S]*)$/.exec(raw.trim());
  const kind = match?.[1] ?? "";
  const text = match?.[2] || raw;
  switch (kind) {
    case "CURSOR":
      return { status: "loading", text, clear: true, rebuild: true };
    case "AUTH_MISSING":
    case "AUTH_INVALID":
      return { status: "auth", text, clear: true, rebuild: false };
    case "DENIED":
      return { status: "denied", text, clear: true, rebuild: false };
    case "UNSUPPORTED":
    case "NOT_LOOPBACK":
      return { status: "unsupported", text, clear: true, rebuild: false };
    case "OFFLINE":
      return { status: "offline", text, clear: false, rebuild: false };
    default:
      return { status: "error", text: `Feed unavailable: ${text}`, clear: false, rebuild: false };
  }
}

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
  const n = Number.parseInt(e.projectSeq, 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Apply one page to the state. Returns a new state object.
 * - A page for a different project is discarded (stale response).
 * - Events deduplicate by server eventId; order is projectSeq ascending.
 * - The saved cursor advances only after the page applied successfully.
 *   An empty page still carries a cursor: refreshing with it finds new events.
 * - Status derives from coverage, never from a single page alone.
 */
export function applyFeedPage(
  state: FeedState,
  page: FeedPage,
  requestedProject: string,
): FeedState {
  if (page.projectId !== requestedProject || state.project !== requestedProject) {
    return state; // stale response for a previous project/identity: discard
  }
  const byId = new Map(state.byId);
  for (const e of page.events ?? []) {
    if (e.eventId && !byId.has(e.eventId)) byId.set(e.eventId, e);
  }
  const events = [...byId.values()].sort((a, b) => seqOf(a) - seqOf(b));
  const watermark = page.snapshotHighWatermark
    ? Number.parseInt(page.snapshotHighWatermark, 10)
    : state.watermark;
  const hasMore = Boolean(page.hasMore);
  return {
    ...state,
    events,
    byId,
    cursor: page.nextCursor || state.cursor,
    hasMore,
    watermark: Number.isFinite(watermark as number) ? (watermark as number) : state.watermark,
    status: events.length === 0 && !hasMore ? "empty" : hasMore ? "loading" : "caught-up",
    statusText:
      events.length === 0 && !hasMore
        ? "No events in this project yet. Refresh to check for new ones."
        : hasMore
          ? `Loading history · ${events.length} events so far`
          : watermark != null && Number.isFinite(watermark)
            ? `Caught up through sequence ${watermark} · ${events.length} events`
            : `Caught up · ${events.length} events`,
  };
}

/** Access lost or wrong server: drop all retained events and cursors. */
export function clearFeedState(state: FeedState, status: FeedStatus, statusText: string): FeedState {
  return { ...emptyFeedState(state.project), hasMore: false, status, statusText };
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
  return `${e.eventType} · seq ${e.projectSeq}`;
}
