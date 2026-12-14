# Sombrero Galaxy — 18 November 2026

The Sombrero photograph now appears automatically in Overview, including when
Moss or another atmosphere was previously saved. **Menu → View → Overview
background** changes the atmosphere; Sombrero Galaxy is the untinted option and
the default for fresh profiles. Other modes retain their reading backgrounds. The photograph
was already bundled but hidden behind the opaque scene; it now belongs to the
visible host CSS background.

Files: `src/main.ts` (existing background menu and startup preference),
`src/style.css` (Overview image, theme veils and opaque reading surfaces),
`scripts/workspace-smoke.mjs` (functional background regression),
`public/backgrounds/README.md` (asset credit), and the decision/evidence records.
No renderer, runtime, dependency or original image changes.

## Decisions taken

- Reuse the existing 3000 × 1681 JPEG (539,335 bytes); keep the 11472 × 6429
  source outside the repo untouched rather than bundle or recompress it.
- Preserve saved atmosphere IDs, but render their tints above the shared
  photograph. Default missing/invalid preferences to Sombrero Galaxy. The
  initial opt-in implementation failed to expose it with a saved Moss setting.
- Keep image rendering in host CSS, as the Babylon decisions require. Use
  stronger White-theme veiling and opaque text surfaces for readability.
- Preserve the current clean `main` checkout; do not switch to the historical
  `tauri-prototype` branch named in older instructions.

## Initial verification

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

## Visibility follow-up

The reported failure had two concrete causes: the running executable was
`src-tauri/target/debug/loom-ide`, while the initial change rebuilt only release;
and the development profile had `moss` saved, selecting the still-opaque
background. The follow-up puts the photograph beneath every retained atmosphere
tint. It does not rewrite the user's saved preference.

The regression now starts a disposable browser profile with Moss saved, then
asserts the scene includes the photograph before any menu interaction at all
four viewport sizes. A startup unit check covers fresh, invalid and saved-Moss
preferences. The screenshot below shows the retained Moss atmosphere.

![Overview with saved Moss](evidence/workspace/desktop-dark.png)

Follow-up command results are retained in
[`evidence/galaxy-followup/checks.json`](evidence/galaxy-followup/checks.json).

| Check | Follow-up result |
|---|---|
| Frontend tests | 149 passed, 17 files |
| Frontend build | Passed; existing large-bundle warning |
| Tauri library tests | 145 passed, 2 ignored |
| Preserved native-app tests | 22 passed |
| Rust formatting | Passed, src-tauri scope |
| Spatial browser smoke | Four viewports, 32 state captures, recovery tests; zero browser exceptions |
| Tauri debug and release builds | Both passed, no bundles |

Both debug and release executables are rebuilt so either launcher receives the
change. An already-open process must be closed and reopened to load the new
executable; it was not terminated because it could contain unsaved work.

Native-window pixel inspection remains unavailable: the computer-use inventory
exposed no native app surface. The visible photograph was checked in the
generated Chromium screenshots, and no live model turn was sent.
