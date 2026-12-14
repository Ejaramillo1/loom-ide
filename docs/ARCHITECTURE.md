# Loom IDE — architecture and ownership

Status: P0 of the repository audit. This document records boundaries and
ownership. It does not move code, and it changes no runtime behavior.
Measured at commit `50aaa91` on `main`.

## Ownership boundaries

- **Loom server** (separate repository, `loom/`): agents, execution,
  sessions, memory, and the authoritative `loom.db`. It owns workspace
  records.
- **Rust desktop host** (`src-tauri/`): native files, backend lifecycle,
  the HTTP client for the Loom server (`workspace_api.rs` uses the Loom
  WorkspaceService over HTTP), and authentication. Legacy JSON data is
  handled by an import step. The host is not the Loom backend.
- **TypeScript UI** (`src/`): rendering, user interaction, graph views, and
  client-side application state. It reaches the host only through Tauri
  IPC, and `src/api.ts` is the central place for that.
- **Browser preview**: a development-only fallback (`src/api.ts`, backed by
  `localStorage`). Its data is not authoritative desktop persistence.
  Nothing in the browser path may be presented as saved desktop state.

Rules that follow from the boundaries:

- Do not add a second Loom client in the frontend. Loom traffic goes
  through the host.
- Do not change the authoritative `loom.db` model to fix directory layout.
- The Loom server stays in its own repository. Splitting this repository
  into a frontend repository and a host repository is not planned.

## Folder status

| Path | Status | Notes |
| --- | --- | --- |
| `src/` | Production UI | 67 flat modules. `src/main.ts` is 9,971 lines. |
| `src-tauri/` | Production host | `src/lib.rs` is 3,405 lines and its `generate_handler!` lists 100 commands. |
| `shared/navigation.rs` | Shared Rust | Included by `src-tauri` and `native-app` through `#[path]`. Moving it breaks both. |
| `native-app/` | **Conflicting status** | `README.md` lists it as the active Living Workbench. `native-app/README.md` says it is deprecated and that Tauri no longer launches it. See open decisions. |
| `unity-memory-palace/` | Legacy, opt-in | The top-level README calls it a legacy surface. The Babylon scene is the current spatial player. |
| `public/spatial-player*` | Legacy spatial page | Second Vite input (`spatial-player-babylon.html`) is the current spatial page. |
| `scripts/` | Development and verification | Smoke, screenshot, and fixture tools. |
| `docs/` | Documentation | Mixes current guides with dated progress reports. Not yet split into current and historical. |
| `app/` | Launcher | `open-local.sh` for opening the app locally. |
| `judge/`, `reference/` | Not classified | Confirm owners before moving. |

## Constraints for later phases

- Nine test files in `src/` read `src/main.ts` as text with `?raw` imports
  (for example `src/attention.test.ts`). Any split of `main.ts` must update
  those tests in the same change.
- `vite.config.ts` names `spatial-player-babylon.html` and `index.html` as
  build inputs. Moving either page requires a config change.
- `src-tauri/src/lib.rs` includes `shared/navigation.rs` by relative path.

## Target layout

The conceptual target from the audit. It is not a move list.

```
src/
  app/            bootstrap, navigation
  features/       graph, chat, agents, sessions, work, experiments, knowledge, spatial
  platform/       tauri/ (typed IPC client), browser/ (preview adapter)
  shared/         UI, types, utilities
src-tauri/src/
  app/            startup, command wiring
  commands/       IPC entrypoints
  loom/           Loom server HTTP/SSE client
  workspace/      workspace adapters
  knowledge/ lifecycle/ security/
```

## Phase plan

Each phase is its own reviewable change. None rewrites existing commits.

| Phase | Change | Status |
| --- | --- | --- |
| P0 | Ownership rules, this document, fixes to stale docs | Done in this change |
| P1 | Extract feature modules from `src/main.ts` | Not started |
| P2 | Extract command registration and adapters from `src-tauri/src/lib.rs` | Not started |
| P3 | Separate API types, IPC transport, and browser adapter in `src/api.ts` | Not started |
| P4 | Organize styles and graph modules by feature | Not started |
| P5 | Reconcile legacy projects and documentation | Blocked on the open decisions below |
| P6 | Stricter typing, linting, and security checks | `strict` enabled in `tsconfig.json`. Clippy warnings still do not fail CI. |

## Open decisions (owner needed)

- **Status of `native-app/`.** Keep it as an active window, or retire it
  to `legacy/`. Reconcile the top-level README with `native-app/README.md`
  first.
- **Status of `unity-memory-palace/`.** Move it to `legacy/` or keep it at
  the root. The spatial config references are in `vite.config.ts`.
- **`AGENTS.md` working path.** It names `/home/ed/loom-ide-tauri`, which
  is not this checkout.
- **Tauri security review.** `src-tauri/` registers 100 commands in `generate_handler!`.
  Each privileged operation (file access, process control, network) needs
  an authorization and input-validation review against
  `src-tauri/capabilities/`.

## Verification

- `npm run build` (runs `tsc` then `vite build`)
- `npm test` (Vitest; 35 files and 412 tests at `50aaa91`)
- `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml --lib`
- `cargo fmt --check --manifest-path src-tauri/Cargo.toml`
