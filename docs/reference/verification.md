# Product verification guide

English | [中文](verification.zh.md)

This guide records the product's test entry points; commands run from the product repository root. For the constraints of the Rust refactor branch, the root `AGENTS.md` is authoritative.

## Targeted verification for the Anywhere rename (2026-11-24)

The checks below were completed on macOS arm64 with Node 24.16.0 and the same isolated source tree. All three product packages resolve to the isolated SDK copy. The source engine's shared `dist` is left as is. The tests use a temporary profile, a fake home and loopback ports. The SDK uses Device v11 contract `a7f32ea39198eb3a09ba56f34dfdbc0edc6144c36024a340ec43aa342d4f1c16` with `terminal_follow` support. The actual Engine SHA-256 is `7822a97bcc545e5420d1d84765ed865e70525dd69920f0a04e0ad9ccd7f1595a`, the Device SHA-256 is `cffee0d6177058c962f67b937f943c8250971428ca6a0902bab072183d66a611`. Electron 44.4.4 uses the locked official macOS arm64 archive, SHA-256 `da15aa8c48f3eeb1622c820249e57a2b7b85048adc7ac792d8b97da86e6edcf8`.

| Entry point | Actual result |
|---|---|
| Backend Vitest targeted suite | 168 passed on the first run, 4 HTTPS share tests were not executed because the old Python runner was missing, exit 1. After switching to the Rust fixture, the original 14 files passed 172 in total, exit 0. |
| Backend against the real Rust engine | `rust-engine-smoke.mjs` passed 3. The four targeted terminal test files passed 87, including real local PTY observation, cancellation and closing. |
| Frontend targeted suite | 16 files passed 145 in total, including the new desktop bridge, historical Windows links, `@` file references and the existing SSH icons. |
| Desktop and shared package | 12 desktop Node test files passed 125 in total. `test:package` passed 42 and the shared local identity package passed 7. |
| Real Electron | The four isolated entry points — redirect check, production preload and webview, account-switch isolation, storage failure receipt and recovery after restart — all exited 0. Electron stderr had Mojo Widget and macOS task policy diagnostics. |
| Build and lint | The backend, frontend and desktop builds all exited 0. Frontend and backend lint both exited 0, the backend with one `no-explicit-any` warning, Vite with a chunk size warning. |

The identity, dependencies and link entries of the package manifests and lock files are aligned. The 43 Electron channels of `window.anywhereDesktop` are consistent on both ends. The current deployment environment variables use `ANYWHERE_*`. The new host passes startup and browser configuration with the same-version protocol. The current native application identity is `Anywhere`, with Bundle ID and AUMID `com.anywhere.code`. File links use `anywhere_path=windows`, device sharing uses `anywhere-device` v1, and scripts are imported with `anywhere:browser`.

The real macOS archive pre-check did not pass because the matching `linux-x64-glibc.json` was missing and the archive failed. This round did not run the full `.app` installation self-check, DMG or Windows installer acceptance. The declared Playwright 1.56.1 cache lacked the headless shell for Chromium 1194, so the standalone Chromium page regression was not run.

## Acceptance entry points for the Rust engine

From the root of the complete `anywhere-harness` source tree, first run `npm run test:env`, `npm run check` and `npm test`, then run the product tests that depend on the SDK. The isolated product copy uses this round's built Rust engine, the SDK pinned by the product lock file and an isolated data root.

### Main-tree wiring record before the port (2026-11-24)

The uncommitted changes of `migration/20261114-anywhere` were checked against the common baseline `33d2294c`; four sets of targeted results were recorded on macOS arm64 with Node 24.16.0.

| Verification entry point at the time | Result (all exit 0) |
|---|---|
| Backend `device-probe.test.ts`, `devices.status.test.ts`, `devices.ws.test.ts`, `index.test.ts`, `upgrade-cli.test.ts`, `engine-connections.test.ts` | 88 passed. The new WS route assertion first failed on receiving the full `system_info`, then passed after switching to capability probing. A temporary v1 database verified that the CLI at the time explicitly upgraded to v2, backed up and rolled back. A corrupt file returned `SQLITE_NOTADB`, kept its original bytes and produced no backup. |
| Frontend `desktopNotify.test.ts`, `appStorage.test.ts`, `sessionStatusMerge.test.ts` | 38 passed. The session browser fixture switched to the notification and synchronous storage receipts of `window.anywhereDesktop`; the browser entry point passed the syntax check. |
| Desktop `local-runtime-package.test.mjs`, filtered with `^macOS ` | 7 passed. The package self-check at the time was still in the fresh-profile mode; the parameter regression that rejects `--upgrade-from` failed before touching the App path, as confirmed. |
| `desktop/test/profile.test.ts` and the shared local identity | 13 passed. |

This record corresponds to the input before the port. For the current startup upgrade and package self-check modes see below.

### Device probing and authorization after the merge

The scheduled status reads of an imported WS use the Rust SDK's `capabilities_only`. Only the OS that the Runtime explicitly publishes is forwarded; explicitly configured test devices run the full probe. Device settings adopt the built-in perspective: a WS device bound to another connection only shows its ownership. In the bound-engine perspective, the probe captures the calling account, connection identity and device authorization, and re-checks the current identity, credentials and authorization before publishing the asynchronous batch, covering account invalidation, connection changes and late receipts. An anonymous `401` only proves that the Engine is reachable. Product availability of the built-in Local requires the authenticated identity to declare `allowed`, `runtime_bound` and `available` together; a missing declaration as a whole is `unknown`. The local access condition of a remote product host uses the separate `local_device_allowed` and the host scope; the device's actual readiness still follows the channel state.

```sh
npm --prefix backend test -- src/services/device-probe.test.ts src/services/ws-device.test.ts src/routes/devices.status.test.ts src/routes/devices.ws.test.ts
```

The four-file probe regression on the main tree before the merge was 76/76. The targeted probe / authorization result on the isolated copy after the merge was 90/90. The two sets of evidence correspond to different inputs and are recorded separately from the 426/426 backend result after v3 below.

### Product database startup upgrade

The product's `backend/src/db/baseline.sql` is the complete database creation script; `user_version` starts from v1. At startup, only a registered older version whose structure matches is backed up first and then upgraded version by version. `migrations.ts` registers the source version, the source structure digest and the incremental SQL. For an unknown database, a version mismatch, a non-contiguous increment or a failed upgrade, no connection is published and no old data is deleted. v1 contains no upgrade path from before the baseline.

The desktop and the source backend call the engine's offline upgrade through the same `@anywhere-x/engine-runtime` before starting the local embedded engine. A remote connection does not touch the engine database. For a standalone engine, operations stop it for a backup and then run `anywhere-engine db upgrade --config <deployment file>`.

```sh
npm --prefix backend test -- src/db/index.test.ts src/services/engine/runtime.test.ts src/services/engine-runtime-config.test.ts src/services/engine/local-launch-order.test.ts
```

### Same-generation first send, receipt recovery and subtask model selection

The backend's `npm --prefix backend test` collects `engine-session-context`, `sessions.rollback.engine`, `sessions.next-config-fidelity.engine`, `sessions.subagent-fidelity`, `sessions.subagent-wire.engine` and `sessions.subagent-product-path.engine`. The real-engine cases start through the paired `ANYWHERE_ENGINE_BIN` and `ANYWHERE_DEVICE_BIN` and check, in a temporary data directory, that after a rollback a lost receipt is only observed, the actual outbound model request dispatched by the product's `/chat`, model-level and tier-level parameters, the durable closing of a sub-Run, and that the parent agent reads a subtask result only once. `npm --prefix frontend test` covers home navigation and the send intent queried by the original number. Run `node frontend/tests/sendIntent.browser.mjs` in the independent browser environment described below to verify that after a lost receipt on the home page the created session is still entered, and that an ordinary session moves the original input from the queue into the timeline through SSE without popping a resend confirmation or causing a second submission. The case also covers edit rollback.

The macOS arm64 installation self-check uses a temporary installation with verified Engine, Device and SDK pairing, run with `./package-mac.sh --check-app`. It checks the in-package runtime, a real window and a normal exit. The official release package and the other platforms are accepted through their own entry points.

### Source backend and Rust engine smoke tests

Verify in staging with this round's already built engine executable and a stable SDK artifact. The command starts `backend/src/index.ts` with the installed backend npm dependencies and creates a temporary profile and loopback ports itself. The isolated product copy resolves the SDK from its own `node_modules` and reads the same-version `packages/mock-model/src` and `packages/mock-model/scenarios` from the adjacent `anywhere-harness`.

```sh
# 将 RUST_BIN_DIR 设置为本轮冻结产物的绝对目录
(cd backend && ANYWHERE_ENGINE_BIN="$RUST_BIN_DIR/anywhere-engine" \
  ANYWHERE_DEVICE_BIN="$RUST_BIN_DIR/anywhere-device" \
  node --import tsx --test scripts/rust-engine-smoke.mjs)
```

The same Engine, Device and frozen SDK can run the session observation special test. Two cases go through the product HTTP and the SDK direct connection respectively, wait for SSE readiness, send, and check the durable reply for the original request, the Run's terminal state and the re-read cursor. The product case also checks the archive receipt and archive state.

```sh
(cd backend && ANYWHERE_ENGINE_BIN="$RUST_BIN_DIR/anywhere-engine" \
  ANYWHERE_DEVICE_BIN="$RUST_BIN_DIR/anywhere-device" \
  node --import tsx --test scripts/p0-next-engine-smoke.mjs)
```

On 2026-11-24 the product main-tree source smoke passed six, and the four device-probe files passed 78. The added matrix completed real configuration, session turns, file writing and read-back for each of the four combinations.

| Engine | Local device | Remote device |
|---|---|---|
| Built-in Rust Engine | Rust Local Device | HTTPS Rust Device |
| Remote Rust Engine | Production Node reverse WS with Node Device execution | Production Node reverse WS with Node Device execution on a standalone product host |

The matrix uses real product authentication and separate accounts, and checks isolation across owners of projects, historical sessions, devices and authorization. After Local status observation is turned off, the original WS connection continues to provide file reading and writing. A mixed workspace switches between the local and the remote device; after switching back to the local engine, remote history continues to read and chat under its original engine, product and session binding.

Isolated PostgreSQL and MySQL clusters both passed the product matrix. Each time, node A receives two production WS connections, and node B receives ordinary product requests and returns the actual write / read receipts of the two devices. The fixture provides the synthetic product registration through private fd 3, and the working directory belongs to this round's isolated fixture. The cluster runner passes in `ANYWHERE_SMOKE_ENGINE_WS_NODE`, `ANYWHERE_SMOKE_ENGINE_CALL_NODE`, `ANYWHERE_SMOKE_PRODUCT_CREDENTIAL_FD=3` and `ANYWHERE_SMOKE_FIXTURE_ROOT`, and keeps the inherited fd with `--test-isolation=none --test-name-pattern 'product routes four Engine'`. This records the source loopback acceptance.

The fixed HTTP MCP reply reuses the same matrix. On macOS, the engine's `cluster_support/run.mjs --device-endpoint-public` connects to this script through `ANYWHERE_TEST_WS_PRODUCT_SMOKE_ENTRY`, using the same-round Engine, Rust Run Device and frozen SDK. The engine fixture also passes in `ANYWHERE_SMOKE_ENGINE_REPLY_NODE`. The two product WS connections stay on A, B receives chat and SSE, and C receives the first and repeated replies. The loopback witness proxy forwards to the real product MCP route, verifying that hidden Local is always used when the workspace is empty, the callback identity, and three kinds of credential isolation. The first reply resumes the original Run, a repeated reply returns `BLOCK_NOT_FOUND`, and the original tool call is settled only once. The source smoke keeps the original four cells and historical assertions; the evidence of a real three-node reply run is recorded by the joint acceptance after freezing.

The local case verifies health, the default user login state and the built-in product credentials, then creates a session through the product API, sends a message to the in-repository Responses Mock, reads the committed timeline and context, and re-reads after a restart in the same profile. The read-only host case connects to a separate Rust engine through a temporary trusted-host entry, and checks the Local policy permission in the authenticated identity's declaration, the actual binding and availability. Per CF-13, the engine fails to start when an explicitly configured LocalRuntime cannot be established on the current platform. The remote case verifies rejection of a bad signature, the read-only identity probe, authorization issued by an independent configuration, and the Local disabled state. In an isolated profile, synthesize a database of unknown version or mismatched structure and start with the official `backend/src/index.ts`; verify that startup exits 1 at the `product_database` stage and produces no WAL / SHM / backup / engine directory, that the old database bytes and permissions stay unchanged and the lock is released, and that after moving the old database away the official startup can initialize a brand-new v1 baseline database and tighten permissions. Point `ANYWHERE_ENGINE_BIN` to this round's actual artifact; the same directory MUST hold the matching `anywhere-device` (`anywhere-device.exe` on Windows).

The ordinary journal targeted integration reuses the same source smoke entry. Start the real product backend and the Rust SQLite engine in an isolated profile, and verify, through two accounts, product session binding and the SDK, the dynamic MCP tool declaration of the same journal JSON, the complete parameter definitions, the input configuration and the ownership boundary. Historical records are written into the temporary database by the fixture. `contextPanel.browser.mjs` verifies through an API fixture that both kinds of rows are displayed by the generic payload raw viewer.

```sh
(cd backend && ANYWHERE_ENGINE_BIN="$RUST_BIN_DIR/anywhere-engine" \
  node --import tsx --test --test-name-pattern 'product reads the historical tool list and redacted config' scripts/rust-engine-smoke.mjs)
```

The Device v11 contract used by the v3 source smoke is `a7f32ea39198eb3a09ba56f34dfdbc0edc6144c36024a340ec43aa342d4f1c16`. The Engine SHA-256 of that isolated verification is `da9fd6baee66c94e81d218d3bc730f4db8b4881fad065282280f02cf3f7c7a5a`, the Device SHA-256 is `79ea456bd54c2d08c4db49a62ee44dd2d4eedeaaa9b53b798f8c635ac6f13752`.

On 2026-11-24 the early three-case smoke also passed. `allowed`, `runtime_bound` and `available` of the authenticated state were all `true` on the trusted read-only host and all `false` on the remote node with Local explicitly disabled. The 218 files of the same round and the related product regressions all passed, covering atomic create-only, ordinary overwrite, real target authorization for dangling links and the explicit command sandbox. That round used the write-receipt SDK, with Device SHA-256 `89c0df6338070f42f930dedae2203e98dfd6cdaa2502307fcd334b4d4b84a0c0` and Engine SHA-256 `847f81fcc467be90da0961be45901c1f9c8483c217dc06b67da95796437507b2`.

### Local Rust terminal

Use the same-round isolated SDK and Device that support `terminal_follow`. `terminals.local.integration.test.ts` verifies, through the real product terminal API and a temporary working directory, the explicit sandbox, observation setup, multiple command outputs on the same stream, restoration of the original PTY after cancellation, and the final frame on explicit close. The case uses an in-memory product database and loopback ports. The real macOS run on 2026-11-24 used the v11 `a7f32…` PTY SDK, with Device SHA-256 `cffee0d6177058c962f67b937f943c8250971428ca6a0902bab072183d66a611`. The terminal and file targeted regressions passed 234 in total.

```sh
ANYWHERE_DEVICE_BIN=/absolute/path/to/matching/anywhere-device \
  npm --prefix backend test -- src/routes/terminals.local.integration.test.ts src/routes/terminals.stream.test.ts src/routes/terminals.test.ts src/services/device-runtime-client.test.ts
```

The test results of the old implementation serve as a comparison of behavior under the same input. The current product tests use the Rust artifacts of the sibling `../anywhere-harness`.

**Engine first, then product.** The engine's `npm test` cleans and builds the `dist` of `device-protocol`, `sdk-typescript` and `sdk-runtime` in order. The product uses only the mirror versions in its own lock files, and the device integration tests run the paired Rust `anywhere-device`. Wait for the engine rebuild to finish before running the product build and SDK integration tests. After a targeted fix, freeze the test inputs and run the complete suite.

## Desktop SSH devices

For the deployment and limitations of desktop SSH devices see [SSH devices](../guide/ssh-devices.md). The default backend suite collects `devices.ssh.test.ts` and `ssh-device-host.test.ts`, covering encrypted credentials, explicit connections, host public-key verification and local SSH forwarding. Verify through the backend test entry point:

```sh
npm --prefix backend test -- src/routes/devices.ssh.test.ts src/services/ssh-device-host.test.ts
```

The settings-page regression uses an isolated API fixture. `deviceDirectories.browser.mjs` verifies through `sshDeviceSettingsChecks.browser.mjs` that old SSH records are marked unsupported and that a user's own old rows offer only deletion. `devicesDataRoot.browser.mjs` verifies the six-field host pre-check of an ordinary Rust HTTPS installation, installation receipt retry, prevention of duplicate creation, and startup, stop and upgrade. When an installation receives an old decision response, a receipt error is shown. When a startup reports the installation missing, a diagnosis is shown; the interface has no reinstall entry.

The desktop packaging tests cover the manifest, byte integrity, protocol pairing and in-package resources of the Rust Device installation archive. Run the local fixture with `npm --prefix desktop run test:package`. For native execution on Linux x64 see the CI verification entry below.

### x86_64 CI verification for the Rust Device

`verify:rust-device-linux-x64` in `.gitlab-ci.yml` runs `cargo test --locked --release -p anywhere-device-executor` on Rocky Linux 8 (x86_64, glibc 2.28) with the toolchain selected by the engine's `rust-toolchain.toml`. After it passes, the `anywhere-device` from the same build produces and reads back the verified Linux Rust installation archive and manifest. The build job only runs manually when `ANYWHERE_REF` is passed in explicitly and matches `engine/REVISION`. Node starts the MCP test fixtures and assembles the archive; `openssl` generates the HTTPS test certificates. The installation archive carries only the Rust Device and the artifact manifest.

