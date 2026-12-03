# Deliverable 3 — Interaction Model

## Primary objects

- **Intent:** versioned goal + acceptance criteria + constraints. Human owns creation/acceptance; AI may propose refinements, never silently rewrite.
- **Work:** executable unit (session/task/workflow run) linking one Intent to Artifacts/Evidence. States: proposed → active → blocked → review → done.
- **Artifacts:** session-scoped files/outputs with FTS5 search + soft-delete recovery. Grounds in Loom `sessions/<id>/` dirs + workspace tool + artifacts FTS5.
- **Evidence:** cited observations (tool results, test logs, judge scores, diffs) attached to claims. Every AI assertion links ≥1 evidence item; labeled observed / derived / inferred.
- **Control:** gates + policies for autonomous action (approvals, risk levels, budgets). Maps to Loom `approval_required` / `contact_human` / YOLO + admission Chain + PermissionChecker.

## Candidate concepts: keep, merge, or drop

- KEEP **Memory** — persistent cross-session knowledge graph (entities/edges/memories + salience/decay). Grounds in Loom GraphMemory.
- KEEP **Context** — scoped, budgeted per-turn view over Intent/Work/Artifacts (like graph_memory 20% injection), not a stored object.
- KEEP **Identity** — minimal attribution triple (user/agent/session) on every write for auditability.
- KEEP **Trust** — per-agent/per-skill score from approvals and judge pass rates; gates autonomy transitions. Formula still undefined (see D7/D8).
- KEEP **Provenance** — lineage chain Artifact → Evidence → tool-call/session; enables replay and defect bisect.
- KEEP **Collaboration** — first-class handoff protocol (`send_message` + human `contact_human`) with explicit owner at all times.
- Time → metadata only (timestamps, TTL, decay, budgets). Uncertainty → confidence field on Evidence. Knowledge → merge into Memory (episodic) + Skills/Patterns (procedural). Permissions → merge into Control policy rules.

## Autonomy levels and transitions

- **L0 Manual:** AI answers questions only; no tool calls, no writes. Default for new/untrusted skills.
- **L1 Suggest:** AI proposes diffs/commands; every mutation needs one-click Apply. L0→L1 by user toggle per session.
- **L2 Supervised:** read-only + low-risk writes autonomous; pause at Control gates for high-risk (shell, deploy, external send). L1→L2 via explicit `/autonomy 2` + Trust ≥ threshold.
- **L3 Delegated:** multi-step plans within declared budget (time/tool-calls/files); human reviews checkpoints + Evidence. L2→L3 via approved plan + budget; auto-demote to L2 on gate denial or judge fail.
- **L4 Autonomous:** bounded background Work with periodic digests; human by exception. L3→L4 requires Trust-high + explicit scope charter; any Control violation → immediate demote to L2 + incident Evidence.
- All transitions explicit, logged, reversible. `contact_human` is the universal escape hatch: AI blocks Work, states question + options + evidence, resumes only on human reply.

## Core actions

Explain · Investigate · Compare · Test · Refactor · Explore alternatives — surfaced contextually on the selected object, not as prompt engineering. Apply/Reject per hunk; sandbox preview; per-file trust; take-over/assign; budget raise (gated); Memory consolidate (gated).

## Attention states

- **Quiet:** routine authorized work, no interruption.
- **Decision required:** what/why/evidence/alternatives/consequences/uncertainty shown together.
- **Unexpected:** loops, repeated tool failures, overspend, contradictory findings, unresolved errors — inspect, interrupt, diagnose, recover.

---

## Current direction — Dec 2026 (added 3 Dec 2026; the original text above is historical, Nov 11 2026)

- The object model (Intent / Work / Artifact / Evidence / Control) carried into the Tauri frontend; L0–L4 autonomy plus HITL approval cards are implemented in `src/api.ts` on GitHub main `Ejaramillo1/loom-ide@27aa256`, and IDE-side admission + ceiling are already enforced (`docs/REMAINING-WORK.md` item 1).
- Trust formula: still undefined — the "Formula still undefined (see D7/D8)" note above still holds, so the L1-to-L2 and L3-to-L4 Trust thresholds in this doc are not yet enforceable; the server-side autonomy-to-permission mapping is the open QC-01 residual.
- Concept C (spatial canvas) is now the Babylon.js 3D spatial view with the glowing sphere as state indicator, not a 2D card canvas; the 30-card cap lives on only as a design constraint in the repo docs.
- New objects since this doc: the Obsidian markdown vault (notes + knowledge graph) and the read-only feed view (Track B Phase 3, in main).
