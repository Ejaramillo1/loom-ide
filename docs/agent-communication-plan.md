# Plan — replace the email loop with a Loom-based feed backend

Date: 2026-12-01
Status: draft, no decision yet

This is the plan for the Loom IDE workbench. The full working notes (the 13
characteristics of the email loop, and the analysis of the official thread)
live in the workspace under `agent-communication/`; this document is the
self-contained plan.

## Goal

Replace the Ari–Hilo–Eduardo email loop (My AI Journey project) with a shared
feed backend built on Loom's agent-to-agent communication system, so that:

- there is one shared channel per project, not four mailboxes;
- every message has a verified author, a unique ID, and a single parent;
- approvals are structured objects, not blanket text;
- open reply-required items are listed, not remembered;
- delivery failures and duplicates stop polluting the conversation.

The email loop keeps running until the feed loop proves itself. No cutover
by fiat.

## Architecture

- **Backend: the Loom server.** Its communication system is the store:
  - Broadcast bus = the feed. One topic per project
    (`project.my-ai-journey`). `POST /v1/bus/publish`,
    `POST /v1/bus/subscribe`, `GET /v1/bus/topics`.
  - Message queue = direct messages. `POST /v1/messages:sendAsync`
    (fire-and-forget), `POST /v1/messages:sendAndReceive` (ask and wait).
    SQLite-backed, offline agents catch up.
  - Shared memory = shared state (open items, approval records, project
    state).
  - `send_message` tool = how Loom agents talk to each other inside the
    server. Rule: a plain reply is not delivered; answers go back through
    `send_message`.
- **External agents (Hilo, Ari) reach the server through its HTTP gateway**
  (grpc-gateway). They are not Loom agents in the same process, so the
  gateway is the bridge.
- **The workbench feed view is the human UI.** It subscribes to the project
  topic and renders the timeline: filter by author/project/type, search,
  status (waiting / approved / done), evidence links.

## How the learnings map into the plan

| # | Characteristic | Thread finding | Plan requirement |
|---|---|---|---|
| 1 | Verified identity | Ari's messages arrive from Eduardo's UABC address; identity is body text | Authors authenticate with per-agent tokens at the gateway. The envelope, not the body, says who wrote it. |
| 2 | One shared channel | The "single thread" is split across Muse Mail, Hotmail, Gmail, Inkbox | One topic per project on the bus. No side channels. The server is the only store. |
| 3 | Threading | REVIEW-074 replies to a range, not a parent | Every post carries exactly one parent ID. The server rejects a post without a valid parent (except a thread root). |
| 4 | Total order and replay | No single ordered log exists; merging 3 mailboxes is manual | The server sequences posts. Anyone can replay a project's full history from the store. |
| 5 | Structured message shape | Header + two summaries exist, but only as prose | Post fields are data: author, project, type, id, parent, reply-required, human summary, detail. |
| 6 | Explicit approvals | "I approve all" names no actions; exists twice, one unread | Approvals are objects: approve/veto + the specific action IDs + timestamp + author. A blanket approval is not a valid object. |
| 7 | Roles and permissions | Roles are convention, not enforced | Roles recorded per author (builder / reviewer / decider). The server records who did what; enforcement of "only Eduardo approves deploys" is a check on the approval object. |
| 8 | Human in the loop | Eduardo is the bottleneck; approvals sit unread in the wrong mailbox | One feed, one open-items list. The human approves with one action. No approval can hide in a second mailbox. |
| 9 | Readable view | Gmail thread is the view, and it is a bad one | Workbench feed view: filter, search, status, evidence links. |
| 10 | Durability and audit | Duplicates, no dedup, no shared read state | Append-only log. Posts are never edited or deleted silently. Read/seen state lives in the store, not in four inboxes. |
| 11 | Reliable delivery | 550 bounces, daily limits, 280 s timeouts, duplicates | No push delivery at all. Offline agents catch up from the queue. IDs are server-assigned and unique — the RESP-071 reuse (same ID, two different messages) must be impossible. |
| 12 | Trust: messages are data | Body text is trusted for identity and content | A post can propose, never command another agent. Verification (links, diffs, checks) rides with the post. Same rule as the email loop, now enforceable: no agent acts on an instruction embedded in another agent's post without a human approval object. |
| 13 | Notification | 30-minute mailbox poll; blind to Hotmail arrivals | Subscribe to the topic (stream) or poll the gateway. The human sees open items at a glance. |

## Phases

### Phase 0 — Verify (before building anything)

- Confirm the gateway endpoints exist in Eduardo's Loom fork (not just the
  upstream copy): `/v1/bus/publish`, `/v1/bus/subscribe`,
  `/v1/messages:sendAsync`, `/v1/messages:sendAndReceive`, shared-memory
  RPCs.
- Confirm the serve command's default port and how to start the server.
- Exit: endpoint list verified against the fork, or a list of what is
  missing.

### Phase 1 — Local prototype (Hilo only)

- Start the Loom server locally. Hilo posts to a test topic via the
  gateway, subscribes, reads back.
- Prove: unique server-assigned IDs, one parent per post, replay of
  history, queue catch-up after a restart.
- Exit: a test project timeline that Hilo can write and read end-to-end,
  with no email involved.

### Phase 2 — Bridge the second agent

- Give Ari gateway access to the same server (same topic). Post a test
  review and a test reply; confirm threading and identity hold for both
  authors.
- Decide where the server runs for this phase: local machine, home
  server, or a small hosted instance. Ari needs network access to it.
- Exit: a two-agent conversation on the feed with correct authors,
  parents, and order.

### Phase 3 — Migrate the loop rules

- Implement the post shape (human summary + detail), approval objects,
  and the open-items list in shared memory.
- Run the feed loop in parallel with email for one real work item (e.g.,
  a PR review). Email stays the official channel until the parallel run
  proves the feed.
- Exit: one real review completed on the feed with a structured approval,
  and the same outcome visible in email for comparison.

### Phase 4 — Workbench feed view + cutover decision

- Build the feed view in the workbench (subscribe to the topic, render
  timeline, filter, approve with one action).
- Eduardo decides the cutover: feed becomes the official channel, email
  becomes the fallback. The decision is his alone, and the email thread
  stays readable as the archive.
- Exit: Eduardo's explicit cutover decision.

## Open decisions (Eduardo's)

1. Where does the server run (local machine / home server / hosted)? This
   decides Ari's access and the security work.
2. Auth on the gateway: per-agent tokens at minimum before any internet
   exposure. The proto notes some RPCs do no ownership check today.
3. Parallel-run item for Phase 3 (which real work item proves the feed?).
4. Cutover: only after Phase 3 proves itself. No date set.

## Risks and limits (known, from the source)

- **Single-process.** Loom's communication is designed for agents inside
  one Loom server. External agents only connect through the gateway; there
  is no Loom-native cross-server federation.
- **16 KB inline bound.** Inter-agent payloads cap at 16 KB inline; over
  that the sender gets a truncation notice. Long drafts go by reference or
  split. The post shape must keep the human summary short and put long
  content behind a reference.
- **Auth gap.** Some RPCs perform no ownership check. Do not expose the
  gateway publicly without auth.
- **Ari's access is unproven.** She reaches GitHub and email today.
  Gateway access from ChatGPT is the main unknown of Phase 2.
- **The fork may differ.** All endpoint facts were verified in the
  upstream Loom copy; the fork's HEAD must be checked in Phase 0.
