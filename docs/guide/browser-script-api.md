# Browser Script API

English | [中文](browser-script-api.zh.md)

## Goals and interaction rules

The browser entry point for the model follows the organization of the reference implementation: a single `use` MCP tool, an independent JavaScript execution environment per call, the `agent.browsers` object API, the browser skill instructions, and an API manual generated from host capabilities. Browser pages are held by the Electron main process and are not destroyed when a script ends.

The conversation area no longer shows browser thumbnails. A browser page is shown through a right-side workbench tab when it is created or explicitly selected; the workbench expands and switches only when the product session that owns the operation is in the foreground, and background sessions MUST NOT take over the current conversation. The existing rules are unchanged: files and terminals have multiple instances, and subagents and background processes have one instance each.

## Model tool and execution lifecycle

The `anywhere-browser` MCP publishes only `use({ code, title, timeout_ms? })`; `title` describes the operation in the user's language. The default execution time limit is 60 seconds and the maximum is 120 seconds. Each call creates a new Worker; the Worker is reclaimed after execution completes, an error, a timeout, a cancellation, a disconnected request or an expired account, and further browser commands are refused. Script calls within the same product session are admitted serially; different sessions are independent.

JavaScript supports top-level await, dynamic import of the official bootstrap, explicit text and image output, and the result of the last expression. The browser API is reinitialized on every call; variables and module caches are not kept across calls. The Worker receives no account credentials, vault password, full host environment or main-process objects. The Worker/VM is not presented as an operating-system security sandbox; browser operations MUST still pass the signed binding held by the main process, command-argument validation, tab ownership, generation, and the resource-lease checks.

A script obtains `setupBrowserRuntime` through `await import('anywhere:browser')` and uses `agent.browsers` after calling `await setupBrowserRuntime({ globals: globalThis })`. The permitted helper modules declare only the capabilities that are actually implemented and do not copy paths or imports from the reference project that cannot be executed.

## Object API and documentation

`agent.browsers.list/get/getDefault/getForUrl/open` provide backend discovery, selection, and reuse of same-site tabs. The only backend actually available today is the desktop built-in browser `iab`; unimplemented extension or standalone headless backends are not claimed.

`browser.documentation()` returns the full API and workflows supported by the current host; supplementary instructions such as screenshots are read on demand through `agent.documentation.get(name)`. Method declarations and documentation are generated from the same capability registry; an unimplemented method MUST NOT appear in the manual alone. The browser skill is injected under the product's existing visibility rules: when the desktop capability is unavailable or disabled, a dead entry point is not injected.

`browser.tabs.list/get/new/selected/finalize` manage stable logical tabs; `tab.goto/url/title/reload/close/screenshot` and `tab.playwright` provide page operations. `playwright` is the product's high-level API facade: actual operations reach the main process through controlled commands and cannot directly obtain Electron, the CDP transport, or arbitrary WebContents.

The locator API keeps a strictly unique target; role, text, label, placeholder, testId, CSS and ref are passed through an explicit locator description. Locators are rebuilt from a fresh snapshot when needed and are not automatically switched to the first match after a failure. The supported scope, iframe/Shadow DOM boundaries, and wait limits are documented per actual capability; no success receipt is fabricated for an API that does not exist.

Each new logical batch first returns the current tab list for the model to check, then selects a tab based on ID, URL and title facts. Page reading relies primarily on DOM snapshots, and locators are based on snapshot evidence. After every state change the result is observed first; screenshots are used only as visual evidence. Failures, strict-match errors, cancellations, and uncertain results are returned explicitly, and side effects are never silently retried.

## Identity and internal commands

A script cannot select or override the owner, product, connection, product session, engine session, scope, partition, or generation. The product session is resolved for each MCP request from the credential's binding and the engine's `_meta.session_id`; the main thread captures that identity for the whole script, and every Worker command re-checks the scope and the current execution eligibility.

Internal commands share the shape `{ action, tabId?, params? }`; the main thread validates them against the registered schema and calls the existing browser guest owner. This command dispatch is no longer published directly as a model tool. Cross-session tabs, closed IDs, bare guestIds, stale generations, and late requests after a cancellation MUST be rejected.

A script timeout or cancellation ends the control request without closing pages on its own initiative. An explicit `tab.close()` closes only the target tab; `finalize({ keep })` only marks hand-off and does not treat a leftover page as a deletion request. When the user deletes a product session or switches accounts, the existing product resource-cleanup contract still applies; the reference implementation's semantics for session deletion are not carried over.

## Verification requirements

Coverage includes the single tool in the real MCP tools/list, the strict schema, bootstrap/dynamic import/top-level await, per-call variable isolation, last-expression and image results, loop and async timeouts, cancellation/disconnection/account switching, same-session serialization, cross-session tab rejection, documentation-capability consistency, and the packaged worker location.

The high-level API is verified with an isolated transport and a real guest fixture for locating, waiting, strictness, page reuse, and lifecycle; the native Electron regression goes through the real HTTP MCP → Worker → API → main process → guest, not only simulating script results in tests.
