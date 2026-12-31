# Engine configuration and integration

English | [中文](engine-configuration.zh.md)

> This repository holds the product side only. The engine and the device programs are not built here: they come from the npm platform packages `@anywhere-x/engine-<os>-<cpu>` and `@anywhere-x/device-<os>-<cpu>`, resolved through the entry packages `@anywhere-x/engine` and `@anywhere-x/device`.
> The product starts its own Engine: the backend launches this machine's Engine as its child process, in every launch mode (web development, Electron source development and the packaged App alike). There is nothing to start by hand and no Engine address to configure.
> The product talks to the engine through the SDK over HTTP + JSON + SSE.
> Development and verification commands are in the root README.

## Direct product device calls and Terminal

The product obtains a unified `Device` through `connectProductDevice()`; files, directory facts, Git, workspace resource scanning and the interactive terminal all use the same set of methods.
For a local device the connection factory creates the in-process `LocalDevice` from `@anywhere-x/engine-sdk`; for a remote device it creates the HTTP `DeviceClient` from `@anywhere-x/engine-sdk`.
Both follow the same device protocol, and the HTTP Runtime reuses the LocalDevice implementation. Local product operations need no loopback HTTP and do not require the agent engine to be online.
Observation and stopping of an agent's background processes still go through the engine and verify ownership by `(session_id, agent_id, process_id)`; interactive-terminal records are never used as a substitute.

The Shell, PTY, platform paths and environment variables of the interactive terminal are handled by the device layer; the frontend uses xterm.js to interpret raw output and input, and the product never assembles platform Shell commands to imitate a terminal.
The product table `terminals` persists only owner, session, device, root/cwd, label and order; the `env` that was passed in is not stored.
Refreshing the page only stops the frontend observation and does not close the device PTY; the same terminal ID is restored and the output retained by the device is replayed. Only explicitly closing the interactive tab requests that the PTY be closed.
The PTY itself and its scrolling output are held by the device process; revival across a device-process restart is not promised. PTYs that are explicitly lost or already ended are not returned by the refreshed list, and an unreachable network MUST NOT be inferred to mean ended.
Device output is read continuously from an absolute byte cursor, and each terminal retains the most recent 16 MiB; `base_offset` declares the boundary of truncated history, and the frontend shows the gap and then continues reading.
The active terminal keeps a continuous SSE through `terminalOutput(id, offset, {follow: true, signal})`, pushing whenever the PTY produces output; the normal interactive path no longer issues a snapshot read every 250ms. Switching tabs or hiding the panel cancels the observation and keeps the PTY and the cursor; on resume reading continues. Omitting `follow` remains the compatible, bounded snapshot read. Input uses separate, ordered HTTP POSTs; the long connection sets a timeout only for connection establishment and is not cut by the ordinary request deadline once established, while heartbeats and backpressure are handled by the forwarding layer.
`terminalStatus()` is a lightweight read and does not decide liveness by re-downloading historical output. Input-ID deduplication while running keeps the most recent 4096 entries, a window the device declares explicitly in its facts.
When the device closes it releases the output and the deduplication set; terminal records and natural-exit history are both reclaimed within bounds.

## Run-limit wiring contract

The product run configuration `limit_config.max_iters` and `limit_config.max_running_subagents` both default to `null` (unlimited); the first time each is enabled it is filled with 2000 and 10 respectively, and an existing explicit custom value is kept as is. Disabling submits `null`, and the settings draft within the current account keeps the most recent values for re-enabling; clearing an enabled number field restores 2000/10. "Restore initial settings" saves both as `null` and resets the displayed draft to 2000/10; after a refresh, state and saved values are restored from the server, and the draft shown while disabled is not persisted separately.

