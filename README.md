# Anywhere

English | [中文](README.zh.md)

**Anywhere is a local-first AI work client.** You talk to an agent in it; the agent reads and writes files, runs commands, drives a browser and dispatches subagents to work in parallel for you — and the devices, models, skills and permissions are all yours to configure. It comes as a web app and as a desktop app; the desktop app is an Electron application.

It is built on the open-source [Anywhere Harness](https://github.com/anywhere-x/anywhere-harness) engine: **the engine executes, Anywhere is what you use.** This repository holds the product side only — the interface, the product database, authentication and resource configuration. The engine's source lives in the other repository.

## What it does

| Capability | Concretely |
|---|---|
| **Talk to an agent** | A streaming chat interface. Every tool call, subagent dispatch and approval wait shows on the timeline: expand it for detail, rewind to an earlier step and start again, or fork a new session from any step. |
| **Connect several devices** | Add local, SSH and HTTPS devices the same way. A session's working directory can sit on any of them, and file operations and commands run on that device. |
| **Bring your own model** | Configure any model that speaks an Anthropic or OpenAI-family protocol; set thinking level, retries and timeouts as needed. Model credentials are stored encrypted. |
| **Built-in browser** | The agent can open pages, read them, click, fill forms and take screenshots. The browser bridge listens on the loopback address only, and credentials are isolated per account. |
| **Extend the agent** | Skills load for the model on demand; subagents have their own model, tools and permissions; MCP servers bring third-party tools in. Three skills and one general-purpose worker subagent are built in. |
| **Control permissions** | Three presets (default, AI review, full access), or customise by path and rule. A subagent's permissions can never exceed those of the agent that dispatched it. |
| **Several engines** | Keep several engine connections at once — one embedded locally plus remote deployments — and choose per session. |

## How it splits the work with the engine

Understanding this split saves a lot of confusion:

| Concern | Owner |
|---|---|
| Who may sign in, which sessions they see, whether they may use a given device | **Anywhere** — accounts, the session directory and device authorisation live in the product's SQLite |
| How a run advances, how tools are called, how it recovers from a crash | **The engine** — Anywhere hands the configuration over with each request through the SDK |
| The model list and API keys | **Anywhere** — the engine keeps no model catalogue |
| Conversation history and execution records | **The engine** — Anywhere stores only read positions and session ownership, never the history itself |

So Anywhere is **not** a "skin" over the engine: it is a complete product with its own accounts and resource management that hands execution to the engine. That is also why you can point Anywhere at an engine you deployed yourself.

## Layout

| Directory | Responsibility |
|---|---|
| `frontend/` | Vue pages. `skeleton/` owns structure, `timeline-connector/` turns engine entries into views, `view/` owns business presentation |
| `backend/` | Express API, product SQLite, authentication, resource and device configuration, engine access |
| `desktop/` | Electron main process and preload, child-process supervision, built-in browser, credential vault |
| `shared/` | Packages shared by front end and back end, such as the embedded engine's identity |
| `tools/` | Development start-up coordination: wait for the back end, then start the front end; reclaim processes on exit |
| `contracts/` | Model-policy fixtures shared by front end and back end |
| `docs/` | Architecture, guides, reference |

## Getting started

### Desktop app

[Download Anywhere](https://github.com/anywhere-x/anywhere-code/releases/latest) with the engine and local device included. Match the installer to your processor and check the download against `SHA256SUMS.txt`.

| System | Architecture | Installer |
| --- | --- | --- |
| macOS | Apple Silicon (arm64), Intel (x64) | DMG with an ad hoc signature, without Apple notarisation |
| Windows | x64 | Unsigned EXE |
| Linux | x64, arm64 | DEB for Debian or Ubuntu, or a portable AppImage |

The [desktop workflow](.github/workflows/desktop.yml) builds and checks the installers on each target. Pull requests and manual runs produce test artifacts. Pushing a `v<version>` tag that matches `desktop/package.json` on a commit reachable from `main` publishes all seven installers together. See [verification](docs/reference/verification.md#windows-x64-installer-acceptance) for platform testing.

### From source

You need Node.js and npm. The engine, the device program and the SDK come as the `@anywhere-x` npm packages that each lockfile pins; no sibling checkout and no Rust toolchain are needed to run or to package.

```sh
npm --prefix backend ci
npm --prefix frontend ci
npm --prefix desktop ci
./start.sh                 # macOS / Linux
.\start.ps1                # Windows
```

The two start scripts are the same launcher written twice: `./start.sh` on macOS and Linux and `.\start.ps1` on Windows take the same options, in each shell's own spelling.

| Option (macOS / Linux) | Option (Windows) | Starts |
| --- | --- | --- |
| `--web` (default) | `-Web` (default) | The back end and the frontend development server; open `http://127.0.0.1:9002`. |
| `--app` | `-App` | The built desktop App. Needs the back end, frontend and desktop build outputs. |

The back end starts this machine's engine itself and owns it. The engine and the device program come from the npm platform packages. To run the pair currently built in the sibling `../anywhere-harness`, add `--engine` (`-Engine`); `--engine build` (`-Engine build`) builds it first, and `--engine restore` (`-Engine restore`) puts the published pair back. Nothing has to be imported or configured for that.

Development data lives under `~/.anywhere-code-dev` by default, separate from the packaged app's `~/.anywhere-code`. Configuration is listed in [.env.example](.env.example) and [config/product-dev.yaml](config/product-dev.yaml).

## Going deeper

| To know | Read |
|---|---|
| How the engine is connected, how request configuration is assembled, the whole product–engine contract | [Engine configuration and integration](docs/reference/engine-configuration.md) |
| How the front-end skeleton is layered and how engine entries become views | [Skeleton and data transformation](docs/architecture/skeleton-sdk-boundary.md) |
| The skeleton's data model and entry lifecycle | [Skeleton data model](docs/architecture/skeleton-data-model.md), [entry lifecycle](docs/architecture/skeleton-entry-lifecycle.md) |
| Adding an SSH or HTTPS device | [SSH devices](docs/guide/ssh-devices.md), [HTTPS devices](docs/guide/https-devices.md) |
| The `@` reference syntax in the composer | [Input and Markdown reference syntax](docs/guide/input-reference-syntax.md) |
| Dynamic workbench, side chat, browser scripts | [Dynamic workbench](docs/guide/dynamic-workbench.md), [side chat](docs/guide/side-chat.md), [browser script API](docs/guide/browser-script-api.md) |
| Starting from source on Windows | [Windows start guide](docs/guide/windows-start-guide.md) |
| How to verify a change | [Verification](docs/reference/verification.md) |
| Packaging the desktop app | The packaging boundary in [Engine configuration and integration](docs/reference/engine-configuration.md), and [verification](docs/reference/verification.md) |

## Taking part

- **For agents:** read [AGENTS.md](AGENTS.md) first — this repository's construction rules, environment conventions and verification order.
- **For people:** once the environment from "From source" is up, run the tests described in [verification](docs/reference/verification.md). Documentation changes follow the pairing rules in [bilingual-docs](.agents/skills/bilingual-docs/SKILL.md).

```sh
npm --prefix backend test
npm --prefix frontend test
npm --prefix desktop test
npm run check:i18n
```

## Glossary

- **Product / engine:** the product owns who may do what; the engine owns how a run advances. This repository is the product.
- **Session:** one conversation with its whole execution record. Ownership and ordering live in the product; the history lives in the engine.
- **Device:** where files, commands and the working directory actually live — local, SSH or HTTPS.
- **Workspace:** the directory a session is working in, and the device it sits on.
- **Skeleton:** the front-end layer that owns structure and lifecycle only, with no business logic.
- **Built-in skill:** a skill instruction shipped with the product and available by default, such as the browser guide.
- **Subagent:** a lower-level agent dispatched by the main agent, with its own model and permissions.
- **Engine connection:** a usable engine instance (embedded locally or deployed remotely) with its product credentials.