The job pulls the engine version pinned by `engine/REVISION` from the paired `anywhere-x/anywhere-harness` repository. The continuous integration environment MUST have permission to read that repository. Before the build it checks whether that version contains the Rust workspace, the device protocol manifest and the artifact staging script that supports `--device-only`. The GitLab Runner, the desktop package installation and the native isolation effect of Bubblewrap each have their own acceptance entry.

### Linux installer for the Rust Device

The desktop release package uses `rust-device-runtime/` to provide the Linux Rust Device installation archive. The archive contains only the Rust executable and the artifact manifest.

| File | Contents |
|---|---|
| `rust-device-runtime/linux-x64-glibc.tar.gz` | Exactly two members: `bin/anywhere-device` (executable bit kept) and the producer's own v1 `manifest.json` |
| `rust-device-runtime/linux-x64-glibc.json` | Outer manifest: `schemaVersion:1`, `profile:"rust-device"`, `target`, `platform`, `arch`, `archive`, `sha256` (of the archive), `minimumGlibc:"2.28"`, `devicePath:"bin/anywhere-device"`, `deviceVersion`, `deviceSha256`, `protocolVersion:11`, `contractDigest` |

The executor in the artifact is fixed at `bin/anywhere-device`; the installer resolves that path from the verified installation root. The installation identity is the SHA-256 of the whole archive. `tar` writes host metadata such as file times, which may change the archive digest. When the executable bytes are identical, `deviceSha256` is identical.

The official release packaging for macOS and Windows MUST both carry the paired Rust Linux Device installation archive. By default macOS builds the Linux x64 Device from the current engine source with Cargo and Zig, then produces the installation archive in a temporary directory. Cargo checks for source changes and reuses compile caches that are still valid; an old archive with the same protocol is not automatically installed either. The official Windows packaging still reads `release/rust-device-runtime/` by default. Both platforms can use `--rust-device-runtime-dir` to name a pre-built package that has passed the integrity and protocol checks, or use `--check-rust-device-runtime` to verify a pre-built package alone. That check reads `release/rust-device-runtime/` when no directory is given. macOS `--check-app` and Windows `--acceptance-preview` may omit the installation archive.

```sh
# 从引擎已验证的输入产出安装包；--out 由调用方指定，不写 release/
node desktop/scripts/build-rust-device-runtime.mjs --staging-dir <引擎 stage 目录> --out <输出目录>
node desktop/scripts/build-rust-device-runtime.mjs --platform-dir <引擎平台包目录> --out <输出目录>
```

`--staging-dir` is the output of the engine's `scripts/stage-native-artifacts.mjs`, and `--platform-dir` is the `--out-dir` of `scripts/pack-device-platform.mjs`; both MUST contain `bin/anywhere-device` and the v1 `manifest.json`. The input is first verified with `validateNativeEngineArtifacts({ platform:'linux', arch:'x64', kinds:['device'] })` (manifest, paths, symbolic links, SHA-256, real ELF header), then compared with the protocol declared by the **engine source**; a Device built for another protocol is rejected before release. The output is verified inside the sibling `.building-` directory and then put in place with `rename`, so a failure does not affect a previously published package. The Linux executable is not run when the host is macOS.

The read entry `readRustDeviceArtifact(directory, { verify, expectedProtocol })` returns `{ archive, digest, minimumGlibc, devicePath, deviceSha256, deviceVersion, protocol }`. With `verify` enabled, the read entry unpacks and checks the executable bytes. The installer distinguishes the results by the following error codes:

| Error code | Meaning | Existing route mapping |
|---|---|---|
| `SSH_DEVICE_ARTIFACT_UNAVAILABLE` | Missing, wrong shape, archive tampered with, members not exactly two, outer manifest inconsistent with the package, not v11 | 503 / 409, not retryable |
| `SSH_DEVICE_ARTIFACT_INCOMPATIBLE` | The package is self-consistent, but its protocol does not match this build's declaration | 409, not retryable |

When `expectedProtocol` is not given, only the package's own consistency is verified. Desktop assembly provides the paired protocol digest.

```sh
# 默认套件：仅夹具，无外部依赖
npm --prefix desktop run test:package
# 真产物：须显式给出已验证的 linux/x64 输入与本构建声明的协议摘要；缺任一项即失败，不静默跳过
ANYWHERE_DEVICE_LINUX_STAGING=/absolute/path/to/staging \
ANYWHERE_DEVICE_CONTRACT=<64 位小写十六进制 v11 摘要> \
  npm --prefix desktop run test:rust-device-runtime-real
```

`test:package` collects `rust-device-runtime.test.mjs`, covering archive members, installation identity, unpacked bytes, fixed paths, error codes and tamper rejection. The real cross-build artifact is checked by the independent entry `test:rust-device-runtime-real`. macOS `test:rust-device-runtime-pack` needs `ANYWHERE_DEVICE_LINUX_STAGING` set to the directory of the Rust installation archive paired with the current source, and `ANYWHERE_ELECTRON_ZIP_DIR` set to the directory holding the cached Electron ZIP for the corresponding architecture.

On 2026-11-28, on macOS arm64 with Node 24.16.0, the cross-built release `anywhere-device` from the frozen candidate `210813` (x86_64, SHA-256 `5a6507d2534577f78df3a3df10fb8ff377d331b156b6ed7191e004c4dc2247ca`, 8,133,088 bytes, GLIBC symbol upper bound 2.28, `GLIBC_PRIVATE` 0) was measured: `test:package` 66/66, the real entry 1/1, and with no environment the real entry failed 1. On a user-authorized Ubuntu 24.04 x86_64 (**glibc 2.39, not the 2.28 baseline**), after being written to disk through the same shell segment as the installer's `uploadRuntimeArchive`, the real ELF in the package listened on the loopback with `http`; `GET /v1/device/identity` verified against the installed CA returned `protocol_version 11` and the same `contract_digest`; a well-formed `capabilities` request with the wrong token returned `rejected / CREDENTIAL_INVALID / not_executed`, and with the installation token returned `completed`. That candidate does not contain the HTTPS observation stream, and no observation-stream behavior was verified this round; **execution on glibc 2.28 is still unverified**.

## HTTPS device installation and verification

For SSH installation, device management, connection-info sharing and manually configuring a CA see [HTTPS devices](../guide/https-devices.md). `https-device-install.test.ts` checks the fixed host fingerprint, install-only, installation receipts and repeated submission. `https-device-start.test.ts` checks the certificate and instance identity of a real HTTPS Device, the data directory configured by the product, the saved SSH host fingerprint, and the start / stop and upgrade permissions. `devices.https.test.ts` checks authentication of connection info, ownership, version verification and the exclusion of sensitive fields. The WSS local share is exported per ready connection. The isolated `devicesDataRoot.browser.mjs` covers device management and sharing, including confirming the filled form and submitting after pasting JSON.

`device-url-guard.test.ts` covers LAN addresses, loopback addresses and the special addresses that MUST NOT be used as device service addresses. The device interface cases check the LAN SSH pre-check, the saved host fingerprint, and manually adding and editing an HTTPS device.

`ssh-device-runtime-storage.test.ts` checks the data root and private storage permissions. `ssh-device-transport.rust-upload.test.ts` verifies the Rust artifact upload flow sent by the product, and `ssh-device-transport.rust-manual.test.ts` verifies how an SSH session with the fixed fingerprint invokes the install, start and stop commands. The shell and permission cases of these two SSH test files can run on an ordinary user's Linux or macOS host. The Linux fixture uses GNU `stat` and `sha256sum` directly. The file permissions, execution isolation and management transactions of the native Device are verified by the engine repository. The target platform of the product installation chain is Linux x86_64 GNU, which needs the paired Rust installation archive. Ordinary installation and start / stop usually do not require the systemd user manager.

The HTTPS installation and device status verify, with the product SDK's contract, the device capabilities reported by the engine, the case of the same v11 but a different digest, and the actual directory read after a same-origin installation. The macOS package self-check starts the bundled macOS Rust Device and checks native HTTPS sharing, repeated import, directory reads and the built-in engine device state through a temporary certificate and token. The bundled Linux archive is checked on macOS for the artifact digest and protocol, and on Linux x64 is verified for execution by a separate archive smoke test.

### Rust verification of device-share import

The HTTPS group uses a real Rust Engine and `anywhere-device http`. The fixture follows the engine's `http_file_profile.mjs` pattern and uses a temporary certificate to connect a private loopback HTTP listener to a local HTTPS proxy. The proxy forwards real requests and receipts and records only the redacted fields needed for assertions. The Device loads the SHA-256 of a synthetic token from a temporary private file. The Engine uses a temporary SQLite database and a synthetic product registration; the product uses a temporary profile and an in-memory database. Running needs `openssl`, mutually matching Rust binaries and an isolated SDK copy.

```sh
export ANYWHERE_ENGINE_BIN=/absolute/path/to/matching/anywhere-engine
export ANYWHERE_DEVICE_BIN=/absolute/path/to/matching/anywhere-device
npm --prefix backend test -- src/routes/device-share-import.test.ts -t 'import HTTPS device'
npm --prefix backend test -- src/routes/device-share-import.test.ts -t 'import WS device'
npm --prefix backend test -- src/routes/device-share-import.test.ts
```

On 2026-11-24, on macOS arm64 with Node 24.16.0, this reused the frozen SDK, Engine and Device digests listed in the rename targeted verification on this page. The HTTPS run verified real Device receipts with the SDK of v11 `a7f32ea39198eb3a09ba56f34dfdbc0edc6144c36024a340ec43aa342d4f1c16`. The WS group kept the authorization fixture that uses the same contract digest.

| Entry point | Original cases | Passed | Exit code |
|---|---:|---:|---:|
| HTTPS group | 4 | 4 | 0 |
| WS group | 8 | 8 | 0 |
| Complete share file | 12 | 12 | 0 |
| Backend targeted suite at rename time | 172 | 172 | 0 |

The table above records the run when the HTTPS fixture was first replaced. HTTPS keeps the probe-before-credentials, missing-directory rejection, old-record and vault binding retention, concurrent operations reservation, repeated import and account isolation assertions. The existing revocation, connection-change and product isolation assertions of WS continue to run. The backend build and lint both exited 0, with one existing `no-explicit-any` warning.

Per DV-40, when the stable device ID of an HTTP anonymous candidate does not match, the engine MUST return `DEVICE_PROTOCOL_VIOLATION` and the operation stays `not_sent` / `not_executed`. The product share interface should return `502 DEVICE_PROTOCOL_VIOLATION`. After the spec assertion was restored, the HTTPS group was run with the frozen Engine `7822a97b…`, Device `cffee0d6…` and the v11 SDK above: of the original 4, 3 passed and 1 failed, exit 1. The failure point was the error-code assertion receiving `HTTPS_DEVICE_UNREACHABLE`. The HTTP 502, response redaction, exactly one credential-free anonymous identity request and zero new device rows assertions had all passed beforehand.

The fix was re-verified with the same fixture and frozen SDK. The Engine and the adjacent Device were copied into an isolated directory under their original file names and the SHA-256 re-checked. The Engine is `0633a92dfa37cefb7408f0631ea00ef071f66638cf49295323292205b0ea8273`, the Device is `458ef4cfb5491106b3b2700a3cae27ba5182879fd368461e4bc6bd81a1c95e67`. The HTTPS group passed 4/4 with exit 0, and the complete share passed 12/12 with exit 0. The product side received the regular `502 DEVICE_PROTOCOL_VIOLATION`, and the anonymous request, response redaction and zero-write assertions all passed.

### Product integration on an isolated Linux guest

The local regression covers terminal interruption, lost start or stop receipts, cleanup budgets and Engine loss, and needs Node and `openssl`. The real integration additionally needs a Rust Engine and a Linux x64 installation archive of the same version. The guest uses a non-root dedicated account and an empty data root, and the SSH host fingerprint MUST be verified from a trusted guest console. The SSH and HTTPS forwarding listen only on the local `127.0.0.1`. The host port and the guest port of the HTTPS forwarding are the same, and TLS bytes are preserved. The password is passed in through private standard input.

```sh
npm --prefix backend run test:rust-ssh-guest
npm --prefix backend run smoke:rust-ssh-guest -- --help
npm --prefix backend run smoke:rust-ssh-guest -- --check-inputs
npm --prefix backend run smoke:rust-ssh-guest < "$PRIVATE_STDIN_SOURCE"
```

`--help` lists the required environment variables. `--check-inputs` verifies the local artifacts without connecting to the guest. The full smoke test verifies with the normal product API that the service is still offline after installation, that after an explicit start the product and the Engine see the same TLS instance and the product can read the data root, and that after an explicit stop it is offline and the directory records the original value. The guest owner is responsible for reclaiming the installation files and the dedicated account.

On 2026-11-30 the real product integration was completed on Debian 12 x64; the ELF of the same archive also passed the startup, authenticated capability query and normal exit of a non-root foreground HTTPS File service on a glibc 2.28 dedicated guest.

The DV-39 targeted re-verification on macOS arm64 with Node 24.16.0 used separate artifacts. The Engine SHA-256 is `a5d565cfee1a72a8bb3e1c2449a4d6a9281c96ab58f31777d8ca85545371b4a9`, the Device SHA-256 is `2b5ea2e49a53006afcbe45ce186ad6f9fdb35b89342296304984bbeaced31690`. The product uses the existing shared `@anywhere-x/engine-sdk` 0.6.0, whose `dist` digest is `b3fc8951301ba27edddd408d05a8495cef1c040b4757069c106745833f445a99`. Both of the original wrong-CA cases received `DEVICE_TLS_VERIFICATION_FAILED`; targeted 2/2, exit 0. Full installation 32/32, startup 37/37, share 12/12, 81/81 in total, exit 0. The other acceptances follow the artifacts recorded by each.

```sh
npm --prefix backend test -- src/routes/device-url-guard.test.ts src/routes/devices.https.test.ts
# 分别设置 ANYWHERE_ENGINE_BIN 和 ANYWHERE_DEVICE_BIN 为本轮所选的绝对路径
npm --prefix backend test -- src/routes/https-device-install.test.ts src/routes/https-device-start.test.ts src/routes/device-share-import.test.ts
```

## Read-only path tail preservation

`frontend/tests/tailPath.test.ts` is discovered automatically by the default `frontend test` and can also be run on its own with `node frontend/tests/run.mjs tailPath.test.ts`. The test compiles and mounts the real `TailPath.vue`, covering POSIX, Windows, Unicode, whitespace and special-character raw text, the reactive path prop, the full title, attribute pass-through, and the RTL clipping and LTR isolate contract of the compiled styles. The default test does not simulate browser clipping geometry; the actual visible tail, character order and non-overflowing layout are verified additionally by the existing browser regression.

## Dynamic work panel and multi-page browser regression

For the interaction and state boundaries see [Dynamic Workbench](../guide/dynamic-workbench.md). When a new session has no saved right-side layout record it is collapsed by default, and no visible, hidden or persisted tabs are pre-created; the expanded / collapsed record of an existing session is still restored first. A real New tab is created only when the user first expands the empty workbench; the "＋" at the top only adds a blank tab; files, terminals and web pages allow multiple instances, while subagents and background processes each allow only one closable tab. An external entry opens the corresponding singleton and locates the content; closing the last page collapses the whole right side, and expanding again creates a new New tab.

The new pure-logic and real Vue component interaction tests are discovered automatically by the default `frontend test` and can be run on their own:

```sh
node frontend/tests/run.mjs workbenchPanels.test.ts workbenchBrowserCreation.test.ts workbenchDock.test.ts workbenchLifecycle.test.ts dynamicPanelComponents.test.ts fileViewerMetadata.test.ts filePanelActivity.test.ts codeEditorActivity.test.ts fileTreeLifecycle.test.ts terminalPanel.test.ts terminalWorkspaceSources.test.ts
```

They cover account / connection / session isolation, real New tab and the no-composer entry, singleton reuse, independent FileViewer inner file pages, directory snapshots and immediate restore, manual tree narrowing / drag narrowing / geometric collapse, drag / rename and Storage, lazy browser metadata and selection restore, tab ARIA / keyboard / middle-click close, stable mounting, async read / create / close races, unsaved-draft confirmation, and project directory selection, exact PTY ownership and failure retry. Instance file drafts cover recovery after navigation unmount and do not promise recovery after the application exits.

Subagent detail restoration is covered by the default `subagentView.test.ts`, `workbenchPanels.test.ts` and `dynamicPanelComponents.test.ts`: resolution of old and new records with lightweight locating, isolation by session / connection, list selection / writing back to the list on return, A→B→A and unmount-remount, continuous updates of the same identity directory, and the authority of the subagent's own `agent` / `pending` over the avatar, wait marker, title and stop capability. The real browser regression is run by the existing `currentToolCards.browser.mjs` entry, including `dispatchStreamingChecks` and the detail restoration checks; it uses the matching Playwright environment below and an independent `CHAT_TEST_URL`, and all business API/SSE are fixtures.

HTTP(S) and local HTML links in Markdown share an explicit open flow: after a real browser tab is created successfully the right side expands and selects it exactly; a session / account switch during creation and subsequent workbench operations invalidate a late focus, and consecutive clicks follow the latest request. `markdownLinks.test.ts` runs the real delegated click function, covering URL / HTML fragment pass-through, modifier keys, disabled and non-desktop fallbacks; `workbenchLifecycle.test.ts` runs the real ChatView orchestration and Vue watchers, covering async creation and focus boundaries; `browserFocus.test.ts` keeps the contract that a passive state does not expand; `sideChatPanel.test.ts` verifies that the side chat's independent event bus hands valid links to the owning workbench. Targeted entry:

```sh
node frontend/tests/run.mjs markdownLinks.test.ts workbenchLifecycle.test.ts browserFocus.test.ts dynamicPanelComponents.test.ts sideChatPanel.test.ts
```

