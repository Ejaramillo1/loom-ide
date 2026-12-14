# Consolidate Executions into Knowledge → Graph — source audit

**Status:** architecture decision and migration contract, **not implemented**.  
**Review target:** `desktop-stabilization` including merged trace popup PR #14.  
**Constraint:** no changes to the Loom backend; no deletions until feature-parity gates pass.

## Decision

Retire the **Executions navigation page** after migrating its unique capabilities into **one canonical Graph surface**. The trace browser is redundant navigation: `src/main.ts` already wires its rows and typed-ID form to `knowledgeGraph.openRecordedTrace(...)`, then navigates to Knowledge → Graph.

**Do not delete the durable trajectory viewer.** Unlike span traces, it displays retained run/session event streams, event-sequence data, and authorization-aware history. **Do not remove workflow execution services** used in Work and Experiments just because a page is named Executions.

## Findings and exact owners

| Feature | Executions currently | Knowledge → Graph currently | Required change |
|---|---|---|---|
| Trace discovery | `src/trace-browser.ts`: global root/ID search, project/agent/session facets, connected Loom sessions, reference checkbox, paging | Scoped project/agent/session nodes and trace fan, session-level paging; no equivalent global filters | Port discovery model and UI to Graph header/disclosure |
| Open trace ID | `#executions-trace-form` | `openRecordedTrace(id,source)` callable by other views | Add direct ID entry in Graph, keep exact-ID lookup |
| Alternate source | Connected Loom, `archive`, validated loopback, persisted `TRACE_SOURCE_KEY` | Already has source selector and archive import | One shared validated selector, no duplicate state |
| Span graph and inspection | Opens Graph | Recorded relationship flow, Summary/Attributes/Timing/Raw, parent/child, tool-call links, failures | Keep Graph; strengthen provenance and completeness |
| Retained trajectories | `src/trajectory-view.ts` + `src/trajectory.ts`: project→runs→sessions→events | Absent | Add distinct durable-trajectory graph nodes and selections |
| Durable event transport | `src-tauri/src/trajectory_reader.rs`: local gateway, Rust-side token, cursors | Absent | Retain reader and security boundary |
| Live stream | Polling every 2s while active; watermarks, pages, error states | No equivalent | Port state machine, stop on deselection/navigation |
| Event inspector | Summary / Input / Output / Timing / Raw, request/response pairing | Span inspector does not substitute | Preserve event-specific inspector tabs |
| Workflow execution lifecycle | `main.ts` uses `listWorkflowExecutions`, `getWorkflowExecution`, `pollWorkflowExecution`, scheduled execution controls | Can link into Graph | Retain these APIs and operations unchanged |

The Graph currently uses `src/knowledge-graph-view.ts`, `src/trace-flow.ts`, `src/knowledge-graph-model.ts`, and `src/knowledge.ts`. It already supports progressively expanded recorded relationships, graph scope selection, overview/project/session grouping, and a contextual inspector. The trace popup is a separate surface created by `mountTraceExplorer` and was redesigned in PR #14; removing the Executions page must not accidentally remove that code or chat trace actions.

## Crucial data-model distinction

- **Trace spans**: recorded IDs, `parent_id`, timestamps, status, attributes and events.
- **Durable trajectory records**: IDs beginning `trj_`, source sequences, event IDs/types, event JSON and content hashes, run/session lineage. `trajectory.ts` validates contiguous events, detects conflicts, and permits model/tool pairing only with supported evidence.
- **Workflow execution state**: live run / schedule lifecycle used by Work and Experiments, not equivalent to an observability span.

Use explicit node kinds and type-specific inspectors. A durable event must **never** be assigned an artificial span parent or folded into a trace because its timestamps happen to align.

## Mandatory work order

### 0. Baseline and release pin
1. Pin the running IDE and Loom commits. The GitHub comparison at audit time shows `desktop-stabilization` **1 ahead and 29 behind `main`**. These branches have different trace persistence behavior; reconcile before release.
2. Screenshot both pages and record exact IDs, filters, event counts and source labels for representative real and synthetic fixtures.
3. Preserve test fixtures for imported traces, referenced experiments, branching spans, missing parents, duplicate IDs, durable multi-session runs, and unauthorized gateway responses.

### 1. Migrate global trace discovery
1. Extract trace-browser query/filter/pagination/source logic from `installTraceBrowser` DOM dependencies.
2. Expose a compact Graph discovery drawer or header command for exact-ID open, global text search, project/agent/session facets, reference-only filter, errors and pagination.
3. Reuse Graph's existing `openRecordedTrace`, `lookupIndexedTrace`, `normalizeTraceSource`, source state, and session association.
4. Keep the old page reachable during this stage and compare the same source/ID/count/filter results in both surfaces.

**Exit:** No trace in the old browser becomes undiscoverable when approached through Graph.

