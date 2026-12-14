# Local backend lifecycle

Loom Desktop starts, supervises and stops its own local Loom backend
(`looms serve`), so the app works without a separately started server. The
code is in `src-tauri/src/backend.rs`.

## Who owns what

The backend owns all Loom data in `$LOOM_DATA_DIR/loom.db` (default
`~/.loom/loom.db`), including its schema, migrations and writes. Desktop never
passes a database path. It reaches the data only through the backend's API.

## Gateway address

Desktop talks to the first address it finds, in this order:

1. `LOOM_ADDR` (`host:port`).
2. The backend's own settings: `LOOM_SERVER_HOST` and `LOOM_SERVER_HTTP_PORT`,
   then `server.host` and `server.http_port` in `$LOOM_DATA_DIR/looms.yaml`.
   A wildcard bind host (`0.0.0.0` or `::`) is reached on `127.0.0.1`.
3. `127.0.0.1:5006`.

## Startup: attach or start

Desktop probes `GET /health` at the gateway address and acts on the result:

| Probe result | What Desktop does |
| --- | --- |
| 2xx, or 401/403 (a Loom with auth turned on) | **Attaches.** The backend is marked `external`, and Desktop never stops it. |
| Nothing listens, and the address is loopback | **Starts** `looms serve --http-port <port>` as a child process, marked `desktop`. |
| Nothing listens, and the address is remote | Starts nothing: Desktop only starts a backend on this machine. |
| Something else answers on the port | Starts nothing, so it doesn't bind a second server to the same port. |
| `LOOM_MANAGE_BACKEND=0` | Attach-only: Desktop never starts a backend. |

Desktop looks for the `looms` binary in this order:

1. `LOOM_SERVER_BIN`. If this names a missing file, that is an error, not a
   fallback to another binary.
2. `looms[.exe]` next to the Desktop executable.
3. `PATH`.

The child process runs from the data directory with Desktop's environment, so
`LOOM_DATA_DIR` and the other `LOOM_*` settings reach it unchanged. Its output
is drained, and the last lines are kept for error messages.

## Monitoring

- **Starting:** Desktop polls `/health` with backoff (250 ms, doubling to 5 s).
  The backend has 90 s to answer.
- **Ready:** Desktop polls every 5 s. A failed probe marks the backend
  `degraded`. After six failed probes in a row, Desktop treats a managed
  backend as hung, stops it and restarts it.
- **Crash:** Desktop restarts a managed backend after 1, 2, 4, 8 and 16 s.
  After 5 restarts it gives up, and the phase becomes `stopped` with the last
  error. The budget resets after 2 minutes of stable running.
- **Attached backend goes away:** after three probes in a row find nothing
  listening, Desktop re-runs the attach-or-start decision. It may then start
  its own backend.
- **Stopped:** Desktop keeps re-checking every 10 s, so it attaches to a
  backend started by hand. Clicking the status pill (`loom_backend_restart`)
  retries starting one with a fresh restart budget.

## UI

- `loom_backend_status` (command) and `loom-backend-status` (event) carry
  `{phase, owner, addr, pid, binary, restarts, last_error, detail}`.
  - `phase` is one of `starting`, `ready`, `degraded` or `stopped`.
  - `owner` is one of `desktop`, `external` or `none`.
- The header status pill shows `Starting Loom…`, `Loom restarting…` or
  `Loom stopped` while the gateway is unreachable. Its tooltip shows the last
  error and who owns the backend (`src/backend-status.ts`).

## Shutdown

On app exit (`RunEvent::Exit`), Desktop stops the backend **only if it
started it**. An attached backend keeps running. On Unix, Desktop sends
SIGTERM first and kills the backend after 5 s. On Windows, Desktop terminates
the backend's Job Object (the backend and any tools it started), and SQLite's
WAL keeps the database consistent.

## Crash recovery (Windows)

Desktop puts each backend it starts, right after spawning it, into a Job
Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. Desktop holds the only
handle to the job. If Desktop exits in any way, including a crash, Task
Manager or a forced logoff, Windows closes that handle and ends the backend
and everything it started. No orphaned `looms` is left holding the port or
`loom.db`, and the next launch starts a fresh one.

Only children Desktop spawns join the job. A backend Desktop attached to was
started by someone else, is never in the job, and survives both a Desktop
crash and a normal exit. If the job can't be created or assigned, Desktop
logs a warning and runs the backend uncontained, as before.

## Testing

- Unit tests (`cargo test --lib backend::`) cover binary resolution, address
  resolution, the attach-or-start decision, state transitions and backoff.
- On Windows, three tests cover crash containment using `ping` as a stand-in
  process:
  - Closing the job ends only the contained process.
  - Terminating the job spares an independent process.
  - `desktop_crash_takes_managed_child_but_not_independent_one` runs a
    separate "Desktop" process that contains a child through `job::contain`,
    kills that Desktop outright, and checks that the contained child is gone
    while an independently started process is still running.
- To test end to end against a real `looms`, run this (it is opt-in, because
  it runs a real backend against the real data directory):

  ```
  LOOM_SERVER_BIN=/path/to/looms LOOM_ADDR=127.0.0.1:5096 \
    cargo test --lib backend::tests::real_looms -- --ignored --nocapture
  ```