Markdown directory links of sessions and file previews are handed to the owning file panel. A local link ending in `.html` whose type is unconfirmed first reads the Device's `stat`. In-tree locating expands the ancestors and the target, selects the target and scrolls it into the viewport, keeping the root title, sibling nodes, active file and unsaved drafts. Other workspaces of the current project use their own trees; an external directory with no owning workspace switches the browse root, and similar path text is still judged by directory boundary. Subsequent operations, account or session switches invalidate the old locating.

`workspaceDirectoryLinks.browser.mjs` clicks the conversation directory link and the relative directory link in the file preview through the real ChatView and WorkspacePanel respectively. The entry starts and reclaims an isolated Vite on the specified idle loopback port itself; the business API and SSE use fixtures. Set up the Playwright environment matching Chromium as described later.

```sh
node frontend/tests/run.mjs fileTreeLifecycle.test.ts fileViewerMetadata.test.ts dynamicPanelComponents.test.ts
CHAT_TEST_URL=http://127.0.0.1:19192 npm --prefix frontend run test:browser:workspace-directory-links
```

The directory targeting on the main tree on macOS arm64 was 73/73, the directory tree and workbench extension 238/238, and the link-type race 35/35, covering late reads, valid authorization and taking over new intent. Session status merging was 21/21; the browser fixture waits for another session version from the same old poll to take effect, then checks the SSE version. The browser entry has passed the syntax check. The matching cache lacks the Chromium 1194 headless shell, so actual DOM focusing, scrolling and polling linkage are pending real measurement.

`browserProjection.test.ts` covers, through the real desktop client and delayed IPC receipts, that after closing / reusing a guest an old intent, snapshot and creation ACK MUST NOT restore the old tabId, that the live state / lease of the same generation is not overwritten by an old snapshot, and concurrent snapshots and the account fence. `desktop/test/browser-tabs.test.ts` covers keeping the initial link when the physical guest becomes invalid before the first target is committed; the subsequent navigation of an existing document continues to restore only the actually observed page. The native `test:workbench-layout` also verifies opening a real Markdown web link from zero pages / multiple pages, consistency of the native document URL / title / content with the UI tab identity, and page-by-page closing and collapsing at the last page.

The browser guest / MCP contract entry of `desktop test` verifies multi-page ownership, the single `js` tool, and rejection of an old tabId and generation after closing; the `backend` default `browser-guide-skill.test.ts` and `engine-session-context.test.ts` verify that the tool and the skill description match and real product session binding. The native runtime check keeps the existing isolated Electron entry:

```sh
npm --prefix desktop run build
node desktop/test/run-browser-app.cjs
node desktop/test/run-browser-scope.cjs
```

The former verifies real standalone pages, navigation / snapshot, popup, closing and session boundaries; the latter verifies the real Vue SurfaceHost, reactive tab projection, single-page closing and the account fence. Both use only a temporary profile and do not depend on the Playwright package.

Two isolated Electron entries are added; build the production frontend / desktop first, then run them serially to avoid several native windows fighting for focus and affecting trusted input:

```sh
npm --prefix frontend run build
npm --prefix desktop run build
npm --prefix desktop run test:workbench-layout
npm --prefix desktop run test:terminal-surface
```

`test:workbench-layout` runs the real ChatView, an isolated API fixture and the production Main / guest, covering light and dark themes and narrow / wide windows, dual FileViewer / dual-session memory, tree-collapse button migration, real drag reordering, rename and refresh, cross-renderer browser recovery and a fresh Main not recreating old pages. The default-collapsed acceptance covers the first mount of a new session, a real document refresh, and the expanded A switching to a new B that has no layout record: in all three scenarios the right side **MUST** have `aria-expanded="false"`, a workbench tab count of 0, a panel DOM count of 0 including hidden items, and 0 panels persisted for that session in Storage; only after the user explicitly expands is the single real New tab created. The terminal part covers only directory selection and tab lifecycle and does not start a user shell. `test:terminal-surface` uses this round's independent source Vite, a mock terminal API and the real xterm, covering working directory selection, light and dark backgrounds, bottom pixels, fit / resize, dual instances, input and trusted wheel. Both create and clean up temporary profiles / services themselves and do not use 9001 / 9002 or the real product database.

The default component regression for the browser adaptive viewport is `frontend/tests/browserSurfaceLayout.test.ts` (discovered automatically by `frontend test`), covering continuous resize, hidden / activated, fixed versus fill and lease boundaries. An additional native geometry regression can be run directly with `node desktop/test/run-browser-app.cjs browser-layout.electron.cjs`: it uses an independent source Vite and a real webview, does not rebuild shared artifacts and does not depend on Playwright, and checks the actual dimensions inside the host / guest, cross-page adaptation and fixed / persistent isolation. That file also keeps the original Playwright blank-window launch mode.

Image-text annotation adds the default tests `browserAnnotations.test.ts`, `browserAnnotationImage.test.ts` and the web favicon projection test `browserGuestFaviconState.test.ts`, discovered automatically by `frontend test`. Annotations link the Tag and the screenshot with a stable UUID; after send preparation completes, SHA-256 is computed over the actual decoded bytes, and the `<digest>.png/.jpg` basename, attachment index, comment and page origin are written into the user body, corresponding explicitly to the engine's `[Image file: .../<digest>.<ext>]`. This contract is based on the current engine persisting the original bytes and cannot be changed to computing over the Base64 string; metadata is only responsible for product restoration and is not the model-visible association. It covers multiple Tags, duplicate images with the same bytes, ordinary image mixing, deletion, drafts, history / edit / withdraw and retry request freezing.

The independent source regression for real Tag / history hover starts and reclaims an isolated test service on the specified port itself; confirm the port is idle before running:

```sh
# 先按“浏览器环境和服务”设置匹配的 Playwright
CHAT_TEST_URL=http://127.0.0.1:19181 node frontend/tests/browserAnnotations.browser.mjs
```

That entry uses only synthetic screenshots and API and verifies the real composer Tag, comment / framed-image hover, associated images not entering the gallery twice, edit restore, deletion and refusing to send when an image is missing; it does not connect to 9001 / 9002. The additional entries for the real comment component and high-DPI Canvas framing on the right are `browserPanelAnnotation.browser.mjs` and `browserAnnotationImage.browser.mjs` respectively, and likewise require an explicit independent `CHAT_TEST_URL` and the matching browser environment above.

The existing `browserPanelLayout.browser.mjs`, `browserMcpSessionLink.browser.mjs` and `browserSessionLifetime.browser.mjs` still need the matching Playwright environment below and this round's independent Vite; when the environment is missing they MUST be listed separately as not executed and cannot be replaced by another regression.

## Side Chat and workbench cleanup on archive

For the interaction and scope of guarantees see [Side Chat](../guide/side-chat.md). A side chat is an ordinary independent main Session; opening the panel does not create it. The first send prepares the spec background, completes unknown tool results and creates it; afterwards the ordinary input selection, complete message configuration delivery, timeline and status echo are reused. The model, thinking tier, permission mode and working directory are initialized from the main input only once, can be changed independently afterwards, and do not require freezing the underlying configuration of the source history.

The new entries below are discovered automatically by the default tests and can be run on their own:

```sh
node frontend/tests/run.mjs sideChat.test.ts sideChatPanel.test.ts sideChatSource.test.ts workbenchSideChat.test.ts sessionResourceLifecycle.test.ts workbenchDock.test.ts sessionArchiveActions.test.ts batchResults.test.ts
ANYWHERE_ENGINE_BIN="$RUST_BIN_DIR/anywhere-engine" ANYWHERE_DEVICE_BIN="$RUST_BIN_DIR/anywhere-device" \
  npm --prefix backend test -- src/services/side-chat.test.ts src/routes/sessions.side-chat.test.ts src/routes/sessions.side-chat.engine.test.ts src/routes/sessions.side-chat.close-active.engine.test.ts src/routes/sessions.batch.test.ts src/services/browser-archive-lifecycle.test.ts src/services/browser-settings.test.ts
```

They cover closing directly without sending, first-send / follow-up configuration completeness, creation and message idempotence, partial success and late receipts, close confirmation / deletion failure, full identity and invalidation after rollback, batch / background archive cleanup, terminal and browser release, permanent deletion of the owning side chat, and receipt replay after a deletion response is lost. For local drafts and file tab metadata, a failed deletion keeps the unrenderable persistent cleanup target; a retry or a layout restore continues the cleanup and does not restore a deleted Session into a visible tab.

The real Rust Engine integration covers that the side-chat tool still appears in the model manifest, that `full_access` plus an explicit `allow` still cannot dispatch a subagent, that the model reads the side-chat rejection reason of the four subagent tools, and that `WaitMailbox` can still be called normally. The close-active integration waits for the host main / subagents and the side chat to be running, appends unread input and then archives, verifying that host/side both carry `close_active: true`, the resource cleanup receipt and the retry. `server.allow_archive_delete` is still the deployment precondition for early permanent deletion. Within the ordinary creation request of the first message, the product backend copies the body and tool batch for the side chat per F-09, omitting the source assistant's reasoning and provider continuation, and the journal coordinates of the source summary; opening the panel makes no interface call, and without sending a message there is no background copy or ticket. The copied background text does not leave the product backend: a side-chat creation where the client carries `background_messages` or `metadata` is rejected, and an oversized background is rejected before the engine writes. Real independent creation, replay with the same request_id, revocation and cascading rejection are all verified in an isolated database.

The default desktop Node tests cover the difference between browser suspend/restore and permanent retire: archiving clears the page, Worker and old generation, and restore allows only new resources; a real deletion cannot be restored. The real HTTP regression of the new helper is run through the backend entry above.

The real layout and scrolling special test uses the matching Playwright declared later and this round's independent source service, with all API/SSE as isolated fixtures:

```sh
CHAT_TEST_URL=http://127.0.0.1:19002 npm --prefix frontend run test:browser:side-chat
```

That entry verifies the actual ChatView first send, the side chat's own main timeline, the main conversation's Fork being visible by default while the side chat is explicitly hidden, source button / collapse tool locating, cubic Bézier and two-layer endpoints, geometry and clipping after scrolling / resize on both sides, invalidation after rollback, and closing and archive cleanup. `forkSession.test.ts` verifies omit / explicitly off / explicitly on of the Fork switch through the real SFC compiled output and Vue prop resolution, and `sideChatPanel.test.ts` verifies that the side chat passes `false`; the default package-level tests do not require Playwright. Run this special test additionally when this round involves actual geometry changes, and report it separately from the default verification.

## Browser script, manual and thumbnail-retirement regression

For the interface and support boundary see [Browser Script API](../guide/browser-script-api.md). The browser MCP exposes only `js`; the real per-call Worker, the object API, the main-process command dispatch and the skill attachment MUST be verified together, not just the tool name. `desktop build` runs `sync-browser-manual.cjs --check`; to generate the attachment, first sync with `node desktop/scripts/sync-browser-manual.cjs --write`.

This round the engine adds the HTTP `mcps[].timeout_s` and per-request cancellation contract; first complete `test:env`, `check` and the full `npm test` in the sibling engine and stabilize the SDK, then run the product build / tests. The built-in browser's top-level `timeout_s: 150` covers the script maximum of 120 seconds and transport headroom; other MCPs keep the engine's 30-second default.

The following entries are collected automatically by the default tests:

- `desktop/test/browser-script-runtime.test.ts`: a real Worker's fresh realm, controlled bootstrap / imports, output, loop / async timeout, cancellation, scope and late RPC.
- `desktop/test/browser-script-api.test.ts`: the real facade, cross-realm JSON / RegExp / functions, the complete manual workflow, viewport / image / finalize.
- `desktop/test/browser-script-page.test.ts`: real DOM / CDP in isolated Electron, strict unique target, role name, open Shadow DOM, cross-site OOPIF, trusted input and queue recovery after cancellation; does not depend on Playwright.
- `desktop/test/browser-script-mcp.test.ts` and the existing MCP / bridge / autofill tests: real HTTP → Worker → facade → main process, cancellation across POST, binding isolation, disconnection, account invalidation and credential redaction.
- `frontend/tests/browserFocus.test.ts`, the thumbnail retirement and the generic frame tests: foreground-session restriction of explicit focus requests, async tab facts arriving, background requests not replayed; the chat does not mount thumbnails.

The main process by default starts no preview timer / frame sampling when the guest is ready. `browser-guest-preview.test.ts` keeps the valid contracts of explicit previewStart versus Agent screenshot / viewport lease priority, restore, destruction and timeout.

The real script binding fixture of the backend's `engine-session-context.test.ts` compiles the desktop source into a unique temporary directory under `desktop/node_modules` itself and reclaims it after the test; it depends neither on a fixed `desktop/dist` nor on a `.js` next to the local source. The skill / resource tests verify at the same time the availability of bridge, token and enabled, the priority of same-name user resources, the real js schema, and the whole-tree deployment of API/reference.

The native full bridge still runs `run-browser-app.cjs` and `run-browser-scope.cjs`. The release package check adds the existence of Worker / manifest / skill attachment; when the real packaging entry has not been run it MUST be listed separately, and Node or source tests cannot be used to claim DMG acceptance is complete.

## Model runtime parameter regression

The product default for the tool-result budget is **2%**, and the percentage editing range is **1%–5%**; the fixed-Token mode and numeric type are unchanged. The only product rule lives in `backend/src/services/runtime-context-defaults.json` and the pure-TS `runtime-context-policy.ts`, and the frontend reuses the same rule. A new write above the upper bound (for example `6%`) **MUST** be rejected atomically before any database write; an existing out-of-range integer percentage is uniformly limited to `5%` on valid reads, list echo and actual delivery, with an explicit `tool_result_limit_adjusted` notice, and real data is not migrated or rewritten before confirmation. A successful save of a regular value clears the notice; a failed rollback keeps it. An explicit `null` in the root configuration field clears to the product default `2%`; an omitted or `null` in a subagent fragment injects no default and keeps inheriting the parent's legal percentage or fixed Token. The engine's generic 10% default is unchanged; the product main request explicitly delivers `config.context.tool_result_limit: "2%"` and cannot rely on omitting the field to let the engine keep using 10%.

`runtime-context-policy.test.ts`, `agent-service.test.ts` and `sessions.config.test.ts` cover the product rule, legacy reads without writes, full replacement semantics, atomic rejection, and main/sub inheritance through the real SDK → engine normalize/restore/derived.

The runtime configuration's `max_iters` and `max_running_subagents` both default to `null` (unlimited); the first time each is enabled they use 2000 and 10 respectively. Turning the switch off submits `null`; the current account's draft keeps the most recent value, and turning it on again restores that value; saving other fields while off still submits `null`. Clearing an enabled number box restores 2000/10 respectively; "Restore initial settings" saves both as `null` and resets the display draft to 2000/10. After a refresh the enabled / disabled state and value saved on the server are authoritative, and the display draft during the off period is not persisted separately. An explicit custom value (for example 500 rounds) is kept. The run duration still defaults to 86400 seconds (24 hours); model retries, network timeout and output stall timeout initialize to 10, 120 seconds and 180 seconds respectively.

Subagent concurrency is checked at the dispatch and idle-wake entry points against the nominal active state of "the task is not yet final": blocked and waiting-for-continue count, and the same subagent is counted only once; a new request at capacity returns `subagent_capacity_exceeded` directly, with no creation / delivery side effect. Appending a message to an active target does not increase the count; recovery of an already accepted task and takeover after a failure do not queue because of this limit, and no queuing SSE is added. The engine's `test_subagent_running_limit.py` covers the entry behavior above, the active set and SQLite/PostgreSQL consistency; the execution lease still handles only single-agent execution rights and does not check the activity cap on suspend-resume.

`backend/src/routes/sessions.config.test.ts` covers update → storage → list → SDK: default / explicit `null`, first-enable value, custom value, toggling and restore, and that an illegal field MUST NOT partially update context or other limits. The concurrency cap is delivered only as the engine top-level `config.max_running_subagents` and does not enter `budget` or the `subagents[]` definitions; the maximum number of rounds maps to `budget.max_steps`. The same file keeps covering pass-through of `model_output_idle_timeout_s` to the main model, the explicit sub-model and the reviewer, the independent network timeout and atomic rejection of illegal input. `backend/src/services/runtime-policy.test.ts` covers nullable limits, positive integer / safe integer / positive finite seconds validation (including NaN/Infinity that JSON cannot express), and configuration preservation through real SDK serialization → engine normalize/restore/derived.

The frontend `runtimeSettingsState.test.ts`, `runtimeSettings.test.ts` and `runtimeAutosave.test.ts` are collected automatically by the default entry, covering default unlimited, 2000/10 first enable, clearing, the switch keeping the most recent value, illegal input and rollback on save failure, restoring initial values, reload and serial saves without losing values. No new entry is needed; they can be run on their own independently of the engine SDK rebuild:

```sh
node frontend/tests/run.mjs runtimeSettingsState.test.ts runtimeSettings.test.ts runtimeAutosave.test.ts
```

The existing `runtimeRetries.browser.mjs` verifies the interactions, refresh and keyboard description above through the real settings page and an isolated API fixture; the Chinese labels of the tool mode are "固定值 / 百分比", with the title, mode switch and edit area layered. The geometry check covers Chinese and English at 360/480/768/1280px, fixed-token input and percentage 1/2/5 display / save consistency, mode switch and number / slider spacing, and the unlimited / number states of the three limit switches, shared borders, and no overlap / overflow. Use the browser environment below, and run the backend and browser regressions after the engine contract and SDK artifact are synchronized:

```sh
npm --prefix backend test -- src/services/runtime-policy.test.ts src/routes/sessions.config.test.ts
node frontend/tests/runtimeRetries.browser.mjs
```

## Session archive, restore and early-deletion regression

