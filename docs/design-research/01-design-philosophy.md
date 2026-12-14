# Deliverable 1 — Design Philosophy: Quiet Complexity for Human-Centered Agentic Computing

## Product vision

Build an environment where intelligence is everywhere, complexity is manageable, and the human remains empowered.
The IDE expands what humans can understand, investigate, create, and accomplish. It never reorganizes human thinking around software limitations.

## Human-centered principles (all design judged against these)

1. **Intention:** goals, questions, and creative objectives organize the workspace. Context persists; users do not re-explain.
2. **Agency:** initiate, retarget, interrupt, reject, override, inspect, change autonomy boundaries, and work manually at any time.
3. **Understanding:** consequential AI behavior is inspectable — what ran, why, what evidence, which tools, what changed, what was assumed, what is uncertain, what was verified. Generated explanations are labeled inferred, never ground truth.
4. **Creativity:** the system widens the option space (alternatives, counter-hypotheses, unexpected links) instead of collapsing to one recommendation.
5. **Development:** the system grows user skill — understanding, reasoning, and craft — and avoids dependence traps.

## AI-native characteristics

- Intelligence attaches to work objects (Intent, Work, Artifact, Evidence, Control), not to a sidebar chatbot.
- Objects expose context through shared infrastructure: traces, tests, defects, docs, hypotheses, provenance.
- No object requires its own agent or model instance. One runtime, many lenses.
- Loom grounding: drive `looms serve` over gRPC/gateway (`proto/loom/v1/loom.proto`, 97 RPCs incl. Weave/StreamWeave), reuse sessions, TaskService (19 RPCs), bus/shared-memory, artifacts, GraphMemory, Judge, Teleprompter.

## Agentic collaboration model

- Levels: L0 Manual → L1 Suggest → L2 Supervised → L3 Delegated → L4 Autonomous.
- Promote explicitly with Trust/policy check; demote automatically on deny/fail/overspend with recorded reason.
- `contact_human` is the universal escape hatch at any level.
- Loom mapping: UX Control → `pkg/shuttle/admission_chain.go` Chain (Allow/Ask/Deny) + `PermissionChecker` + Crush-compatible `internal/permission` + `WeaveProgress.hitl_request` 4 states + hold-vs-park (`WithHITLPark`/`ResumeChat`) + `pkg/checkpoint` + `pkg/eventlog` 2-min lease / `ErrEventConflict`.

## Minimalist philosophy: Quiet Complexity

Sophisticated capabilities stay reachable without taxing attention. Rules:

- Unobtrusive chrome; content first; strict grid; 1–2 typefaces; faint alignment; muted code tones.
- Subtractive edits; habit affordances; vessel empty-states; focus room + one highlight; permeable panes; SHE disclosure (Shrink/Hide/Embody); focal color used once.
- Minimalism reduces extraneous load, never meaningful complexity. Consequential info is never hidden for looks.

## Explicit anti-patterns

- Chatbot IDE: chat as the organizing principle.
- Agent protagonist: human reduced to approver.
- Autonomy as progress: more automation always better.
- Minimalism as amputation: hiding gates, uncertainty, provenance, cost.
- Explanation as evidence: narrated reasoning presented as verified trace.
- Notification firehose: every agent event interrupts.
- Unpredictable adaptivity: navigation reshuffles without consent.
- Silent autonomy creep: L2→L4 without Trust + charter + budget.

## Evidence

- Craft `ev_87746008…` + `ev_13cc676d…`: loom Go ELF identity, scale.
- Craft `ev_7c12dba5…`: looms server binary, IDE integration point.
- REA `ev_b0c6a2ce…` (parent): go1.26.8, module `github.com/teradata-labs/loom/cmd/loom`, v1.4.1-0.20261110 pseudo-version, 114 deps, 15 settings.
- Workflow synthesis: B Artifact-diff default + A Intent-chat onboarding + C Spatial-canvas advanced; L0–L4 with Trust gates.

---

## Current direction — Dec 2026 (added 3 Dec 2026; the original text above is historical, Nov 11 2026)

- Philosophy unchanged: Quiet Complexity is still the design direction (see `docs/QUIET_COMPLEXITY_REFINEMENT.md` on GitHub main `Ejaramillo1/loom-ide@27aa256`).
- The frontend is no longer the eframe app this doc was written against. Current stack: Tauri 2 + TypeScript web frontend (`src/` + `src-tauri/`); spatial view is Babylon.js (`src/spatial.ts` on main loads `spatial-player-babylon.html`); the glowing sphere is the Loom state indicator (amber awaiting approval, green completed, red error, blue exploring/executing, purple other). Unity is superseded.
- Loom grounding is still via `looms serve` (gRPC :60051 / HTTP :5006). The RPC counts quoted above (97 LoomService, 19 TaskService) are the Nov 11 2026 snapshot, not current counts.
- Trust gates: still open — no agreed Trust formula; `docs/REMAINING-WORK.md` item 1 (QC-01 residual) still requires the autonomy-to-permission mapping server-side.
- Scope grew beyond this doc: Obsidian markdown-vault integration (notes + knowledge graph, vault as shared store) and the feed/workbench read-only feed view (Track B Phase 3, in main) are not in the Nov 11 design.
