# Desktop KV storage contract

English | [中文](desktop-storage.zh.md)

Desktop theme, drafts and the open-file history share the current profile's `web-storage.sqlite`. The default root for development startup (`start.sh`, the source backend and unpackaged Electron) is `~/.anywhere-code-dev` under the current user's home directory; the default root for the packaged App is the current user's `~/.anywhere-code`. Both profiles use the same layout: `product.db` is in the root, the embedded engine is in `engine/`, the local device is in `devices/local/`, and the desktop KV, vault and logs are likewise stored under the selected root. `ANYWHERE_PRODUCT_DATA_ROOT` can select an isolated profile, and the desktop always passes the selected root to the backend explicitly; the directory is created by the application. Relative data paths in YAML are resolved from the repository root and do not change with npm's backend cwd. Development does not implicitly read the App profile, nor does it migrate old data automatically. A standalone engine keeps the original default of `engine.db` under its existing cwd; `globalHome` keeps the user's home for third-party resource discovery and is not the product storage root.

The database is opened through Electron's built-in `node:sqlite`, introducing no new native module. `kv` uses a text primary key and a text value, and `metadata` holds the one-time import state; both tables use `WITHOUT ROWID`. A regular startup reads only the import marker and the required keys, a single-key read uses a primary-key query, and a single-key write/delete does not serialize, scan or copy the history of other sessions.

The main process holds the same storage owner, provides synchronous IPC, and passes the owner to the transition page to read the theme. The theme defaults to light; only an explicit system setting queries the system theme. The transition page has no JSON fallback.

## Import and recovery

The only import source is the original canonical `web-storage.json` of the current profile; sibling profiles, old namespaces and other file names are not checked. On first open, the `json-import-v1` marker is checked again inside `BEGIN IMMEDIATE`, the entire old JSON is read and validated, and each key is `INSERT OR IGNORE`d and committed together with the completion marker. New values already in the database take precedence. An empty object and the empty file the old implementation once allowed are handled as an explicitly empty store; non-object values, non-string values and corrupted JSON fail explicitly.

The bytes and the file of the old JSON are kept as they are. Once the completion marker is committed, later startups and IPC no longer read, parse or stat the old file; values the user deleted in SQLite are not resurrected by the old JSON. Modifying the original file afterwards does not import it again. A new profile with no old file likewise commits the completion marker, preventing an accidental import of late-arriving old data in the future.

The imported data and the completion marker are in the same transaction, so lock contention, read failure, JSON validation failure or process interruption can be retried. Two instances acquire the write lock serially and recheck the marker inside the lock, so nothing is overwritten twice. Failure is thrown explicitly to the startup path and is not interpreted as an empty draft.

## Persistence and errors

The database uses `journal_mode=DELETE` and `synchronous=FULL`. Each set/remove returns `{status:"persisted"}` only after the SQLite transaction COMMIT succeeds; even when the value to write equals the original value, a real persistence receipt MUST be obtained. A failure rolls back and returns `WRITE_FAILED`; there is no in-memory cache that could mask a disk failure. Multiple owners read the committed data directly.

A read failure does not become null. Synchronous IPC always sets a response: on success it sends `{status:"read",value:string|null}`, on failure `{status:"failed",code:"READ_FAILED"}`. preload's `storageRead` passes the plain-object receipt to the frontend, avoiding reliance on Electron's propagation of custom Error properties; the original `storageGet` still returns string/null on success and throws a fixed error on failure. The frontend uses the `storageRead` failure receipt to block fallback to browser storage and the subsequent read-merge-write. The error channel carries no key, value, file path or underlying exception body.

The current profile directory has permission 0700 and the canonical database 0600. Initialization rejects a symlink of the profile directory itself, as well as symlinks, non-regular files and hard links on the database, the import file and the SQLite journal/WAL/SHM names, and does not reach other profiles through these entries. A normal system parent directory is still resolved by the operating system. Replacing the database/directory by another process while running is not supported, nor is mixing, in the same profile, an old product version that still writes JSON.

## Verification

`web-storage.test.ts` and `branding.test.ts` are collected automatically by `npm --prefix desktop test`. For a targeted check, run:

```sh
desktop/node_modules/.bin/tsc -p desktop/tsconfig.test.json
node --test desktop/dist-test/test/web-storage.test.js desktop/dist-test/test/branding.test.js
```

Coverage includes one-time import, original-file retention, no further reading of the old JSON, explicit deletion, failure rollback, corrupted/read-only database, process interruption, multi-instance import, permissions and the links boundary. A fixture of 20,000 keys asserts that the actual query plan is a primary-key SEARCH with no full-table SCAN, and performs multiple targeted reads and writes while reading the old JSON is forbidden.

`desktop/test/run-storage-edit.cjs` covers, through two real Electron processes and a temporary profile, preload/IPC persistence receipts, SQLite BEGIN lock/COMMIT lock/constraint failure, failure not triggering rollback, image write ENOSPC, the account boundary and restart recovery. It reuses the existing product entry point `npm --prefix desktop run test:app` and can also be executed directly once the desktop build is complete. All fixtures use synthetic temporary data and do not touch a real profile.
