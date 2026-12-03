# Remaining work — reconciled backlog (2 Dec 2026)

Reconciled against the two audit catalogues and their later repair records at
`5c78a910`. This is **not** the raw issue list: most of QC-01…QC-22 are done,
per `docs/audits/quiet-complexity-loom/09-remediation-roadmap.md` ("Implementation
status at `f75ad9f` / Loom `8082078`") and the repair records
`17-autonomy-enforcement.md` and `18-integration-gaps.md`.

Verification at `5c78a910` (2 Dec 2026): frontend 149 tests, Tauri 145 tests
(2 ignored), native 22 tests, build + src-tauri `fmt` + spatial smoke — all green.
`native-app` is not `cargo fmt` clean (NG-1, below).

## Decision-gated — owner: Eduardo (Loom / server side)

| # | Item | What would close it | Acceptance check |
|---|---|---|---|
| 1 | QC-01 residual: autonomy → Loom permission mapping | Map Manual/Assisted/Collaborative/Delegated to runtime-enforceable permissions server-side. IDE admission + ceiling are already enforced (`17-autonomy-enforcement.md`). | A Manual-owned request is refused by Loom itself, not only by the IDE. |
| 2 | QC-02: gateway deployment posture | Bind Loom to loopback, or enable auth. | `/v1/*` unreachable except loopback, or auth required. |
| 3 | Loom RPCs (`18-integration-gaps.md`) | Add `ListSkills`, `ListTraces`, a cost-summary RPC, and a two-way vault-sync + delete contract. | Each endpoint returns 200 with real data (no 501/404). |

## IDE-side — owner: coding agent

| # | Item | What would close it | Acceptance check |
|---|---|---|---|
| 4 | NG-1: `native-app` `cargo fmt` | `cargo fmt --manifest-path native-app/Cargo.toml` | `cargo fmt --check --manifest-path native-app/Cargo.toml` exits 0 |
| 5 | NG-2: `max_rounds`/`timeout_seconds` from Intent | Wire the intent budget into execution (chat/workflow). | A positive intent budget appears in the weave body; empty clears to server default. |
| 6 | NG-4: traversed-UI proof on rebuilt binary | Run the real Tauri binary through the primary chat path and record it. | A recorded run showing chat round-trip with session/agent continuity. |
| 7 | issue 015: stale citations + attention copy | Refresh stale doc citations; fix attention wording. | No dangling doc refs; copy distinguishes transport verification from turn outcome. |
| 8 | NG-5: Unity recompile / real-window checks | Recompile Unity WebGL; run CheckWorkbench real-window (needs Unity + graphical session). | Unity 0 errors/warnings; real-window checks pass. |

## Track B — owner: Ari + Hilo

| # | Item | What would close it | Acceptance check |
|---|---|---|---|
| 9 | Feed epic (#2): human-facing agent feed | The IDE is the intended feed client; needs Ari's durable `feed.read`/`feed.append` contract + authenticated principals. | A signed-in user reads/appends the feed through the IDE against the real gateway. |

## Done — do not reopen

QC-01 IDE admission/ceiling, QC-03…QC-22, and the `f75ad9f` / `9496f41` repair
passes are complete. See the roadmap's implementation-status section and
`17-autonomy-enforcement.md` / `18-integration-gaps.md` for the per-claim
evidence before re-raising any of them.