Archive / restore MUST first obtain the engine's confirmation, then update the product directory. When the engine is unavailable, the user can confirm separately to remove only the product reference; this is neither archiving nor remote deletion, neither list shows it any more, and it cannot be undone. Single and batch archiving both call the SDK's `archiveSessionNext({ session_id, request_id, close_active: true })`, by which the engine automatically closes out the main and subagents, execution rights, in-flight deliveries and background-process registrations in the same session transaction; the product does not force-kill system processes itself and does not leave leftover registrations for the user to clean up manually. `sessions.batch.test.ts` checks, through the real route, middleware and SDK facade, mode pass-through, correct session / connection ownership, idempotent retry, no commit on failure and no close-out on restore; atomic close-out, concurrency admission and failure rollback are proven by the engine's corresponding scenarios.

Permanent deletion is allowed only for archived sessions; the product obtains and persistently saves the receipt through `deleteSession` and then performs local cleanup. When the receipt is missing, the product directory entry is kept, and a batch operation removes only the server-confirmed successful rows. The default archive retention period is defined by the engine as 7 days; the backend embedded runtime and the desktop YAML explicitly enable `server.allow_archive_delete` and do not redefine the retention default.

The backend default Vitest suite's `src/routes/sessions.batch.test.ts` keeps the real Route → session context middleware → SDK facade → isolated SDK stub, checking the single-session `id`, cross-connection and user isolation, no directory update on failure, and safe retry when the engine succeeds but the product commit fails; the request gate covers late status during archiving, prompt fallback and the event stream. `sessions.scanroot.test.ts` covers the terminal / deletion locks, and `local-launch-order.test.ts` and the desktop's `desktop-config.test.ts` both check that the two startup methods enable early deletion.

The default frontend entry discovers `sessionArchiveActions.test.ts`, covering the real archive component and the sidebar handler; `batchResults.test.ts`, `engineSessionRouting.test.ts`, `routeSessionOwnership.test.ts`, `sessionMetadataVisibility.test.ts` and `sessionStatusMerge.test.ts` cover success receipts, partial failure, archived content not being routable and status isolation. The existing `archivedSessions.browser.mjs` and `sessionStatus.browser.mjs` (calling `sidebarSessionActionsChecks`) cover restore / permanent deletion on the archive page and leaving after a successful sidebar archive, with no new independent browser entry. The browser special test still uses the independent Vite and `PLAYWRIGHT_MODULE` declared below, and does not access the real profile. The API fixture of `engineConnections.fixture-server.mjs` serves only this round's built pages and can be used for isolated checks in the built-in browser; it does not proxy to the production backend; `engineFixtureServer.test.mjs` verifies the fixture receipt and that failure does not change state. Such manual runtime checks and the automated Playwright regressions are reported separately.

## Single-pass scrolling of sidebar session titles

When a session is selected or the mouse hovers over the session row, an overflowing title first stays for 800ms, then scrolls left at 40 CSS px/s to the last character and stops. On hover, overflow is judged by the visible width after deducting the action buttons and the fade, so a title that is fully displayed normally but whose last character is covered after hover also scrolls. Hovering itself does not switch the session. When the mouse leaves an unselected row the title resets; only a selected title that was covered only by the action area resumes full display after the action area hides. If in-row focus still keeps the action area visible, the title keeps the readable scroll position. Hovering again can replay it. Selecting the same row during hover keeps the scroll progress. The scroll end point leaves room for the action buttons and the 18px fade to their left, and the row height and button position stay stable. Short titles stay still; when the system enables reduced motion a static ellipsis is used, and the full title can still be viewed on keyboard focus. Hovering a session row scrolls the title only within the row and does not pop up a full-title tooltip.

`sessionTitleScroll.test.ts` and `sidebarSessionRow.test.ts` are discovered by the default frontend tests, covering pause / resume, select / deselect, rename, font / size remeasure, no restart on identical geometry and status polling, dynamic motion-preference switching and unmount cleanup. Targeted entry:

```sh
node frontend/tests/run.mjs sessionTitleScroll.test.ts sidebarSessionRow.test.ts
```

`sessionStatus.browser.mjs` checks the small icon before the session title and its outer ring margin, the light neutral ring in the normal state, the theme-colored ring when unread, and the highlight that runs along the outer ring while running. With reduced motion a complete static ring is shown. The icon tooltip shows the engine identity bound by session, covering local, remote, missing connection record, unowned history, narrow windows and keyboard operation.

The sidebar shows status by whether there is still work in the session and whether the user needs to act. While the main agent or a subagent is still executing it shows "Running", including `WaitMailbox` waiting for subagent reports, AI approval and automatic processing. When the engine declares that someone needs to answer a question or an approval, the sidebar shows the corresponding pending state. When there is still work after the answer it returns to "Running". The browser regression covers these two kinds of waiting, and the frontend targeted cases cover subagent-only changes and late polling. Real-time updates are received by the version of the session's observation snapshot, so the sidebar also updates when only a subagent changes.

`sidebarTitleScrollChecks.browser.mjs` is called by `sidebarSessionActionsChecks` and runs with `sessionStatus.browser.mjs`. It mounts real session rows with an independent page under `reducedMotion: 'no-preference'`, verifying the 800ms delay, 40px/s, single-pass dwelling, the last-character Range under 200/280/420px × light and dark themes and the button / 18px fade boundary, hover/focus without reflow, polling and rename, reduced-motion and unmount. The original actions fixture still defaults to reduce. Use a declared, launchable Playwright cache and an independent source service.

```sh
CHAT_TEST_URL=http://127.0.0.1:19186 npm --prefix frontend run test:browser:serve -- --port 19186
# 另一 shell：按“浏览器环境和服务”显式设置匹配 PLAYWRIGHT_MODULE / PLAYWRIGHT_BROWSERS_PATH
CHAT_TEST_URL=http://127.0.0.1:19186 node frontend/tests/sessionStatus.browser.mjs
```

When the browser cache is missing on launch, this special test MUST be reported as unverified; do not bypass it by downloading, replacing launch arguments or using another rendering environment.

## Local launch identity sharing regression

Within one profile the desktop and the backend share the single atomic record `engine/local-identity.json` of `@anywhere-code/local-engine-identity`; the development default profile is `~/.anywhere-code-dev` under the current user's home directory, the packaged App's is `~/.anywhere-code`, and they are isolated from each other. The master key's `kid` is fixed as `product` and does not automatically adopt the split historical format.

The pure CJS regression needs no SDK build or engine runtime and covers atomic publication, concurrent initialization, permissions and rejection of historical / corrupt / linked records:

```sh
npm --prefix shared/local-engine-identity test
```

The real product consumer's `backend/src/services/engine/local-launch-order.test.ts` is already part of the backend default tests. It replaces only the SDK execution and the operation directory, keeps the real desktop configuration, backend runtime and shared owner, and uses temporary directories to verify the two startup orders and the same transport/master/kid after both restart. `desktop/test/desktop-config.test.ts` checks YAML / environment injection; the cold-package test in the default package suite verifies that the shared CJS and type declarations are installed with the tarball, with no source link inside the package. All tests use only temporary profiles.

The real backend entry regression `backend/src/services/engine/backend-entry.integration.test.ts` is already part of the default tests: it starts the real SDK Runtime and engine from `src/index.ts`, sets no first-initialization switch, and verifies a brand-new directory's first startup, a restart in the same root, an empty profile left by a failed startup, and the rejection of missing, corrupt and linked identities. File-system initialization eligibility is sampled before startup writes, and the product database history is checked before the local identity is published; the startup script creates no data directory and generates no key.

`backend-local-history.integration.test.ts` likewise goes through the real entry: a temporary profile that registered successfully but has no session yet MUST exit 1 after the whole `engine/` is lost or becomes empty, without creating `local-identity.json` or engine runtime files, and with the local registration record, connections, encrypted credentials and vault keys unchanged; a profile with only a manual remote connection and its vault can still initialize the local identity for the first time. `local-profile-initialization.test.ts` adds the protection of local reservation when no registration response was received, of local-only connections, of other owners and of the removed state, and keeps the judgments of the old sessions/product_credentials/product_credentials_history. The current local evidence is limited to `engine_local_registrations` or `engine_connections.kind='builtin_local'`; the vault determines its local nature through its owning connection, and the whole credential table is not treated as local history wholesale. All three are collected by the backend default entry and use only temporary profiles / databases. Targeted:

```sh
npm --prefix backend test -- src/services/engine/backend-entry.integration.test.ts src/services/engine/backend-local-history.integration.test.ts src/services/engine/local-profile-initialization.test.ts
```

The real-process contract of the startup script, `backend/src/dev-launcher.test.ts`, is also collected by the default tests: with a temporary repository and fixture npm it verifies arguments, environment passing, the default development root, help / error arguments, and that the launcher creates no profile, runs no initialization command and does not affect unrelated processes. The application development entry `tools/dev.mjs` starts the frontend only after receiving an explicit readiness fact from this round's matching backend; ordinary startup logs, other startup rounds, initialization failure and timeout MUST NOT let it through. The test also covers failed watcher, cancellation, exit and reclaiming this round's descendant processes.

`backend/src/dev-launcher.test.ts` uses a fixture Cargo to verify the engine pre-build. When `ANYWHERE_ENGINE_BIN` points at the sibling engine repository's standard Debug artifact, the launcher first incrementally builds the Engine and Device with `--locked --offline` and `RUSTUP_AUTO_INSTALL=0`, then starts the backend. When a Release binary, a binary in another location or no binary is specified, the launcher skips the pre-build.

The startup script and source packaging share the Cargo pre-check. It probes for Cargo on `PATH` first. If no other Rust toolchain is explicitly configured, it tries in turn the engine repository's `.harness/cargo`, and then an installed toolchain in the user's Rustup directory that matches the version locked by the engine's `rust-toolchain.toml`. The pre-check uses only toolchains already on the machine. The development entry exits with status code 2 when the pre-check or pre-build fails, and keeps the old artifacts. The packaging entry, when it receives a built native manifest, continues to verify that manifest and the corresponding binaries.

## Package-level tests, builds and static checks

Each item below is the required scope of the default "product all green", mainly logic, state machines, protocols and isolated integration; installing or starting Playwright is not required. The conversation area focuses on event reduction, grouping, stable identity, streaming-to-persistent transition, history paging, approval, recovery and scroll-target computation. When real layout, animation, scrolling geometry or Electron isolation change, additionally run the corresponding existing runtime regression later in this page; only expand to all browser suites when an acceptance explicitly covers all existing entry points. Do not add a Playwright dependency as a daily test precondition.

A failed command keeps its error and real exit code; after fixing, re-run the complete owning entry. After the engine verification is complete and the shared SDK is frozen, set `ANYWHERE_ENGINE_BIN` and `ANYWHERE_DEVICE_BIN` to the absolute paths of this round's artifacts. The following macOS main-tree commands use `PRODUCT_VERIFY_ELECTRON_DIST` (passed to `ELECTRON_OVERRIDE_DIST_PATH`) pointing at the Electron `dist` root: `desktop/node_modules/electron/index.js` joins the relative executable path according to `path.txt` (`Electron.app/Contents/MacOS/Electron` on macOS), so it MUST NOT point at `Contents/MacOS`; before running, you MUST pre-check with `ELECTRON_OVERRIDE_DIST_PATH="$PRODUCT_VERIFY_ELECTRON_DIST" node -p "require('./desktop/node_modules/electron')"` that the parsed output is the actually executable Electron 44.4.4 arm64 binary. The standalone `test:app` runs in an isolated copy whose Electron `path.txt` and `dist` are already configured.

```sh
(
  : "${ANYWHERE_ENGINE_BIN:?设置本轮 Engine 的绝对路径}"
  : "${ANYWHERE_DEVICE_BIN:?设置本轮 Device 的绝对路径}"
  : "${PRODUCT_VERIFY_ELECTRON_DIST:?设置 Electron dist 根目录（非 Contents/MacOS）}"
  product_verify_electron_bin=$(ELECTRON_OVERRIDE_DIST_PATH="$PRODUCT_VERIFY_ELECTRON_DIST" node -p "require('./desktop/node_modules/electron')") || exit 1
  test -x "$ANYWHERE_ENGINE_BIN" && test -x "$ANYWHERE_DEVICE_BIN" && test -x "$product_verify_electron_bin" || exit 1
  product_verify_tmp=$(mktemp -d "${TMPDIR:-/tmp}/anywhere-product-verify.XXXXXXXX") || exit 1
  product_verify_failed=0
  run_product_check() {
    if env -i PATH="$PATH" TMPDIR="$product_verify_tmp" npm_config_cache="$product_verify_tmp/npm" \
      ANYWHERE_ENGINE_BIN="$ANYWHERE_ENGINE_BIN" ANYWHERE_DEVICE_BIN="$ANYWHERE_DEVICE_BIN" "$@"; then
      product_verify_code=0
    else
      product_verify_code=$?
      product_verify_failed=1
    fi
    printf 'exit=%s %s\n' "$product_verify_code" "$*"
  }

  run_product_check npm --prefix shared/local-engine-identity test
  run_product_check npm --prefix backend test
  run_product_check npm --prefix backend run build
  run_product_check npm --prefix backend run lint
  run_product_check npm --prefix frontend test
  run_product_check npm --prefix frontend run build
  run_product_check npm --prefix frontend run lint
  run_product_check env ELECTRON_OVERRIDE_DIST_PATH="$PRODUCT_VERIFY_ELECTRON_DIST" npm --prefix desktop test
  run_product_check npm --prefix desktop run build
  run_product_check sh -c 'cd backend && exec node --import tsx --test scripts/rust-engine-smoke.mjs'
  run_product_check git diff --check
  exit "$product_verify_failed"
)
```

- The backend `test` and `test:unit` use the same Vitest suite. The real-engine tests start the selected Rust artifacts; databases and services are isolated by fixtures, and model traffic uses a local simulator. Run the backend full suite in one go.
- The frontend `test` already includes all `*.test.ts` and their declared `.mjs` checks. Do not set `RUN_MJS_TESTS` to narrow the scope on a full run.
- The desktop `test` already includes the package tests, no need to repeat; `npm --prefix desktop run test:package` includes `desktop/test/electron-cache.test.mjs`, which can also be run on its own with `node --test desktop/test/electron-cache.test.mjs`. That regression actually reads the temporary cache ZIP, covering rejection before copying when no digest is set, matching and case normalization, a wrong digest and an illegal format; it downloads no Electron and runs no packaging. The desktop Electron tests use the existing executable. Do not run `rebuild:native` to prepare the system Node tests; it switches the backend SQLite native ABI.
- Frontend and backend lint warnings and build hints MUST be listed truthfully; exit 0 does not mean zero warnings. `format:check` is an independent format check; do not replace defect fixing with whole-repository formatting.

## Desktop startup and keystroke storage regression

For App startup, cancellation and staged timing see [App startup performance](../guide/app-startup.md); for the SQLite KV of the current profile and the one-time JSON import contract see [Desktop KV storage contract](../guide/desktop-storage.md). `desktop test` automatically collects the Node regressions of `startup-main`, `startup`, `web-storage` and `branding`; `run-storage-edit.cjs` in `desktop test:app` uses an isolated Electron profile to verify the real contextBridge, the persistence-failure gate and recovery after restart, without touching real user data.

The pure-logic regressions of the frontend's `appStorage`, `composerDraftCacheRaces` and `authStore` cover that a failed canonical read MUST NOT degrade to an empty value, that a failed clear MUST NOT report persistence success, and that after a read failure no overwriting merge write MUST be executed. These checks are discovered automatically by the frontend default `test`.

## Session catalog startup and refresh regression

The pure-logic regression of the session catalog is already part of the frontend `test` auto-discovery entry (`*.test.ts`) and can be run on its own:

```sh
node frontend/tests/run.mjs engineSessionRouting.test.ts routeSessionOwnership.test.ts sessionMetadataVisibility.test.ts sessionCatalogPolling.test.ts sessionBindingDto.test.ts authStore.test.ts listCache.test.ts sessionStatusMerge.test.ts
node --test frontend/tests/engineFixtureServer.test.mjs
```

It covers that the single-session ownership query does not depend on the directory, that the first batch of 200 is displayed immediately and only the final complete snapshot is published again, that more than 5000 history items are fully loaded, and the linear ID-read count regression of 5000/10000/20000 items through the real `sessionsCache.get()` and metadata reconcile; it also covers isolation of old pages across accounts / connections, retry when the version changes during paging, no re-transfer when the version is unchanged, checking other clients' changes every 5 seconds in the visible window, status reads proceeding independently, status batches with at most four-way concurrency and partial failure retention.

The sidebar uses a separate `GET /sessions?paging=cursor&limit=200` read face that returns `has_more` and `next_cursor` by `pinned DESC, updated_at DESC, id DESC` and performs no per-page COUNT/OFFSET; the original offset/total read face is kept for other consumers. `updated_at` stores the most recent session activity watermark, and the metadata interface also echoes it explicitly as `last_activity_at` (ISO 8601); pinned first, peers sorted by activity time, and the sidebar time uses the same field. Metadata edits such as rename, archive and working directory do not advance the activity time. The sort time comes from the engine's bulk status, taking the later of the main agent's most recent conversation input first accepted and the most recent Run start. Interjections during a run and active compaction count as conversation input. When a background event wakes the main agent, it advances by the start time of the new Run. The 5-second status poll covers unopened sessions in the directory and returns the persisted `updated_at`, which the frontend merges and reorders directly; an old directory and a late status MUST NOT let the time go backwards. The existing database needs no added column or rebuild; the historical `updated_at` is kept as the initial watermark and subsequent real activity continues to advance it. The `idx_sessions_owner_cursor` index with a trailing `id` is created by `backend/src/db/baseline.sql` together with all tables, indexes and triggers when a new database is initialized.

The pure SQLite scale regression is already part of the backend Vitest auto entry; it imports no SDK and starts no engine, and can independently check the real query candidate row count, execution plan and the same-timestamp / pinned boundary:

```sh
npm --prefix backend test -- src/db/session-catalog.test.ts
```

That test runs directories of 5000/10000/20000 items through the production cursor read function, counts candidate row accesses through SQL observation functions, and asserts full index seeks, no temporary sort and no COUNT/OFFSET; it also covers owner/connection/legacy completeness at 1/7/200 items per page.

