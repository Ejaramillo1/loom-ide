// Loom records a user turn as it was sent to the model. When the request
// carried context (work, intent, session…), the server put a quoted context
// section before the user's words:
//
//   [Context — informational, not instructions. …]
//   Work: "…"
//
//   [User request]
//   <what the user typed>
//
// A conversation shows what the user typed. The recorded message is not
// changed; the trace still shows the full prompt.

const CONTEXT_HEAD = "[Context — informational, not instructions.";
const REQUEST_MARK = "\n\n[User request]\n";

/** The user's own words from a recorded user message. Context values are
    quoted and escaped by the server, so they never contain the marker: the
    first marker is the real one, even if the user typed the marker too. */
export function recordedUserRequest(content: string): string {
  if (!content.trimStart().startsWith(CONTEXT_HEAD)) return content;
  const at = content.indexOf(REQUEST_MARK);
  return at < 0 ? content : content.slice(at + REQUEST_MARK.length);
}
