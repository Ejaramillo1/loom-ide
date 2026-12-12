# Persistent trace database (imported traces and live captures)

Status: Imported historical traces can be stored in and read from an
installation-owned database, and newly acquired (live) traces are kept there
too. Projects, notes, work, experiments and canvas layouts are not stored
there yet.

## What it does

- `persist_imported_trace_archive` still saves the archive exactly as before
  (staged copy, `active-N.json` selection, nothing overwritten). When the
  trace database is installed, it then loads that saved archive into the
  database and reports the result in the same message.
- `get_trace` with `source: "archive"` asks the database first. Once the
  active archive has a committed import, the database is authoritative for
  it: its answer, including "not found", is final. Until then, and whenever
  the database is not installed or cannot start, the archive is read directly
  as before.
- The imported-trace list and overview (`list_imported_traces`,
  `imported_trace_overview`, `imported_trace_project`) answer from the
  database once the active archive is migrated, with the JSONL index's exact
  semantics (root, first-seen project/agent/session, `loom.session_id`
  fallback, ordering, facet caps, referenced traces from loom-experiments).
  Unmigrated archives and an absent sidecar keep the in-memory index.
- A live trace read from Loom is stored in the background, and
  `capture_live_trace` does the same for a chat reply that names its trace.
  A capture replaces that trace's stored rows, so a growing trace never
  duplicates a span. When Loom cannot serve a trace (unreachable, or it no
  longer holds it: HTTP 404/502/503/504) the stored capture answers;
  refusals (401/403) are returned as they are. Captures are kept per caller
  identity, scoped by a SHA-256 fingerprint of `LOOM_SERVER_TOKEN` (never
  the token), because Loom serves a trace only to the caller that produced
  it. `Trace.read_from` names where a copy came from.
- The archive (`traces.jsonl`) is never modified or deleted. It is the
  migration and recovery source: re-importing it is always possible.

## Read layers

| Layer | Answers what |
|---|---|
| Connected Loom (live) | A live trace, first. The read also stores a copy in the database in the background. |
| Trace database (live capture) | A live trace only when Loom cannot serve it (offline, 404/502/503/504) and only for the caller identity that captured it. Never answers a 401/403 refusal. |
| Trace database (saved archive) | Imported listing, overview and single-trace reads once the active archive is migrated. |
| In-memory index (JSONL) | The interactive read layer, retained: the sole reader while the archive is unmigrated, while the sidecar is absent, or when the database cannot answer. It is cached (path + length + mtime) and rebuilt when the archive file changes. |

The database and the in-memory index are alternatives selected by
capability, not a stack: the index is never fed from the database and the
database is never fed through the index. Live traces never pass through the
index.

## Where data lives

| Path (under the app data directory) | Contents |
|---|---|
| `loom-ide/installation.json` | This installation's ID, created once and never rewritten. Every database row carries it. |
| `loom-ide/trace-archive/` | The saved JSONL archive (unchanged). |
| `loom-ide/trace-db/` | The database: catalog file, table data, and `staging/` for an import in progress. |

## Guarantees and how they are met

| Requirement | Mechanism |
|---|---|
| No duplicates on re-import | Source identity is the archive's SHA-256. A committed source is reported, not imported again. Rows are written with insert-if-absent on their full key. |
| Interrupted import recovers | Rows are written first and a ledger row last. Readers only see sources with a ledger row. Re-running the import completes it without duplicating the rows already written. |
| No collisions between installations or sources | Key: (installation ID, source ID, trace ID, span ID). A trace present in two sources of one installation is reported as ambiguous unless the archive is named. |
| Nothing recorded is lost | Each row keeps the original span JSON verbatim. Typed columns (times, status, error text, session, tokens, cost) are derived from it, and `usage_keys` / `session_source` say which attribute supplied each value. |
| Totals are not double-counted | Spans are classified by `usage_scope`: `llm_call`, `aggregate`, `turn_total`, `conversation_total`, `persistence_record`. Trace token and cost totals sum `llm_call` spans only; reported turn totals are stored separately for comparison. |
| Elapsed time is not a span sum | Each trace stores `elapsed_us` (latest end minus earliest start) and `span_time_sum_us` separately. The UI's "Span time sum" keeps its existing meaning. |
| Root and parents are not guessed | `root_span_id` is the earliest span without a parent; `parentless_count` and `parent_missing_count` record when that is not unique or a parent is outside the trace. |
| Unknown ownership stays unknown | Rows have no owner field and no session is inferred. The database is local to the installation and is not served to any server. |

## Diagnostics (Tauri commands)

| Command | Returns |
|---|---|
| `trace_db_status` | Whether the sidecar is installed and running, its PID, uptime, restarts, last error and import progress, how many imported-trace reads and listings the database and the archive/index answered, how many live traces were captured, failed to capture, or served as fallback, and the database's schema version, row counts and import ledger. |
| `trace_db_import` | Imports (or resumes importing) the active saved archive. |
| `trace_db_verify` | Re-counts every committed source against its ledger row and lists rows from imports that never committed. |
| `trace_db_stats` | Fixed aggregate queries over this installation's imported traces (no free-form SQL). |
| `capture_live_trace` | Fetches a live trace from the connected Loom and stores it, for a chat reply that names its trace. Best-effort from the caller's side; errors are for diagnostics only. |

Errors are `CODE: message`: `TRACE_DB_NOT_INSTALLED`, `TRACE_DB_UNAVAILABLE`,
`TRACE_DB_INIT_FAILED`, `TRACE_DB_TIMEOUT`, `TRACE_DB_NOT_MIGRATED`,
`TRACE_DB_NOT_FOUND`, `TRACE_DB_AMBIGUOUS`, `TRACE_DB_CORRUPT`,
`TRACE_DB_SCHEMA_NEWER`, `TRACE_DB_IMPORT_MISMATCH`, `TRACE_DB_BAD_REQUEST`,
`TRACE_DB_INSTALLATION_CORRUPT`.

## The sidecar

The database engine runs in a separate local executable, `loom-trace-db`,
which the app starts on first use and restarts if it exits. It reads one JSON
request per line on stdin and writes one JSON response per line on stdout. It
opens no network port. The app looks for it in `LOOM_TRACE_DB_BIN`, then next
to the app executable.

The sidecar is built locally from a restricted dependency and is **not**
distributed with this repository. Without it, the app behaves exactly as it
did before this change.

## Verification

`scripts/trace-db-native-check.mjs` runs the built app (not a browser, not
mocked IPC). It imports a synthetic archive through Knowledge → Sources →
Save imported archive, reads it through `get_trace`, opens it in
Knowledge → Graph, restarts the app, and checks persistence and re-import.

On Windows, Tauri finds its data folders through the shell, not the
`APPDATA`/`LOCALAPPDATA` variables, so the check isolates itself by running an
app built with a test-only identifier. It refuses to run against any other
identifier, and it removes only that identifier's folders before it starts.

```
npx tauri build --no-bundle --config '{"identifier":"com.loom.ide.tracedbcheck"}'
node scripts/trace-db-native-check.mjs --app src-tauri/target/release/loom-ide.exe --sidecar <path to loom-trace-db.exe>
```

Rebuild without `--config` afterwards; the test build must not be used as the
real app.

## Not done yet

- 📋 Projects, notes, work, intents, experiments and canvas layouts stay in
  their JSON files.
- 📋 The sidecar is not bundled by `tauri build`; it must be placed next to
  the app or named in `LOOM_TRACE_DB_BIN`.
