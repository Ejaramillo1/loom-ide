# Sombrero Galaxy — 18 November 2026

Select **Menu → View → Background: Sombrero Galaxy** in Overview. The choice
persists. Other modes retain their reading backgrounds, and existing atmosphere
choices keep their values. The photograph was already bundled but hidden behind
the opaque scene; it now belongs to the visible host CSS background.

Files: `src/main.ts` (existing background menu and startup preference),
`src/style.css` (Overview image, theme veils and opaque reading surfaces),
`scripts/workspace-smoke.mjs` (functional background regression),
`public/backgrounds/README.md` (asset credit), and the decision/evidence records.
No renderer, runtime, dependency or original image changes.

## Decisions taken

- Reuse the existing 3000 × 1681 JPEG (539,335 bytes); keep the 11472 × 6429
  source outside the repo untouched rather than bundle or recompress it.
- Add an optional background through the existing menu; do not change saved
  choices or the sphere's state semantics.
- Keep image rendering in host CSS, as the Babylon decisions require. Use
  stronger White-theme veiling and opaque text surfaces for readability.
- Preserve the current clean `main` checkout; do not switch to the historical
  `tauri-prototype` branch named in older instructions.

## Verification

All seven commands succeeded; exact commands, exit codes and durations are in
[`evidence/galaxy/checks.json`](evidence/galaxy/checks.json). Logs are retained
alongside it, with trailing whitespace normalized.

| Check | Actual result |
|---|---|
| Frontend tests | 148 passed, 17 files |
| Frontend build | Passed; existing large-bundle warning |
| Tauri library tests | 145 passed, 2 ignored |
| Preserved native-app tests | 22 passed |
| Rust formatting | Passed, src-tauri scope |
| Spatial browser smoke | Four viewports, 32 state captures, recovery tests; zero browser exceptions |
| Tauri release build | Passed, no bundle; `src-tauri/target/release/loom-ide` refreshed |

The added smoke selects the actual menu option, decodes the served JPEG,
asserts dimensions/size, reloads the saved selection, captures both themes,
checks opaque reading surfaces, and verifies the editor background is unaffected.
The first smoke attempted menu selection before JavaScript installed the menu;
the test now waits for the actual triggers. The corrected final run passed.

![Dark Overview](evidence/workspace/sombrero-dark.png)

![White Overview](evidence/workspace/sombrero-white.png)

Remaining verification limit: these are disposable offline Chromium captures,
not native WebKit/Tauri window pixels. The desktop executable was rebuilt, but
personal preferences and backend data were not changed by a live app run.
