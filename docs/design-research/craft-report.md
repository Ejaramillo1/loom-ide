# Investigation report

**Question:** What would a dev environment look like if AI were native to the platform but designed around human cognition, intention, creativity, and agency — and how can Loom's actual architecture support it?

**Purpose:** Design a human-centered, AI-native development environment built on the Loom agentic platform; expand human capabilities while preserving intention, agency, understanding, creativity, and growth

**Done when:** 8 Markdown deliverables written outside Loom repo (philosophy, research, interaction, UX concepts, Loom assessment, architecture, validation, roadmap) + Craft findings/handoff recorded; no premature IDE implementation

## What we looked at

- loom (A Linux (or Unix) program)
- looms (A Linux (or Unix) program)
- /home/ed/work/loom/bin/loom
- /home/ed/work/loom/bin/looms
- /home/ed/work/loom/bin/loom-mcp
- /home/ed/work/loom (source, read-only)

## What we found

### loom is an unstripped Linux x86-64 Go (go1.26.8) ELF executable, 83448768 bytes, sha256 0e40eab9..., entry 0x403840, with 50000+ functions and 178684 strings (discovery truncated at analysis limit).

- **Confidence:** Seen it (observed)
- **Evidence:**
  - `ev_877460089741346094e27f4d2ceac0d2781532d24556867440cad7f196eee430` — loom is a program for Linux, built for x86_64 (64-bit). It looks like it was made with Go (go1.26.8). (address=0x403840 (entry point))
  - `ev_13cc676ddd7512daa023af8d5017c2eb6f9e37682f5de66725dd35a451e68f99` — ELF (Linux, Android, BSD) executable for x86_64 with 50000 functions, 178684 strings, 119 imports from 2 libraries. Function discovery stopped at an analysis limit, so the function list is incomplete. (address=0x403840 (entry point))

### looms is the Loom server binary: unstripped Linux x86-64 Go (go1.26.8) ELF, 111129704 bytes, sha256 534da3e0..., and is the IDE integration point via looms serve (gRPC :60051 / HTTP :5006).

- **Confidence:** Seen it (observed)
- **Evidence:**
  - `ev_7c12dba59923600f982129b3ac34b80a82c7fefb5e75372ed6499ba080497366` — looms is a program for Linux, built for x86_64 (64-bit). It looks like it was made with Go (go1.26.8). (address=0x403840 (entry point))

## Open questions

_None outstanding._

## How this was done

- **Mode:** Deep (the original's code and files could be read)
- **Engines:** builtin
- **Limitations:**
  - 284 indirect jumps could not be resolved; code they reach may be missing
  - function discovery stopped after 50000 functions; the function list is incomplete and some code is not analysed
  - functions reached only through computed pointers or at run time may be missing; absence is not proof
  - toolchain and packer hints come from markers that can be faked or borrowed

## Handoff

Done: REA+Craft verified Loom Go binaries (loom 83MB 0e40eab9, looms 111MB 534da3e0, go1.26.8); 8 deliverables in /home/ed/work/agentic-ide/ (01-philosophy … 08-roadmap); findings fnd_1/fnd_2 + hyp_1 supported. Next: P0 spikes (Weave/chat-loop/session/eventlog/decision/MCP/config/storage, RPC count 151vs163, scheduler latency, MCP Apps interactivity, internal/agent split, LSP stub), then P1 Trust/budget/Evidence definitions + A/B/C prototype tests. Traps: bin/ are dev pseudo-version builds not stripped releases; layout needs REA_PWNTOOLS_PYTHON; strings truncated 2000/16098; no Docker images inspected; Fukasawa/Ive secondaries only; all IDE transfers inferred; zero IDE user data.

## Evidence ledger

- `ev_877460089741346094e27f4d2ceac0d2781532d24556867440cad7f196eee430` **core_target_triage** — loom is a program for Linux, built for x86_64 (64-bit). It looks like it was made with Go (go1.26.8). (Seen it)
- `ev_13cc676ddd7512daa023af8d5017c2eb6f9e37682f5de66725dd35a451e68f99` **core_overview_show** — ELF (Linux, Android, BSD) executable for x86_64 with 50000 functions, 178684 strings, 119 imports from 2 libraries. Function discovery stopped at an analysis limit, so the function list is incomplete. (Worked it out)
- `ev_7c12dba59923600f982129b3ac34b80a82c7fefb5e75372ed6499ba080497366` **core_target_triage** — looms is a program for Linux, built for x86_64 (64-bit). It looks like it was made with Go (go1.26.8). (Seen it)


---

## Addendum — Dec 2026 (added 3 Dec 2026; the original report above is historical, Nov 11 2026)

- The 8 deliverables were copied into `Ejaramillo1/loom-ide` `docs/01–03` and expanded there; this folder stays local-only research, not in GitHub.
- What followed: Tauri 2 + TypeScript frontend + Babylon.js spatial view (sphere as Loom state indicator); Obsidian markdown-vault integration; Track B Phase 3 read-only feed view in main; salvage PR #4 (project vault resolution, `native-app/src/project.rs`) merged 3 Dec 2026. GitHub main used for this addendum: `27aa256`.
- Still open from the handoff above: the Trust formula is still undefined, and the P0 spikes were partly closed via the audit catalogues (`docs/audits/`, `docs/REMAINING-WORK.md`) rather than the experiments sketched here.
- The evidence bundle (`craft-evidence-bundle.json`) is kept as-is as the Nov 11 evidence record.