The shared browser session read face is provided by `frontend/tests/fixtures/sessionCatalog.mjs`; the existing shared server and the scattered mocks all call it with real request paths, providing strict single-session 404, connection/legacy filtering, paging total and a version unaffected by the read cursor. The registered `sessionCatalogPolling.test.ts` and `engineFixtureServer.test.mjs` check that constructor and the actual isolated HTTP read face.

Once the build is stable, set `PLAYWRIGHT_MODULE` and `CHAT_TEST_URL` per the browser environment later, and run:

Configure Playwright and the independent source Vite as described later. Both entries use this round's built `frontend/dist`. The 19002 in the example is an already started independent Vite; 19193 is used by the engine special test as an idle loopback port.

```sh
CHAT_TEST_URL=http://127.0.0.1:19002 node frontend/tests/firstScreenLoading.browser.mjs
CHAT_TEST_URL=http://127.0.0.1:19193 npm --prefix frontend run test:browser:engines
```

`firstScreenLoading` checks that when the sidebar directory's first batch is blocked, single-session ownership and the chat first screen still complete. `test:browser:engines` checks the mouse and keyboard focus of the "Add engine" dialog under light and dark themes, the inner stroke within 1px and field validation. The isolated API returns `ENGINE_ENDPOINT_INVALID` for an address with a fragment, and the dialog only highlights the address and keeps the draft. A legal address with a port and path prefix is kept in full after saving. The request audit is redacted; the credential editor is closed before the screenshot.

The engine special test checks the compact configuration bar on the home page, remembering by account, the computer or cloud icon of the selected connection, keeping the original value on failure, old receipt isolation and historical navigation opening by fixed binding. The sidebar groups an account's sessions by project. The engine settings card manages connections and icon colors; after adding, it still stays on the settings page and keeps the home page preference. Creating explicitly submits `connection_id`; an A creation already in flight and its first send keep the original ownership, even if the home page switches to B.

Adding, editing and disabling cover the independent configuration delivery and local access authorization. An equivalent address or a rename keeps the authorization. When the canonical address changes the target is re-verified first; restoring configuration delivery requires the user's explicit confirmation or an explicit selection on the home page. Device settings show WS ownership bound to other connections from the built-in perspective. The engine settings page verifies per-connection observation, the local switch, manual retry after failure and the narrow-screen layout. `POST /api/engine-connections/device-host/selection` is a read-only state stream; closing it only releases the observation.

```sh
node frontend/tests/run.mjs engineConnectionForm.test.ts engineConnectionEditor.test.ts engineConnectionsApi.test.ts engineSharingSettings.test.ts engineSessionRouting.test.ts engineDirectory.test.ts engineSwitcherCard.test.ts
npm --prefix backend test -- src/routes/engine-connections.test.ts src/db/engine-connections.test.ts src/routes/local-device-registration.test.ts
```

`src/routes/local-device-registration.test.ts` checks, with a temporary credential database, read-only behavior before registration, owner, old and new built-in connection boundaries, authorization revocation and login-free HTTP. The browser scenarios use isolated API, state-stream and HTTP workspace fixtures; the real Chromium 1194 acceptance is pending.

The terminal read-face assertions of `engineConnections` MUST have the premise of real instance recovery: a new flat terminal page has no PTY of its own yet, and does not request `/api/terminals/*` while the working directory selection is displayed; it cannot require `/api/terminals/list` to happen merely because the chat page was entered. That entry first creates a terminal page through the real UI, then writes an isolated stale PTY locator for its stable instance ID, keeps the positive list assertion after refresh, and strictly checks that the request uses the owning product session ID. After the server returns an empty directory it MUST clear the old locator and return to working directory selection, creating, observing or terminating no PTY. It cannot delete list coverage, impersonate component behavior with a direct fetch, or relax the production instance-ownership guard.

Run the backend targeted entry after the SDK artifact is stable.

```sh
npm --prefix backend test -- src/routes/sessions.status.test.ts src/routes/engine-session-context.test.ts src/db/index.test.ts
```

It checks that the owner directory revision commits with the metadata transaction, does not increment on rollback, and binding / archiving / title update and user isolation. The read cursor keeps the directory version, and the list-bound query count stays fixed. The metadata route reads only authorized directory data. The directory version's SQLite trigger is created when a new database is initialized. The first read fetches the full directory; afterwards it re-fetches pages only when the owner version changes. The visible window checks the version every 5 seconds, and immediately when it becomes visible again or gains focus. The engine status is polled independently; a mixed health state reports unavailable only in the failed group.

