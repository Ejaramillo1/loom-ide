# Loom IDE — Living Workbench

Loom IDE is a Tauri desktop app for working with Loom agents. Start with an intent, open a workspace, and work alongside an agent while keeping the conversation, files, and evidence together. The central sphere shows Loom’s connection and activity state. You can edit files, keep notes, and plan work locally while the gateway is offline.

![Loom IDE overview with the central sphere, workspace shortcuts, and Conversation open](docs/screenshots/loom-ide-overview.webp)

*Browser preview from GitHub `main` at `5c78a91`, with the default Sombrero Galaxy background and Loom offline.*

## Run it

From the repository root, use Node.js 24 (the CI version), npm, and Rust 1.90 or later. On Linux, install the [system dependencies](#system-dependencies) first. Then start the desktop app:

```bash
npm ci
npm run tauri dev
```

Tauri starts Vite on port 1420 and opens the desktop window. To use chat, agents, sessions, or workflows, start your configured Loom gateway in another terminal:

```bash
looms serve --http-port 5006
```

For frontend development, `npm run dev` serves a browser preview at `http://localhost:1420`. Use it in place of the desktop command. Work and intents use browser-local storage, and supported Loom calls go through Vite’s `/api/loom` proxy. Use the desktop app for native filesystem access. To build desktop bundles, run `npm run tauri build` and look under `src-tauri/target/release/bundle/`.

### System dependencies

On Ubuntu, the desktop build requires development libraries for WebKitGTK, GTK, the app indicator, SVG, TLS, and audio:

```bash
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev \
  libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev \
  libasound2-dev
```

## What you can do

| Area | How to use it |
| --- | --- |
| Work and intents | Define a goal, create a work item, set success criteria, and link a session. The desktop app checks stored work and intent policy before dispatching a request. Manual blocks execution. Loom governs tool behavior once a request is admitted. |
| Code and Knowledge | Open and edit files in the selected workspace. Use Knowledge for local Markdown notes, relationships, backlinks, canvas, and review. |
| Agents and conversation | Select an agent or session from the gateway, follow a streamed reply, and respond to a human-input request. The pending-request list contains requests the IDE has observed. |
| Experiments, workflows, and evidence | Compare experiment arms, track workflow outputs, and inspect recorded results. Work-level cost summaries use the IDE’s recorded runs. |

The desktop shell uses vanilla TypeScript and CSS in [src/](src/) and Rust commands in [src-tauri/](src-tauri/). Native commands read local stores or call Loom over HTTP. The [stream reader](src-tauri/src/loom_stream.rs) handles both server-sent events and the gateway’s newline-delimited JSON responses.

![The Work view in a fresh Loom IDE workspace, with the form to create the first work item](docs/screenshots/loom-ide-work.webp)

*Offline browser preview of the Work view before the first work item is created.*

## The sphere and the spatial view

The spatial view runs **Babylon.js** inside the Tauri window. Vite builds its [player page](spatial-player-babylon.html) alongside the main interface. The sphere, Dark and White appearances, and reduced-motion behavior are part of the workbench design. See the [renderer decisions](docs/babylon-migration/decisions.md) and [workspace screenshots and checks](docs/babylon-migration/workspace-repair.md).

The earlier [Unity project](unity-memory-palace/README.md) is retained for reference. The [native Living Workbench](native-app/README.md) is a retired second window whose notes, graph, canvas, and review features moved into Tauri’s Knowledge view. Neither is required to launch the current desktop app.

## Collaboration feed

The planned project feed will bring human and agent updates, evidence, and pending decisions into one chronological view. The [UX epic](https://github.com/Ejaramillo1/loom-ide/issues/2) tracks this work. The [read-only view design](https://github.com/Ejaramillo1/generalist-gaming-agent/blob/4c05e93994a918a7acde749cfea951bae9d9d3ef/docs/feed/workbench/workbench-feed-view-design-revision.md) specifies how the IDE should replay committed events through `feed.read` and display decisions when only part of the history has loaded. The current human-input cards serve requests observed during Loom sessions.

## Verify a checkout

Run these checks from the repository root after `npm ci`:

```bash
npm test
npm run build
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
cargo test --locked --manifest-path native-app/Cargo.toml
npm run test:spatial
```

The spatial smoke test builds the frontend and starts its own preview and headless Chromium. Install Chromium or set `CHROMIUM_BIN` to its executable. For a dated account of what was exercised against a live gateway, see the [integration recheck](docs/audits/quiet-complexity-loom/18-integration-gaps.md). The [CI workflow](.github/workflows/ci.yml) currently targets `tauri-prototype`.

## License

Prototype — no repository-wide license chosen yet. The native package metadata and bundled-font notices are documented alongside that project.
