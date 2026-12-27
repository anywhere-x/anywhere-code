# Contributing to Anywhere Code

English | [中文](CONTRIBUTING.zh.md)

This guide tells you how to start developing once you have the Anywhere product repository source: how to set up, how the code is organised, what path a change takes, how to prove it broke nothing else, and what rules govern documentation changes.

**If you are an agent:** read [AGENTS.md](AGENTS.md) first. It is the construction rulebook for this repository — the environment conventions, the verification order and the delivery gates; [backend/AGENTS.md](backend/AGENTS.md) and [frontend/AGENTS.md](frontend/AGENTS.md) add local constraints for their directories. This guide is the same workflow written for people.

## What this repository is

Anywhere is a local-first AI work client that comes as a web app and a desktop app. **This repository holds the product side only** — the interface, the product database, authentication, resource and device configuration. Execution (agent runs, tool calls, session recovery) belongs to the Anywhere Harness engine, whose source lives in the sibling `anywhere-harness` repository. The product talks to the engine through the `@anywhere-x/*` SDK packages. For what it is and what it does, see the [README](README.md).

## Setting up

You need:

- **Node.js and npm** — the version is whatever the scripts check for: macOS packaging requires 22.12 or later (`package-mac.sh`); the Windows `start.ps1` requires 22.13 or later in the 22.x series, or 24 or later, and rejects 23
- **A Rust toolchain** — not needed to run or to package the product. It is needed only to build the engine or device platform packages yourself, which the engine repository's contributing guide describes
- **Git**

Check out `anywhere-code`. The engine, the device program and the SDK are the `@anywhere-x` npm packages the lockfiles pin; packaging takes them from there, and the Linux Device package that a release carries is fetched as the backend's lockfile pins it.

The root has no runtime dependencies. Install the backend, frontend and desktop dependencies separately.

```sh
npm --prefix backend ci
npm --prefix frontend ci
npm --prefix desktop ci
./start.sh                 # macOS / Linux，启动开发后端与前端
```

Open `http://127.0.0.1:9002`. Windows takes a different route; see the [Windows start guide](docs/guide/windows-start-guide.md).

`start.sh` is only a development launcher: it reads `.env` from the repository root, starts the back end, which starts this machine's engine from the installed platform package, starts the front end only after the back end is genuinely ready, and reclaims the processes it started on exit. Development data lives under `~/.anywhere-code-dev` by default, separate from the packaged app's `~/.anywhere-code`; use `./start.sh --data <path>` or `ANYWHERE_PRODUCT_DATA_ROOT` to choose another data root. The configuration is listed in [.env.example](.env.example) and [config/product-dev.yaml](config/product-dev.yaml).

## Where things live

The repository is not an npm workspace; it is several packages that each carry their own lock file, plus a root script:

| Directory | Responsibility | Its own test entry |
|---|---|---|
| `backend/` | Express API, product SQLite, authentication, resource and device configuration, engine access; `src/db/baseline.sql` is the only database-creation baseline | `npm --prefix backend test` |
| `frontend/` | Vue pages and business presentation. The conversation skeleton comes from the `@anywhere-x/conversation-skeleton` and `@anywhere-x/conversation-data` packages and is not in this repository | `npm --prefix frontend test` |
| `desktop/` | Electron main process and preload, child-process supervision, built-in browser, credential vault; the packaging scripts are in `desktop/scripts/` | `npm --prefix desktop test` |
| `shared/local-engine-identity/` | The embedded-engine identity package shared by front end and back end | `npm --prefix shared/local-engine-identity test` |
| `contracts/` | Model-policy fixtures shared by front end and back end (type declarations and JSON fixtures) | With each package's tests |
| `tools/` | Development start-up coordination: `dev.mjs` waits for the back end and then starts the front end; `find-cargo.mjs` locates Cargo | `backend/src/dev-launcher.test.ts` |
| `docs/` | Architecture, guides, reference | — |
| `engine/REVISION` | The engine commit that formal Windows packaging requires, validated by `scripts/check-engine-pin.mjs` | — |

