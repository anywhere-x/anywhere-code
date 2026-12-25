# App startup performance

English | [中文](app-startup.zh.md)

## Startup boundary

App startup covers the point when the desktop main process begins executing to the point when the main window has loaded the product page; the conversation body, the model catalog, and the session list load afterwards, and their timing is observed separately.

The desktop main process starts the engine and the product backend in dependency order. The backend starts only after the engine passes `/healthz`; the backend opens its listener only after it has finished initializing the database, the built-in resources, and the engine identity; and the desktop loads the product page only after it passes `/api/health`. Returning healthy early cannot be used to hide an incomplete required initialization.

Loading the transitional page and capturing the login-shell environment can overlap with service preparation. The login shell uses an asynchronous child process, waits at most 5 seconds, and falls back to the process environment on failure; the child process still receives only allowlisted environment variables. Loading of the transitional page is settled before the main page navigates, so that the two navigations do not overwrite each other.

The parallel phases share the startup cancellation signal. A transitional-page failure immediately cancels the health-check wait and keeps the first failure reason; a user quit cancels the shell capture and the health polling. Cleanup waits for the in-flight resource registrations to complete and then closes them together, so a browser bridge or child process that returns late does not escape reclamation.

## Deliberate quit

When the user chooses "Quit Anywhere", presses `⌘Q`, or closes the Windows main window, the desktop first queries the local engine for session status. If sessions are still working, it shows the count and defaults to "Stay"; remote sessions are not counted. When no session is working it quits directly; when the status cannot be confirmed, it reports that the status is unknown. Once the user chooses to quit, the windows close normally first, and then the engine and the product backend are stopped. If an unsaved file prevents the window from closing, the services keep running. Repeated requests during quit neither skip cleanup nor stop the services twice. On macOS, closing the window alone still only hides it, and clicking the Dock icon resumes use.

## Desktop timing

The `[startup]` events in `userData/logs/desktop.log` carry a fixed `phase`, `status`, `duration_ms`, and `elapsed_ms`. Timing uses a monotonic clock and is not affected by system clock adjustments.

| phase | What is observed |
| --- | --- |
| `shell_environment` | Login-shell environment capture, overlapping window initialization |
| `desktop_storage` | Desktop KV initialization; only the first import reads the old JSON, later reads go by primary key |
| `loading_page` | Transitional page loading, overlapping service startup |
| `browser_bridge` | Built-in browser control-plane listener and saving the port preference |
| `engine_config` | Engine configuration and host key preparation |
| `engine_spawn` | Creating the engine child process |
| `engine_health` | Waiting for the engine `/healthz` to succeed |
| `backend_spawn` | Creating the product backend child process |
| `backend_health` | Waiting for the backend `/api/health` to succeed |
| `product_page` | Loading the product page; the completion event's `elapsed_ms` is the cumulative time of this main-process run |

The `duration_ms` of parallel phases cannot simply be added together. `Engine started` only means the engine has created its listener, not that the health check has completed. The page having finished loading is also not the same as the conversation data having loaded.

## Backend timing and repeated work

The backend `[startup]` events record `product_database`, `builtin_skills`, `builtin_subagents`, `embedded_engine` (embedded mode only), `builtin_engine_connection`, and `default_agent` separately. Identity validation also records `engine_transport_discovery` and `engine_product_identity` separately, to distinguish HTTP request waiting.

Timing events record only the fixed phase name, status, and duration; they carry no environment variables, URLs, identities, request results, or exception bodies.

The historical-data safety gate only queries whether sessions or credentials exist and does not count all historical rows. Built-in resources are synced incrementally by content: identical files are not rewritten, and changed, missing, or modified packaged content is repaired, while withdrawn resources are deleted. On an ordinary restart with an unchanged browser port, the port preference file is not atomically replaced again; when the port changes, the file persistence and atomic replacement still run.

## Engine maintenance and historical data

A normal startup does not rebuild the current maintenance set from the full journal. Patrols, wakes, and blocked-handling read the current-agent and pending-block views folded in the same transaction as journal reads and commits; the existence proof for concurrent resolution uses identity-index point lookups. Recovery of stale leases on a single machine runs on a background thread managed by the shutdown flow, and a new lease of the current process is not re-claimed by the recovery thread. Background-process registration recovery and archive-expiry candidates are paged by cursor.

Finalization reconciliation for live entries only enumerates executions that still have a temporary entry, point-looks-up their final card, and deletes the corresponding live entry after docs are successfully published. The in-memory catalog and the Redis catalog are added to and removed from atomically together with entries; an execution that has been cleaned up no longer takes part in periodic reconciliation. The current Redis layout uses 64 fixed buckets, with documents, the candidate index, and the event stream in the same slot. The old Redis layout requires downtime for offline handling; the runtime provides no compatibility scan for old keys, and this round's code verification does not equal a deployment switch.

SQLite `/healthz` still executes a real `SELECT 1`, with a shared-lock wait budget of 100ms. Without the lock it reports unhealthy, the desktop keeps probing, and the dependency is not declared available early.

The boundaries MUST be recorded separately: creating a new index for the first time and the desktop's first import of the old JSON are one-time upgrade work affected by the size of the existing data; the more unfinished work there is, the larger the total of background recovery and candidate screening; whole-session archiving preserves atomicity, and the actual cost of a single cleanup grows with the number of expired compaction blocks and the byte volume of this run. Returning 100 items per batch does not mean the database only ever checks 100 rows.

## Desktop KV and catalog reads

Desktop preferences and session drafts are stored in a standalone `web-storage.sqlite`, and the theme and IPC use the same storage owner. The old `web-storage.json` is read only during the one-time transactional import; the data and the completion marker are committed together and the original file is kept; afterwards, reading, writing, and clearing a single key no longer parse or rewrite the whole history. A read failure propagates through an explicit receipt and cannot be downgraded to an empty draft; write and delete failures provide no persisted-success receipt. See [Desktop storage](desktop-storage.md) for the full behavior.

The session catalog belongs to the data loaded after the main page: the chat route resolves identity from single-session metadata, the sidebar reads through a stable-triplet cursor, the first 200 entries are shown first, and the rest of the catalog is committed in one final pass, avoiding cumulative OFFSET, per-page COUNT, and repeated prefix merging. The visible window periodically reads the catalog version, and when the version is unchanged the whole catalog is not re-sent.

## Verification principles

Startup is verified with an isolated temporary directory, synthetic history, and dynamic ports, to avoid touching a profile, sessions, credentials, or database that are in use. Large-history-scale regressions constrain the query workload, the per-round processing volume, and the lock-wait boundary first; millisecond timings on a single machine are samples only and are not treated as a cross-machine performance commitment.

New desktop startup tests are automatically collected by `npm --prefix desktop test`; backend timing and built-in resource tests are automatically collected by the backend Vitest suite. See [Verification](../reference/verification.md) for the complete commands and execution order.
