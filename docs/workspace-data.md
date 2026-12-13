# Desktop data lives in loom.db

Loom Desktop keeps no data files of its own. Projects, intents, work items,
experiments, the workspace folder, the Knowledge canvas layout and the
webview's durable localStorage keys all live in the Loom backend's
`$LOOM_DATA_DIR/loom.db`. Desktop reaches them through `WorkspaceService`
(`proto/loom/v1/workspace.proto` in the backend repo). The code is in
`src-tauri/src/workspace_api.rs` and `src/workspace-sync.ts`.

## Mapping

| Desktop data | Where it is stored |
| --- | --- |
| Projects, intents, work items, experiments | Records of kind `project`, `intent`, `work_item` and `experiment`. `data_json` holds the entity exactly as Desktop defines it. |
| Active project, active intent | UI state `projects/active_project_id` and `intents/active_intent_id` |
| Workspace folder | UI state `workspace/root` |
| Knowledge canvas layout | UI state `knowledge/canvas-layout` |
| Durable localStorage (`loom-ide-tauri:*`, `loom.*`, `loom:*`) | UI state `desktop.localStorage/<key>` |
| Display order of each record kind | UI state `desktop.order/<kind>`, owned by Desktop because the backend lists records by last update |

## Knowledge notes

The Knowledge vault lives in `NotesService`, under project
`loom-desktop-vault`.

- **Notes:** each note keeps its vault path, for example
  `00 Agent Proposals/n-….md`, and its exact Markdown, including the JSON
  frontmatter Desktop writes.
- **Versions:** every save is a backend version, and a note's history comes
  from `GetNoteHistory`. Saves pass `expected_version`, so a note changed
  elsewhere is refused instead of overwritten.
- **Ledger:** the edges and audit trail are UI state `knowledge/ledger`. The
  stored text is the vault revision the UI checks before every change.
- **Canvas export:** `Export canvas` writes UI state
  `knowledge/Knowledge.canvas`.
- **Unchanged rules:** provenance, review, linking, archive and the
  "Sync from Loom" mirror work exactly as before (`knowledge.rs`). Only the
  storage under them changed.
- **Legacy vault import:** on connect, the legacy on-disk vault
  (`LOOM_VAULT_DIR`, or `native-app/Research Vault`) is imported once with
  `ImportMarkdown`. Its `.loom/history` snapshots become earlier versions, and
  its ledger is copied if the backend has none yet. The vault is only read.
  An import error is shown in the chat and doesn't block the rest of the
  workspace.

## Startup

1. The stores start **pending**: they hold nothing and refuse writes with
   `WORKSPACE_NOT_CONNECTED`.
2. The first thing the webview does is call `workspace_connect`. Desktop waits
   up to 90 s for its backend (see `docs/backend-lifecycle.md`).
3. Desktop sends the legacy JSON files from `<app-data>/loom-ide/` and every
   localStorage key to `POST /v1/workspace:importDesktopState`. Importing the
   same content again changes nothing.
4. Desktop loads every store from the backend. The first display order comes
   from the legacy files.
5. The webview overwrites its durable localStorage keys with the backend's
   values. From then on it mirrors every write of a durable key to the
   backend; localStorage stays as the synchronous cache the UI reads.

If the backend can't be reached, the chat shows an error and nothing is saved.
When the backend later reports ready, the window reloads and connects again.

## Writes

Every store change goes through `Mirror::sync`:

- A changed entity is written with `PutRecord`, with `expected_version` set
  to the version Desktop last saw. A conflict (HTTP 409) is reported as
  `WORKSPACE_CONFLICT`, and the user is asked to refresh.
- A new entity is written with `expected_version` 0.
- A removed entity is deleted with `DeleteRecord`, which keeps its history.
- When the order of a kind changes, its order list is written to
  `desktop.order/<kind>`.

## Legacy files

Desktop reads the legacy files and the legacy vault only to import them,
and never writes them.
Deleting them is a separate, deliberate step that has not been done yet. It is
marked `TODO(remove-local-files)` in `workspace_api.rs`, and it should happen
only after the import has been verified.