The `@anywhere-x/*` packages are installed at the registry versions in each package's lock file, not linked from the sibling engine repository; only `@anywhere-code/local-engine-identity` is a local `file:../shared/local-engine-identity` link. To change an SDK version, edit the corresponding `package.json` and update its lock file.

## How a change goes

### 1. Work out what you are changing

The boundary in this repository is clear: **the product owns who may do what; the engine owns how a run advances.** Before you start, work out which side the behaviour you are changing falls on — the product does not copy the engine's state machine, nor infer agent state from display copy, HTTP status codes or front-end caches. A change that touches an engine contract is made in the engine repository first, then aligned here through the SDK. The authoritative definition of the contract is the installed `@anywhere-x/engine-sdk` types and [Engine configuration and integration](docs/reference/engine-configuration.md).

### 2. Change the code and its tests

When you change a back-end contract or how configuration propagates, the tests are to cover the real Route → SDK stub path. For the front end, pure reducers and component interactions get unit tests; cross-page workflows, refresh recovery and SSE/history consistency get browser tests. Tests assert user-visible behaviour and do not lock DOM hierarchy, CSS class names or implementation source text.

Whenever you add a test that can run on its own, register its entry point and its documentation at the same time — the `package.json` script and the list in the [verification guide](docs/reference/verification.md). A helper file that only exports check functions MUST be called by a real entry point; an empty run is not coverage.

### 3. Verify