Request assembly maps the iteration count to `config.budget.max_steps`; the concurrency count is sent only as the engine top-level `config.max_running_subagents`, an explicit `null` is kept as is, and neither is placed in `budget` or in a `subagents[]` definition. Run duration is still initialised as `budget.max_wall_s = 86400`, and its independent switch can save `null`. Model retries, network timeout and output-idle timeout are initialised from the run configuration as 10, 120 seconds and 180 seconds respectively, and are passed through to the main model, explicit subagent models and the reviewer. The product Route validates limits and context atomically before writing to the database; an invalid value MUST NOT partially update other configuration. The regression entry point is in [verification](verification.md#model-runtime-parameter-regression).

`max_running_subagents` is the entry-point limit on active subagents. Active means the task has not reached a terminal state: accepted dispatches, follow-ups, and subagents nominally `running` all count, while blocked and waiting do not release an activity slot; the same subagent counts once by identity. When the limit is reached while creating or waking an idle subagent, the tool directly returns the retryable `subagent_capacity_exceeded`, and the rejection creates no subagent and delivers no task; appending a message to an active subagent does not take a slot. Pausing, resuming and failure takeover of an already accepted task are not blocked by this limit, and the limit introduces no queueing and no new SSE state. The execution lease remains responsible for exclusive execution rights and stale-holder isolation and does not carry this activity quota.

## Message-level metadata contract

`SessionChatInput` / `sessions.chat` → `POST /api/sessions/chat` → SDK `submitSessionInput`. The product's optional top-level `metadata` maps to `input.metadata`, whose value is a free JSON object the product defines. Omitting it or sending `null` means no declaration, and the empty object `{}` is kept; arrays and scalars are rejected by the Route with `400 INVALID_ARGUMENT`. No separate metadata size limit is imposed; the overall request limit applies.

metadata is independent of `content`, images and `config`. The engine stores it and projects it into the inbox and the timeline; it does not enter model input. Key names, what a source means and how it is interpreted are defined by the product, and this product does not infer identity from `source` or any other arbitrary key or add display cards on that basis. The frontend `InboxItemView`, unread placeholder nodes, and the `input.received` and `inbox.message` nodes all keep the outer metadata, and history and SSE share the same projection. Send-intent retries, withdraw-draft save/restore and edit-resend save/restore keep the original object value and follow the existing request-identity rules.

## Permission wiring contract

The product uses `permission.preset` to select a common configuration the engine has already defined; the engine is responsible for the full table lookup, expansion and explicit merge.
A product-composed mode is tagged with `permission.name` and supplies the concrete configuration; the display name is passed through and echoed as is, and takes no part in the engine's permission computation or AI review.
The two fields may coexist, MUST NOT be normalised into one field, and MUST NOT be dropped on the grounds that it "does not decide directly".
The authority is the engine repository's permission spec PM-25, PM-26 and PM-28; the subagent file format is in the "Register Subagent" page of the built-in skill `anywhere-usage-guide`.

Subagents support a `preset` reference; it is expanded first and then checked against the parent permission ceiling under the existing narrowing rule, and a ceiling violation returns an error naming the widened field.
The parent's `presence`, `attitude` and `reviewer` are still supplied by the parent agent; "may only narrow" MUST NOT be turned into a ban on preset selection.
The reference and the product display name are kept across saving, requests, agent echo and reload; effective permissions are a computed result and never overwrite the source selection.

```json
{
  "permission": {
    "preset": "workspace_default",
    "name": "产品工作区模式"
  }
}
```

A subagent's permission fragment goes in `subagents[].permission`, for example `{"preset":"readonly","name":"代码审查模式"}` under a parent with `full_ask`. A product-composed subagent mode that has no engine preset can use:

```json
{
  "permission": {
    "name": "产品临时目录模式",
    "paths": { "write": { "allow": ["{tmp}"] } },
    "description": "产品声明的临时目录限制，父权限上限仍适用"
  }
}
```

There is currently no entry point for registering custom presets. An unknown `preset` is reported explicitly as `INVALID_CONFIG`; it is never treated as a label or fallen back to by its full fields.

The product permission selector offers exactly three options:

| Product option | Declaration sent |
|---|---|
| Default permissions | `permission.preset = workspace_default`, expanded in full by the engine |
| AI review | Reference `preset = workspace_default`, overriding only `name = ai_review`, `attitude = ai_review`, the review model `reviewer` and an accurate description; `presence`, `paths` and `rules` are expanded from the engine's default preset |
| Full access | `permission.preset = full_access`, expanded in full by the engine |

The AI approval model is configured below the provider list in Settings → Models. All conversations with AI approval enabled share this preference. By default each conversation uses its current main model. Choosing a fixed model stores its product ID independently of the selected provider and conversation. If the chosen model is removed or disabled, AI approval requests fail until the user selects another model or resumes following the conversation model.

The backend assembles `permission.reviewer.model` from the resolved reviewer and sets `timeout_s` to 120 seconds. The reviewer uses element 0 of its public `thinking_options` array, which is `off` when the model supports disabling thinking. Models without levels use their base `off` configuration. Model identity, protocol, connection and encrypted credentials follow the same assembly process as ordinary requests. The main model keeps its own thinking level.

The eight historical engine presets keep their original references and compatible echo; they can still be sent as is but are no longer product dropdown options, and a historical level is never mapped to a wider permission. The full permission object on `/sessions/chat` is a per-request override and is not promised to be saved as the product's session default. A client that keeps sending an arbitrary composed mode must hold the complete original declaration; when an agent summary has only `name` without a recoverable preset or complete original declaration, the session page stays at "no permission selected" and requires an explicit choice — it MUST NOT auto-fill `workspace_default` or rebuild paths or rules from the name. The product's built-in AI review restores the selection under the explicit echo combination `preset = workspace_default`, `name = ai_review`, `attitude = ai_review`; other presets are not replaced because of an AI name or attitude. An old AI summary without a preset cannot restore the full paths and rules and follows the "no permission selected" semantics to block an ordinary send and prompt an explicit re-selection; only the user re-selecting AI review produces a new default-preset combination. An existing complete send intent and edit-resend draft is retried with its original object, and its paths are not rewritten automatically. A new AI selection keeps the default workspace and temporary-directory write boundaries and the five `ask` rules (`git push`, `git commit`, `sudo`, `| sh`, `| bash`); an operation that hits one of these rules, or an out-of-bounds operation that needs confirmation, goes to AI review. The real SDK → engine `load_config` → `restore_config` → `derived` integration verifies that no rule is lost or duplicated, and a subagent keeps its own preset/name/narrower paths and inherits the parent's AI attitude and review model.

AI review still keeps the default workspace boundaries and does not mean extra permission has been granted. The `permission.description` given to the main agent states explicitly: operations within the ordinary scope run as usual; when a user task genuinely needs Bash to escape the sandbox, first submit a non-empty `sandbox_escape_reason` explaining the necessity, which the AI approves or rejects — no user click is needed and approval is not guaranteed. Once a failure is confirmed to be caused by a sandbox restriction, a new request may be made with a reason; retrying the same request as is or circumventing the restriction is not allowed. Escaping the sandbox grants no sudo or administrator identity, and forbidden paths, red lines and credential protection stay in effect; the short description shown in the UI is maintained separately from this model guidance.

The reviewer judges using all the read, legitimate user requests of the reviewed agent's current and previous two effective executions; it first excludes the rewind dead zone, orders them oldest to newest with newer modifications/cancellations taking precedence, and never reads history across parents. The main agent uses human requests; a subagent uses the task it received and follow-up messages. The user need not supply exact Shell syntax: the review judges whether the concrete operation is reasonably necessary for completing the task and appropriately scoped; an escape reason is data to be evaluated, not an already granted authorisation.

An approval answers only the current approval block and provides no entry point or API to remember, view or manage historical approval rules. Subsequent requests use only the currently explicit `permission.rules` and never append rules automatically from a historical session column. The historical database columns and migration are kept only for storage compatibility and are no longer read or sent.

`name` itself imposes no restriction, and read-only or full access is never guessed from a name. The product maintains no second set of permission defaults, and it never expands only the write paths while dropping the preset's `ask` rules.

## Session archive and deletion contract

Archive and restore take the engine's confirmed result as authoritative. Clicking archive first only checks the engine's archive preconditions: the product calls the SDK `archiveSessionNext` through the persisted binding without `close_active`, and never stops anything on its own. When the engine refuses with `ARCHIVE_BLOCKED`, nothing has been stopped; the product shows what the engine reported is still pending (a running task, items waiting for an answer, queued messages) and asks whether to stop the session and archive it. Only an explicit confirmation sends the request again with `close_active: true`, under a new request id, so the user does not have to stop the main and subagents separately or to abandon outstanding background registrations. The single-session and the batch route take the same strict boolean `force`, which is accepted only together with archiving; in a batch, the sessions the engine refused are asked about once and only the confirmed ones are sent again. Within one session transaction the engine reclaims all execution rights, ends execution under the stop contract, handles undelivered deliveries and abandons background-process registrations, and only then packs the archive; no new hot-fact writes are admitted before success, and a failed transaction rolls back as a whole. Abandoning a registration does not kill the system process on the device or forge a normal completion result. The ordinary archive mode keeps its precondition checks, and the product does not bypass the guard with step-by-step retries. Closing a side chat is a removal the user already confirmed, so its archive step winds the side chat down directly; a host archive winds down the side chats it hosts in the same way.

The product updates the directory's `archived` flag only after the engine confirms; on an authorisation error, an unreachable engine or a failed transaction it keeps the previous flag and returns the specific error, and does not treat a running state that can be closed automatically as a precondition requiring manual user action. Single and batch operations share this rule; a batch response's `updated` contains only the sessions confirmed successful, and failed items are returned separately. Binding resolution recognises `id` by the explicit session route and never mistakes a same-named field of another resource for a session.

After a successful archive the session cannot be read or continued; if it is currently being viewed, the view returns to the home page. The archive page offers only restore and permanent deletion, with no preview of historical content. Restore likewise requires engine confirmation, and a failed session stays in the archive list. Closing-archive keeps queued messages but clears their automatic wake declarations; unarchiving does not automatically re-execute an old task — only a new user request continues the work. When the account, engine or session is switched during the operation, a late response MUST NOT modify the UI state of the new scope.

The engine deployment setting `server.archive_retention_s` gives the retention period of archived content in seconds, default **604800 seconds (7 days)**; the period starts from a successful archive, expiry cleanup is performed by the engine patrol, and a repeated archive confirmation does not extend it. `server.allow_archive_delete` defaults to `false`, and while it is off the product cannot clear content early. The Anywhere embedded backend runtime and the desktop host both turn this switch on explicitly and keep the engine's default retention period; a standalone remote engine is configured by its deployer, for example:

```yaml
server:
  archive_retention_s: 604800
  allow_archive_delete: true
```

Product permanent deletion applies to archived sessions only. The SDK `deleteSession` submits the session id and a stable request id to `POST /sessions/delete`. The product verifies and saves the success receipt, then cleans up local resources, directory entries and bindings. A cleanup failure after the receipt was received can be continued later. When the first success receipt is not received, a subsequent `SESSION_NOT_FOUND` cannot confirm that deletion; the product keeps the directory entry and returns an error. Deletion keeps the engine's session clear marker and product ownership, while device working directories and files remain managed by the device.

## Web development environment

Web development uses three processes. The frontend and the backend are started by the developer; the Engine is started by the backend itself and is its child process:

| Process | Started by | Default address |
|---|---|---|
| Product backend | `cd backend && npm run dev`, or `./start.sh` from the repository root | `http://127.0.0.1:9001` |
| Engine (anywhere) | The backend, as its own child process | Chosen by the Engine at start: a free loopback port, reported to the backend |
| Frontend | `cd frontend && npm run dev` | `http://127.0.0.1:9002` |

### How the Engine is configured

No Engine deployment file is written by hand. The backend composes the Engine's configuration itself on every start and hands it to the Engine through `@anywhere-x/engine-runtime`, which writes it to disk for the Engine to read; a developer who only runs the product never edits one. What the backend puts in it is fixed:

| Section | What the product writes | Why |
|---|---|---|
| `server.deployment_mode` | `single` | One process, an SQLite store and an in-process message bus |
| `server.host` | `127.0.0.1` | Loopback only. No port is written, and `@anywhere-x/engine-runtime` then asks the Engine for a free one (port `0`) |
| `server.transport_key` | The profile's transport private key | Signs the product's requests to the Engine |
| `server.master_keys` | The profile's master key and its key id | Unseals the `$enc` envelopes the product sends |
| `server.local_devices` | `allow` | The product works on this computer's files through the local device |
| `server.local_runtime` | The local device executable, its profile directory and the host scope | Tells the Engine where the device program is; required whenever `local_runtime` is configured |
| `server.allow_archive_delete` | `true` | Lets the product delete archived sessions before the retention period ends |
| `auth.allow_product_registration` | `true` | Admits the product's registration of this profile; open registration requires a loopback listener |
| `components` | An SQLite store and an in-process bus, unless the product YAML names others | The product's own storage choice for the Engine |

The keys come from the profile's identity record, `engine/local-identity.json` under the product data root, which the product creates on the first start and never regenerates for an existing profile.

The transport key and the master key are written to that launch configuration in clear text, so the configuration file exists only for as long as the Engine needs to read it: the Engine reads it once at start, before it announces readiness, and the backend removes the file as soon as the Engine is up. Nothing under the profile keeps a second copy of the key material, and removing `engine/local-identity.json` is the rotation.

The standalone Engine's own configuration, for a deployment that is not run by the product, is the engine repository's subject; the product does not read it and this document does not describe it.

### Product-side environment variables

| Variable | Meaning |
|---|---|
| `ANYWHERE_ENGINE_URL` | Engine address. The product does not reach its Engine through a configured address: every start overwrites it with the address the Engine it just launched reports. It need not be set |
| `ANYWHERE_PRODUCT_CONFIG` | Names a product YAML explicitly; otherwise the user configuration and code defaults are used — see the root README |
| `ANYWHERE_PRODUCT_DATA_ROOT` | Product data root (this is where the SQLite product.db lives); a backend without an explicit root always defaults to `~/.anywhere-code-dev`; only the packaged app defaults to `~/.anywhere-code` and passes it to the backend explicitly, and `NODE_ENV` does not decide the profile |
| `ANYWHERE_DEFAULT_USER_ID` | Optional identity override; defaults to the current system login account (it becomes the JWT `sub`) |
| `PORT` | Backend listen port, default 9001 |

```sh
cd backend && npm run dev
```

Start the backend with no Engine settings at all. On every start it opens the profile's product database, starts this machine's Engine, registers the product with it once for a new profile, binds the product's durable connection to the address the Engine reports, and only then listens. The first start of a profile and every later one take the same path; there is no separate first-time registration step and no second start that reuses an earlier registration.

The product's credential for the Engine is held in the profile's encrypted credential vault under the built-in connection in the product database, and is used for every request; a later start does not register again. An existing profile whose identity record is missing is refused rather than given a new key, because a new key could not read what the old one sealed.

### Electron source development and release boundary

Build `backend` / `frontend` first, then rebuild `better-sqlite3` for the Electron ABI, and run the desktop `npm run dev`. The backend starts this machine's engine itself; the desktop shell starts only the backend. A packaged App uses the engine under `engine/bin/`; a development checkout takes it from the npm platform package of the running operating system and architecture, through `@anywhere-x/engine`. The engine platform package carries the engine alone. The Device comes from its own platform package, `@anywhere-x/device-<os>-<cpu>`, resolved through the entry package `@anywhere-x/device`; the backend then tells the engine where it is through `server.local_runtime.device_executable`, which the engine requires whenever `local_runtime` is configured. No environment variable names an engine or a device program.
The source `start.sh`, the unpackaged desktop app and the development backend default to `~/.anywhere-code-dev` under the current user's home directory; the packaged app defaults to the current user's `~/.anywhere-code`. Each profile's `product.db` is at its root, the embedded engine under `engine/`, and the local device under `devices/local/`; desktop KV, the vault and logs all belong to the selected profile. The Engine's launch configuration, `engine/engine-config.json`, is written beside the database on every start and removed as soon as the Engine is serving, so it is not expected to be found in a running profile; the key material itself lives in `engine/local-identity.json`. Directories are created by the application, and relative data paths in YAML are resolved from the repository root. `ANYWHERE_PRODUCT_DATA_ROOT` may override the root explicitly, and both the source and the packaged desktop app pass it to the backend explicitly. A backend without an explicit root always uses `~/.anywhere-code-dev`; `NODE_ENV=production` only takes part in choosing the repository YAML, does not choose the app profile, and does not make the backend read `~/.anywhere-code/product.yaml`. Launch modes within the same data root reuse the persistent key material and do not generate mutually incompatible separate keys; different profiles are isolated from each other and neither delete nor rebuild existing keys. A standalone deployed engine keeps its original default behaviour of `engine.db` under the current cwd. The product configuration reads only the selected profile, never reads other profiles implicitly, and the desktop app does not force a non-existent production YAML.

The desktop installer delivers the matching Rust Engine, Device and Node SDK. Build and verification entry points are in the [product README](../README.md).

Desktop login uses password authentication, while the Web app keeps its existing QR-code OAuth. The origin guard of the desktop main window stays enabled;
there is currently no desktop OAuth redirect flow, so the desktop QR-code entry is not shown, and the product preload is not granted to other sites.

The product name, desktop bridge and product configuration are unified as `anywhere`, `window.anywhereDesktop` and `ANYWHERE_*`. The default product identity is the current system login account (`os.userInfo().username`) and can be overridden explicitly with `ANYWHERE_DEFAULT_USER_ID`. The current user space neither imports nor is compatible with old user data; old directories,
environment names, preferences, the vault, keys and databases are neither read nor migrated, and real old data is not deleted.

The built-in browser MCP keeps the current engine's flat `_meta.session_id = engine_session_id`; the product backend issues a stable browser credential within the bound chat context, carrying the account and the full `{owner_user_id, connection_id, product_id, product_session_id, engine_session_id}` as readable text with no signature and no expiry (`Bearer anywhere-browser.<base64url JSON>`). The desktop decodes that credential, requires the engine metadata to match the binding it names, operates guests, autofill and agent-activity publishing only with that `product_session_id`, and keeps using the product ID uniformly for renderer/IPC/cleanup. A scope, owner, connection, product or product session already declared in the metadata that conflicts is rejected explicitly; a self-reported product ID is not accepted to choose a guest, and a connection is never looked up from the same engine ID. The main agent and subagents share the same session mapping; the same account, product and engine ID on different connections still keep independent product guests. Old accounts' v1-only JWTs and catalogue/probe credentials can only discover the directory and cannot execute tools. `create` only creates and persists the binding; the callable configuration is sent on the next ordinary chat.

The browser bridge listens on `127.0.0.1` only, preferring port 9003 first and thereafter preferring to reuse the actual port of the current desktop profile; another available port is
allocated only when the port is already taken, and the new port is saved for reuse on the next start. After a port change caused by a conflict, sessions that saved the old address are allowed to become invalid;
the engine executes only the declared configuration and provides no address discovery, configuration refresh or old-address compatibility.

The product backend issues the account-bound browser credential described above and delivers it once through the MCP header, which the product seals with `$enc` before submitting to the engine. The engine re-seals that value into `$secret` in its journal, so no plaintext credential is persisted; on each call it opens the stored value again and returns exactly the same text on the wire. Because the credential carries no time, nonce or launch secret, a Run that the engine restores after a desktop restart is still accepted — the credential a Run stored at its first input never changes. The per-launch administrator secret that guards the bridge's internal suspend/restore/delete endpoints is separate: it is regenerated in memory on every desktop start,
is never written to disk and never reads the system keychain (a persistent key would require reading the macOS login keychain at start, which under ad-hoc signing repeatedly triggers the system password prompt);
only the port preference is saved, as plain-text JSON, in the desktop profile's `browser-service-port.json` (the port in the old `browser-service-state.json` is still honoured).
Each request still checks the current account and the scope in flight. After logging out or switching accounts, the old account cannot operate the current browser; after the same account logs in again, the credential for that session is issued again.
Management credentials can only probe and clean up and cannot execute browser tools; the engine subprocess environment holds no browser credential or management key.
Cleanup destroys the guest by product ID and does not revoke an already issued credential, so a stored credential can still rebuild the guest later (there is no revocation registry or dynamic binding callback); because the credential is not signed and has no expiry, this applies equally to any stored copy. A changed configuration is reassembled on the next ordinary chat, involves no user-data migration, and an installation instance that has not restarted cannot be treated as in effect.

The reachable scope of the browser bridge is the desktop's own loopback network space; sharing the configuration with a remote engine does not make it remotely reachable.
The current transport does not provide the old custom domain-policy header, so there is no product-side browser-domain deny configuration; document navigation still rejects
dangerous schemes, non-HTML local files and remote pages entering local files. The screenshot tool returns JPEG, and the tool schema
declares only the parameters actually consumed.

## Backend responsibilities

| Layer | Location | Responsibility |
|---|---|---|
| Connection | `services/engine/connection.ts` | The Engine's current address (`engineBaseUrl()`), read from what the last start reported; a request-scoped client (`getClient(userId)`). Registration, rotation and the plaintext writes of the old singleton credential are retired: the legacy entry points exist only to refuse |
| Sealing | `services/engine/seal.ts` | `$enc` sealing (RSA-OAEP-SHA256 + AES-256-GCM, TTL cache, idempotent) |
| Event stream | `services/engine/stream-proxy.ts` | `POST /api/sessions/updates/subscribe` passes through the target agent's observation events. An update commit carries the cursor and acknowledges the original frame after writing |
| SSE write | `services/engine/sse-write.ts` | Safe write + backpressure wait (a generic part independent of the engine) |
| Read-path forwarding | `routes/timeline.ts` | `POST /api/sessions/timeline/read` reads the first screen, an earlier history page or a complete Run for the target agent. The subagent directory is delivered with the main agent's snapshot |
| Session write path | `routes/sessions.ts` + `_sessionHelpers.ts` | 29 endpoints (8 reads, 21 writes) go through the SDK; the request configuration is assembled by `_sessionHelpers.ts` |
| Devices and files | `routes/files.ts`, `routes/devices.ts`, `services/device-*.ts` | Product directory, user authorisation, unified Device interface; the connection factory chooses LocalDevice or the HTTP DeviceClient, and the business layer is transport-agnostic |
| Git inspection | `routes/git.ts`, `services/device-runtime-client.ts` | Uses the same Device.exec to run a fixed platform script on the target device; the product's own system platform is never taken as the device platform |
| Interactive terminal | `routes/terminals.ts`, `services/local-device-runtime.ts` | The product persists session ownership, name and order; the device owns the PTY and its lifecycle, and xterm.js provides the frontend terminal emulation |
| Permission / tool catalogues | `services/engine-catalogs.ts` | 8 built-in permission groups + 19 built-in tool names (a local copy of the protocol's closed set) |
| Session state | `routes/sessions.ts` → `client.sessionStatuses` | Batch-reads agent/waits/children after per-user authorisation; the product saves only the read-completion cursor, and running state is not stored in the product database |

## Frontend read path

The current read path uses `@anywhere-x/engine-sdk/browser`, and the body goes through the skeleton / transformation / business-view layers:

```text
ChatView / SubagentDetailPanel
  └─ ChatSkeletonTimeline + useSkeletonTimeline
       ├─ useSessionSync（按代理读取首屏并接续 SDK 订阅）
       └─ TimelineSync（entry_key + rev 合并）
            └─ timeline-connector → skeleton/store + skeleton/view
                                      └─ view/entryViews + view/renderers
```

`skeleton/` handles only structure and lifecycle; `timeline-connector/` interprets engine entries and live documents with pure functions;
product policy, component selection, Vue mounting and business requests stay in `view/` and the assembly layer.
`services/timeline/projection.ts` turns observation snapshots, live previews and call timing into product views.
The detailed boundary and verification entry points are in [Skeleton and data transformation](../architecture/skeleton-sdk-boundary.md).

`stop_reason: {kind, text}` is the termination reason of the current execution card; the old `reason` string in existing sessions is read only as historical data.

## Capability decisions

| Capability | Handling | Notes |
|---|---|---|
| Session list / rename / pin / unread | Managed on the product side | The engine stores no session metadata |
| Session deletion | Archived sessions only; calls the deployment-policy-controlled `deleteSession`, verifies the receipt, then removes the product directory entry | The product row is kept while the engine has not confirmed the clear; expiry cleanup defaults to 7 days, and early deletion is controlled by the engine switch |
| Permission catalogue | The product maintains display information such as names and labels | Sends a `preset` reference that the engine expands in full; a composed mode uses `name + concrete permissions`, and default paths or rules are never copied as a second authority |
| Tool catalogue | Local copy on the product side (19) | As above (the protocol's closed set) |
| Git inspection | Uses the device `exec` when needed | The engine has no Git capability; the product-side `GET /api/git/status` reads branch/commit/upstream/ahead-behind/change count on the target device with one `sh -c` Git query; the directory is handed to the device through `cwd`, and the command body contains no caller input |
| Hooks dead letter / redelivery | Removed | Generic hooks have no dead-letter store; product state uses batch views and SSE and does not subscribe to state hooks |
| `virtualfs` device | 400 `DEVICE_UNSUPPORTED` | The engine has only `local`/`http` and never degrades silently |
| MCP `env` | Kept, values **always sealed as `$enc`** | The engine's stdio transport has an `env` section; which value is a secret is never guessed from the key name (a missed guess means plaintext at rest), so everything is encrypted — ordinary configuration becomes ciphertext too, and the only cost is decrypting while troubleshooting |
| MCP custom headers | Dropped + a one-time warning (a Bearer token in `Authorization` is turned into `auth`) | The engine recognises `auth` as the only credential location |
| Network axis of permissions | Dropped + warning | Network reachability is decided by device capability |
| Skill resources | Sends the skill's device path and real description `{name, description, device, path}` with the request | The main agent and subagents both reference the skill path on the configured device; no content-addressed upload or completion marker is written |

## Known limitations

1. **The SDK's `filesRead`/`filesWrite` have no `AbortSignal`/timeout**: a client disconnect can be observed only between 16 MiB chunks, and when the engine hangs midway the only upper bound is the socket. Upstream needs to add `signal`.
2. **`/api/sessions/stream` uses unified control frames**: the `docs/live` payload is unchanged and each event keeps the SDK's `eventId`; the proxy writes downstream successfully and, where necessary, waits for drain before `acknowledge(event)`, never using the parser's end position; drain is bound by the SDK's `AGENT_STREAM_LIMITS.write_timeout_s`, and on timeout the downstream is destroyed without acknowledgement and no further control is written to a blocked socket. The session-ID translation layer maps acknowledgements back to the original event, and `lastEventId()` represents only the acknowledged position. A `control` never carries an SSE `id`; its payload is `{protocol_version:1,stream_id,action,reason,mode?,retry_after_ms?}`. `ready` always has `mode:snapshot|resume`: on snapshot the SDK clears old live state, on resume it keeps the committed state. `reconnect_required` keeps the committed docs/live and the SDK reconnects by backoff and `retry_after_ms`; `closed` stops. reason is the closed set `opening|cursor_expired|retention_lost|stream_unavailable|slow_consumer|frame_too_large|access_revoked|protocol_error`. No 200 is sent before the upstream connection is established; an HTTP rejection keeps `code/retryable`, an engine credential 401 maps to 502, and it MUST NOT log the product out. A transient proxy error after the stream is open sends `reconnect_required/stream_unavailable` (`retry_after_ms:500`); a permission error sends `closed/access_revoked`, and a protocol error sends `closed/protocol_error`. stream_id carries over from ready; if no ready was received, an identity for this connection is generated. The frontend passes through the SDK's explicit rev (including 0) and fills in the product version only when it is absent. A withdrawal updates unread messages and pending configuration through the current event stream's `docs.inbox` and `docs.agent`. Failures are graded only by structured markers and the closed codes; the product HTTP envelope is converted to the SDK's standard error shape at the gateway, and a product error code outside the engine's closed set maps by its explicit retryable flag to `DEVICE_UNAVAILABLE` or `INVALID_ARGUMENT`, with this layer keeping the original code. `ready`, duplicate frames and errors do not reset the failure budget; only docs/live that were applied successfully with an advanced version reset it; the existing budget cap and manual reconnect are kept.
3. **Device binding for a turn's first message**: `/api/sessions/create` now accepts `devices` + `current_device_id` and persists them; sending with an image from the home page is still blocked (`create` accepts only a string `content`).

## Product model identity

The product writes the selected model's record identity into `model.id`; the engine stores, reloads and returns it as is. `model.name` is still the model actually called, and `model.provider` is still the calling protocol; `id` takes no part in the model call. The main agent and subagents are handled the same way: a subagent without an explicit model inherits the complete parent model, an explicit subagent model keeps its own `id`, and the parent identity is never filled in. The frontend echoes the selection only by the declared `id`; a missing or empty id stays unselected, a model removed from the catalogue keeps the original identity and prompts a re-selection, and the identity is never looked up from the model name or protocol.

## Session status read

`POST /api/sessions/status` accepts up to 200 `session_ids`; the product filters by user ownership first and then calls the SDK `sessionStatuses` once. The response keeps the engine's independently versioned `agent`, `waits` and `children`; the current session's SSE uses the same-origin documents. Machine waits raise no notification, while human approvals and product `question` waits notify by stable block identity. Read state records only the `last_completed.run_id` and version actually seen, and completion is never inferred from running-state changes between two polls. ContextPanel keeps its Debug journal page, which pages raw events by sequence through a separate journal endpoint; ordinary status queries do not scan the journal or the timeline to recover the current state.

## Glossary

| Term | Meaning |
|---|---|
| permission preset reference | `permission.preset`: a reference the engine looks up and expands in full while keeping it for echo |
| permission display name | `permission.name`: a product mode marker that is only passed through and echoed, and takes no part in permission computation |
| effective permissions | The permissions actually used for decisions, after expansion and explicit merging and after validation against the parent permission ceiling |
| parent permission ceiling | The parent boundary that a subagent's final effective permissions cannot exceed |