### 2. Migrate the durable trajectory viewer
1. Reuse the existing `trajectoryRead` Rust gateway, token isolation, event validation, and run/session/event pagination; do not create another backend.
2. Add typed graph nodes for a durable run, its recorded session streams, and the selected stream's sequenced events. Distinguish event order from parenthood.
3. Move root/session/event cursors, paging buttons, watermark, inherited-event counts, polling and refresh behavior into Graph-controlled state.
4. Keep 401/403 revocation behavior, 404 unsupported, 503/offline, and missing configuration states distinct. Never leak `LOOM_TRAJECTORY_TOKEN` into the frontend.

**Exit:** Authorized users can inspect exactly the same events, raw input/output and source metadata as before, with identical error and cursor handling.

### 3. Consolidate the contextual inspector
1. Preserve span tabs: Summary, Attributes, Timing, Raw and recorded relationships.
2. Preserve event tabs: Summary, Input, Output, Timing, Raw, and exact sequence provenance.
3. Render these in Graph's established card/dock. On selection expose exact recorded IDs, `read_from`, missing parent/duplicate warnings, events and failure state.
4. Do not invent tool-consumer edges, causal relationships, or execution completion. Unknown stays explicitly unknown.

**Exit:** All old inspector fields and raw JSON remain available for each record type.

### 4. Move entrypoints and lifecycle
1. Send chat trace links, imported trace results, sessions, Work context, Experiments and application navigation to the *single Graph state*.
2. Maintain selected scope, source and graph context; stop/abort trajectory polling when its stream is not active.
3. Keep the genuine workflow-execution services in `main.ts`, including schedule execution and run polling.
4. Make the Knowledge graph the one graph route; do not create a second stand-alone Graph page next to it.

**Exit:** No functional action depends on navigating to Executions.

### 5. Delete old presentation only after all gates
1. Remove `#view-executions` and its legacy `trace-browser-*` and `trajectory-*` shells **after** consumers are remounted in Graph.
2. Remove `"executions"` from `Mode`, `ALL_VIEWS`, `VIEW_MENU_MODES`, and obsolete `setMode` start/stop wiring. Redirect any stored legacy navigation to Graph.
3. Remove only redundant view code; retain `trajectory.ts`, `trajectory_reader.rs`, `execution-graph.ts`, data services and source modules where still used.
4. Update stale UI copy such as "View → Executions"; search all code and tests for legacy selectors and routes.

**Exit:** No separate Executions destination exists; no data source or feature was removed.

### 6. Release verification
1. Run `npm run build`, `npm test`, Rust tests and `npm run shots`. Extend screenshots to Graph-based discovery and durable event exploration, including narrow viewports.
2. Compare IDs, parent IDs, counts, event hashes, event sequences and raw payloads across old and new adapters.
3. Verify direct trace ID open, global search, facets, referenced filter, paging, alternate source, archive import, error/revocation states, cursor resume, active stream polling and cancellation.
4. Stress-test a 150+ span graph and large indexed trace datasets. Do not expand thousands of nodes by default or draw unreadable dim edges.
5. Capture a running Tauri screenshot and inspect a real Loom trace and a real authorized durable trajectory before declaring implementation complete.

**Exit:** reviewer can prove lossless feature parity and no broken Work/Experiment workflows.

## Quiet Complexity UI constraints

- Keep the **graph as the primary visible surface**, with only a compact search, optional scopes and contextual inspection.
- Do not reproduce the Executions table as an always-visible panel, make duplicate toolbars or create decorative 3D objects.
- Use gradual graph disclosure and actionable selection, not global expansion.
- Clearly distinguish relationships established by stored IDs from mere ordering or spatial proximity.
- Keep durable provenance, trace completeness, backend source labels and uncertainties visible without cluttering the canvas.

## Source references

- [Executions markup](https://github.com/Ejaramillo1/loom-ide/blob/desktop-stabilization/index.html)
- [Shell mode/entrypoint wiring](https://github.com/Ejaramillo1/loom-ide/blob/desktop-stabilization/src/main.ts)
- [Trace discovery](https://github.com/Ejaramillo1/loom-ide/blob/desktop-stabilization/src/trace-browser.ts)
- [Graph renderer](https://github.com/Ejaramillo1/loom-ide/blob/desktop-stabilization/src/knowledge-graph-view.ts)
- [Graph model](https://github.com/Ejaramillo1/loom-ide/blob/desktop-stabilization/src/knowledge-graph-model.ts)
- [Durable trajectory view](https://github.com/Ejaramillo1/loom-ide/blob/desktop-stabilization/src/trajectory-view.ts)
- [Durable event contract](https://github.com/Ejaramillo1/loom-ide/blob/desktop-stabilization/src/trajectory.ts)
- [Rust trajectory gateway](https://github.com/Ejaramillo1/loom-ide/blob/desktop-stabilization/src-tauri/src/trajectory_reader.rs)
- [Graph visual regression harness](https://github.com/Ejaramillo1/loom-ide/blob/desktop-stabilization/scripts/graph-shots.mjs)