For an everyday change, start with the tests inside the affected area. Go by the real exit code; do not hide a failure with `command | tail`. The commands are in [Verification commands](#verification-commands) below.

### 4. Update the documentation

Public documentation is maintained in English–Chinese pairs; the rules are in [Changing documentation](#changing-documentation).

## Verification commands

Every command runs from the repository root.

### Day to day

```sh
npm --prefix shared/local-engine-identity test
npm --prefix backend test
npm --prefix backend run build
npm --prefix backend run lint
npm --prefix frontend test
npm --prefix frontend run build
npm --prefix frontend run lint
npm --prefix desktop test
npm --prefix desktop run build
npm run check:i18n
git diff --check
```

To run one front-end test file on its own: `node frontend/tests/run.mjs <file>`. To run the back end on a subset: `npm --prefix backend test -- <file path>`.

A few hard constraints about tests:

- **Engine first, then product.** The engine's `npm test` deletes and rebuilds the shared SDK `dist`. Finish the engine build and verification before running the product builds and tests that depend on the SDK; the two MUST NOT run in parallel.
- **The full back-end suite runs serially**; do not start several suites of this package at once.
- **Do not use `rebuild:native` to prepare for system-Node tests** — it rebuilds the back end's SQLite native module against the Electron ABI. Use it only when desktop source development needs the Electron ABI.
- `desktop build` checks that the built-in browser manual matches the runtime; after editing `desktop/src/browser/script-documentation.ts`, run `node desktop/scripts/sync-browser-manual.cjs --write` before building.

### The complete product check

When the request is "the whole product is green" or a whole-repository delivery, the scope is everything in the day-to-day list above plus a real-engine smoke test: run `scripts/rust-engine-smoke.mjs` inside `backend` against this round's build of `anywhere-engine` and `anywhere-device`. With neither `ANYWHERE_TEST_ENGINE_BIN` nor `ANYWHERE_TEST_DEVICE_BIN` set, the run exercises the pair the checkout installed; both set together name a frozen build instead. The Electron checks also need an Electron dist path. The full isolated script, its exit-code handling and each entry point are in the [verification guide](docs/reference/verification.md#package-level-tests-builds-and-static-checks).

### Browser and Electron regressions

The browser suites are not part of the default tests and are run explicitly with one command, `npm --prefix frontend run test:browser`, from the repository root. It has no preconditions: the Playwright runner starts its own isolated source server (`frontend/tests/browserSourceServer.mjs`, fixed port 19002) and closes it when the run ends, so no dev server has to be running and `CHAT_TEST_URL` is no longer read. Playwright and `@playwright/test` are `frontend` devDependencies that `npm ci` installs; the Chromium binary is installed once per machine with `npx --prefix frontend playwright install chromium`, and a test run itself never downloads a browser. To run one suite on its own: `npx --prefix frontend playwright test tests/<name>.spec.mjs`.

The browser tests are kept as behaviour tests only: every one asserts what a user can observe, and the suites that pinned implementation details are deleted. A browser test does not lock DOM hierarchy, CSS class names or source text. The tests use isolated fixtures and never touch real sessions, profiles, the vault or databases; do not run a command that stops an existing service and do not terminate the user's processes. For an everyday change run the suite that covers the area you touched; run all of them when "all existing test entry points" is explicitly requested.

The real Electron entry points (`npm --prefix desktop run test:app`, `test:workbench-layout`, `test:terminal-surface`) run one after another, so that several native windows do not fight for focus and disturb trusted input.

## Changing documentation

Public documentation in this repository is maintained in English–Chinese pairs: `foo.md` is English, `foo.zh.md` is Chinese and `foo.i18n.yaml` is the consistency record. A change to either side updates the other, then re-records:

```sh
node .agents/skills/bilingual-docs/scripts/sync-code-blocks.mjs <文件>
node .agents/skills/bilingual-docs/scripts/verify-translation-pairing.mjs --write <文件>
npm run check:i18n
```

The scope is declared in `translation-pairing.manifest.json`: the root `README.md`, `CONTRIBUTING.md` and everything under `docs/`. `AGENTS.md` is for agents, is maintained in the repository language only, and is not in the pairing scope. The rules are in [bilingual-docs](.agents/skills/bilingual-docs/SKILL.md); the [terminology table](.agents/skills/bilingual-docs/references/terminology.md) is the source of translations.

## A few rules to know

- **Changes already in the working tree are not yours.** Do not `stash`, `reset`, `restore` or `clean` someone else's work; before committing, check the scope of the change and keep the user's existing edits.
- **Tests use temporary directories, temporary profiles or a virtual home only.** They do not write the user's data root and do not depend on real model keys.
- **You MUST NOT make a check green by skipping a test, swallowing an exception, deleting a still-valid business assertion or adding arbitrary timeouts.** When something fails, first work out whether it is the environment, a fixture or product logic, then fix the root cause.
- **Green means every required check of this round really exited 0.** What was not run, failed on the environment or was skipped MUST be reported on its own and MUST NOT be folded into "green"; lint warnings and build notices are listed as they are.
- **API keys, private keys, JWTs, cookies and tokens stay out of logs, ordinary API responses and the repository.**
- **No pushing, no npm publish, no committing on the user's behalf.** Agree with the user before reporting a commit id or a push result.

The full rules are in [AGENTS.md](AGENTS.md).

## Glossary

| Term | Meaning |
|---|---|
| product | The product that uses the engine; this repository is the Anywhere product side. |
| engine | Anywhere Harness; it owns how a run advances, how tools are called and how it recovers from a crash. |
| profile | The layout of the product's data root; development uses `~/.anywhere-code-dev`, the packaged app `~/.anywhere-code`. |
| data root | The directory the profile lives in. |
| desktop host | The Electron main process; it starts the engine and the back end and allocates ports. |
| embedded engine | The engine started by the product on this machine. |
| engine connection | The address and credentials of one deployed engine that the product imported and selected. |
| Device | The environment that actually executes files and commands; the Chinese text keeps `Device`. |
| workspace | The directory a session is working in, and the device it sits on. |
| skeleton | The front-end layer that owns structure and lifecycle only, with no business logic; provided by the `conversation-skeleton` package. |
| pair | The English, Chinese and consistency-record files of one document. |