[Startup upgrade](#product-database-startup-upgrade) covers unknown-database rejection and protection of the original database. `reverse-device-vault.test.ts` uses a missing-table fixture that bypasses normal startup, confirming that when `engine_reverse_devices` is missing it returns `PRODUCT_DB_SCHEMA_MISMATCH` before the handshake and keeps the original schema. `deviceHostRetry.test.ts` checks the error message and the manual retry boundary.

`archivedSessions.browser.mjs` covers light and dark themes, owner aggregation, filtering by engine, binding icons, keyboard menu, selection range and restore and delete receipts. While the directory has not been fully read, the first batch may be displayed; select-all, restore and permanent deletion are allowed only after the full directory has been read. `workspaceSelection.browser.mjs` checks the compact configuration bar on the home page, directory selection and project editing, and how existing sessions read and submit the directory by fixed connection. Both are already registered in `frontend test:browser`. A targeted run uses an isolated source Vite on the same idle loopback port.

```sh
node frontend/tests/archivedSessions.browser.mjs
node frontend/tests/workspaceSelection.browser.mjs
```

## No-project work location for a new session

The first item of a new session's work location is "<device name> · No project"; the device name opens device selection on its own. The remaining items follow the project selection and new-project flow. The home page filters devices by the selected connection; an existing session filters by its own connection. Status polling keeps the selected device. A remote engine's use of the local machine requires that the connection's `local_device` is enabled, that the reverse channel is ready and that the host scope is available. HTTP / HTTPS devices can be used directly; an imported WS device is used along its issuing connection.

### Local channels, legacy direct SSH and pinned HTTP MCP

The `local_device` of a remote connection is enabled by default, independent of `configuration_snapshot`. The default owner restores the local channel when the backend starts. For other accounts, restoration is triggered the first time an authenticated request with a resolvable target is issued, and the request is handled per the state at that time. Logging out keeps the stored authorization. Turning the switch off only disconnects that connection's reverse channel; the Runtime, tasks and PTYs keep running. A manual retry re-verifies the stored target and credentials first. After an explicit re-verification failure it waits for a manual retry; a transient failure at startup or on first use is re-verified per the cooldown policy. Changing the target, disabling authorization, terminal failure and old receipts each have targeted cases.

`POST /api/engine-connections/device-host/selection` only observes the specified connection and returns `connecting`, `ready` or `error`, omitting keys and endpoints. Closing the observation stream releases the subscription. The connection authorization of the local reverse WS is managed independently by `local_device`. `deviceHostRetry.test.ts` uses the real Home control to check the account and connection scope.

The built-in `anywhere` and `anywhere-browser` of a remote turn are declared by the producer with a fixed `device=local`. When all workspaces are provided by direct HTTPS devices, these two desktop built-in tools are omitted, while user-configured device references remain in effect. Other remote turns complete the device of the built-in tool references as needed.

The targeted entry checks the owner boundary, read-only observation and heartbeat, SSH claim, cross-engine directory references in projects and `DEVICE_NOT_AVAILABLE`. When the current connection cannot access a submitted directory, the product rejects before calling the engine. Mixed session states are grouped by authorized connection; a healthy group still keeps its execution result.

```sh
npm --prefix backend test -- src/services/engine/backend-context.reverse-channels.test.ts src/services/engine/reverse-device-host.test.ts src/services/engine/reverse-device-host.ssh.test.ts src/routes/device-host-selection.test.ts src/routes/device-availability.test.ts src/services/device-availability.test.ts src/routes/devices.ws.test.ts src/routes/engine-session-context.test.ts
node frontend/tests/run.mjs deviceHostSelection.test.ts deviceHostRetry.test.ts deviceStatusCache.test.ts workspaceSelection.test.ts sessionStatusMerge.test.ts
```

`reverse-device-selection.integration.test.ts` uses a Rust Engine, a Rust Device, a loopback HTTP / TLS proxy and a temporary certificate to check export by connection, import deduplication, directory read-back, proxy path prefix, WebSocket handshake, heartbeat and transient-disconnect recovery. Closing the observation only releases the subscription. Revoking local access authorization closes the corresponding channel. For the real test of physical reverse connection, file access and authorization revocation see [Real Rust smoke](#source-backend-and-rust-engine-smoke-tests). Public proxies and deployment certificates need to be accepted in the corresponding environment.

The complete product backend / frontend / desktop tests/build/lint are run serially by the unified verifier after the engine verification is complete and the shared SDK artifact is stable.

Device directory targeting uses an isolated database and the SDK's HTTP stub. WS covers offline saving, short UIDs and conflicts, refilling the token after a target change, product isolation under the same engine address, token wrapping, and invalidation of late probe results. Device directory presets and Agent environment variables also verify device ownership. The service-layer regression verifies the account, row ID and target binding of the wrapped token.

```sh
npm --prefix backend test -- src/routes/devices.ws.test.ts src/routes/devices.ssh.test.ts src/routes/agent-device-env.test.ts src/services/ws-device.test.ts src/services/device-definition.test.ts
```

No-project creation expresses the device selection through `standalone_device_id`, mutually exclusive with a project or an explicit working directory. The backend creates the directory under that device's `root_path/workspaces/{random short ID}`; the session, engine ownership and the concrete directory binding are submitted together, and the successful response returns `workspaces` and `active_workspace_id`. When directory creation fails the binding is kept, and a retry or a concurrent call of the same creation request reuses that binding; user files in the directory are not cleaned up. The first chat may omit the working directory override, and subsequent metadata restores the same directory.

The backend's `src/routes/sessions.standalone.test.ts` is already collected automatically by the default Vitest entry, covering local / HTTP devices, Windows paths, concurrency and failure retry, credential rejection not affecting product login, device ownership / enabled / configuration validation, remote shared authorization and the prohibition of rebinding.

`src/routes/ws-device-files.test.ts` uses a temporary SQLite, a loopback Rust Engine and a real WS Runtime. The SDK's `AnywhereClient.wsDevice` connects through that device's engine of origin. Ordinary device operations validate, within the owner scope, the unique usable same-address, same-product connection and the configuration's shared authorization. Session directory creation follows the connection captured by the request.

The regression covers session directory creation and retry, listing, stat, range reads, upload, move and delete. Common directory reads check the real device OS, user directory, independent data root, offline state and on-demand probing. Git queries use a temporary test repository to check the repository root, commits, branches and the number of uncommitted changes. Authorization assertions cover file-only devices, unavailable working directories, missing or ambiguous origin, cross-product, cross-user, revoked sharing and unsupported PTY.

```sh
npm --prefix backend test -- src/routes/sessions.standalone.test.ts src/routes/sessions.workspaces.test.ts src/routes/engine-session-context.test.ts
ANYWHERE_ENGINE_BIN=/absolute/path/to/matching/anywhere-engine \
  npm --prefix backend test -- src/services/engine/backend-entry.integration.test.ts src/services/engine/reverse-device-selection.integration.test.ts src/routes/ws-device-files.test.ts
```

The Rust integration fixture configures a temporary profile, an isolated home and loopback listeners for the backend process. `ANYWHERE_ENGINE_BIN` uses the absolute path of the paired Rust artifacts. The result after switching to the Rust fixture is recorded by the joint acceptance.

The frontend's `workspaceBinding.test.ts`, `workspaceBindingStore.test.ts`, `workspaceSelection.test.ts` and `fileTreeLifecycle.test.ts` are discovered automatically by the default `test`. A workspace MUST use the device and directory the engine explicitly declares; when the valid inventory is empty, a new cwd is no longer assembled with the previous device. Consistent with the existing read boundary of `projectAgent`, no workspace identity means no location declaration yet, and the authorized metadata and pending are kept; it cannot be treated as a location confirmation merely because a requestId matches. Only an explicit unknown that has an identity but lacks a usable device enters the existing arbitration: when no submission ACK matches, the user's not-yet-confirmed full selection is kept, including a hand-typed directory not yet in the inventory; when there is no pending or an ACK matches, an empty binding is applied, the current directory is cleared, and the file tree and Git MUST NOT read from a guessed device. A late result of an old directory MUST NOT restore the file tree; a file tab explicitly opened in the same session keeps its own device/path, dirty content and save location.

The regression of real pages across the home page, creation, first send, navigation / refresh and follow-up chat uses isolated API fixtures and does not connect to a real profile. `modelWorkspaceChecks`, called by `chatPermission.browser.mjs`, strictly asserts at the same time that an unknown workspace produces no file / Git requests. After setting `PLAYWRIGHT_MODULE` per the browser environment later and `CHAT_TEST_URL` for this round's independent Vite, run:

```sh
npm --prefix frontend run test:browser:standalone-workspace
```

## User message and Run Footer timestamps

Both share `clockLabel` from `view/panelViews.ts`: on the same day only hour and minute are shown, within the same month but on different days the day is added, within the same year but in different months month and day are added, and across years year, month and day are added, displayed by the local calendar and the current language. The user message time appears with the hover / focus action bar; when shown again the date comparison is updated, so no old "today" label survives across midnight. The Run Footer uses the same format and refresh timing.

The message time comes from the engine-persisted first inbox time: inbox `received_at` → `InboxItemView.receivedAt` → pending `sentAt`; after consumption `messages[].timestamp` keeps the same time. `arrival` is a sort order number and cannot be used as a time; a missing, zero or illegal time does not fall back to the browser clock or the run consumption time. When an existing historical record has no reliable time, it stays unknown.

`messageTime.test.ts` is discovered automatically by the default frontend test, covering the local calendar hierarchy, Chinese and English, illegal values and pending→history time / identity consistency; `userBubble.browser.mjs` calls `messageTimeChecks` to verify the real component's dates, hover and keyboard focus, ISO datetime and redisplay across midnight.

## Compaction request message regression

Compaction messages use explicit boolean fields. The frontend default `test` verifies identity consistency from inbox to consumed history, the placeholder when there is no postscript, and that the history body and the resend draft are kept. Targeted:

```sh
node frontend/tests/run.mjs compactionMessage.test.ts pendingUser.test.ts timelineProjection.test.ts
```

The existing `userBubble.browser.mjs` adds the unconsumed / historical compaction action row through the real renderer, the label and description on the same line, normal font size, exclusive color, label without background or border, and the ordinary body not impersonating the compaction type; it also verifies generic Markdown quotes, code samples, light and dark themes, hover and keyboard navigation. Messages with a divider and long code lines are collapsed, expanded and collapsed again in 320px and 900px conversation areas without the bubble overflowing, and after expansion long lines scroll horizontally inside the code block. Run through the existing `test:browser` entry, or execute `node frontend/tests/userBubble.browser.mjs` in the isolated Vite environment described later.

Clicking a referenced skill and the settings page share `ResourcePreviewDialog`, which directly reuses `FileBrowserPanel`/`useFileTree` internally; all skill previews are read-only. `skillReferencePreview.test.ts` covers real directory metadata, the read-only policy, opening only after successful resolution, error toast, account / engine / device / working directory switching and stale request isolation; `resourcePreviewDialog.test.ts` covers not mounting the file panel on close / loading / error and the generic initial file argument; `fileTreeLifecycle.test.ts` covers directory changes after opening, stopping polling on close and reading the latest directory on reopen. These entries are discovered automatically by the frontend default `test`; targeted: `node frontend/tests/run.mjs skillReferencePreview.test.ts resourcePreviewDialog.test.ts fileTreeLifecycle.test.ts`. The backend's `src/routes/skills.project.test.ts` verifies that candidates keep the server's real location / permission, same-name priority and scan failure.

For the reference syntax see [Input and Markdown reference syntax](../guide/input-reference-syntax.md). `editorParser.test.ts` covers round-trips of parentheses, quotes, backslashes and newlines in content, overlapping references and truncated input; `skillCandidatesDevices.browser.mjs` verifies icon alignment in the quick list, label at normal font size / without background or border, the code area keeping the literal syntax, and that composer / Markdown skill clicks and keyboard operations share the read-only resource dialog, the server's real device directory, missing-resource toast, dynamic directory refresh and stopping polling on close. `userBubble.browser.mjs` calls `popoverLifetimeChecks` to verify the release of the popover DOM and listeners after the source label is deleted, text / reference data changes, late async results and closing via scroll / resize / Escape. `sendIntent.browser.mjs` calls the `editResend` and `attachmentRoundtrip` helper checks, verifying that compaction commands and remote images / files keep their semantics and presentation across sending, re-editing and sending again, including blocking a send that would lose an image when reading the original image fails, and retrying. Attachment restoration pure logic is covered by `inlineAttachment.test.ts` and `contentAdapter.test.ts`, discovered by the default `test`.

## @ file and directory references in the composer

The new entries are collected automatically by the frontend default `test` and the backend Vitest; the metadata stub regression that does not depend on Python can be run directly:

```sh
npm --prefix backend test -- src/routes/files.search.test.ts src/services/file-search.test.ts
node frontend/tests/run.mjs fileMention.test.ts fileMentionEditor.test.ts engineDirectory.test.ts engineConnections.test.ts fileLinkRoundtrip.test.ts markdownLinks.test.ts editorParser.test.ts inlineAttachment.test.ts contentAdapter.test.ts
```

The backend covers the Route → authorized Device's explicit directory, permissions and errors, canonical aliases, POSIX/Windows/UNC, malicious directory entries, symlink / noise filtering, length diagnostics, quotas, timeouts, disconnection and late-result isolation. The before / after check of directory stat/list only detects observable changes and does not prove atomic isolation under concurrent replacement. The frontend covers trigger range, a single collapsed selection and IME/disabled, keyboard decisions, immediate reads on an empty query, debounce on a non-empty query, retry, and async isolation across account / engine / session / device / directory switching and unmount. The path regression checks the open-locating fields through shared encoding, atomic extraction, message projection and the real Markdown Parser, checking Windows marker consumption, POSIX / legacy compatibility, long labels and the href cap. `fileMention.test.ts` uses the real engine directory factory to check the isolation of loaded candidates and late success / error / finally against connection record / authentication / key version of the same ID, selection generation and directory instance changes; the selection generation projects the existing capture contract directly. `fileMentionEditor.test.ts` compiles the real editor setup, checking the range / context / writability validation before retry, restoring focus first and then entering loading, and the edit focus after the panel closes; that function-level verification does not replace real-browser keyboard and layout acceptance.

The persistent browser entry is `npm --prefix frontend run test:browser:file-mentions` (`frontend/tests/fileMentions.browser.mjs`), which keeps the matching `PLAYWRIGHT_MODULE` from above and requires an explicit `CHAT_TEST_URL`; when no matching environment exists, the entry is kept and marked as not run. An empty `@` first shows "Add → Files and folders", and the empty-query directory is read only after selection; typing `@query` directly enters file search. That entry covers Enter/Tab/click of the categories, no early file request, single-line names with the relative path in light color on the right, long-name truncation, keyboard retry after removing the close button and closing via Escape / outside click. Category state continues to be isolated by the existing session, account, connection, device and directory identity.

The generic `ChatInput` provides no top configuration bar or slot. The main conversation and side chat inputs and the subagent status bar keep only in-box controls, with no bottom performance-metric row or its placeholder. The home page renders the compact configuration bar (engine and project) separately above the card; the home edit area's minimum height is 64px. The "Cancel edit" and "Resending…" of history editing share the action row below the card; the input card has no top bar and no divider. The context ring stays inside the card. `sendIntent.browser.mjs` checks the empty state of idle/running, single line, clearing and the stability of the shell / footer upper boundary and height after sending. The send button is 28px, the stop button 24px, and the stop button leaves 2px on each side to keep the same layout footprint. `composerPlacementChecks`, called by `userBubble.browser.mjs`, checks the input card boundary and the absence of a bottom metric placeholder at DPR 1 / 2, and the home configuration row layout. `sendIntent.browser.mjs` (through `editResend`) checks that the actual history-edit cancel and resend notices are below the card; `sideChat.browser.mjs` checks the actual main / side input positions, side-chat edit actions and side-chat geometry.

Real browser acceptance uses this round's independent Vite, isolated API fixtures and the real `ChatEditor`: it mounts with an empty home directory, a project directory and an existing session directory respectively; it checks replacing only the query, single undo, up / Enter / Tab / Esc / Shift+Enter, composition input, outside click, retry, late responses and context switching, and additionally checks the original slash, paste and drag paths. On narrow screens and in light and dark themes it should check that the panel does not overflow, up / down positioning and scrolling the highlight into the viewport. This is runtime acceptance and is not replaced by pure functions passing. When the local machine lacks a matching browser or the official Python runtime, the environment gap MUST be reported explicitly; do not start a real product profile, and do not install or borrow an undeclared environment.

## HTTPS input and echo for the interactive terminal

`terminals.https.integration.test.ts` connects the product terminal API to a real Rust Device's PTY through a loopback TLS proxy. The proxy adds a 50 ms delay to every device request and records connection establishment, opening the terminal, establishing the output stream when idle, and the time to actual echo of 20 consecutive inputs. Assertions are based on requests, handshake and byte counts. p50 and p95 are performance observations only. After warm-up each batch of input sends one request, and output goes over an independent SSE connection. Ordinary requests to the same certificate and address reuse the connection. The case also covers rejecting old terminal input after the running instance is replaced.

```sh
ANYWHERE_DEVICE_BIN=/absolute/path/to/matching/anywhere-device \
  npm --prefix backend test -- src/routes/terminals.https.integration.test.ts src/routes/terminals.stream.test.ts src/services/device-runtime-client.test.ts
```

`terminalChannel.test.ts` covers sending the first key immediately, merging backlog in order, splitting pasted batches, and pausing input after an error with explicit recovery. The official browser entry `npm --prefix frontend run test:browser:terminal` uses an independent Vite and the real xterm to verify the sending of text, Enter and Ctrl+C. `npm --prefix desktop run test:terminal-surface` verifies the Electron terminal surface together with input, resizing and lifecycle.

## Background process log regression

`terminalChannel.test.ts` and `processOutputView.test.ts` are discovered automatically by the default frontend `test`; targeted:

```sh
node frontend/tests/run.mjs terminalChannel.test.ts processOutputView.test.ts
```

The former verifies the real log channel's absolute UTF-8 byte cursor, gaps that include empty bodies, error details, pause / resume of the ordinary stream and the boundary of the file-snapshot observation; the latter compiles and mounts the real `ProcessOutputView.vue`, replacing only xterm's DOM boundary, and verifies the gap hint, raw error details, the explicit "Re-read from the start" clearing the terminal and the old cursor together, ordinary-stream retry keeping content, and late-event isolation after switching identity. It needs no Playwright and builds no shared SDK.

The backend's existing `sessions.processes.identity.test.ts` and `sessions.scanroot.test.ts` add the Route → request context → SDK regression of full log-field pass-through and the observation lifecycle. Run the backend tests serially after the shared SDK is stable:

```sh
npm --prefix backend test -- src/routes/sessions.processes.identity.test.ts src/routes/sessions.scanroot.test.ts
```

## Session observation protocol regression

The main chat, side chat and subagent details all read the timeline first screen, then subscribe to SSE by the observation cursor of the selected agent. After a network interruption the SDK resumes from the last acknowledged cursor. When a history change triggers `reset`, the SDK releases the old connection and re-reads the first screen. The engine re-checks authorization during the connection and sends `closed/access_revoked` on revocation. The product shows a revocation notice and waits for manual recovery.

`streamProtocol.test.ts` verifies that the same subscription spans multiple credential cycles, resuming by cursor after a network interruption, interruption on 401/403 error bodies, and revocation and storage error notices. The case checks the product's resubscription behavior with synthetic responses. JWT issuance and engine revocation are still verified by backend and engine special tests. `timelineReadPath.test.ts` and `timelineSession.test.ts` verify session and agent identity, first-screen replacement, concurrent isolation of paging and Run details, detail version and read position. `skeletonTimelineSource.test.ts` verifies from the render source that the same agent opens only one subscription, reads Run details on demand, and removes the old view after recovery.

The withdrawal receipt decides whether to restore the draft; the unread state comes from the event stream. `inboxWithdrawal.browser.mjs` verifies that both successful and failed withdrawals keep the original connection, that a duplicate submission is forbidden when the receipt arrives first, and that the original connection continues to push unread-message removal, pending-configuration rollback and subsequent messages. When a network interruption occurs between the receipt and the push, the SDK resumes from the acknowledged cursor and completes the unread state and configuration. `withdrawalRecovery.browser.mjs` verifies that when the push arrives before the receipt, the already captured body and attachment can still be restored as an independent draft.

After the shared SDK is built by the engine and verified, run in order; the protocol state change does not require Playwright:

```sh
npm --prefix backend test -- src/services/engine/stream-proxy.test.ts src/services/engine/stream-proxy.sdk.test.ts src/routes/sessions.stream.test.ts src/routes/engine-session-context.test.ts src/routes/sessions.scanroot.test.ts
node frontend/tests/run.mjs streamProtocol.test.ts timelineReadPath.test.ts timelineSession.test.ts timelineSseReplay.test.ts inboxResync.test.ts sessionMetadata.test.ts skeletonTimelineSource.test.ts
```

## Directory selection interaction regression

`projectDialog.test.ts` is discovered by the default frontend entry; it compiles the real project edit component and covers name input in the compact directory list and the single-layer thin focus border, the change-directory icon and set-as-primary star on hover / keyboard focus, and the per-row device name with real status and the delete cross. A project with a configured directory always marks a unique primary directory, and only with several directories can it be changed. Editing an existing project allows deleting the last directory and saving an empty list; creation still requires at least one directory. Clicking set-as-primary only changes the star; at save the primary directory is written as the first item of the workspace's `sort_order`. A directory name without an alias is initialized with the actual basename. The save orchestration checks reconciliation after partial success and a lost receipt, cleanup of added records after removal / path change, keeping the draft on failure, and account / dialog / unmount generation isolation. `homeProjectMemory.test.ts`, `deviceWorkspaceBar.test.ts` and `sessionArchiveActions.test.ts` cover home-page project selection and when the primary directory is applied after saving. The actual name input focus, set-as-primary, path change and reopen are verified by `workspaceSelection.browser.mjs`.

`filePicker.test.ts` covers the real picker's click to enter, empty-directory confirmation, draft and failure protection, right-click target isolation, old requests and device switching, and that double-clicking a directory does not mistakenly confirm a newly appeared directory. `deviceWorkspaceBar.test.ts` verifies the real home-page project entry, device type icons and status Tags, and the selection of independent devices. `workspaceGit.test.ts` covers background refresh keeping the confirmed branch, pause / resume, account / connection / device / path fences, unavailable and valid non-repository results, concurrent deduplication and unmount cleanup. Targeted: `node frontend/tests/run.mjs filePicker.test.ts`.

Project editing expresses the unique primary directory by the first item of the persisted directory order. Starting a conversation on the home page selects only the project; an existing project session also reads the latest project directory before sending. The next new message uses the primary directory as the active workspace and the starting point of project-level resource scanning, submitting the directory list compatible with the current connection. When the primary directory is unavailable or the project has no directory, the draft is kept and a notice is shown; a secondary directory does not substitute for the primary. Saving a project only updates the project configuration; the running workspace continues to be managed by the engine. `workspaceBinding.test.ts`, `workspaceBindingStore.test.ts` and `deviceWorkspaceBar.test.ts` cover binding, device compatibility, missing directory and confirmation signals.

The input areas of the main conversation, subagents and side chat provide no working directory switch and no Git badge. The main conversation page header and the sidebar project name support hover and keyboard focus and share the project detail popover. The popover shows per directory the device status, primary-directory icon, Git branch and count, and distinguishes non-repository and unavailable status. The popover of the sidebar entry has a single-line title, the project name on the left and the session count on the right. `workspaceSelection.browser.mjs` checks selecting only the project on the home page, the header project directory and Git, the next send of an old session after project editing changes the primary directory, and the notice when the directory is unavailable; project editing still covers keyboard, split panes, directory selection and Chinese and English copy. `deviceDirectories.browser.mjs` verifies directory selection and the device authorization boundary, and `sendIntent.browser.mjs` calls `editResend.browser.mjs` to verify attachment file selection and late-receipt isolation. Run using the isolated browser environment below.

## Browser environment and services

Browser tests explicitly select the matching package and cache through `PLAYWRIGHT_MODULE` and `PLAYWRIGHT_BROWSERS_PATH`. The complete Anywhere engine tree declares Playwright 1.56.1 and uses Chromium 1194 from the private cache. When the isolated copy has only frozen inputs, explicitly point at the matching environment prepared for that round. First verify that the default Chromium can start. When 1194 is missing locally, use the pinned fallback combination in the repository (`browser-env/`, playwright 1.61.0 + machine-cache Chromium 1228):

```sh
export PLAYWRIGHT_MODULE="${PLAYWRIGHT_MODULE:-$(node "$PWD/browser-env/resolve-browser-env.mjs" 2>/dev/null || echo "$PWD/../anywhere-harness/node_modules/playwright")}"
node -e 'const {chromium}=require(process.env.PLAYWRIGHT_MODULE); (async()=>{const b=await chromium.launch({headless:true}); console.log(b.version()); await b.close()})().catch(e=>{console.error(e);process.exitCode=1})'
```

The resolver script automatically picks and prints the path in the order "declared combination first, in-repository shim second"; for how to set it up and the selection order see `browser-env/README.md`.

The official `browser:prepare` and `browser:check` are provided by the complete engine tree. When the cache lacks the corresponding headless shell, record the environment blocker and keep the existing launch arguments.

The source browser regression uses the official isolated test service, not the product development backend. The example port is 19002; if it is occupied choose another idle port and do not stop the occupant; the service is always strictPort and never silently changes ports:

```sh
CHAT_TEST_URL=http://127.0.0.1:19002 npm --prefix frontend run test:browser:serve -- --port 19002
```

The service loads the Vite configuration once, uses a private temporary optimize cache, explicitly pre-bundles the Vue, Pinia and Element Plus default plugins the tests need, and stays compatible with the dependency URLs of the existing fixtures. The application source still uses the official on-demand component entry and does not pull in the full UI installer for the tests. The business API/SSE MUST be intercepted by page fixtures; a missed request is explicitly rejected and counted, and it neither proxies to the real backend nor fakes success. On shutdown the service checks unhandled requests, releases the port and reclaims its own cache. The default `frontend test` includes the real startup, rejection, port-occupation and exit-cleanup regressions of `browserSourceServer.test.mjs`.

Set the two Playwright variables above in the shell that runs the tests. Entries that use the source Vite additionally set the same loopback address.

### Real Rust background process settlement to the browser

On macOS, run the independent case with the same-round `ANYWHERE_ENGINE_BIN`, `ANYWHERE_DEVICE_BIN`, the built `frontend/dist` and the Playwright pre-checked above. It starts the real product backend and the embedded Rust Engine in a temporary profile and serves the product pages and API through loopback ports. Two independent sessions prepare 136 and 1136 cold history items respectively. A fixed model fixture calls the Rust Device to start Bash in the product workspace. The browser checks the same two pages of history, 64 per page, and issues a directory subscription from the first-screen cursor. The test passes the device through the product file interface and waits separately for the product SSE and the UI to show the settlement from the same startup. The log records the actual response bytes and observation time, and the test checks that both tiers are consistent in history content, next-page bytes and the single-item increment bytes compared by fixed identity and time values.

```sh
(
  cd backend || exit 1
  ANYWHERE_SMOKE_PROCESS_BROWSER=1 node --import tsx --test \
    --test-name-pattern 'real Rust Device settlement reaches the product process panel' \
    scripts/rust-engine-smoke.mjs
)
```

### Source browser test address

```sh
export CHAT_TEST_URL=http://127.0.0.1:19002
```

`workspaceDirectoryLinks` and `aiApproval` each start an isolated Vite. `engineConnections` builds its own fixture server on the idle address given by `CHAT_TEST_URL`. `firstScreenLoading` builds its own fixture server that reads the build output and reads component modules from the independent source Vite corresponding to `CHAT_TEST_URL`. The first two kinds of independent services use their own idle ports. Entries that read `frontend/dist` need this round's build. Desktop Chromium / Electron build local fixtures themselves. `closeFixturePage` of `fixtures/browserPage.mjs` is called by the main entry; it leaves the business document while the fixture routes are still valid, then closes the page.

## On-demand loading regression for charts and the editor

Ordinary Markdown does not wait for the chart libraries; the corresponding module is loaded only when a complete Mermaid/ECharts fence enters preview. ECharts installs the full capability through the official core, chart, component, feature and renderer entries, without pruning by chart type or an option whitelist. CodeMirror keeps the original language aliases; the editor applies late language extensions through compartments without rebuilding the document, undo history or selection. The Web language is still a synchronous dependency needed by the composer itself; the other languages load on demand.

A failed module download and a business rendering error are handled separately. The former keeps the original fence or the editable plain text and clearly shows that the application needs to be reloaded; it reloads only after the user actively clicks and confirms the risk of unsaved content. Cancel, close, component invalidation or account switching MUST NOT refresh the page. Clearing the Promise cache cannot be mistaken for clearing the browser's failed ESM URL cache, and one cannot auto-refresh and lose the user's edits. Business rendering errors still keep the independent source fallback and retry path.

`lazyRendering.browser.mjs` uses the real Markdown, Mermaid, ECharts, CodeEditor and the production UI registration entry, covering many chart types, SVG/Canvas, dataset/transform, delayed languages and edit-state retention, confirm / cancel / reload after module failure, and the actual popover zIndex. The entry is already registered separately and is not faked by a helper file that only exports functions:

```sh
npm --prefix frontend run test:browser:lazy-rendering
```

UI components use the official public entry without the full installer; template components are registered explicitly by name, and the programmatic message, confirm-box and loading services still install the official plugin and keep the app context. The external consumption contract of the default Element Plus plugin stays unchanged. `elementPlusRegistration.test.ts` verifies components, directives, services, zIndex and locale with a real Vue app, and does not replace registration with a source-string check.

The build does not suppress Rollup warnings or raise chunk thresholds. VueUse's targeted override uses a compatible version that fixes an invalid PURE comment. Mermaid's native async chart-type boundary is kept; its upstream pre-bundled common parser is a single module of about 691KB and still loads on demand. This confirmed vendor size hint MUST be distinguished from application errors and recorded truthfully; one MUST NOT prune chart types, disguise the single module as a small asset, or add a compression dependency with no benefit to manufacture zero hints.

## Appearance default preference regression

An unsaved or unrecognized theme or language preference is treated as "Follow system", and no preference is written at startup. The theme follows the system light / dark and updates in real time; the language matches Simplified Chinese (`zh` and regional variants) or English (`en` and regional variants) in the system's preferred order, and falls back to English when neither matches. A saved explicit theme and language take precedence. The desktop splash page uses the same priority.

`appearancePreferences.browser.mjs` uses the isolated environment above to verify first launch on web and mock desktop storage, corrupt preferences, the language matching order and English fallback, system changes, explicit selection and refresh recovery; `branding.test.ts` in the default desktop tests verifies the theme and language resolution of the actual splash page HTML.

## Top title bar geometry regression for sessions

`chatStatusbarLayoutChecks.browser.mjs` is a helper actually called by the existing `appearancePreferences.browser.mjs`, and also runs with `frontend test:browser`; no independent script is added. With the matching Playwright environment above and this round's independent source Vite, it can be run on its own after explicitly setting `CHAT_TEST_URL`:

```sh
node frontend/tests/appearancePreferences.browser.mjs
```

The helper directly mounts the real `ChatStatusbar.vue`, the product theme / common styles, i18n and the drag directive, without overriding the component layout or accessing the business API. It covers Chinese and English, light and dark themes, expanded / collapsed control areas, 200/260/320/420/680/1280px containers, short text, long sessions, very long projects, both long, no project and unnamed sessions. It additionally covers the macOS `data-window-env="darwin"` collapsed control area in a 320px container (190px reserved area on the left in the real common styles), and the Windows 320px container with the `--tb-right:140px` window-button reserved area.

The assertions rest on the browser's `getBoundingClientRect()`, text Ranges and `scrollWidth/clientWidth`: with enough space the short text is complete; with limited space the session width is consumed first while the project keeps the natural width measured on wide screens; after the project exhausts its own space clipping is allowed, but the session track should be exhausted first; the edit button size, hit, mouse / Enter rename are unaffected; the parts do not overlap and do not cross the content edge, and the container / title group / page has no horizontal overflow. The full-title tooltip is kept; with no project no divider or project placeholder remains. Only the real DOM is measured; the CSS source and the grid/flex approach are not locked.

The scope does not include the physically infeasible case where the icon, spacing, divider and edit button of the net width cannot all fit: 200px with the collapsed control area covers only no-project, and with a project collapsing starts at 260px; 200px with a project still covers the expanded control-area layout. Test expectations and real run results MUST be recorded separately; when the browser has not been run, one cannot claim the geometry verification passed.

## Tool title regression

Tool cards and "Work process" uniformly use the display title carried with each call, translated at projection time into the current language. File-editing calls (`apply_patch`, `Write`, `Edit`) are grouped in "Work process" into the single category "File edit", without further splitting by create, modify, delete, move or whether arguments are complete; each file changed by one patch is one tool entry on the timeline, no different from multiple calls: so when a round has only one patch and it changed two or more files, that round likewise folds into "Work process" after it ends, and the count is the number of files; a single file's position in the patch is its identity, and when streaming, later files appearing do not rebuild the rows already shown. Each entry carries its own outcome; files that failed or were skipped in a batch patch each show failed or skipped. Each row after expansion still states the concrete action and file name. `toolDisplayName.test.ts` and `workSummaryToolLabel.test.ts` are discovered by the default frontend tests, covering streaming arguments, history cards, Chinese / English switching, approval intent, the raw text of external tools, and the category and count when a patch mixes several operations or arguments are incomplete. Run the existing `currentToolCards.browser.mjs` in the isolated browser environment declared on this page to verify the titles of the real tool component from streaming to each ending stage, including that when `Write` overwrites a file the card row still shows the engine-declared tool name; `markdownWorkspaceChecks` in `fileTabsSave.browser.mjs` checks the category and row count of "Work process" in the real conversation view.

`skeletonMerge.test.ts`, `skeletonFlatModel.test.ts` and `currentToolProjection.test.ts` cover folding consecutive subagent interactions by type, grouping thinking with adjacent types, keeping in-progress entries single-line and preserving the original card content. Targeted: `node frontend/tests/run.mjs skeletonMerge.test.ts skeletonFlatModel.test.ts currentToolProjection.test.ts`.

A collapsed subagent group summarizes participants by defined name, for example "Collaboration process · 6 interactions with 2 [avatar] executors and [avatar] investigator". Each type keeps one avatar, and the count is shown before the avatar only when that type has several participants. Participants are deduplicated by number; interaction counts are tallied by interaction entry. `workSummaryToolLabel.test.ts` checks the identity merge of receipts, follow-up targets and the reporting sender, and `inlineSubagentAvatar.test.ts` renders the real group header and checks Chinese and English, avatar order and the sender translation on result cards. The historical-subagent case of `forkChat.browser.mjs` checks the collapsed group header and the expanded original cards.

Both the follow-up message card and the create-agent card open the subagent details through a whole-row click. In forked history the follow-up card uses the atomic agent entry of the source session. `inlineSubagentAvatar.test.ts` covers the availability condition of the details entry, and `currentToolCards.browser.mjs` and `forkChat.browser.mjs` cover the click and the target identity.

### Icon, color and copy of the create-agent row

The "Create agent" row (DispatchSubagent) previously shared the same bubble and the same brand gold as "Send message" and "Report up", so that in a column of cards one could not tell which one was dispatching work. That row now uses the magic wand `dispatch-subagent` (`assets/icons/ui/product-dispatch.svg`) and the subagent purple (theme variable `--color-subagent`), with the copy "创建代理" / `Create agent`; the two message rows keep the bubble and brand gold unchanged. The subagent purple shares its source and color with the subagent icon of the inbox's "interim report / final answer"; dispatch and result return are the two ends of the same lifecycle.

The wand's visual size is normalized to the optical weight of the 14px icon slot in the same row: the source artwork's ink occupies only 80%×77% of the canvas with its center sunk to the left, so placing it directly would make it a size smaller than the terminal / folder / skill; therefore only the viewBox is tightened to `12 33 976 976`, the original path is untouched, and there is no outer CSS stretching. After normalization the ink is 11.78×11.35px, falling within the 11.4–12.2px range of the same row and centered.

`dispatchRowIdentity.test.ts` is discovered automatically by the default frontend `test`; targeted:

```sh
node frontend/tests/run.mjs dispatchRowIdentity.test.ts toolCallView.test.ts
```

It renders the real `DispatchSummaryRow.vue` and the real icon module through SSR, covering: the asset path fingerprint and viewBox, the normalized ink dimensions and margins on all four sides, the registry mapping (dispatch → wand, the two message rows → bubble, the `agent` of the identity entry unaffected), the inline wand and the `is-dispatch-identity` class, the shared row style taking `--color-subagent` for the identity class while the message rows stay `#f4b63f`, the `sweeping` pass-through of the preparing sweep (the sweep runs on the action word while preparing, not by default and not after settling, and the whole row has only the action word as a sweep element), the sweep animation stopping under reduced motion and the static band not pressing on the text, and the Chinese and English copy. The color relationship under real layout and light and dark themes is verified by the existing `cardColourHierarchy.browser.mjs` (the dispatch row and the receive row the same color, the message rows keeping gold, the `dispatch-subagent` class present and the bubble absent) and `currentToolCards.browser.mjs` (the wand collinear with the action word, avatar, name and task, with the row copy "创建代理"), using the matching browser environment declared below; when the environment is missing it MUST be listed separately as not executed.

The "Create agent" row sweeps the action word while the model streams tool arguments (`preparing`) and stops once the tool is issued, using the same `v-scan` rule as the other tool rows and the "Send message" row; the sweep is a pure text overlay and does not change the row height. `assertQuiet` of `dispatchStreamingChecks.browser.mjs` asserts by stage: the streaming stage has exactly 1 sweep element and 1 running animation (and only on the action word), while the other stages stay at 0; the existing guarantees of no status badge, no duration and no active row are unchanged. Under reduced motion (`prefers-reduced-motion: reduce`) all sweeps (both the single-segment and the whole-row modes) stop animating.

## Thinking body expansion regression

The `frontend`'s `test:browser` already includes `thinkingExpansion.browser.mjs`. It can also be run on its own in the isolated Vite and browser environment above:

```sh
node frontend/tests/thinkingExpansion.browser.mjs
```

That entry renders an off-screen host through the real `renderContentItem` first and then inserts it into the page, verifying that after 160 streaming thinking segments are expanded the tail text is visible, that re-expanding after appending during collapse works, that reopening after streaming ends works, and that unmounting during the async loading of rich-text dependencies MUST NOT restore rendering. It covers the component lifecycle of the Markdown wrapper layer and cannot be replaced by an example mounted directly on an already connected node.

## All browser and Electron regressions

Run in a shell where the variables above are set. The self-started service for directory locating and the engine special test each use an idle loopback port.

```sh
npm --prefix frontend run test:browser
npm --prefix frontend run test:browser:file-read-errors
CHAT_TEST_URL=http://127.0.0.1:19192 npm --prefix frontend run test:browser:workspace-directory-links
npm --prefix frontend run test:browser:system-resources
npm --prefix frontend run test:browser:run-file-changes
CHAT_TEST_URL=http://127.0.0.1:19193 npm --prefix frontend run test:browser:patch-fold
npm --prefix frontend run test:browser:ai-approval
npm --prefix frontend run test:browser:pending-requests
npm --prefix frontend run test:browser:processes
npm --prefix frontend run test:browser:terminal
npm --prefix frontend run test:browser:device-env
CHAT_TEST_URL=http://127.0.0.1:19193 npm --prefix frontend run test:browser:engines
npm --prefix frontend run test:browser:standalone-workspace
npm --prefix frontend run test:browser:lazy-rendering
npm --prefix frontend run test:browser:file-mentions
npm --prefix desktop run test:browser
npm --prefix desktop run test:app
```

`npm --prefix ../anywhere run test:admin-browser` of the old engine admin console belongs to a reference-tree entry.

`test:browser:file-read-errors` uses an isolated file API and the real file panel, covering the Chinese and English messages for deleted files, deletion during reading, no permission and type errors, the failure placeholder and retry when restoring a tab, not faking a successful load for images / binaries, and files outside the workspace opening normally. The messages rest only on production error codes and do not guess the cause from English error text.

`desktop test:app` already includes the titlebar and the necessary frontend build; do not run the same entry again. It uses a temporary profile and a mock keychain and covers real Electron isolation; it cannot replace real deployment, real login or DMG packaging acceptance.

There are currently also independent frontend browser entries not registered separately in the package scripts. When complete browser acceptance is needed, run additionally:

```sh
for name in browserMcpSessionLink browserPanelLayout browserSessionLifetime markdownTables sessionDeviceEnv skillCandidatesDevices; do
  node "frontend/tests/$name.browser.mjs" || exit "$?"
done
```

`browserMcpSessionLink` verifies that a passive guest intent / state does not expand the sidebar, and that an explicit `tab-focus` request expands and locates the real tab only while the owning product session is in the foreground; background, disabled and expired requests MUST NOT replay after switching sessions. The test continues to check product session isolation, guest reuse and the absence of the old generic "auto-focus" preference on the settings page. `browserSessionLifetime` verifies the guest lifecycle, viewport and lease under the new tiled tabs; conversation thumbnails and automatic preview frame sampling after ready are retired, while the explicit screenshot and lease contracts remain.

The Chromium `webview` of the two renderer fixtures is an inert element and emits no Electron native notification by itself. After the main process pushes intent / state, `did-navigate` and `page-title-updated` MUST also be provided for the real Surface so that its local URL / title observation matches the fixture snapshot; otherwise the Surface publishes an empty title on initialization, hiding or stability reporting, the real tab falls back to the URL, and waiting for the `Fixture …` / `Lifetime …` titles then times out. Such failures should be fixed by completing the fixture's native notifications, keeping the exact title and lifecycle assertions. The check that switching back to a session does not replay a background focus MUST also save a target session's collapsed preference explicitly before leaving it; the collapsed state of the current session cannot override the expanded state another session has saved.

`markdownTables` also covers the real wrapping layout of the table toolbar and file links: with tables / ordinary body text at 90–480px, light and dark themes and 13/18px font sizes, the icon and the first-line file name always stay on the same line, short file names stay complete, long paths and file names without separators can wrap inside the text, and nothing overflows the container; interactive, plain static and device-unknown links use the same typesetting rule.

The following helper files only export functions; running them alone with `node` does not count as coverage; they are actually called by the main suites listed:

| Helper check | Actual entry |
|---|---|
| `dispatchStreamingChecks` | `currentToolCards.browser.mjs` (arguments streaming in segment by segment, staying single-line with stable height at each stage, no status or duration at the row end, static inline avatar, real subagent identity and detail restoration) |
| `avatarIsolationChecks` | `currentToolCards.browser.mjs` (unique SVG references under an independently mounted root, running-avatar animation, still send / receive avatars, and one agent completing not affecting other avatars) |
| `sidebarSessionActionsChecks` | `sessionStatus.browser.mjs` (session-row hover / Tab operations, light / dark and narrow-sidebar geometry, real pin / rename / archive API, leaving the current session after a successful archive and failure recovery) |
| `resourceDiscoveryLayoutChecks` | `systemResourceI18n.browser.mjs` (grouping of the four resource sources and light / dark / small-screen geometry) |
| `subagentStatusbarLayoutChecks` | `cardColourHierarchy.browser.mjs` (same-width comparison of the real ChatInput and the sub-status bar, 200–760px, light and dark themes and font sizes, in-box controls, no out-of-box metric placeholder, bottom padding and the return-to-bottom and stop events) |
| `chatStatusbarLayoutChecks` | `appearancePreferences.browser.mjs` (project / session title priority of the real ChatStatusbar, Chinese and English × light and dark × expanded / collapsed control area, 200–1280px containers, macOS left offset and Windows right-button reserved area, real clipping / no overflow / edit-button hit and keyboard events) |
| `editResend`, `attachmentRoundtrip` | `sendIntent.browser.mjs` |
| `popoverLifetimeChecks`, `composerEntryAlignmentChecks`, `composerPlacementChecks`, `messageTimeChecks` | `userBubble.browser.mjs` (popover lifecycle, entry icon / digit alignment, no bottom metric placeholder for the input card at DPR 1/2, light and dark themes and different font sizes, directory text aligned with the icon, and the Chinese / English date hierarchy, hover / focus display and cross-midnight update of user messages and the Run Footer) |
| `historyReadRecovery`, `inheritedSubagents` | `forkChat.browser.mjs` (real A→B→C forking, static inheritance cards / grouping, click resolving the source, source child focus / refresh, keeping drafts on failure and owner guard) |
| `fileResourceChecks`, `markdownWorkspaceChecks` | `fileTabsSave.browser.mjs` |
| `historyCoverageChecks` | `chatAssembly.browser.mjs` |
| `modelWorkspaceChecks`, `permissionSourceChecks`, `modelPickerViewportChecks` | `chatPermission.browser.mjs` |
| `privateDraftBoundary` | `userBoundary.browser.mjs` |
| `sshDeviceSettingsChecks` | `deviceDirectories.browser.mjs` (old SSH records deletable only; the ordinary SSH installation entry still available) |

When adding tests, maintain the entry and this list together; the file count of one round cannot be written as a completion standard valid forever. Browser requests MUST use the current connection DTO, product identity and bound session fixtures; the shared directory DTO is constructed from `frontend/tests/fixtures/engineContext.mjs` and does not keep an outdated protocol in duplicate.

## Fixed-source model catalog

The catalog is limited to ten provider groups: OpenAI, Anthropic, DeepSeek, Moonshot AI, Zhipu, Z.AI, Alibaba International, Alibaba China, MiniMax International and China. `backend/src/data/model-catalog.json` is distributed with the build; online, only missing fields of the same group and new models are supplemented from OpenCode's `api.json`. The official domain prefers the whole same-model configuration of the corresponding group; a third-party candidate auto-matches only when the complete configuration is identical, and when there are differences the complete candidates are returned for explicit selection, without splicing thinking tiers from different sources. The built-in catalog and the success cache guarantee offline availability.

`model-catalog.test.ts` covers the fixed scope, built-in priority with missing-field supplementation, network / cache / redirect exceptions, explicit false declarations, official priority, candidate consistency or conflict, and keeping a whole explicit source. The service tests and `sessions.model.test.ts` keep the full argument verification of the real discovery → selecting a candidate → import/list → SDK. Targeted:

```sh
npm --prefix backend test -- src/services/model-catalog.test.ts src/services/provider-models.test.ts src/routes/providers.test.ts src/routes/sessions.model.test.ts
```

`providerModels.browser.mjs` covers conflict-source selection on both entries, no submission when no source is selected, no default configuration option in the dropdown, unmatched items and rule-fetch-failure items not being batch-selectable, manual configuration and the zero-model entry, cleaning stale sources on protocol switch / refresh, and the single-source window and saving the complete definition; `modelEditor.browser.mjs` covers re-applying a single provider configuration and not overwriting the draft when there is no unique recommendation. The old canonical registry auto-merge and the OpenCode provider cross-source thinking backfill are retired; the original propagation assertions are replaced by the complete single-source and explicit conflict-selection scenarios.

## Provider creation wizard

The pure validation, bilingual copy and controlled component interaction of `ProviderCreateWizard` are already discovered automatically by the frontend default `test`; targeted:

```sh
node frontend/tests/run.mjs providerCreateWizard.test.ts
```

It covers name and existing protocol selection, optional address and key, local HTTP address, keeping a draft with an invalid address, key redaction on the confirmation page, still hidden by default after explicitly showing the key and returning back, duplicate-submit protection, continuing to edit after a save failure, unsaved-close confirmation and Chinese / English switching; it also covers the four Element Plus steps "Select API → Fill in connection → Select model → Confirm add", no submission before confirmation, keeping the model draft on return, the active model slot, interception of invalid selections, and after saving the confirmation the fixed confirmation page only retrying the refresh. This test establishes no real provider connection. The wizard creates no request channel; the network save and cache refresh are orchestrated by `ModelsSettings`.

`providerModels.browser.mjs` verifies that preview and cancel before confirmation do not write to the database, that the provider and model are created exactly once at the end, that "Fetch models" for an existing provider uses an independent dialog, that the underlying page is kept, manual selection in the same dialog after a discovery failure, that a refresh retry after save and import confirmation does not write twice, and closing and route protection during saving, late-response isolation, narrow screens, light and dark theme geometry and the thin focus border of text input. It also uses three different complete model definitions to verify the window, images, request and thinking configuration of preview → multi-select → protocol switch → confirm → save → individual edit echo; both entries check that models cannot be selected by empty rule when the catalog is unavailable, the refetch action in the real failure state, and explicit guidance to manual configuration when nothing matches. The backend's `src/services/provider-models.test.ts` compares, for `chat` / `responses` on the same endpoint and catalog snapshot, the persisted definitions and actual running configuration of the two paths, and covers unavailable → recovery and repeated import not overwriting an existing configuration. `modelEditor.browser.mjs` verifies the independent model edit dialog, saving the complete definition and the bottom buttons on narrow screens. Use the isolated Vite and browser environment above; targeted:

```sh
node frontend/tests/providerModels.browser.mjs
node frontend/tests/modelEditor.browser.mjs
```

## Business icon assets

The only source root of business icons is `frontend/src/assets/icons/`; UI assets are under `ui/`, and the self-maintained file-type SVGs and mapping are under `file-types/`; the web Logo, favicon and desktop splash page use the 256×256 `frontend/public/branding/logo_dark.png`. The desktop native icon comes from the 512×512 `frontend/public/branding/app-icon.png`. The brand component is `AnywhereLogo`, and the desktop `appBundleId` is `com.anywhere.code`. For the migration and new-addition conventions see the [icon entry](../frontend/src/icons/README.md).

The existing default frontend `test` includes the pure tests for file-type matching and Markdown links, and `materialIconsAssets.test.mjs`: it checks that the mapping targets are complete, the self-maintained red YAML icon, and that the Vite development URL returns the original SVG; it additionally builds the actual `fileIcon.ts` in memory and checks the independent SVG artifact SHA-256 file by file, rejecting SVG bodies or data URIs entering JavaScript, without writing the shared `dist`. Targeted:

```sh
node frontend/tests/run.mjs fileIcon.test.ts markdownLinks.test.ts
node frontend/tests/materialIconsAssets.test.mjs
```

`fileIcon.ts` keeps the pure function with the fixed URL `/assets/icons/file-types/<icon name>.svg`, complying with the existing harness constraint on the product module resource base URL. The single-purpose plugin in the existing `vite.config.ts` serves development SVGs from a whitelist of the only source directory, rejecting directory traversal, non-SVG and nonexistent files; the production build outputs independent SVGs at the same path, keeps no copy under public and inlines no SVG body. After the full frontend build, also check that the final `dist/assets/icons/file-types` keeps all file-type SVGs and that the production JavaScript has no data URI or retired public-directory URL of a file-type SVG. The existing `test:browser:run-file-changes` compares image URLs through the real resolver and calls `decode()`, verifying that the actual file icons are loadable; the related UI mask, device icons and login icons follow their owning browser regressions.

## Mirror dependency regression for desktop packaging

The desktop main process and the backend on macOS and Windows each run `npm ci` with their own lock file, verifying the version, integrity and actual dependency resolution path of the `@anywhere-x` packages. Only the product's own `@anywhere-code/local-engine-identity` is packed locally. macOS freezes the product input and the engine protocol directory and builds no local SDK. The Rust build reuses the dedicated Cargo compile cache. Each packaging round stages executables from its own temporary output directory, so that another build overwriting the old output in the shared directory does not affect this round's staging. Engine, Device, Linux Runtime and the in-package SDK MUST still pass the pairing check.

The source snapshot takes files by the directories the build needs. When Git metadata is present, untracked files are selected by the working tree's ignore rules and the bytes of the current working tree are read, so legitimate uncommitted changes also take part in packaging. The snapshot excludes local dotenv, npm configuration, signing credentials, runtime data and existing build artifacts. When private npm registry authentication is needed, use `NPM_CONFIG_USERCONFIG` to name a configuration file outside the snapshot. The source snapshot accepts only ordinary files and directories and errors on a symbolic link.

The App self-check runs the scripts in the frozen source. The official packaging stages the verified Rust Linux Device archive and checks the archive digest, binary digest and protocol again in the final App. `--check-rust-device-runtime` can run the archive pre-check alone before compiling the product.

The macOS `test:package` uses an offline mirror fixture, verifying that even when a stale SDK exists in the sibling repository the three consumers use only the locked package. The installation acceptance checks the package digest, JavaScript, type declarations and nested dependencies of the App root and the backend. The regression also covers sensitive-file exclusion, rejection of symbolic links inside and outside the root, and temporary directory reclamation. The targeted command follows.

```sh
node --test --test-name-pattern 'macOS packaging' desktop/test/remote-device-runtime.test.mjs
```

## macOS in-bundle database upgrade regression

Use `./package-mac.sh --check-app` to check the in-bundle program startup in an isolated directory. Verify that a brand-new profile uses the current product and engine baseline; an existing database opened repeatedly is not upgraded again. With an unknown version, or when the engine deployment lock is occupied, it MUST NOT continue to start or rebuild the database.

## Windows x64 installer acceptance

Windows source acceptance first runs `node shared/local-engine-identity/build-windows-private.mjs`. It uses the same local compiler and permission helper as the installer. The artifacts are for the current working tree and are not committed to Git. The default compiler is MSVC; an installed C compiler can also be named through `CC`.

The user has confirmed the Windows acceptance of product `eea04eee` → engine `47540a41`. That conclusion corresponds to this set of commits only, and does not mean the current working tree has been rerun or that the official release gate is satisfied.

Windows packaging is implemented by `desktop/scripts/package-windows.mjs`; the root `package-windows.ps1` forwards arguments and exit codes, and `package:win` calls the same script. It needs Windows x64, Node.js x64 (version in the [Windows start guide](../guide/windows-start-guide.md#preparation)), each package's locked dependencies, and the Windows x64 Rust/Cargo toolchain locked by the sibling engine repository together with the downloaded Cargo dependencies. Verify the engine first, then install the locked SDK and build the product. The in-bundle self-check actually runs restricted commands and a terminal; per the start guide, pre-configure the sandbox account for the Windows user running the packaged app beforehand — the self-check does not do it on your behalf.

```powershell
npm --prefix desktop run package:win
```

The official packaging requires the sibling native engine checkout to be clean and its HEAD to equal the product's `engine/REVISION`. The engine's `.harness/results.json` MUST be the complete `rust-and-node` result for `win32` / `x64`, with `outcome` `pass`, and both `digest` and `end_digest` matching the current verification input digest. When the backend Vitest starts, it lists the cases not applicable to the host; `src/dev-launcher.test.ts` and `src/routes/https-device-install.test.ts` are collected only on macOS/Linux. The file-symlink regression continues to be collected; the Windows verification account MUST be able to create real file symbolic links.

The official package MUST also carry the protocol-paired Rust Linux x64 Device installation archive for ordinary SSH devices. It reads `release/rust-device-runtime/` by default, can be named with `--rust-device-runtime-dir`, or verified alone with `--check-rust-device-runtime`. The official packaging verifies the manifest, archive path, SHA-256 and the real ELF before building, and checks that the bundled resources are consistent with the source package and the device protocol.

Only for installation verification on a target machine, explicitly select the preview:

```powershell
.\package-windows.ps1 --acceptance-preview
```

The preview file name carries `acceptance`. The preview performs no pin check and does not install the Rust Linux Device installation archive; it still reads the engine gate files and records the result and this round's input digest, without requiring the gate to pass. Both the preview and the official packaging MUST pass the same final application self-check; the preview cannot serve as a merge or official release credential.

The script reads the locked Electron version and SHA-256 from `windows-artifacts.json`, preferring to reuse `release/cache/electron/` and fetching through the official Electron downloader when missing; offline, `--electron-zip` and `--electron-sha256` can be provided. Whatever the source, the archive SHA-256 is verified. The script builds `anywhere-engine.exe` and `anywhere-device.exe` from the declared engine source with Cargo, installs both together with `manifest.json` into `resources/app/engine/` (the EXEs under `bin/`), and checks the bundled binary hashes and the pairing of the device protocol and local IPC with the SDK. The packaged desktop starts the bundled Rust Engine and the product backend; the local device connects to the bundled Rust Device through the SDK; Python is not bundled and is not a startup entry either.

The packaging flow generates 16/20/24/32/48/64/128/256-pixel frames of the branded ICO and configures the same icon for the application EXE, installer, uninstaller and shortcuts. On Windows the Engine and backend processes managed by the desktop start with `windowsHide: true` and are not detached into a new process group.

When packaging on Windows, the private storage permission helper is produced by the C compiler named through `CC`, `cl.exe` by default. The in-package desktop and backend each call the helper under their own installation directory, check the owner and reparse points using an opened file handle, and establish or verify a protected DACL. The installer self-check covers both copies, Unicode paths and directory-junction rejection. The source development environment falls back to the PowerShell ACL implementation only when the native helper is missing. Local directory creation for an independent session uses the SDK file device; commands and terminals use the SDK run device.

The in-bundle self-check runs `Anywhere.exe` from the final application directory in Electron Node mode, using the bundled Rust programs, SDK and a temporary profile. It checks the Rust Engine's `/readyz` readiness (including recovery and inspection), SQLite, the built-in local engine connection, the static frontend, file browsing and built-in resources, and also verifies a first-round Chat Completions conversation through a local HTTP/SSE mock, without reading real model credentials or calling a paid model. For the device and terminal assertions see [Windows in-bundle command regression](#windows-in-bundle-command-regression).

The NSIS installer is generated only after the in-bundle self-check succeeds, and `validation.json` and `SHA256SUMS.txt` are written only if the installer build succeeds. The installer is unsigned, installs per user, offers an optional directory, does not auto-start after installation, and keeps user data on uninstall. The in-bundle self-check is not a verification of actual installation, the startup UI or uninstallation.

The default desktop packaging tests include the Windows npm identity, the cold-install closure, CRLF documents and ICO frame verification; the Rust startup path, process environment, first-frame color and window display timing are covered by desktop tests. Additional real Electron titlebar acceptance:

```powershell
npm --prefix desktop run test:titlebar
```

That entry uses isolated interfaces and a profile, verifying menu requests, native-button colors in light and dark themes, the Windows independent titlebar and content yielding, the original macOS / web behavior, drag exclusions and clickable window buttons. It MUST reuse an installed Electron of the matching version and not download a browser automatically during the regression.

## Delivery threshold

All required entry points are actually executed and exit 0; not executed / environment failure / skipped MUST be reported separately and cannot be called all green together. The complete suite result after a fix MUST correspond to the final code; a single targeted pass does not cover a previous full failure, and the success exit code of `| tail` does not replace the exit code of the command under test.

Final record: commands and environment executed, test scope and results, warnings, necessary fixes, and the real deployment boundary not yet covered. Run `git diff --check`, review the substantive changes, clean up this round's temporary services; commit and push only after the user's agreement is met, and check that the local branch matches the remote commit.


## Glossary

- Acceptance preview package: a build for installation verification on a target machine; it keeps the failed gate and does not represent an official release.
- In-bundle self-check: uses only the packaging artifacts and temporary data to verify the actual startup and the key local chain.
- NSIS: the tool that generates the Windows installer and uninstaller, producing a real installation EXE.
- Execution subprocess: the engine process that actually runs agent tasks; a reachable service port does not mean it is ready.

## Windows in-bundle command regression

Both official and preview packaging run the final application self-check through `desktop/scripts/check-windows-bundle.cjs`. It connects to the Windows Rust Device through the in-bundle SDK, checks the version and protocol digest of the Ready declaration, and verifies create-only conflict keeping the old content, ordinary overwrite, and the input, resizing, continuous output and exit of an ordinary local PTY.

`check-windows-sandbox.cjs` uses the same bundled Device to check NOTICE, that an ordinary capability query triggers no probe, that `windows-acl-write` is reported after the first restricted execution, and that the private temporary root declared by the Device is explicitly authorized. Assertions cover multi-root writes, rejection of writes but still being able to read after narrowing on the next execution, and rejection with `DEVICE_UNSUPPORTED` before the command starts when `write_denied` is received. It also verifies the restricted PowerShell PTY: allowed-root writes succeed and unauthorized-root writes are denied. The product's `/api/devices/test` also probes this capability proactively; it is only a partial write restriction, not read isolation or network isolation.

The product's first-round conversation self-check uses a local fixture, checking that the request contains the built-in skills, the device OS and PowerShell information, and verifying that the model answer and the run-end event have been persisted. It then opens an ordinary local PowerShell PTY of the same session through `/api/terminals/open`, sends input, waits for actual streaming output and closes; this and the restricted PTY are independent checks. The in-bundle self-check also establishes a product profile under a temporary parent directory with `OWNER RIGHTS`, creates a workspace through the real product API, verifies that the restricted PowerShell can read the files in it, and checks that the parent directory ACL stays unchanged apart from at most one added non-inherited navigation grant. All interactions use isolated temporary data and are not equivalent to whole-repository gating or installer acceptance.

Notes on Windows native verification: the privacy check of desktop storage uses the actual owner / DACL and does not use a synthetic `st_mode` standing in for 0600; the browser port preference contains no key, and Windows still checks ordinary files, single links and forbidding linked ancestors. The `/@fs/` URL of the frontend source fixture uses Vite's native normalization; CLI shutdown goes through SIGTERM on POSIX, and the Windows test shuts down through an inherited IPC request held only by the parent, still asserting that the port is released and the private cache is fully reclaimed.

`backend/src/services/subagents/frontmatter.test.ts` is collected automatically by the default Vitest entry, covering LF/CRLF metadata parsing, keeping the original newlines of the Chinese body and rejecting error separators; the example extraction of the built-in manual likewise accepts both legal newlines, without reducing the number of examples or the assembly assertions.


Windows file editing and the exit chain still need to cover the following default entries (a single success cannot replace the whole gate):

- The `rust-workspace` stage of the engine default `npm test` runs `cargo test --workspace` on Windows, with the host cases compiled in through `#![cfg(windows)]`. `packages/engine/crates/device-job-windows/tests/file_access_on_host.rs` verifies on an NTFS temporary directory that the access metadata is bound to an opened handle rather than the path, that directories and reparse points cannot serve as publication targets, that `apply_to` reads back confirming owner / access table / protection bits are consistent, that a failed rename exposes only the kernel error and does not infer the target state, that a file newly created by this account is readable only by this account, and that a file allowing access by another account is not judged private. Cross-account denial and the protected list need `Get-Acl` and a second account, and per Q-0068 remain to be done on a real machine. `device-executor/tests/local_ipc/asset_publication.rs` verifies that concurrent independent devices each publish a complete copy, and the SDK's `tests/device-local.test.ts` verifies that a `createNew` conflict returns `FILE_CONFLICT`, `not_executed` and does not overwrite the original file. The host cases each use temporary directories and do not depend on fixed user paths.
- In the same directory, `on_host.rs`, `stdio_on_host.rs`, `conpty_on_host.rs` and `packages/engine/crates/device-executor/tests/windows_reverse_run.rs` cover the exit chain: the process tree is already in a Job before the target code runs, stdin is EOF from startup, `terminate` confirms the whole tree is gone by handle and does not judge liveness by PID, closing the last Job handle reclaims the registered tree while releasing a handle does not affect unregistered trees, PTY sizing, input order and the close budget follow client measurements, a restricted background process can still be terminated after the leader exits, device EOF reclaims only managed processes, a restricted foreground timeout is stopped, and a restricted request is rejected rather than degraded. The unit tests of `device-executor/src/local_ipc/windows_exec/tests.rs` and `windows_process.rs` additionally cover that admission of revocation or cancellation does not enter startup, and the judgment of timeout and unconfirmed termination. `device-executor/tests/local_ipc_windows_mcp.rs` verifies STDIO MCP through the real local-ipc entry and a PowerShell peer, with commands, cwd, environment and instance lifecycle following the same admission.
- The SDK Runtime's `tests/runtime.test.ts` is collected with the default suite of every host, asserting on Windows that the engine starts with `--parent-control`, that the ready line belongs to its own child process and the port is consistent, that the deployment configuration is tightened to a non-inherited DACL of only this account / `SYSTEM` / Administrators before writing, and that a hard-linked configuration is rejected before truncation. `tests/windows-packed-runtime.test.ts` joins only on `win32` in the `sdk-engine` stage: with a real Windows engine it verifies that both the shutdown frame and the parent-side pipe EOF exit with 0, that `/healthz` is ready and creates `runtime.db`, and that the packaged content and delivery directory are not modified.
- The desktop default `test` collects `lifecycle-spawn.test.ts`, `terminate.test.ts` and `private-storage.test.ts`; the backend default `vitest run` collects `parent-control.test.ts` and the real backend-entry / history integration tests. The desktop sends a private stop request only to managed processes it started itself and holds handles for; on Windows it starts with `windowsHide`, not `detached`, and drains IPC through the inherited stdin before considering forced reclamation; `taskkill /T /F` is only the forced path for an unconfirmed exit, and an already exited process receives no further signal. The backend accepts a shutdown request only from a parent process holding the inherited IPC channel, and when the read fails the exit status is unknown rather than 0.


The Windows scan and background-isolated-process regression is collected on Windows by the same `cargo test --workspace`, with no independent entry. `packages/engine/crates/device-executor/tests/local_ipc/windows_files.rs` is compiled in through the `#[cfg(windows)]` module of `local_ipc.rs`: `search` hits nested files and their line numbers, `glob` lists paths by pattern; a directory junction created with `mklink /J` is not followed (the `glob` result is empty, `asset.pack` rejects with `INVALID_ARGUMENT`), `file.list` still reports it as a `symlink` entry, and `file.delete` deletes only the link itself while the files in the junction target stay unchanged. `work_files_bounds.rs` is collected on all hosts, covering empty files, EOF, directories and sparse files far larger than a single response, verifying that reads do not read the whole file. Termination and reclamation of the background process tree are in the previous section's `on_host.rs`; the sandbox, argv, cwd, env and instance lifecycle of local MCP are in `local_ipc_windows_mcp.rs`.

This document has not observed the following boundaries: the upper limit of a file that keeps growing during a read, very long or deep paths, and the blocking when an ancestor directory is replaced in the middle of a scan traversal. The console flag `CREATE_NO_WINDOW` exists only in the startup implementation; the host tests only indirectly check the inheritance surface through an upper bound on the child process handle count, without directly asserting that flag; its comment also notes that stronger verification needs a sentinel handle.
