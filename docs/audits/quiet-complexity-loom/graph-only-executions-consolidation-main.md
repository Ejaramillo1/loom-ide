# Executions → Graph consolidation (main-based implementation)

**Baseline:** `main` of `Ejaramillo1/loom-ide` and read-only `main` of `Ejaramillo1/loom`. The older `desktop-stabilization` source was deliberately not used. Trace data is authoritative in Loom's backend `~/.loom/loom.db`, accessed through its HTTP APIs.

## Architectural decision
There must be exactly one user-facing destination for recording and exploring execution evidence: **Knowledge → Graph**. The redundant Executions page and View menu destination are removed.

Execution evidence has distinct types:
- **Span traces:** stored in backend `loom.db`, explored through the Graph's recorded relationships and span inspector.
- **Durable trajectories:** sequence-based run/session events, requiring an authenticated JWT gateway. Their existing paging, polling and event inspector are mounted *within Graph*, not into a new route. A 404 does not imply that traces or workflow state are unavailable.
- **Workflow executions:** backend workflow run status and control. The Work/Experiment execution services and UI remain intact and must never be deleted as part of retiring the *Executions page*.

## What was migrated
- Graph → Explore → **Find traces**: exact trace ID, global root/name/ID search, project/agent/session facets, experiment-reference filter, source selector via Graph's existing validated state, pagination, refresh, direct open in the same Graph.
- Graph → Explore → **Durable history**: retained project/run/session streams, chronological event graph, event inspection (Summary/Input/Output/Timing/Raw), authenticated Rust gateway, cursor validation and live polling while selected.
- The Explore menu stays present even when the user has opened a trace, so they can discover another recording or navigate to durable history without backing out.
- The Graph's existing span flow and contextual trace inspector are preserved; the old full-page Executions visual shell and View menu mode were removed.
- The Graph browser drawer is transient, and the durable history is an alternate evidence view within the same Graph destination. No additional infrastructure or backend code was added.

## Source-of-truth notes
- `src-tauri/src/trace_index.rs` forwards `list_imported_traces` (historical name) to `/v1/traces:query` and graph overview to `/v1/traces:overview`. These read the Loom backend's trace database, not a Desktop-owned import index.
- `get_trace` reads `/v1/traces/{id}` from the backend and reports the source.
- The Rust trajectory gateway, `LOOM_TRAJECTORY_GATEWAY_URL` and `LOOM_TRAJECTORY_TOKEN` remain unchanged.
- Live trace properties such as project, agent, session, model and token/cost attributes are recorded by Loom. The current search DTO projects its existing project/agent/session fields and source; other fields remain available through the detailed span inspector, not inferred as new list facets.

## Verification checklist
- [x] TypeScript/Vite build (CI).
- [x] Vitest 410 passing, one todo.
- [x] Fixed pre-existing extracted chat test harness to supply the Graph observer.
- [ ] Chromium browser smoke using a synthetic record; test is committed and run in CI. Do not mark validated until it passes.
- [ ] Connected Tauri desktop validation with `scripts/installed-app-eval.mjs` at debug port 9333.
- [ ] Real Loom trace sourced from `~/.loom/loom.db`, including parent IDs, orphan/duplicate visibility and source labels.
- [ ] Durable trajectory with authenticated JWT gateway. On the local installation this currently responds 404; an instrumented authenticated fixture is acceptable for coverage until access is available.
- [ ] Full `scripts/graph-shots.mjs` visual regression with a representative trace JSONL/fixture.

## Installed-app verification (on the Windows machine)
Launch the installed Desktop with:
```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9333'
# Launch the installed Loom Desktop executable using its normal shortcut.
node scripts/installed-app-eval.mjs --screenshot graph-consolidation-desktop.png
```
The installed-app script also supports `--file` and `--click x y`. Verify both Graph companions and check no user work data was modified. This is not executable from the GitHub-only environment used for the source changes.

## Exact entrypoints (implementation)
- `index.html`: one Knowledge/Graph destination, `#graph-browser` and `#graph-history` companions.
- `src/main.ts`: Graph-only routing, companion lifecycle, retained workflow execution logic.
- `src/knowledge.ts`: tab-switch callback that suspends the trajectory view and hides companions when no longer in Graph.
- `src/knowledge-graph-view.ts`: Graph Explore menu in overview and active trace states.
- `src/trace-browser.ts`: uses the existing Graph trace-source choice; keeps backend query/search/pagination.
- `src/trajectory-view.ts`, `src/trajectory.ts`, `src-tauri/src/trajectory_reader.rs`: unchanged authenticated event handling.
- `scripts/graph-consolidation-smoke.mjs`: real frontend synthetic browser test, screenshots as CI artifacts.
- `scripts/graph-shots.mjs`: migrated old Executions link assumptions to Graph Explore.

## Release gate
Do not claim installed-app or JWT evidence without those actual checks. Do not merge into main until the browser smoke and Tauri parity review are complete. Loom backend source remains untouched.
