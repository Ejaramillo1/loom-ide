# Traces live in loom.db

Status: Loom Desktop stores no traces. Every trace lives in the Loom backend's
single database, `$LOOM_DATA_DIR/loom.db` (default `~/.loom/loom.db`). That
covers live spans, which the backend persists itself, and imported historical
archives. Desktop reads them through the backend's `TraceStoreService`
(`proto/loom/v1/trace_store.proto` in the backend repo).

The earlier Desktop-side trace database is retired. That was the
`loom-trace-db` sidecar together with the `trace_db` commands, live capture
and fallback copies, and the installed `trace-archive` copy under the app-data
folder.

## Commands and endpoints

| Desktop command | Backend call |
| --- | --- |
| `list_imported_traces` | `POST /v1/traces:query` (ListTraces, with facets) |
| `imported_trace_overview` | `POST /v1/traces:overview` (all groups, up to 1000) |
| `imported_trace_project` | `POST /v1/traces:overview` (scoped by project, agent and session) |
| `get_trace` (no source, or `archive`) | `GET /v1/traces/{trace_id}` on the connected Loom |
| `get_trace` with a loopback source | `GET /v1/traces/{trace_id}` on that address |

- **Summaries and ordering:** the backend computes the summaries (root span,
  first-seen project, agent and session, error flag, tokens and cost) and the
  order: referenced first, then the rarer project, then more spans, then
  newest, then `trace_id`.
- **Facet caps:** agent facets are capped at 25 and session facets at 500.
- **UI types:** the types are unchanged (`src/api.ts`). Each list item now
  also carries `source` (`live`, `archive:<sha256>` or `phoenix:<sha256>`).
- **Archive traces:** `get_trace` serves traces that have left the backend's
  memory and imported archive traces from loom.db, with the owner check. The
  `archive` source is kept for the UI and reads the same store. Its
  `read_from` label still says "saved archive", so imported traces are never
  flagged as root-only live captures.
- **JSON handling:** responses are protojson, so names are camelCase, zero
  values are omitted and int64 values arrive as strings. `trace_index.rs`
  accepts all three, and proto field names too.

## Referenced traces stay in Desktop

Experiment notes and results under the references directory are scanned for
32-hex trace IDs. The directory is `LOOM_TRACE_REFERENCES_DIR`, or by default
`~/Documents/loom-experiments`. The IDs found go out as `referencedTraceIds`
on each list and overview request, and the scan is cached for a minute. The
backend marks those traces referenced and sorts them first.

## Old data

Earlier versions left files behind: the installed `trace-archive`,
`installation.json` and the sidecar's database under the app-data folder.
Desktop no longer reads or writes any of them. They are removed by hand after
the backend import has been verified; nothing in the app deletes them.
