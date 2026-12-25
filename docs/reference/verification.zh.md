# 产品验证说明

[English](verification.md) | 中文

本说明记录产品测试入口，命令从产品仓库根目录执行。Rust 重构分支的约束以根 `AGENTS.md` 为准。

<a id="targeted-verification-for-the-anywhere-rename-2026-11-24"></a>

## Anywhere 产品改名定向验证（2026-11-24）

在 macOS arm64 用 Node 24.16.0 和同一份隔离源码完成下列检查。三个产品包都解析到隔离 SDK 副本。源引擎共享 `dist` 保持原样。测试使用临时 profile、虚拟 home 和回环端口。SDK 使用支持 `terminal_follow` 的 Device v11 契约 `a7f32ea39198eb3a09ba56f34dfdbc0edc6144c36024a340ec43aa342d4f1c16`。实际 Engine SHA-256 为 `7822a97bcc545e5420d1d84765ed865e70525dd69920f0a04e0ad9ccd7f1595a`，Device SHA-256 为 `cffee0d6177058c962f67b937f943c8250971428ca6a0902bab072183d66a611`。Electron 44.4.4 使用锁定的 macOS arm64 官方归档，SHA-256 为 `da15aa8c48f3eeb1622c820249e57a2b7b85048adc7ac792d8b97da86e6edcf8`。

| 入口 | 实际结果 |
|---|---|
| 后端 Vitest 定向套件 | 初次 168 项通过，4 项 HTTPS 分享因旧 Python runner 缺失未执行，退出 1。切换到 Rust 夹具后原 14 个文件共 172 项通过，退出 0。 |
| 后端 Rust 实机 | `rust-engine-smoke.mjs` 3 项通过。终端四个定向测试文件 87 项通过，含真实本机 PTY 观察、取消与关闭。 |
| 前端定向套件 | 16 个文件共 145 项通过，含新桌面桥、历史 Windows 链接、`@` 文件引用与现有 SSH 图标。 |
| 桌面与共享包 | 12 个桌面 Node 测试文件共 125 项通过。`test:package` 42 项和共享本机身份包 7 项通过。 |
| 真实 Electron | 重定向检查、生产 preload 与 webview、账号切换隔离、存储失败回执及重启恢复四个隔离入口均退出 0。Electron stderr 有 Mojo Widget 和 macOS task policy 诊断。 |
| 构建与 lint | 后端、前端和桌面构建均退出 0。前后端 lint 均退出 0，后端有一条 `no-explicit-any` 警告，Vite 有 chunk 体积警告。 |

包清单和锁文件的身份、依赖、链接项对齐。`window.anywhereDesktop` 的 43 条 Electron 通道两端一致。当前部署环境变量使用 `ANYWHERE_*`。新宿主按同版协议传递启动与浏览器配置。当前原生应用身份为 `Anywhere`，Bundle ID 与 AUMID 为 `com.anywhere.code`。文件链接使用 `anywhere_path=windows`，设备分享使用 `anywhere-device` v1，脚本使用 `anywhere:browser` 导入。

macOS 实际归档预检因缺少配套的 `linux-x64-glibc.json` 和归档未通过。本轮未执行完整 `.app` 安装自检、DMG 或 Windows 安装器验收。声明的 Playwright 1.56.1 缓存缺少 Chromium 1194 的 headless shell，独立 Chromium 页面回归未运行。

<a id="acceptance-entry-points-for-the-rust-engine"></a>

## Rust 引擎的验收入口

从完整的 `anywhere-harness` 源码树根目录先运行 `npm run test:env`、`npm run check` 和 `npm test`，再运行依赖 SDK 的产品测试。隔离产品副本使用本轮构建的 Rust 引擎、产品锁文件指定的 SDK 与隔离数据根。

<a id="main-tree-wiring-record-before-the-port-2026-11-24"></a>

### 移植前主树接线记录（2026-11-24）

以共同基线 `33d2294c` 核对 `migration/20261114-anywhere` 的未提交改动，在 macOS arm64、Node 24.16.0 上记录四组定向结果。

| 当时的验证入口 | 结果（均退出 0） |
|---|---|
| 后端 `device-probe.test.ts`、`devices.status.test.ts`、`devices.ws.test.ts`、`index.test.ts`、`upgrade-cli.test.ts`、`engine-connections.test.ts` | 88 项通过。WS 路由新断言最初收到完整 `system_info` 而失败，改用能力探测后通过。临时 v1 库验证当时 CLI 显式升级至 v2、备份与回滚。损坏文件返回 `SQLITE_NOTADB`、保持原字节且无备份。 |
| 前端 `desktopNotify.test.ts`、`appStorage.test.ts`、`sessionStatusMerge.test.ts` | 38 项通过。会话浏览器夹具改用 `window.anywhereDesktop` 的通知及同步存储回执，浏览器入口通过语法检查。 |
| 桌面 `local-runtime-package.test.mjs`，过滤 `^macOS ` | 7 项通过。当时包自检仍为全新 profile 模式，拒绝 `--upgrade-from` 的参数回归确认在接触 App 路径前失败。 |
| `desktop/test/profile.test.ts` 与共享本机身份 | 13 项通过。 |

该记录对应移植前输入。当前启动升级与包自检模式见下文。

<a id="device-probing-and-authorization-after-the-merge"></a>

### 归并后的设备探测和授权

导入 WS 的定时状态读取使用 Rust SDK 的 `capabilities_only`。只转发 Runtime 明确公布的 OS，显式测试设备执行完整探测。设备设置采用内置视角，绑定其他连接的 WS 设备只展示归属。在绑定引擎视角中，探测捕获调用账号、连接身份及设备授权，重新核对当前身份、凭据及授权后才发布异步批次，覆盖账号失效、连接变化和迟到回执。匿名 `401` 只证明 Engine 可达。内置 Local 的产品可用性要求认证身份同时声明 `allowed`、`runtime_bound` 与 `available`，缺整个声明为 `unknown`。远端产品宿主的本机接入条件使用独立的 `local_device_allowed` 和宿主范围，设备实际就绪仍以通道状态为准。

```sh
npm --prefix backend test -- src/services/device-probe.test.ts src/services/ws-device.test.ts src/routes/devices.status.test.ts src/routes/devices.ws.test.ts
```

主树在归并前的四文件探测回归为 76/76。隔离副本归并后的探测／授权定向结果为 90/90。两组证据对应不同输入，与下文 v3 后端 426/426 分别记录。

<a id="product-database-startup-upgrade"></a>

### 产品数据库启动升级

产品 `backend/src/db/baseline.sql` 是完整建库脚本，`user_version` 从 v1 起。启动时只对已登记且结构匹配的旧版先备份再逐版升级。`migrations.ts` 登记来源版本、来源结构摘要和增量 SQL。未知库、版本不匹配、增量不连续或升级失败时不发布连接，不删除旧数据。v1 不包含任何基线前的升级路径。

桌面端和源码后端在启动本机内嵌引擎前用同一份 `@anywhere-x/engine-runtime` 调用引擎离线升级。远端连接不触碰引擎库。独立引擎由运维停机备份后执行 `anywhere-engine db upgrade --config <部署文件>`。

```sh
npm --prefix backend test -- src/db/index.test.ts src/services/engine/runtime.test.ts src/services/engine-runtime-config.test.ts src/services/engine/local-launch-order.test.ts
```

<a id="same-generation-first-send-receipt-recovery-and-subtask-model-selection"></a>

### 同代首发、回执恢复和子任务选模

后端 `npm --prefix backend test` 收集 `engine-session-context`、`sessions.rollback.engine`、`sessions.next-config-fidelity.engine`、`sessions.subagent-fidelity`、`sessions.subagent-wire.engine` 和 `sessions.subagent-product-path.engine`。真实引擎用例通过配对的 `ANYWHERE_ENGINE_BIN` 与 `ANYWHERE_DEVICE_BIN` 启动，在临时数据目录中核对回退后丢回执只观察、产品 `/chat` 派遣的实际出站模型请求、模型级与档位级参数、子 Run 持久结案，以及父代理只读入一次子任务结果。`npm --prefix frontend test` 覆盖首页导航和按原编号查询的发送意图。按下文独立浏览器环境运行 `node frontend/tests/sendIntent.browser.mjs`，验证首页丢回执后仍进入已创建的会话，普通会话通过 SSE 将原输入从队列移入时间线，期间不弹重发确认框、不发生第二次提交。该用例同时覆盖编辑回退。

macOS arm64 安装自检使用已核对 Engine、Device 和 SDK 配对的临时安装，运行 `./package-mac.sh --check-app`。它检查包内运行时、真实窗口和正常退出。正式发布包和其他平台分别按各自入口验收。

<a id="source-backend-and-rust-engine-smoke-tests"></a>

### 源码后端与 Rust 引擎 smoke

在 staging 用本轮已完成构建的引擎可执行文件和稳定的 SDK 产物验证。命令使用已安装的后端 npm 依赖启动 `backend/src/index.ts`，自行创建临时 profile 和回环端口。隔离产品副本从自身 `node_modules` 解析 SDK，从相邻的 `anywhere-harness` 读取同版的 `packages/mock-model/src` 和 `packages/mock-model/scenarios`。

```sh
# 将 RUST_BIN_DIR 设置为本轮冻结产物的绝对目录
(cd backend && ANYWHERE_ENGINE_BIN="$RUST_BIN_DIR/anywhere-engine" \
  ANYWHERE_DEVICE_BIN="$RUST_BIN_DIR/anywhere-device" \
  node --import tsx --test scripts/rust-engine-smoke.mjs)
```

同一组 Engine、Device 与冻结 SDK 可运行会话观察专项。两个用例分别经产品 HTTP 和 SDK 直连，等待 SSE 就绪后发送，核对原请求对应的持久答复、Run 终态及重读游标。产品用例另核对归档回执和归档状态。

```sh
(cd backend && ANYWHERE_ENGINE_BIN="$RUST_BIN_DIR/anywhere-engine" \
  ANYWHERE_DEVICE_BIN="$RUST_BIN_DIR/anywhere-device" \
  node --import tsx --test scripts/p0-next-engine-smoke.mjs)
```

2026-11-24 产品主树源码 smoke 六项通过，设备探测四文件 78 项通过。新增矩阵对四个组合分别完成真实配置、会话回合、文件写入与读回。

| 引擎 | 本机设备 | 远端设备 |
|---|---|---|
| 内置 Rust Engine | Rust Local Device | HTTPS Rust Device |
| 远端 Rust Engine | 生产 Node 反向 WS 与 Node Device 执行 | 独立产品宿主的生产 Node 反向 WS 与 Node Device 执行 |

矩阵使用真实产品认证和独立账号，检查跨 owner 的项目、历史会话、设备和授权隔离。关闭 Local 状态观察后，原 WS 连接继续提供文件读写。混合工作区在本机与远端设备之间切换，改选本机引擎后，远端历史仍按原引擎、产品和会话绑定续读与续聊。

隔离 PostgreSQL、MySQL 集群均通过产品矩阵。每次由 A 节点接入两条生产 WS，B 节点接收普通产品请求并返回两台设备的实际写读回执。夹具通过私有 fd 3 提供合成产品注册，运行目录属于本轮隔离夹具。集群 runner 传入 `ANYWHERE_SMOKE_ENGINE_WS_NODE`、`ANYWHERE_SMOKE_ENGINE_CALL_NODE`、`ANYWHERE_SMOKE_PRODUCT_CREDENTIAL_FD=3` 和 `ANYWHERE_SMOKE_FIXTURE_ROOT`，并以 `--test-isolation=none --test-name-pattern 'product routes four Engine'` 保留继承的 fd。此处记录源码回环验收。

固定 HTTP MCP 问答复用同一矩阵。macOS 上由引擎的 `cluster_support/run.mjs --device-endpoint-public` 用 `ANYWHERE_TEST_WS_PRODUCT_SMOKE_ENTRY` 接入此脚本，使用同轮 Engine、Rust Run Device 与冻结 SDK。引擎夹具再传入 `ANYWHERE_SMOKE_ENGINE_REPLY_NODE`。两条产品 WS 保持在 A，B 接收聊天及 SSE，C 接收首次与重复答复。回环见证代理转发到真实产品 MCP 路由，验证空工作区时固定使用隐藏 Local、回调身份及三类凭据隔离。首次答复恢复原 Run，重复答复返回 `BLOCK_NOT_FOUND`，原工具调用只结算一次。源码 smoke 保留原四格与历史断言，三节点问答的实跑证据由冻结后的联合验收记录。

本机用例验证健康、默认用户登录态和内置产品凭据，再经产品 API 创建会话、向仓内 Responses Mock 发送消息，读取已提交的时间线和上下文，并在同 profile 重启后重读。只读宿主用例通过临时可信宿主入口接入单独的 Rust 引擎，核对认证身份声明中的 Local 策略许可、实际绑定和可用性。按 CF-13，显式配置的 LocalRuntime 在当前平台无法建立时，引擎启动失败。远端用例验证错签拒绝、只读身份探针、独立配置下发授权及 Local 禁用状态。在隔离 profile 合成未知版本或结构不符的库并以正式 `backend/src/index.ts` 启动，验证启动在 `product_database` 阶段退出 1 且不生成 WAL／SHM／备份／引擎目录、旧库字节与权限保持不变且锁已释放，移开旧库后正式启动可初始化全新 v1 基线库并收紧权限。将 `ANYWHERE_ENGINE_BIN` 指向本轮实际产物，同目录须有配套的 `anywhere-device`（Windows 为 `anywhere-device.exe`）。

普通流水定向联测沿用同一源码 smoke 入口。在隔离 profile 中启动真实产品后端和 Rust SQLite 引擎，通过双账号、产品会话绑定和 SDK 验证同一份流水 JSON 的动态 MCP 工具声明、完整参数定义、输入配置和归属边界。历史记录由夹具写入临时库。`contextPanel.browser.mjs` 通过 API 夹具验证两种行均由通用载荷原文查看器展示。

```sh
(cd backend && ANYWHERE_ENGINE_BIN="$RUST_BIN_DIR/anywhere-engine" \
  node --import tsx --test --test-name-pattern 'product reads the historical tool list and redacted config' scripts/rust-engine-smoke.mjs)
```

v3 源码 smoke 使用的 Device v11 契约为 `a7f32ea39198eb3a09ba56f34dfdbc0edc6144c36024a340ec43aa342d4f1c16`。该次隔离验证的 Engine SHA-256 为 `da9fd6baee66c94e81d218d3bc730f4db8b4881fad065282280f02cf3f7c7a5a`，Device SHA-256 为 `79ea456bd54c2d08c4db49a62ee44dd2d4eedeaaa9b53b798f8c635ac6f13752`。

2026-11-24 早期三用例版 smoke 同样通过。认证状态的 `allowed`、`runtime_bound`、`available` 在可信只读宿主均为 `true`，在显式禁用 Local 的远端节点均为 `false`。同轮 218 项文件和相关产品回归全部通过，覆盖原子仅新建、普通覆盖、悬空链接的实际目标授权和显式命令沙箱。该轮使用写入回执版 SDK，Device SHA-256 为 `89c0df6338070f42f930dedae2203e98dfd6cdaa2502307fcd334b4d4b84a0c0`，Engine SHA-256 为 `847f81fcc467be90da0961be45901c1f9c8483c217dc06b67da95796437507b2`。

<a id="local-rust-terminal"></a>

### 本机 Rust 终端

使用同轮支持 `terminal_follow` 的隔离 SDK 和 Device。`terminals.local.integration.test.ts` 通过真实产品终端 API 和临时工作目录验证显式沙箱、观察建立、同一流的多次命令输出、取消后恢复原 PTY、以及显式关闭的终帧。该用例使用内存产品库和回环端口。2026-11-24 macOS 实跑使用 v11 `a7f32…` 的 PTY SDK，Device SHA-256 为 `cffee0d6177058c962f67b937f943c8250971428ca6a0902bab072183d66a611`。终端与文件定向回归共 234 项通过。

```sh
ANYWHERE_DEVICE_BIN=/absolute/path/to/matching/anywhere-device \
  npm --prefix backend test -- src/routes/terminals.local.integration.test.ts src/routes/terminals.stream.test.ts src/routes/terminals.test.ts src/services/device-runtime-client.test.ts
```

旧实现的测试结果用于对照同一输入下的行为。当前产品测试使用同级 `../anywhere-harness` 的 Rust 工件。

**先引擎，后产品。** 引擎 `npm test` 会按顺序清理并构建 `device-protocol`、`sdk-typescript` 与 `sdk-runtime` 的 `dist`。产品只使用各自锁文件中的镜像版本，设备集成测试运行配对的 Rust `anywhere-device`。等待引擎重建结束后再运行产品构建和 SDK 集成测试。定向修复完成后冻结测试输入并运行完整套件。

<a id="desktop-ssh-devices"></a>

## 桌面 SSH 设备

桌面 SSH 设备的部署方式和限制见 [SSH 设备](../guide/ssh-devices.zh.md)。默认后端套件收集 `devices.ssh.test.ts` 和 `ssh-device-host.test.ts`，覆盖加密凭据、显式连接、主机公钥校验和本机 SSH 转发。使用后端测试入口定向验证：

```sh
npm --prefix backend test -- src/routes/devices.ssh.test.ts src/services/ssh-device-host.test.ts
```

设置页回归使用隔离 API 夹具。`deviceDirectories.browser.mjs` 经 `sshDeviceSettingsChecks.browser.mjs` 验证旧 SSH 记录标为不支持，用户自有旧行仅提供删除操作。`devicesDataRoot.browser.mjs` 验证普通 Rust HTTPS 安装的六字段主机预检、安装回执重试、防重复创建，以及启动、停止和升级。安装收到旧决策响应时显示回执错误。启动报告安装缺失时显示诊断，界面无重装入口。

桌面打包测试覆盖 Rust Device 安装归档的清单、字节完整性、协议配对和包内资源。使用 `npm --prefix desktop run test:package` 运行本机夹具。Linux x64 原生执行见下面的 CI 验证入口。

<a id="x86_64-ci-verification-for-the-rust-device"></a>

### Rust Device 的 x86_64 CI 验证

`.gitlab-ci.yml` 的 `verify:rust-device-linux-x64` 在 Rocky Linux 8（x86_64、glibc 2.28）上用引擎 `rust-toolchain.toml` 选定的工具链运行 `cargo test --locked --release -p anywhere-device-executor`。通过后，用同一构建的 `anywhere-device` 生成并读回校验 Linux Rust 安装归档和清单。构建任务只在显式传入与 `engine/REVISION` 一致的 `ANYWHERE_REF` 时手动运行。Node 用于启动 MCP 测试夹具和组装归档，`openssl` 用于生成 HTTPS 测试证书。安装归档只携带 Rust Device 和制品清单。

任务从 配对的 `anywhere-x/anywhere-harness` 仓库拉取 `engine/REVISION` 固定的引擎版本。持续集成环境须具备读取该仓库的权限。构建前检查该版本是否包含 Rust 工作区、设备协议清单和支持 `--device-only` 的制品暂存脚本。GitLab Runner、桌面包安装以及 Bubblewrap 的原生隔离效果各有独立验收入口。

<a id="linux-installer-for-the-rust-device"></a>

### Rust Device 的 Linux 安装包

桌面发布包使用 `rust-device-runtime/` 提供 Linux Rust Device 安装归档。归档只包含 Rust 可执行文件和制品清单。

| 文件 | 内容 |
|---|---|
| `rust-device-runtime/linux-x64-glibc.tar.gz` | 恰好两个成员：`bin/anywhere-device`（保留执行位）与生产方自己的 v1 `manifest.json` |
| `rust-device-runtime/linux-x64-glibc.json` | 外层清单：`schemaVersion:1`、`profile:"rust-device"`、`target`、`platform`、`arch`、`archive`、`sha256`（归档）、`minimumGlibc:"2.28"`、`devicePath:"bin/anywhere-device"`、`deviceVersion`、`deviceSha256`、`protocolVersion:11`、`contractDigest` |

制品中的执行器固定在 `bin/anywhere-device`，安装器从已校验的安装根解析该路径。安装身份取整个归档的 SHA-256。`tar` 会写入文件时间等宿主元数据，可能改变归档摘要。可执行文件字节一致时，`deviceSha256` 一致。

macOS 和 Windows 的正式发布打包都必须携带配对的 Rust Linux Device 安装包。macOS 默认用 Cargo 和 Zig 从当前引擎源码构建 Linux x64 Device，再在临时目录制作安装包。Cargo 检查源码变化并复用仍有效的编译缓存，协议相同的旧归档也不会自动装入。Windows 正式打包仍默认读取 `release/rust-device-runtime/`。两平台均可通过 `--rust-device-runtime-dir` 指定经完整性和协议校验的预构建包，或使用 `--check-rust-device-runtime` 单独校验预构建包。该校验未指定目录时读取 `release/rust-device-runtime/`。macOS 的 `--check-app` 和 Windows 的 `--acceptance-preview` 可以省略安装包。

```sh
# 从引擎已验证的输入产出安装包；--out 由调用方指定，不写 release/
node desktop/scripts/build-rust-device-runtime.mjs --staging-dir <引擎 stage 目录> --out <输出目录>
node desktop/scripts/build-rust-device-runtime.mjs --platform-dir <引擎平台包目录> --out <输出目录>
```

`--staging-dir` 是引擎 `scripts/stage-native-artifacts.mjs` 的输出，`--platform-dir` 是 `scripts/pack-device-platform.mjs` 的 `--out-dir`，二者都须含 `bin/anywhere-device` 与 v1 `manifest.json`。输入先经 `validateNativeEngineArtifacts({ platform:'linux', arch:'x64', kinds:['device'] })` 验真（清单、路径、符号链接、SHA-256、真实 ELF 头），再与**引擎源码声明**的协议比对；为另一协议构建的 Device 在发布前被拒。产物在同级 `.building-` 目录内验真后以 `rename` 就位，失败不影响此前已发布的包。宿主为 macOS 时不执行 Linux 可执行文件。

读取入口 `readRustDeviceArtifact(directory, { verify, expectedProtocol })` 返回 `{ archive, digest, minimumGlibc, devicePath, deviceSha256, deviceVersion, protocol }`。启用 `verify` 时，读取入口解包并核对可执行文件字节。安装器按以下错误码区分结果：

| 错误码 | 含义 | 既有路由映射 |
|---|---|---|
| `SSH_DEVICE_ARTIFACT_UNAVAILABLE` | 缺失、形状不符、归档被改、成员不是恰好两个、外层清单与包内不一致、非 v11 | 503 / 409，不可重试 |
| `SSH_DEVICE_ARTIFACT_INCOMPATIBLE` | 包自洽，但协议与本构建声明不符 | 409，不可重试 |

未给出 `expectedProtocol` 时只验证包自身的一致性。桌面装配会提供配对的协议摘要。

```sh
# 默认套件：仅夹具，无外部依赖
npm --prefix desktop run test:package
# 真产物：须显式给出已验证的 linux/x64 输入与本构建声明的协议摘要；缺任一项即失败，不静默跳过
ANYWHERE_DEVICE_LINUX_STAGING=/absolute/path/to/staging \
ANYWHERE_DEVICE_CONTRACT=<64 位小写十六进制 v11 摘要> \
  npm --prefix desktop run test:rust-device-runtime-real
```

`test:package` 收集 `rust-device-runtime.test.mjs`，覆盖归档成员、安装身份、解包字节、固定路径、错误码与篡改拒绝。真实交叉构建产物由独立入口 `test:rust-device-runtime-real` 检查。macOS 的 `test:rust-device-runtime-pack` 需要设置 `ANYWHERE_DEVICE_LINUX_STAGING` 为与当前源码配对的 Rust 安装包目录，并设置 `ANYWHERE_ELECTRON_ZIP_DIR` 为已缓存的对应架构 Electron ZIP 所在目录。

2026-11-28 在 macOS arm64 与 Node 24.16.0 上以冻结候选 `210813` 的交叉构建 release `anywhere-device`（x86_64，SHA-256 `5a6507d2534577f78df3a3df10fb8ff377d331b156b6ed7191e004c4dc2247ca`，8,133,088 字节，GLIBC 符号上界 2.28、`GLIBC_PRIVATE` 0）实测：`test:package` 66/66，真实入口 1/1，无环境时真实入口 1 项失败。用户授权的 Ubuntu 24.04 x86_64（**glibc 2.39，不是 2.28 基线**）上，按安装器 `uploadRuntimeArchive` 同一段 shell 落盘后，包内真实 ELF 以 `http` 监听回环，经安装 CA 校验的 `GET /v1/device/identity` 返回 `protocol_version 11` 与同一 `contract_digest`；形状合法的 `capabilities` 请求以错误令牌得到 `rejected / CREDENTIAL_INVALID / not_executed`，以安装令牌得到 `completed`。该候选不含 HTTPS 观察流，本轮未验证任何观察流行为；**glibc 2.28 上的运行仍未验证**。

<a id="https-device-installation-and-verification"></a>

## HTTPS 设备安装和验证

SSH 安装、设备管理、连接信息分享和手工配置 CA 见 [HTTPS 设备](../guide/https-devices.zh.md)。`https-device-install.test.ts` 核对固定主机指纹、仅安装、安装回执与重复提交。`https-device-start.test.ts` 核对真实 HTTPS Device 的证书与实例身份、产品配置的数据目录、已保存的 SSH 主机指纹，以及启停和升级权限。`devices.https.test.ts` 核对连接信息的认证、归属、版本校验和敏感字段排除。WSS 本机分享按就绪连接导出。隔离的 `devicesDataRoot.browser.mjs` 覆盖设备管理和分享，包括粘贴 JSON 后确认填表与提交。

`device-url-guard.test.ts` 覆盖局域网地址、回环地址与禁止用作设备服务地址的特殊地址。设备接口用例核对局域网 SSH 预检、已保存的主机指纹，以及手工添加和编辑 HTTPS 设备。

`ssh-device-runtime-storage.test.ts` 核对数据根和私有存储权限。`ssh-device-transport.rust-upload.test.ts` 验证产品发送的 Rust 制品上传流程，`ssh-device-transport.rust-manual.test.ts` 验证固定指纹的 SSH 会话如何调用安装、启动和停止命令。这两个 SSH 测试文件的 Shell 和权限用例可在普通用户的 Linux 或 macOS 宿主执行。Linux 夹具直接使用 GNU `stat` 和 `sha256sum`。原生 Device 的文件权限、执行隔离与管理事务由引擎仓验证。产品安装链的目标平台为 Linux x86_64 GNU，需配对的 Rust 安装归档。通常安装和启停不要求 systemd 用户管理器。

HTTPS 安装和设备状态用产品 SDK 的契约验证引擎回报的设备能力，核对同为 v11 但摘要不同的情形，以及同源版本安装后的实际目录读取。macOS 包自检启动随包的 macOS Rust Device，通过临时证书和令牌检查原生 HTTPS 分享、重复导入、目录读取和内置引擎设备状态。随包 Linux 归档在 macOS 上核对制品摘要与协议，在 Linux x64 上通过单独的归档 smoke 验证执行。

<a id="rust-verification-of-device-share-import"></a>

### 设备分享导入的 Rust 验证

HTTPS 组使用真实 Rust Engine 和 `anywhere-device http`。夹具沿用引擎的 `http_file_profile.mjs` 模式，用临时证书把私有回环 HTTP 监听器接到本地 HTTPS 代理。代理转发真实请求与回执，仅记录断言所需的脱敏字段。Device 从临时私有文件加载合成令牌的 SHA-256。Engine 使用临时 SQLite 库及合成产品注册，产品使用临时 profile 与内存库。运行需 `openssl`、相互匹配的 Rust 二进制及隔离 SDK 副本。

```sh
export ANYWHERE_ENGINE_BIN=/absolute/path/to/matching/anywhere-engine
export ANYWHERE_DEVICE_BIN=/absolute/path/to/matching/anywhere-device
npm --prefix backend test -- src/routes/device-share-import.test.ts -t 'import HTTPS device'
npm --prefix backend test -- src/routes/device-share-import.test.ts -t 'import WS device'
npm --prefix backend test -- src/routes/device-share-import.test.ts
```

2026-11-24 在 macOS arm64、Node 24.16.0 上沿用本页改名定向验证所列的冻结 SDK、Engine 与 Device 摘要。HTTPS 实测由 v11 `a7f32ea39198eb3a09ba56f34dfdbc0edc6144c36024a340ec43aa342d4f1c16` 的 SDK 校验真实 Device 回执。WS 组沿用使用同契约摘要的授权夹具。

| 入口 | 原用例数 | 通过 | 退出码 |
|---|---:|---:|---:|
| HTTPS 组 | 4 | 4 | 0 |
| WS 组 | 8 | 8 | 0 |
| 完整分享文件 | 12 | 12 | 0 |
| 改名时的后端定向套件 | 172 | 172 | 0 |

上表记录首次替换 HTTPS 夹具时的运行。HTTPS 保留探测先于凭据发送、缺失目录拒绝、旧记录与保险箱绑定保留、并发运维预留、重复导入和账号隔离断言。WS 原有撤销、连接变更及产品隔离断言继续执行。后端构建与 lint 均退出 0，有一条既有 `no-explicit-any` 警告。

按 DV-40，HTTP 匿名候选的稳定设备 ID 不匹配时，引擎须返回 `DEVICE_PROTOCOL_VIOLATION`，操作保持 `not_sent` / `not_executed`。产品分享接口应返回 `502 DEVICE_PROTOCOL_VIOLATION`。恢复规范断言后，用上文冻结的 Engine `7822a97b…`、Device `cffee0d6…` 和 v11 SDK 实跑 HTTPS 组，原 4 项中 3 项通过、1 项失败，退出 1。失败点是错误码断言收到 `HTTPS_DEVICE_UNREACHABLE`。此前的 HTTP 502、响应脱敏、仅一次无凭据的匿名身份请求与零新增设备行断言均已通过。

用同一夹具和冻结 SDK 复验修复版。Engine 和相邻 Device 按原文件名复制到隔离目录后复核 SHA-256。Engine 为 `0633a92dfa37cefb7408f0631ea00ef071f66638cf49295323292205b0ea8273`，Device 为 `458ef4cfb5491106b3b2700a3cae27ba5182879fd368461e4bc6bd81a1c95e67`。HTTPS 组 4/4 通过并退出 0，完整分享 12/12 通过并退出 0。产品端收到规范的 `502 DEVICE_PROTOCOL_VIOLATION`，匿名请求、响应脱敏和零写入断言全部通过。

<a id="product-integration-on-an-isolated-linux-guest"></a>

### 隔离 Linux 来宾的产品联调

本机回归覆盖终端中断、启动或停止回执丢失、清理预算和 Engine 失联，需要 Node 与 `openssl`。真实联调另需同一版本的 Rust Engine 和 Linux x64 安装归档。来宾使用非 root 专用账号与空数据根，SSH 主机指纹必须从可信的来宾控制台核验。SSH 和 HTTPS 转发只监听本机 `127.0.0.1`。HTTPS 转发的宿主端口与来宾端口相同，且保留 TLS 字节。密码从私有标准输入传入。

```sh
npm --prefix backend run test:rust-ssh-guest
npm --prefix backend run smoke:rust-ssh-guest -- --help
npm --prefix backend run smoke:rust-ssh-guest -- --check-inputs
npm --prefix backend run smoke:rust-ssh-guest < "$PRIVATE_STDIN_SOURCE"
```

`--help` 列出所需环境变量。`--check-inputs` 校验本机工件，无需连接来宾。完整烟测用正常产品 API 验证安装后仍离线、显式启动后产品和 Engine 验到同一个 TLS 实例且产品可读数据根、显式停止后离线且目录记录原值。来宾所有者负责回收安装文件与专用账号。

2026-11-30 在 Debian 12 x64 上完成真实产品联调，同一归档的 ELF 也在 glibc 2.28 独占来宾上通过非 root 前台 HTTPS File 服务的启动、认证能力查询和正常退出。

DV-39 定向复验在 macOS arm64 和 Node 24.16.0 上使用独立工件。Engine SHA-256 为 `a5d565cfee1a72a8bb3e1c2449a4d6a9281c96ab58f31777d8ca85545371b4a9`，Device SHA-256 为 `2b5ea2e49a53006afcbe45ce186ad6f9fdb35b89342296304984bbeaced31690`。产品使用现有共享 `@anywhere-x/engine-sdk` 0.6.0，`dist` 摘要为 `b3fc8951301ba27edddd408d05a8495cef1c040b4757069c106745833f445a99`。两个原有错 CA 用例均收到 `DEVICE_TLS_VERIFICATION_FAILED`，定向 2/2，退出 0。完整安装 32/32、启动 37/37、分享 12/12，合计 81/81，退出 0。其它验收沿用各自记录的工件。

```sh
npm --prefix backend test -- src/routes/device-url-guard.test.ts src/routes/devices.https.test.ts
# 分别设置 ANYWHERE_ENGINE_BIN 和 ANYWHERE_DEVICE_BIN 为本轮所选的绝对路径
npm --prefix backend test -- src/routes/https-device-install.test.ts src/routes/https-device-start.test.ts src/routes/device-share-import.test.ts
```

<a id="read-only-path-tail-preservation"></a>

## 只读路径末尾保留

`frontend/tests/tailPath.test.ts` 由默认 `frontend test` 自动发现，也可用 `node frontend/tests/run.mjs tailPath.test.ts` 定向运行。测试编译并挂载真实 `TailPath.vue`，覆盖 POSIX、Windows、Unicode、空白和特殊字符原文、响应式 path prop、完整 title、属性透传，以及编译样式的 RTL 裁剪与 LTR isolate 契约。默认测试不模拟浏览器裁剪几何；实际末尾可见、字符顺序与布局不溢出由现有浏览器回归补充验证。

<a id="dynamic-work-panel-and-multi-page-browser-regression"></a>

## 动态工作面板与多页面浏览器回归

交互和状态边界见 [动态工作面板](../guide/dynamic-workbench.zh.md)。新会话没有已保存的右侧布局记录时默认收起，不预建可见、隐藏或持久化的标签；已有会话的展开／收起记录仍优先恢复。用户首次展开空工作台时才创建一个真实 New tab，顶部“＋”只新增空白标签；文件、终端和网页允许多实例，子智能体与后台进程各自只允许一个可关闭标签。外部入口打开对应单例并定位内容，关闭最后一页收起整个右侧，再展开创建新的 New tab。

新增纯逻辑和真实 Vue 组件交互测试由默认 `frontend test` 自动发现，可定向执行：

```sh
node frontend/tests/run.mjs workbenchPanels.test.ts workbenchBrowserCreation.test.ts workbenchDock.test.ts workbenchLifecycle.test.ts dynamicPanelComponents.test.ts fileViewerMetadata.test.ts filePanelActivity.test.ts codeEditorActivity.test.ts fileTreeLifecycle.test.ts terminalPanel.test.ts terminalWorkspaceSources.test.ts
```

覆盖账号／连接／会话隔离、真实 New tab 与无输入框入口、单例复用、独立 FileViewer 内层文件页、目录快照与即时恢复、树手动／拖窄／几何折叠、拖拽／命名与 Storage、浏览器惰性元信息及选中恢复、标签 ARIA／键盘／中键关闭、稳定挂载、异步读取／创建／关闭竞态、未保存草稿确认，以及项目工作目录选择、PTY 精确归属和失败重试。实例文件草稿覆盖导航卸载后恢复，不承诺应用退出后恢复。

子代理详情恢复由默认 `subagentView.test.ts`、`workbenchPanels.test.ts` 和 `dynamicPanelComponents.test.ts` 覆盖：轻量定位的新旧记录解析、按会话／连接隔离、列表选择／返回列表写回、A→B→A 及卸载重挂、同身份目录持续更新，以及子代理自身 `agent`／`pending` 对头像、等待标记、标题和停止能力的权威性。真实浏览器回归由现有 `currentToolCards.browser.mjs` 入口执行，包含 `dispatchStreamingChecks` 和详情恢复检查；使用下文匹配的 Playwright 环境与独立 `CHAT_TEST_URL`，所有业务 API/SSE 均为 fixture。

Markdown 的 HTTP(S) 与本地 HTML 链接共用显式打开流程：创建真实浏览器标签成功后展开右侧并精确选中，创建期间的会话／账号切换及后续工作台操作会使迟到聚焦失效，连续点击以最新请求为准。`markdownLinks.test.ts` 执行真实委托点击函数，覆盖 URL／HTML 片段透传、修饰键、禁用与非桌面回退；`workbenchLifecycle.test.ts` 执行真实 ChatView 编排与 Vue watcher，覆盖异步创建和聚焦边界；`browserFocus.test.ts` 保留被动状态不展开的契约；`sideChatPanel.test.ts` 验证侧聊独立事件总线将有效链接转到所属工作台。定向入口：

```sh
node frontend/tests/run.mjs markdownLinks.test.ts workbenchLifecycle.test.ts browserFocus.test.ts dynamicPanelComponents.test.ts sideChatPanel.test.ts
```

会话和文件预览的 Markdown 目录链接交给所属文件面板。以 `.html` 结尾且类型未确认的本机链接先读取 Device 的 `stat`。树内定位展开祖先及目标，选中目标并滚入视口，保留根标题、兄弟节点、活动文件与未保存草稿。当前项目的其他工作区使用各自的树，无所属工作区的外部目录切换浏览根，路径文字相似也按目录边界判定。后续操作、账号或会话切换会使旧定位失效。

`workspaceDirectoryLinks.browser.mjs` 通过真实 ChatView 和 WorkspacePanel 分别点击对话目录链接与文件预览中的相对目录链接。入口自行启动和回收指定空闲回环端口上的隔离 Vite，业务 API 和 SSE 使用夹具。按后文设置与 Chromium 匹配的 Playwright 环境。

```sh
node frontend/tests/run.mjs fileTreeLifecycle.test.ts fileViewerMetadata.test.ts dynamicPanelComponents.test.ts
CHAT_TEST_URL=http://127.0.0.1:19192 npm --prefix frontend run test:browser:workspace-directory-links
```

主树在 macOS arm64 的目录定向为 73/73，目录树与工作台扩展为 238/238，链接类型竞态为 35/35，覆盖迟到读取、有效授权和新意图承接。会话状态合并为 21/21，浏览器夹具等待同一旧轮询中的另一会话版本生效，再核对 SSE 版本。浏览器入口已通过语法检查。匹配缓存缺少 Chromium 1194 headless shell，实际 DOM 聚焦、滚动及轮询联动待实测。

`browserProjection.test.ts` 通过真实桌面客户端与延迟 IPC 回执，覆盖关闭／复用 guest 后旧 intent、快照与创建 ACK 不得恢复旧 tabId，同 generation 的实时状态／租约不被旧快照覆盖，以及并发快照和账号围栏。`desktop/test/browser-tabs.test.ts` 覆盖首次目标尚未提交时物理 guest 失效仍保留初始链接；已有文档的后续导航继续只恢复实际观察到的页面。原生 `test:workbench-layout` 还验证真实 Markdown 网页链接从零页／多页打开、原生文档 URL／标题／内容与 UI 标签身份一致，以及逐页关闭和末页收起。

`desktop test` 的浏览器 guest／MCP 契约入口验证多页面所有权、单一 `js` 工具、关闭后旧 tabId 和 generation 拒绝；`backend` 默认的 `browser-guide-skill.test.ts` 与 `engine-session-context.test.ts` 验证工具与技能说明匹配及真实产品会话绑定。原生运行时检查沿用现有隔离 Electron 入口：

```sh
npm --prefix desktop run build
node desktop/test/run-browser-app.cjs
node desktop/test/run-browser-scope.cjs
```

前者验证真实独立页面、导航／截图、popup、关闭和会话边界；后者验证真实 Vue SurfaceHost、响应式标签投影、单页关闭及账号围栏。两者只使用临时 profile，不依赖 Playwright 包。

新增两个隔离 Electron 入口，先构建生产前端／桌面，再串行执行，避免多个原生窗口抢焦点影响 trusted 输入：

```sh
npm --prefix frontend run build
npm --prefix desktop run build
npm --prefix desktop run test:workbench-layout
npm --prefix desktop run test:terminal-surface
```

`test:workbench-layout` 运行真实 ChatView、隔离 API fixture 与生产 Main／guest，覆盖浅深主题和窄／宽窗口、双 FileViewer／双会话记忆、树收起按钮迁移、真实拖排、重命名及刷新、浏览器跨 renderer 恢复和 fresh Main 不造旧页。默认未打开验收覆盖新会话首挂载、真实文档刷新，以及已展开 A 切到没有布局记录的新 B：三种场景均须右侧 `aria-expanded="false"`、工作台标签数为 0、含隐藏项在内的 panel DOM 数为 0、该会话 Storage 中持久化的 panels 数为 0；用户明确展开后才创建唯一的真实 New tab。终端部分只覆盖目录选择与标签生命周期，不启动用户 shell。`test:terminal-surface` 使用本轮独立源码 Vite、模拟终端 API 和真实 xterm，覆盖工作目录选择、明暗背景、底部像素、fit／resize、双实例、输入与 trusted wheel。两者自行创建并清理临时 profile／服务，不使用 9001／9002 或真实产品数据库。

浏览器自适应视口的默认组件回归为 `frontend/tests/browserSurfaceLayout.test.ts`（由 `frontend test` 自动发现），覆盖持续 resize、隐藏／激活、fixed 与 fill 及租约边界。额外原生几何回归可直接运行 `node desktop/test/run-browser-app.cjs browser-layout.electron.cjs`：使用独立源码 Vite 和真实 webview，不重建共享产物、不依赖 Playwright，检查宿主／guest 内实际尺寸、跨页自适应和 fixed／persistent 隔离。该文件同时保留原有 Playwright blank-window 启动模式。

图文标注新增默认测试 `browserAnnotations.test.ts`、`browserAnnotationImage.test.ts` 和网页图标投影测试 `browserGuestFaviconState.test.ts`，由 `frontend test` 自动发现。标注以稳定 UUID 关联 Tag 与截图；发送准备完成后对实际解码字节计算 SHA-256，并将 `<digest>.png/.jpg` basename、附件序号、评论和页面来源写入用户正文，与引擎 `[Image file: .../<digest>.<ext>]` 明确对应。此契约基于当前引擎按原始字节落盘，不能改为对 Base64 字符串计算；metadata 只负责产品还原，不是模型可见关联。覆盖多 Tag、同字节重复图、普通图片混发、删除、草稿、历史／编辑／撤回以及重试请求冻结。

真实 Tag／历史 hover 的独立源码回归会自行启动并回收指定端口的隔离测试服务，运行前确认端口空闲：

```sh
# 先按“浏览器环境和服务”设置匹配的 Playwright
CHAT_TEST_URL=http://127.0.0.1:19181 node frontend/tests/browserAnnotations.browser.mjs
```

该入口只使用合成截图与 API，验证真实输入框 Tag、评论／框选图 hover、关联图不重复进 gallery、编辑恢复、删除和缺图拒发；不连接 9001／9002。右侧实际评论组件与高 DPI Canvas 画框的额外入口分别为 `browserPanelAnnotation.browser.mjs`、`browserAnnotationImage.browser.mjs`，同样要求显式独立 `CHAT_TEST_URL` 与上述匹配的浏览器环境。

现存 `browserPanelLayout.browser.mjs`、`browserMcpSessionLink.browser.mjs`、`browserSessionLifetime.browser.mjs` 仍需下文匹配的 Playwright 环境和本轮独立 Vite，环境缺失时必须单列未执行，不能以其他回归代替。

<a id="side-chat-and-workbench-cleanup-on-archive"></a>

## Side Chat 与归档工作台清理

交互和保证范围见 [Side Chat](../guide/side-chat.zh.md)。侧聊是普通独立主 Session，打开面板不创建；首发准备规范背景、补齐未知工具结果并创建，之后复用普通输入选择、完整消息配置下发、时间线和状态回显。模型、思考档位、权限模式与工作目录只从主输入初始化一次，之后可以各自改选，不要求冻结源历史底层配置。

以下新增入口由默认测试自动发现，可定向执行：

```sh
node frontend/tests/run.mjs sideChat.test.ts sideChatPanel.test.ts sideChatSource.test.ts workbenchSideChat.test.ts sessionResourceLifecycle.test.ts workbenchDock.test.ts sessionArchiveActions.test.ts batchResults.test.ts
ANYWHERE_ENGINE_BIN="$RUST_BIN_DIR/anywhere-engine" ANYWHERE_DEVICE_BIN="$RUST_BIN_DIR/anywhere-device" \
  npm --prefix backend test -- src/services/side-chat.test.ts src/routes/sessions.side-chat.test.ts src/routes/sessions.side-chat.engine.test.ts src/routes/sessions.side-chat.close-active.engine.test.ts src/routes/sessions.batch.test.ts src/services/browser-archive-lifecycle.test.ts src/services/browser-settings.test.ts
```

覆盖未发直接关闭、首发/续聊配置完整性、创建和消息幂等、部分成功与迟到回执、关闭确认/删除失败、完整身份与回退失效、批量/后台归档清理、终端和浏览器释放、所属侧聊永久删除及删除回包丢失后的收据重放。本地草稿和 file tab 元数据删除失败保留不可渲染的持久清理目标；重试或恢复布局继续清理，不将已删除 Session 恢复成可见 tab。

真实 Rust Engine 集成覆盖侧聊工具仍出现在模型清单中、`full_access` 加显式 `allow` 仍无法派遣子代理、模型读到四个子代理工具的侧聊拒绝原因，以及 `WaitMailbox` 仍可正常调用。close-active 集成等待 host 主/子代理和侧聊处于 running，追加未读输入后归档，验证 host/side 都带 `close_active: true`、资源清理回执和重试。`server.allow_archive_delete` 仍是提前永久删除的部署前置条件。侧聊在首条消息的普通创建请求内由产品后端按 F-09 复制正文和工具批次，省略源助手的推理与 provider continuation，以及源摘要的 journal 坐标；打开面板没有任何接口调用，不发消息就不存在背景副本或票据。复制的背景原文不离开产品后端：客户端携带 `background_messages` 或 `metadata` 的侧聊创建被拒绝，超大背景在引擎写入前拒绝。真实独立创建、同 request_id 重放、撤销与级联拒绝均在隔离库验证。

桌面默认 Node 测试覆盖 browser suspend/restore 与永久 retire 的区别：归档清空页面、Worker 和旧 generation，恢复只允许新资源；真正删除不能 restore。新增 helper 的真实 HTTP 回归通过上面的后端入口执行。

真实布局与滚动专项使用后文声明的匹配 Playwright 和本轮独立源码服务，所有 API/SSE 均为隔离 fixture：

```sh
CHAT_TEST_URL=http://127.0.0.1:19002 npm --prefix frontend run test:browser:side-chat
```

该入口验证实际 ChatView 首发、侧聊自身主时间线、主对话 Fork 默认可见且侧聊显式隐藏、来源按钮/折叠工具定位、三次贝塞尔与双层端点、双方滚动/resize 后的几何和裁剪、回退失效、关闭与归档清理。`forkSession.test.ts` 通过真实 SFC 编译产物和 Vue prop 解析验证 Fork 开关的省略／显式关闭／显式开启，`sideChatPanel.test.ts` 验证侧聊传入 `false`；默认包级测试不要求 Playwright。本轮涉及实际几何变更时补跑此专项，并与默认验证分别报告。

<a id="browser-script-manual-and-thumbnail-retirement-regression"></a>

## 浏览器脚本、说明书与缩略图退役回归

接口和支持边界见 [浏览器脚本接口](../guide/browser-script-api.zh.md)。浏览器 MCP 仅公开 `js`；真实每调用 Worker、对象 API、主进程命令分发与技能附件必须一起验证，不能只检查工具名称。`desktop build` 会执行 `sync-browser-manual.cjs --check`，生成附件需先用 `node desktop/scripts/sync-browser-manual.cjs --write` 同步。

本轮引擎新增 HTTP `mcps[].timeout_s` 和逐请求取消契约；先在同级引擎完成 `test:env`、`check`、完整 `npm test` 并稳定 SDK，再执行产品构建／测试。内置浏览器顶层 `timeout_s: 150` 覆盖脚本最大 120 秒与传输余量，其他 MCP 仍保留引擎 30 秒默认值。

以下入口已由默认测试自动收集：

- `desktop/test/browser-script-runtime.test.ts`：真实 Worker 的 fresh realm、受控 bootstrap／imports、输出、循环／异步超时、取消、scope 与迟到 RPC。
- `desktop/test/browser-script-api.test.ts`：真实 facade、跨 realm JSON／RegExp／函数、完整说明书工作流、viewport／图片／finalize。
- `desktop/test/browser-script-page.test.ts`：隔离 Electron 的真实 DOM／CDP，严格唯一目标、角色名称、开放 Shadow DOM、跨站 OOPIF、trusted 输入与取消后队列恢复，不依赖 Playwright。
- `desktop/test/browser-script-mcp.test.ts` 及既有 MCP／bridge／autofill 测试：真实 HTTP → Worker → facade → 主进程，跨 POST 取消、绑定隔离、断连、账号失效和凭据脱敏。
- `frontend/tests/browserFocus.test.ts`、缩略图退役及通用 frame 测试：明确焦点请求的前台会话限定、异步标签事实到达、后台请求不重放；聊天不挂载缩略图。

主进程 guest ready 默认不启动预览 timer／采帧。`browser-guest-preview.test.ts` 保留显式 previewStart 与 Agent 截图／viewport lease 优先级、恢复、销毁和 timeout 的有效契约。

后端 `engine-session-context.test.ts` 的真实脚本绑定夹具会自行把 desktop 源码编译到 `desktop/node_modules` 下唯一临时目录，测试后回收，不依赖固定 `desktop/dist` 或本机源码旁的 `.js`。技能／资源测试同时验证 bridge、token、enabled 的可用性、同名用户资源优先级、真实 js schema，以及 API/reference 整树部署。

原生完整桥接仍运行 `run-browser-app.cjs` 与 `run-browser-scope.cjs`。发布包检查增加 Worker／manifest／技能附件存在性；没有运行真正打包入口时必须单列，不以 Node 或源码测试宣称 DMG 验收完成。

<a id="model-runtime-parameter-regression"></a>

## 模型运行参数回归

工具结果预算的产品默认值为 **2%**，百分比编辑范围为 **1%–5%**；固定 Token 模式及数值类型不变。唯一产品规则位于 `backend/src/services/runtime-context-defaults.json` 与纯 TS `runtime-context-policy.ts`，前端复用同一规则。新写入超过上限（例如 `6%`）必须在任何数据库写入前原子拒绝；已有超限整数百分比在有效读取、列表回显和实际下发时统一限制为 `5%`，以 `tool_result_limit_adjusted` 明确提示，未确认前不迁移或改写真实数据。成功保存规范值后清除提示，失败回滚保留提示。根配置字段显式 `null` 是清除为产品默认 `2%`；子代理片段的缺省或 `null` 不注入默认值，继续继承父级合法百分比或固定 Token。引擎通用的 10% 默认不变，产品主请求明确下发 `config.context.tool_result_limit: "2%"`，不能靠省略字段让引擎继续使用 10%。

`runtime-context-policy.test.ts`、`agent-service.test.ts` 与 `sessions.config.test.ts` 覆盖产品规则、legacy 无写入读取、完整替换语义、原子拒绝及真实 SDK → engine normalize/restore/derived 的主子继承。

运行配置的 `max_iters` 和 `max_running_subagents` 默认均为 `null`（不限）；首次开启分别使用 2000 和 10。关闭开关提交 `null`，当前账号草稿保留最近数值，重新开启恢复该数值；关闭期间保存其他字段仍提交 `null`。清空已开启的数字框分别恢复 2000/10；“恢复初始设置”将两项保存为 `null`，并重置显示草稿为 2000/10。刷新后以服务端保存的启用/关闭状态和数值为准，关闭期间的显示草稿不单独持久化。显式自定义值（例如 500 轮）继续保留。运行时长仍默认 86400 秒（24 小时），模型重试、网络超时和输出停滞超时分别初始化为 10、120 秒和 180 秒。

子代理并发按“任务尚未终局”的名义活动状态在派遣和空闲唤醒入口检查：阻塞、等待继续计入，同一子代理只计一次；满额新请求直接返回 `subagent_capacity_exceeded`，没有创建/投递副作用。活动目标追加消息不增加名额；已接受任务的恢复和故障接手不因该限制排队，不新增排队 SSE。引擎 `test_subagent_running_limit.py` 覆盖上述入口行为、活动集合与 SQLite/PostgreSQL 一致性；执行租约仍只处理单代理执行权，不在挂起恢复时检查活动上限。

`backend/src/routes/sessions.config.test.ts` 覆盖 update → storage → list → SDK：默认/显式 `null`、首次开启值、自定义值、切换与恢复，以及非法字段不得部分更新 context 或其他限制。并发上限只下发引擎顶层 `config.max_running_subagents`，不进入 `budget` 或 `subagents[]` 定义；最大轮数映射为 `budget.max_steps`。同文件继续覆盖 `model_output_idle_timeout_s` 向主模型、显式子模型及 reviewer 透传、独立网络超时及非法输入原子拒绝。`backend/src/services/runtime-policy.test.ts` 覆盖可空限制、正整数/安全整数/正有限秒校验（含 JSON 无法表达的 NaN/Infinity），以及真实 SDK 序列化 → 引擎 normalize/restore/derived 的配置保留。

前端 `runtimeSettingsState.test.ts`、`runtimeSettings.test.ts` 与 `runtimeAutosave.test.ts` 由默认入口自动收集，覆盖默认不限、2000/10 首次开启、清空、开关保留最近值、非法输入及保存失败回滚、恢复初始值、重载和串行保存不丢值。无需新增入口，可独立于引擎 SDK 重建定向执行：

```sh
node frontend/tests/run.mjs runtimeSettingsState.test.ts runtimeSettings.test.ts runtimeAutosave.test.ts
```

现有 `runtimeRetries.browser.mjs` 经真实设置页和隔离 API 夹具验证上述交互、刷新和键盘说明；工具模式中文为“固定值 / 百分比”，标题、模式切换和编辑区分层。几何检查覆盖中英文与 360/480/768/1280px、固定 token 输入和百分比 1/2/5 的显示/保存一致性、模式切换与数值/滑块间距，以及三个限制开关的不限/数字状态、共享边框、无重叠/溢出。沿用下文浏览器环境，在引擎契约与 SDK 产物同步完成后再执行后端及浏览器回归：

```sh
npm --prefix backend test -- src/services/runtime-policy.test.ts src/routes/sessions.config.test.ts
node frontend/tests/runtimeRetries.browser.mjs
```

<a id="session-archive-restore-and-early-deletion-regression"></a>

## 会话归档、恢复与提前删除回归

归档/恢复必须先获得引擎确认，再更新产品目录。引擎不可用时，用户可另行确认仅移除产品引用；这不是归档或远端删除，两个列表都不再展示，也不能撤销。单个和批量归档都调用 SDK `archiveSessionNext({ session_id, request_id, close_active: true })`，由引擎同一会话事务自动收尾主、子代理、执行权、在途投递与后台进程登记；产品不单独强杀系统进程、不把遗留登记留给用户手工清理。`sessions.batch.test.ts` 经真实路由、中间件与 SDK facade 检查模式透传、正确会话/连接归属、幂等重试、失败不提交以及恢复不触发收尾；原子收尾、并发准入和失败回滚由引擎相应场景证明。

永久删除仅允许已归档会话，产品通过 `deleteSession` 获取并持久保存回执后执行本地清理。回执缺失时保留产品目录项，批量操作只移除服务端确认的成功行。默认归档保留期由引擎定义为 7 天；后端内嵌运行时与桌面 YAML 显式开启 `server.allow_archive_delete`，不重复定义保留期默认值。

后端默认 Vitest 套件的 `src/routes/sessions.batch.test.ts` 保留真实 Route → 会话上下文中间件 → SDK facade → 隔离 SDK stub，检查单会话 `id`、跨连接与用户隔离、失败不更新目录，以及引擎成功后产品提交失败的安全重试；请求闸门覆盖归档期间的迟到状态、提示词兜底与事件流。`sessions.scanroot.test.ts` 覆盖终端/删除锁，`local-launch-order.test.ts` 与桌面的 `desktop-config.test.ts` 同时检查两种启动方式启用提前删除。

前端默认入口自动发现 `sessionArchiveActions.test.ts`，覆盖真实归档组件与侧栏处理器；`batchResults.test.ts`、`engineSessionRouting.test.ts`、`routeSessionOwnership.test.ts`、`sessionMetadataVisibility.test.ts`、`sessionStatusMerge.test.ts` 覆盖成功回执、部分失败、归档内容不可路由和状态隔离。已有 `archivedSessions.browser.mjs` 和 `sessionStatus.browser.mjs`（调用 `sidebarSessionActionsChecks`）覆盖归档页恢复/永久删除及侧栏归档成功后的离开行为，不新增独立浏览器入口。浏览器专项仍使用下文声明的独立 Vite 与 `PLAYWRIGHT_MODULE`，不访问真实 profile。`engineConnections.fixture-server.mjs` 的 API 夹具只服务本轮构建页面，可供内置浏览器隔离检查，不代理生产后端；`engineFixtureServer.test.mjs` 验证夹具回执与失败不改状态。此类人工运行时检查与自动 Playwright 回归分别报告。

<a id="single-pass-scrolling-of-sidebar-session-titles"></a>

## 侧栏会话标题单次滚动

会话被选中或鼠标悬停在会话行上时，溢出的标题先停留 800ms，再以 40 CSS px/s 向左滚到末字并停住。悬停时按扣除操作按钮及渐变后的可见宽度判断溢出，因此平时完整显示、悬停后末字被遮挡的标题也会滚动。悬停本身不切换会话。鼠标移出未选中的行时标题复位，仅被操作区遮挡的选中标题在操作区隐藏后恢复完整显示。如果行内焦点仍让操作区可见，标题继续保持可读的滚动位置。再次悬停可以重播。悬停期间选中同一行会保留滚动进度。滚动终点为操作按钮及其左侧 18px 渐变留出空间，行高和按钮位置保持稳定。短标题保持静止，系统开启减弱动效时使用静态省略，键盘聚焦时仍可查看完整标题。鼠标悬停会话行时仅在行内滚动标题，不弹出完整标题提示。

`sessionTitleScroll.test.ts` 和 `sidebarSessionRow.test.ts` 由默认前端测试发现，覆盖暂停／恢复、选择／取消、重命名、字体／尺寸重测、相同几何与状态轮询不重启、motion 偏好动态切换及卸载清理。定向入口：

```sh
node frontend/tests/run.mjs sessionTitleScroll.test.ts sidebarSessionRow.test.ts
```

`sessionStatus.browser.mjs` 检查会话标题前的小图标与外圈留白、普通状态下的淡中性色圆环、未读时的主题色圆环，以及运行时沿外圈转动的高光。减少动态效果时显示完整静态圆环。图标悬浮提示按会话绑定显示引擎身份，覆盖本机、远程、连接记录缺失、未归属历史、窄窗口和键盘操作。

侧栏以会话里还有没有工作、需不需要用户处理来显示状态。主代理或子代理仍在执行时显示「运行中」，包括 `WaitMailbox` 等待子代理回报、AI 审批和自动处理。引擎声明有人需要答复提问或审批时，侧栏显示对应的待处理状态。答复后仍有工作时恢复「运行中」。浏览器回归覆盖这两类等待，前端定向用例覆盖子代理单独变化和迟到轮询。实时更新按会话观察快照的版本接收，因此只有子代理变化时也能更新侧栏。

`sidebarTitleScrollChecks.browser.mjs` 由 `sidebarSessionActionsChecks` 调用，随 `sessionStatus.browser.mjs` 执行。它用 `reducedMotion: 'no-preference'` 的独立页面挂载真实会话行，验证 800ms 延迟、40px/s、单次停留、200/280/420px × 明暗主题下的末字 Range 与按钮／18px 渐变边界、hover/focus 无重排、轮询与重命名、reduced-motion 和卸载。原 actions fixture 仍默认 reduce。使用已声明且可启动的 Playwright 缓存和独立源码服务。

```sh
CHAT_TEST_URL=http://127.0.0.1:19186 npm --prefix frontend run test:browser:serve -- --port 19186
# 另一 shell：按“浏览器环境和服务”显式设置匹配 PLAYWRIGHT_MODULE / PLAYWRIGHT_BROWSERS_PATH
CHAT_TEST_URL=http://127.0.0.1:19186 node frontend/tests/sessionStatus.browser.mjs
```

浏览器启动缺缓存时必须报告此专项未验证，不通过下载、替换 launch 参数或其他渲染环境绕过。

<a id="local-launch-identity-sharing-regression"></a>

## 本地启动身份共享回归

同一 profile 内，桌面与后端共用 `@anywhere-code/local-engine-identity` 的单条原子记录 `engine/local-identity.json`；开发默认 profile 为当前用户主目录下的 `~/.anywhere-code-dev`，打包 App 为 `~/.anywhere-code`，彼此隔离。master key 的 `kid` 固定为 `product`，不自动采用分拆历史格式。

纯 CJS 回归无需 SDK 构建或引擎运行环境，覆盖原子发布、并发初始化、权限与历史/损坏/链接拒绝：

```sh
npm --prefix shared/local-engine-identity test
```

真实产品消费者的 `backend/src/services/engine/local-launch-order.test.ts` 已纳入后端默认测试。它只替换 SDK 执行与操作目录，保留真实桌面配置、后端 runtime 和共享 owner，使用临时目录验证两种启动顺序和二者重启后的相同 transport/master/kid。`desktop/test/desktop-config.test.ts` 检查 YAML/环境注入；默认 package 套件中的冷包测试验证共享 CJS 与类型声明随 tarball 安装，包内不依赖源码链接。所有测试只使用临时 profile。

真实后端入口回归 `backend/src/services/engine/backend-entry.integration.test.ts` 已纳入默认测试：从 `src/index.ts` 启动真实 SDK Runtime 和引擎，不设置首次初始化开关，验证全新目录首次启动、同根重启、失败启动留下的空 profile，以及缺失、损坏和链接身份的拒绝。文件系统初始化资格在启动写入前取样，产品库历史在发布本地身份前检查；启动脚本不创建数据目录或生成密钥。

`backend-local-history.integration.test.ts` 同样经过真实入口：成功注册但尚无会话的临时 profile，在整个 `engine/` 丢失或变空后必须退出 1，不新建 `local-identity.json` 或引擎运行文件，且本地注册记录、连接、加密凭据和保险箱密钥保持不变；仅有手动远端连接及其 vault 的 profile 仍可首次初始化本地身份。`local-profile-initialization.test.ts` 补充未收到注册响应时的本地预留、仅存本地连接、其他 owner 与 removed 状态的保护，并保留旧 sessions/product_credentials/product_credentials_history 的判定。当前本地证据限定为 `engine_local_registrations` 或 `engine_connections.kind='builtin_local'`；vault 通过所属连接确定本地属性，不将整张凭据表一概视为本地历史。三者均由后端默认入口收集，且只使用临时 profile/库。可定向执行：

```sh
npm --prefix backend test -- src/services/engine/backend-entry.integration.test.ts src/services/engine/backend-local-history.integration.test.ts src/services/engine/local-profile-initialization.test.ts
```

启动脚本的真实进程契约 `backend/src/dev-launcher.test.ts` 也由默认测试收集：以临时仓库和 fixture npm 验证参数、环境传递、默认开发根、help/错误参数，以及启动器不创建 profile、不运行初始化命令、不影响无关进程。应用开发入口 `tools/dev.mjs` 仅在收到本轮后端匹配的明确就绪事实后启动前端；普通启动日志、其他启动轮次、初始化失败和超时均不能放行。测试同时覆盖失败 watcher、取消、退出与本轮后代进程回收。

`backend/src/dev-launcher.test.ts` 使用 fixture Cargo 验证引擎预构建。`ANYWHERE_ENGINE_BIN` 指向同级引擎仓的标准 Debug 产物时，启动器先用 `--locked --offline` 和 `RUSTUP_AUTO_INSTALL=0` 增量构建 Engine 与 Device，再启动后端。指定 Release、其他位置的二进制或未指定二进制时，启动器跳过预构建。

启动脚本和源码打包共用 Cargo 预检。优先探测 `PATH` 中的 Cargo。如果未显式配置其他 Rust 工具链，依次尝试引擎仓的 `.harness/cargo`，以及用户 Rustup 目录中已安装、与引擎 `rust-toolchain.toml` 锁定版本一致的工具链。预检只使用本机现有工具链。开发入口在预检或预构建失败时以状态码 2 退出，并保留旧产物。打包入口接收已构建的原生清单时，继续验证该清单及对应二进制。

<a id="package-level-tests-builds-and-static-checks"></a>

## 包级测试、构建和静态检查

下列各项是默认“产品全绿”的必需范围，以逻辑、状态机、协议和隔离集成为主；不要求安装或启动 Playwright。对话区域重点覆盖事件归约、分组、稳定身份、流式转持久化、历史分页、审批、恢复以及滚动目标计算。真实布局、动画、滚动几何或 Electron 隔离有相关改动时，另跑后文对应的既有运行时回归；只有明确验收全部现存入口时才扩展到全部浏览器套件。不要新增 Playwright 依赖作为日常测试前置条件。

命令失败保留错误及真实退出码，修复后复跑完整所属入口。引擎验证完成且共享 SDK 冻结后，设置 `ANYWHERE_ENGINE_BIN`、`ANYWHERE_DEVICE_BIN` 为同轮产物的绝对路径。下列 macOS 主树命令使用 `PRODUCT_VERIFY_ELECTRON_DIST`（传给 `ELECTRON_OVERRIDE_DIST_PATH`）指向 Electron `dist` 根目录：`desktop/node_modules/electron/index.js` 会按 `path.txt` 拼接相对可执行路径（macOS 为 `Electron.app/Contents/MacOS/Electron`），因此不得指向 `Contents/MacOS`；执行前须用 `ELECTRON_OVERRIDE_DIST_PATH="$PRODUCT_VERIFY_ELECTRON_DIST" node -p "require('./desktop/node_modules/electron')"` 预检解析输出为实际可执行的 Electron 44.4.4 arm64 二进制。独立 `test:app` 在已配置 Electron `path.txt` 和 `dist` 的隔离副本运行。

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

- 后端 `test` 与 `test:unit` 使用同一 Vitest 套件。实际引擎测试启动所选 Rust 工件，数据库与服务由夹具隔离，模型流量使用本地模拟器。单次运行后端全套。
- 前端 `test` 已包含所有 `*.test.ts` 和其声明的 `.mjs` 检查。全量时不要设置 `RUN_MJS_TESTS` 缩小范围。
- 桌面 `test` 已包含 package 测试，无需重复；`npm --prefix desktop run test:package` 包含 `desktop/test/electron-cache.test.mjs`，也可用 `node --test desktop/test/electron-cache.test.mjs` 定向运行。该回归实际读取临时缓存 ZIP，覆盖未设置摘要、匹配及大小写规范化、错误摘要与非法格式在复制前拒绝；不下载 Electron、不执行打包。桌面 Electron 测试使用现有可执行文件。不要运行 `rebuild:native` 来准备系统 Node 测试，它会切换后端 SQLite 原生 ABI。
- 前后端 lint 的 warnings 和构建提示必须如实列出；退出 0 不等于零警告。`format:check` 是独立格式检查，不以全仓格式化代替缺陷修复。

<a id="desktop-startup-and-keystroke-storage-regression"></a>

## 桌面启动与按键存储回归

APP 启动、取消与分阶段计时见 [启动性能](../guide/app-startup.zh.md)，当前 profile 的 SQLite KV 与一次性 JSON 导入契约见 [桌面存储](../guide/desktop-storage.zh.md)。`desktop test` 自动收集 `startup-main`、`startup`、`web-storage` 和 `branding` 的 Node 回归；`desktop test:app` 中的 `run-storage-edit.cjs` 使用隔离 Electron profile 验证真实 contextBridge、持久化失败门禁及重启恢复，不操作真实用户数据。

前端 `appStorage`、`composerDraftCacheRaces` 和 `authStore` 的纯逻辑回归覆盖 canonical 读取失败不得降级为空值、清除失败不得报告持久化成功，以及读取失败后不得执行覆盖性合并写入。这些检查由前端默认 `test` 自动发现。

<a id="session-catalog-startup-and-refresh-regression"></a>

## 会话目录启动与刷新回归

会话目录的纯逻辑回归已纳入前端 `test` 自动发现入口（`*.test.ts`），可单独执行：

```sh
node frontend/tests/run.mjs engineSessionRouting.test.ts routeSessionOwnership.test.ts sessionMetadataVisibility.test.ts sessionCatalogPolling.test.ts sessionBindingDto.test.ts authStore.test.ts listCache.test.ts sessionStatusMerge.test.ts
node --test frontend/tests/engineFixtureServer.test.mjs
```

覆盖单会话归属查询不依赖目录、首批 200 条立即展示后仅最终完整快照再次发布、超过 5000 条历史完整加载，以及经过真实 `sessionsCache.get()` 和 metadata reconcile 的 5000/10000/20000 条 ID 读取计数线性回归；同时覆盖跨账号/连接旧页隔离、分页期间版本变化重试、版本不变不重传、可见窗口每 5 秒检查其他客户端改动，状态读取独立进行、状态批次最多四路并发与部分失败保留。

sidebar 使用独立的 `GET /sessions?paging=cursor&limit=200` 读面，按 `pinned DESC, updated_at DESC, id DESC` 返回 `has_more` 和 `next_cursor`，不执行逐页 COUNT/OFFSET；原 offset/total 读面保留给其他消费者。`updated_at` 保存最近会话活动水位，元数据接口同时以 `last_activity_at`（ISO 8601）明确回显；置顶优先，同级按活动时间排序，侧栏时间使用同一字段。重命名、归档、工作目录等元数据编辑不推进活动时间。排序时间来自引擎批量状态，取主代理最近一次对话输入首次受理时间与最近一次 Run 启动时间中的较晚者。运行中插话和主动压缩计入对话输入。后台事件唤醒主代理时，以新 Run 的启动时间推进。5 秒状态轮询覆盖目录中未打开的会话，并返回已持久化的 `updated_at`，前端合并后直接重排，旧目录和迟到状态不得让时间回退。现有数据库无需补列或重建，历史 `updated_at` 作为初始水位保留，后续真实活动继续推进。包含末尾 `id` 的 `idx_sessions_owner_cursor` 索引由 `backend/src/db/baseline.sql` 在新库初始化时与全部表、索引和触发器一次创建。

纯 SQLite 规模回归已纳入后端 Vitest 自动入口，不导入 SDK 或启动引擎，可独立检查真实查询候选行数、执行计划及同时间戳/置顶边界：

```sh
npm --prefix backend test -- src/db/session-catalog.test.ts
```

该测试经生产 cursor 读函数执行 5000/10000/20000 条目录，通过 SQL 观察函数统计候选行访问，并断言完整索引 seek、无临时排序、无 COUNT/OFFSET；同时覆盖每页 1/7/200 条的 owner/connection/legacy 完整性。

共享浏览器会话读面由 `frontend/tests/fixtures/sessionCatalog.mjs` 提供，现有共享 server 与分散 mock 均以真实请求路径调用它，提供严格单会话 404、connection/legacy 筛选、分页 total 和不受已读游标影响的版本。已登记的 `sessionCatalogPolling.test.ts` 与 `engineFixtureServer.test.mjs` 检查该构造器与实际隔离 HTTP 读面。

构建稳定后，按后文浏览器环境设置 `PLAYWRIGHT_MODULE`、`CHAT_TEST_URL`，重点执行：

按后文配置匹配 Playwright 和独立源码 Vite。两个入口均使用本轮构建的 `frontend/dist`。示例中的 19002 是已启动的独立 Vite，19193 由引擎专项用作空闲回环端口。

```sh
CHAT_TEST_URL=http://127.0.0.1:19002 node frontend/tests/firstScreenLoading.browser.mjs
CHAT_TEST_URL=http://127.0.0.1:19193 npm --prefix frontend run test:browser:engines
```

`firstScreenLoading` 检查侧栏目录首批被阻塞时，单会话归属及聊天首屏仍完成。`test:browser:engines` 核对浅深主题下「添加引擎」弹窗的鼠标与键盘焦点、1px 内描边与字段校验。隔离 API 对带片段的地址返回 `ENGINE_ENDPOINT_INVALID`，弹窗只高亮地址并保留草稿。带端口和路径前缀的合法地址在保存后完整保留。请求审计脱敏，凭据编辑器关闭后截图。

引擎专项核对首页紧凑配置栏、按账号记忆、已选连接的电脑或云朵图标、失败保留原值、旧回执隔离和历史导航按固定绑定打开。侧栏按项目汇总账号的会话。引擎设置卡片用于管理连接和图标颜色，添加后仍停留设置页并保留首页偏好。创建显式提交 `connection_id`，已在途的 A 创建与首发沿用原归属，即使首页改选 B。

添加、编辑和停用覆盖独立的配置下发与本机接入授权。等价地址或改名保留授权。规范地址变化先复验目标，恢复配置下发需用户明确确认或在首页显式选择。设备设置按内置视角显示绑定其他连接的 WS 归属。引擎设置页验证按连接观察、本机开关、失败后人工重试以及窄屏布局。`POST /api/engine-connections/device-host/selection` 是只读状态流，关闭它仅释放观察。

```sh
node frontend/tests/run.mjs engineConnectionForm.test.ts engineConnectionEditor.test.ts engineConnectionsApi.test.ts engineSharingSettings.test.ts engineSessionRouting.test.ts engineDirectory.test.ts engineSwitcherCard.test.ts
npm --prefix backend test -- src/routes/engine-connections.test.ts src/db/engine-connections.test.ts src/routes/local-device-registration.test.ts
```

`src/routes/local-device-registration.test.ts` 以临时凭据库核对注册前只读行为、owner、新旧内置连接边界、授权撤销和免登录 HTTP。浏览器场景使用隔离 API、状态流和 HTTP 工作区夹具，实际 Chromium 1194 验收待执行。

`engineConnections` 的终端读面断言必须具备真实实例恢复前提：新建平铺终端页尚无自身 PTY，展示工作目录选择时不请求 `/api/terminals/*`；不能仅因进入聊天页就要求发生 `/api/terminals/list`。该入口先经真实 UI 创建终端页，再为它的稳定实例 ID 写入隔离的失效 PTY locator，刷新后保留正向列表断言，严格检查请求使用所属产品会话 ID。服务端返回空目录后必须清除旧 locator、回到工作目录选择，不创建、观察或终止 PTY。不能删除列表覆盖、直接 fetch 冒充组件行为或放宽生产实例归属守卫。

后端定向入口在 SDK 产物稳定后运行。

```sh
npm --prefix backend test -- src/routes/sessions.status.test.ts src/routes/engine-session-context.test.ts src/db/index.test.ts
```

检查 owner 目录 revision 随元数据事务提交、回滚不递增、绑定／归档／标题更新和用户隔离。已读游标保持目录版本，列表绑定查询数保持固定。metadata 路由只读取授权目录数据。目录版本的 SQLite 触发器在新库初始化时创建。首次读取全量目录，后续仅在 owner 版本变化时分页重取。可见窗口每 5 秒检查版本，恢复可见或获得焦点时立即检查。引擎状态独立轮询，混合健康状态只在失败分组报告不可用。

[启动升级](#product-database-startup-upgrade)覆盖未知库拒绝和原库保护。`reverse-device-vault.test.ts` 使用绕过正常启动的缺表夹具，确认缺 `engine_reverse_devices` 时握手前返回 `PRODUCT_DB_SCHEMA_MISMATCH`，且保持原 schema。`deviceHostRetry.test.ts` 核对错误提示与人工重试边界。

`archivedSessions.browser.mjs` 覆盖明暗主题、owner 聚合、按引擎筛选、绑定图标、键盘菜单、勾选范围及恢复和删除回执。目录尚未读完时可展示首批数据，完整目录读完后才允许全选、恢复和永久删除。`workspaceSelection.browser.mjs` 核对首页紧凑配置栏、目录选择和项目编辑，以及已有会话按固定连接读取和提交目录。两者已登记在 `frontend test:browser`。定向运行时使用同一个空闲回环端口上的隔离源码 Vite。

```sh
node frontend/tests/archivedSessions.browser.mjs
node frontend/tests/workspaceSelection.browser.mjs
```

<a id="no-project-work-location-for-a-new-session"></a>

## 新会话无项目工作位置

新会话工作位置第一项为“设备名 · 无项目”，设备名可单独打开设备选择。其余条目沿用项目选择和新建项目流程。首页按所选连接过滤设备，已有会话按自身连接过滤。状态轮询保留已选设备。远程引擎使用本机要求该连接的 `local_device` 已开启、反向通道就绪及宿主范围可用。HTTP／HTTPS 设备可直接使用，导入的 WS 设备沿其签发连接使用。

<a id="local-channels-legacy-direct-ssh-and-pinned-http-mcp"></a>

### 本机通道、遗留直连 SSH 与固定 HTTP MCP

远程连接的 `local_device` 默认开启，与 `configuration_snapshot` 独立。默认 owner 在后端启动时恢复本机通道。其他账号首次发出可解析目标的认证请求时触发恢复，请求按当时的状态处理。登出保留已存授权。关闭开关只断开该连接的反向通道，Runtime、任务和 PTY 继续运行。人工重试先复验已存目标和凭据。明确复验失败后等待人工重试，启动或首次使用的暂时失败按冷却策略复验。换目标、关闭授权、终局失败与旧回执均有定向用例。

`POST /api/engine-connections/device-host/selection` 只观察指定连接，返回 `connecting`、`ready` 或 `error`，省略密钥和端点。关闭观察流释放订阅。本机反向 WS 的连接授权由 `local_device` 独立管理。`deviceHostRetry.test.ts` 使用真实 Home 控件核对账号和连接范围。

远端回合的内置 `anywhere`、`anywhere-browser` 由生产方声明固定 `device=local`。全部工作区都由直连 HTTPS 设备提供时省略这两项桌面内置工具，用户显式配置的设备引用继续生效。其他远端回合按需要补齐内置工具引用的设备。

定向入口核对 owner 边界、只读观察及心跳、SSH claim、项目中的跨引擎目录引用及 `DEVICE_NOT_AVAILABLE`。当当前连接不可访问提交的目录时，产品在调用引擎前拒绝。混合会话状态按已授权连接分组，健康组仍保留执行结果。

```sh
npm --prefix backend test -- src/services/engine/backend-context.reverse-channels.test.ts src/services/engine/reverse-device-host.test.ts src/services/engine/reverse-device-host.ssh.test.ts src/routes/device-host-selection.test.ts src/routes/device-availability.test.ts src/services/device-availability.test.ts src/routes/devices.ws.test.ts src/routes/engine-session-context.test.ts
node frontend/tests/run.mjs deviceHostSelection.test.ts deviceHostRetry.test.ts deviceStatusCache.test.ts workspaceSelection.test.ts sessionStatusMerge.test.ts
```

`reverse-device-selection.integration.test.ts` 使用 Rust Engine、Rust Device、回环 HTTP／TLS 代理及临时证书，核对按连接导出、导入去重、目录读回、代理路径前缀、WebSocket 握手、心跳及瞬断恢复。关闭观察只释放订阅。撤销本机接入授权会关闭对应通道。物理反连、文件访问和授权撤销的实测见 [真实 Rust smoke](#source-backend-and-rust-engine-smoke-tests)。公网代理与部署证书需在对应环境验收。

产品后端/前端/桌面完整 tests/build/lint 在引擎验证完成且共享 SDK 产物稳定后由统一验证者串行执行。

设备目录定向使用隔离数据库和 SDK 的 HTTP stub。WS 覆盖离线保存、短 UID 和冲突、目标变更后重填令牌、同一引擎地址下的 product 隔离、令牌封装，以及迟到探测结果失效。设备目录预设和 Agent 环境变量也验证设备归属。服务层回归验证令牌封装的账号、行 ID 和目标绑定。

```sh
npm --prefix backend test -- src/routes/devices.ws.test.ts src/routes/devices.ssh.test.ts src/routes/agent-device-env.test.ts src/services/ws-device.test.ts src/services/device-definition.test.ts
```

无项目创建通过 `standalone_device_id` 表达设备选择，与项目或显式工作目录互斥。后端在该设备的 `root_path/workspaces/{随机短ID}` 下创建目录；会话、引擎归属与具体目录绑定一起提交，成功响应返回 `workspaces` 和 `active_workspace_id`。目录创建失败保留绑定，同一创建请求的重试或并发调用复用该绑定；不清理目录中的用户文件。首条 chat 可省略工作目录 override，后续 metadata 恢复同一目录。

后端 `src/routes/sessions.standalone.test.ts` 已由默认 Vitest 入口自动收集，覆盖本机/HTTP 设备、Windows 路径、并发与失败重试、凭据拒绝不影响产品登录、设备归属/启用/配置校验、远端共享授权和禁止改绑。

`src/routes/ws-device-files.test.ts` 使用临时 SQLite、回环 Rust Engine 和真实 WS Runtime。SDK 的 `AnywhereClient.wsDevice` 按该设备的来源引擎接入。普通设备操作在 owner 范围校验唯一可用的同地址、同 product 连接与配置共享授权。会话建目录沿用请求捕获的连接。

回归覆盖会话目录创建与重试、列目录、stat、范围读取、上传、移动和删除。常用目录读取核对真实设备 OS、用户目录、独立数据根、离线状态和按需探测。Git 查询使用临时测试仓库核对仓库根、提交、分支及未提交变更数。授权断言覆盖仅文件设备、不可用工作目录、来源缺失或歧义、跨产品、跨用户、撤销共享和 PTY 不支持。

```sh
npm --prefix backend test -- src/routes/sessions.standalone.test.ts src/routes/sessions.workspaces.test.ts src/routes/engine-session-context.test.ts
ANYWHERE_ENGINE_BIN=/absolute/path/to/matching/anywhere-engine \
  npm --prefix backend test -- src/services/engine/backend-entry.integration.test.ts src/services/engine/reverse-device-selection.integration.test.ts src/routes/ws-device-files.test.ts
```

Rust 集成夹具为后端进程配置临时 profile、隔离的 home 与回环监听器。`ANYWHERE_ENGINE_BIN` 使用配套 Rust 产物的绝对路径。改用 Rust 夹具后的结果由联合验收记录。

前端 `workspaceBinding.test.ts`、`workspaceBindingStore.test.ts`、`workspaceSelection.test.ts` 和 `fileTreeLifecycle.test.ts` 由默认 `test` 自动发现。工作区必须使用引擎明确声明的设备和目录；有效 inventory 为空时不再用上一设备拼接新的 cwd。与 `projectAgent` 既有读取边界一致，没有 workspace identity 表示尚无位置声明，保留已授权 metadata 和 pending，不能仅凭匹配 requestId 将它当作位置确认。有 identity 但缺可用设备的显式 unknown 才进入现有仲裁：未匹配提交 ACK 时保留用户尚未确认的完整选择，包括尚未进入 inventory 的手填目录；无 pending 或匹配 ACK 后应用空绑定，清空当前目录，文件树和 Git 不得向猜测的设备发起读取。旧目录的迟到结果不得恢复文件树；同会话显式打开的文件标签继续保留自身 device/path、dirty 内容和保存位置。

真实页面跨首页、创建、首发、跳转/刷新和续聊的回归使用隔离 API 夹具，不连接真实 profile。`chatPermission.browser.mjs` 调用的 `modelWorkspaceChecks` 同时严格断言未知工作区不产生文件/Git 请求。按后文浏览器环境设置 `PLAYWRIGHT_MODULE` 和本轮独立 Vite 的 `CHAT_TEST_URL` 后执行：

```sh
npm --prefix frontend run test:browser:standalone-workspace
```

<a id="user-message-and-run-footer-timestamps"></a>

## 用户消息与 Run Footer 时间

两者共用 `view/panelViews.ts` 的 `clockLabel`：当天只显示小时分钟，同月不同天补日，同年不同月补月日，跨年补年月日，按本地日历和当前语言展示。用户消息时间随悬停/focus 操作栏出现；再次显示时更新日期比较，因此跨午夜不保留旧的“当天”标签。Run Footer 使用相同格式及刷新时机。

消息时间来自引擎持久化的首次入箱时间：inbox `received_at` → `InboxItemView.receivedAt` → pending `sentAt`，消费后 `messages[].timestamp` 保留同一时间。`arrival` 是排序序号，不能当时间；缺失、零值和非法时间不回退到浏览器时钟或 run 消费时间。已有历史记录没有可靠时间时保持未知。

`messageTime.test.ts` 已由默认前端 test 自动发现，覆盖本地日历层级、中英文、非法值和 pending→历史时间/身份一致性；`userBubble.browser.mjs` 调用 `messageTimeChecks` 验证实际组件的日期、悬停与键盘焦点、ISO datetime 和跨午夜重显。

<a id="compaction-request-message-regression"></a>

## 压缩请求消息回归

压缩消息使用显式布尔字段。前端默认 `test` 验证 inbox 到消费后历史的身份一致性、无附言时的占位，以及历史正文与重发草稿保留。也可定向执行：

```sh
node frontend/tests/run.mjs compactionMessage.test.ts pendingUser.test.ts timelineProjection.test.ts
```

现有 `userBubble.browser.mjs` 补充经真实 renderer 的未消费/历史压缩操作行、标签与说明同一行、正常字号、专属颜色、标签无背景边框及普通正文不冒充压缩类型检查；同时验证通用 Markdown 引用、代码示例、明暗主题、悬停与键盘导航。带分隔线和长代码行的消息在 320px 与 900px 对话区内折叠、展开和再次折叠时，气泡不越界，展开后长行可在代码块内横向滚动。由已有 `test:browser` 入口运行，或在后文隔离 Vite 环境中执行 `node frontend/tests/userBubble.browser.mjs`。

引用技能点击与设置页共用 `ResourcePreviewDialog`，内部直接复用 `FileBrowserPanel`/`useFileTree`；所有技能预览只读。`skillReferencePreview.test.ts` 覆盖真实目录元数据、只读策略、成功解析后才打开、错误 toast、账号/引擎/设备/工作目录切换及过期请求隔离；`resourcePreviewDialog.test.ts` 覆盖关闭/loading/error 时不挂文件面板及通用初始文件参数；`fileTreeLifecycle.test.ts` 覆盖打开后目录变更、关闭停轮询与重开读取最新目录。这些入口由前端默认 `test` 自动发现，可定向执行 `node frontend/tests/run.mjs skillReferencePreview.test.ts resourcePreviewDialog.test.ts fileTreeLifecycle.test.ts`。后端 `src/routes/skills.project.test.ts` 验证候选保留服务端真实 location/权限、同名优先级与扫描失败。

引用语法见 [输入引用语法](../guide/input-reference-syntax.zh.md)。`editorParser.test.ts` 覆盖内容中的括号、引号、反斜杠及换行往返、引用重叠和截断输入；`skillCandidatesDevices.browser.mjs` 验证快捷列表图标对齐、标签正常字号/无背景边框、代码区域保留字面语法，以及输入框/Markdown 技能点击与键盘操作共用只读资源弹窗、服务端真实设备目录、缺失资源 toast、目录动态刷新和关闭停轮询。`userBubble.browser.mjs` 调用 `popoverLifetimeChecks` 验证源标签删除、文字/引用数据改变、迟到异步结果及滚动/resize/Escape 关闭后的浮层 DOM 与监听释放。`sendIntent.browser.mjs` 调用 `editResend` 与 `attachmentRoundtrip` 辅助检查，验证压缩命令和远端图片/文件在发送、再编辑与再次发送之间保留语义及展示，包含读取原图片失败时阻止丢图发送和重试。附件恢复纯逻辑由默认 `test` 自动发现的 `inlineAttachment.test.ts` 与 `contentAdapter.test.ts` 覆盖。

<a id="-file-and-directory-references-in-the-composer"></a>

## 输入框 @ 文件和目录引用

新增入口由前端默认 `test` 和后端 Vitest 自动收集；可直接运行不依赖 Python 的元数据 stub 回归：

```sh
npm --prefix backend test -- src/routes/files.search.test.ts src/services/file-search.test.ts
node frontend/tests/run.mjs fileMention.test.ts fileMentionEditor.test.ts engineDirectory.test.ts engineConnections.test.ts fileLinkRoundtrip.test.ts markdownLinks.test.ts editorParser.test.ts inlineAttachment.test.ts contentAdapter.test.ts
```

后端覆盖 Route → 授权 Device 的显式目录、权限与错误、canonical 别名、POSIX/Windows/UNC、恶意目录项、symlink/噪声过滤、长度诊断、限额、超时、断开及迟到结果隔离。目录 stat/list 前后检查只检测可观察变化，不证明并发替换时的原子隔离。前端覆盖触发范围、单一折叠选择及 IME/disabled、键盘决策、空查询即时读取、非空防抖、重试，以及账号/引擎/会话/设备/目录切换和卸载的异步隔离。路径回归通过共享编码、原子提取、消息投影和真实 Markdown Parser 核对打开定位字段，检查 Windows 标记消费、POSIX/legacy 兼容、长标签和 href 上限。`fileMention.test.ts` 使用真实引擎目录工厂检查同 ID 的连接记录/认证/密钥版本、选择代次及目录实例变化对已加载候选和迟到 success/error/finally 的隔离；选择代次直接投影既有 capture 契约。`fileMentionEditor.test.ts` 编译真实编辑器 setup，检查重试前的范围/上下文/可写校验、先恢复焦点再进入 loading，以及面板关闭后的编辑焦点；该函数级验证不替代实际浏览器的键盘与布局验收。

持久浏览器入口为 `npm --prefix frontend run test:browser:file-mentions`（`frontend/tests/fileMentions.browser.mjs`），沿用前文匹配的 `PLAYWRIGHT_MODULE` 并要求显式 `CHAT_TEST_URL`；没有匹配环境时保留入口并标记未运行。空 `@` 先展示“添加 → 文件和文件夹”，选中后才读取空查询目录；直接输入 `@query` 进入文件搜索。该入口覆盖类别的 Enter/Tab/点击、无提前文件请求、单行名称与右侧淡色相对路径、长名称截断、移除关闭按钮后的键盘重试与 Escape/外部点击关闭。类别状态继续由既有会话、账号、连接、设备与目录身份隔离。

通用 `ChatInput` 不提供顶部配置栏或槽位。主对话和侧聊输入以及子代理状态栏都只保留框内控件，无底部性能指标行及其占位。首页独立渲染卡片外上方的紧凑配置栏（引擎和项目），首页编辑区最小高度为 64px。历史编辑的「取消编辑」与「正在重新发送…」共用卡片外下方的操作行；输入卡片内没有顶部横栏和分隔线。上下文圆环仍在卡片内。`sendIntent.browser.mjs` 检查 idle/running 的空态、单行、清空和发送后 shell/footer 上边界及高度稳定。发送按钮为 28px，停止按钮为 24px，停止按钮四周各留 2px 以保持相同布局占位。`userBubble.browser.mjs` 调用的 `composerPlacementChecks` 检查输入卡片边界及 DPR 1／2 下无底部指标占位、首页配置行布局。`sendIntent.browser.mjs`（经 `editResend`）检查实际历史编辑的取消和重发提示在卡片下方；`sideChat.browser.mjs` 检查实际主侧输入位置、侧聊编辑操作及侧聊几何。

实际浏览器验收使用本轮独立 Vite、隔离 API fixture 和真实 `ChatEditor`：分别以首页空目录、项目目录、已有会话目录挂载；核对仅替换查询、一次撤销、上下/Enter/Tab/Esc/Shift+Enter、组合输入、外部点击、重试、迟到响应和上下文切换，另检查 slash、粘贴与拖拽原链路。窄屏及明暗主题应检查面板不溢出、上/下定位及高亮滚入视口。此项是运行时验收，不用纯函数通过替代。若本机缺匹配浏览器或官方 Python runtime，须明确报告环境缺口；不启动真实产品 profile，不安装或借用未声明环境。

<a id="https-input-and-echo-for-the-interactive-terminal"></a>

## 交互终端的 HTTPS 输入与回显

`terminals.https.integration.test.ts` 通过回环 TLS 代理把产品终端 API 接到真实 Rust Device 的 PTY。代理为每个设备请求增加 50 ms 延迟，记录建连、打开终端、空闲时建立输出流，以及连续 20 次输入到实际回显的时间。断言基于请求、握手和字节数。p50 和 p95 只作性能观测。预热后每批输入发一次请求，输出走独立 SSE 连接。同一证书与地址的普通请求复用连接。用例也覆盖运行实例更替后拒绝旧终端输入。

```sh
ANYWHERE_DEVICE_BIN=/absolute/path/to/matching/anywhere-device \
  npm --prefix backend test -- src/routes/terminals.https.integration.test.ts src/routes/terminals.stream.test.ts src/services/device-runtime-client.test.ts
```

`terminalChannel.test.ts` 覆盖首键立即发送、积压按序合并、粘贴拆批、错误后的输入暂停与显式恢复。正式浏览器入口 `npm --prefix frontend run test:browser:terminal` 使用独立 Vite 和真实 xterm 验证文本、Enter 和 Ctrl+C 的发送。`npm --prefix desktop run test:terminal-surface` 验证 Electron 终端表面以及输入、调整尺寸和生命周期。

<a id="background-process-log-regression"></a>

## 后台进程日志回归

`terminalChannel.test.ts` 与 `processOutputView.test.ts` 由默认前端 `test` 自动发现，定向执行：

```sh
node frontend/tests/run.mjs terminalChannel.test.ts processOutputView.test.ts
```

前者验证真实日志通道的绝对 UTF-8 字节游标、包含空正文的缺口、错误详情、普通流暂停恢复与文件快照观察边界；后者编译并挂载真实 `ProcessOutputView.vue`，仅替换 xterm 的 DOM 边界，验证缺口提示、原始错误详情、显式“从头重新读取”同时清空终端与旧游标、普通流重试保留内容，以及切换身份后的迟到事件隔离。不需要 Playwright，不构建共享 SDK。

后端现有 `sessions.processes.identity.test.ts` 与 `sessions.scanroot.test.ts` 补充 Route → 请求上下文 → SDK 的日志字段全量透传及观察生命周期回归。共享 SDK 稳定后串行执行后端测试：

```sh
npm --prefix backend test -- src/routes/sessions.processes.identity.test.ts src/routes/sessions.scanroot.test.ts
```

<a id="session-observation-protocol-regression"></a>

## 会话观察协议回归

主聊天、侧聊和子代理详情都读取时间线首屏，再按所选代理的观察游标续订 SSE。网络中断后，SDK 以最后确认的游标续读。历史变更触发 `reset` 时，SDK 释放旧连接并重读首屏。引擎在连接期间复核授权，撤权发送 `closed/access_revoked`。产品显示撤权提示并等待手工恢复。

`streamProtocol.test.ts` 验证同一订阅跨越多个凭证周期、网络中断后按游标续读、401/403 错误正文中断、撤权与存储错误提示。该用例用合成响应检查产品续订行为。JWT 签发和引擎撤权仍由后端和引擎专项验证。`timelineReadPath.test.ts` 和 `timelineSession.test.ts` 验证会话与代理身份、首屏替换、分页与 Run 详情的并发隔离、详情版本和已读位置。`skeletonTimelineSource.test.ts` 从渲染源验证同一代理只开一条订阅、按需读 Run 详情和恢复后移除旧视图。

撤回回执决定是否恢复草稿，未读状态来自事件流。`inboxWithdrawal.browser.mjs` 验证撤回成功和失败都保留原连接，回执先到时禁止重复提交，原连接继续推送未读消息移除、待生效配置回退和后续消息。在回执与推送之间发生网络中断时，SDK 按已确认的游标续传，补齐未读状态和配置。`withdrawalRecovery.browser.mjs` 验证推送先于回执到达时，仍能把已捕获的正文和附件恢复为独立草稿。

共享 SDK 由引擎构建并完成验证后，再按顺序执行；协议状态变更不要求 Playwright：

```sh
npm --prefix backend test -- src/services/engine/stream-proxy.test.ts src/services/engine/stream-proxy.sdk.test.ts src/routes/sessions.stream.test.ts src/routes/engine-session-context.test.ts src/routes/sessions.scanroot.test.ts
node frontend/tests/run.mjs streamProtocol.test.ts timelineReadPath.test.ts timelineSession.test.ts timelineSseReplay.test.ts inboxResync.test.ts sessionMetadata.test.ts skeletonTimelineSource.test.ts
```

<a id="directory-selection-interaction-regression"></a>

## 目录选择交互回归

`projectDialog.test.ts` 由默认前端入口发现，编译真实项目编辑组件，覆盖紧凑目录列表的名称输入及单层细聚焦边框、悬停／键盘聚焦的更换目录图标和设主星标、逐行设备名称与真实状态及删除叉号。配置了目录的项目始终标记唯一主目录，有多个目录才可改设。编辑已有项目允许删除最后一个目录并保存空列表，创建仍须至少一个目录。点击设为主目录只改变星标，保存时把主目录写到工作区 `sort_order` 首项。无别名的目录名称用实际 basename 初始化。保存编排检查部分成功和丢失回执后的对账、移除／改路径后的新增记录清理、失败保留草稿、账号／弹窗／卸载代次隔离。`homeProjectMemory.test.ts`、`deviceWorkspaceBar.test.ts` 与 `sessionArchiveActions.test.ts` 覆盖首页项目选择，以及保存后主目录的应用时机。实际名称输入聚焦、设为主目录、路径更换和重开由 `workspaceSelection.browser.mjs` 验证。

`filePicker.test.ts` 覆盖真实选择器的单击进入、空目录确认、草稿与失败保护、右键目标隔离、旧请求及设备切换，以及目录双击不误确认新出现的目录。`deviceWorkspaceBar.test.ts` 验证真实首页项目入口、设备类型图标与状态 Tag，以及独立设备的选择。`workspaceGit.test.ts` 覆盖保留已确认分支的后台刷新、暂停恢复、账号／连接／设备／路径围栏、不可用和有效非仓库结果、并发去重及卸载清理。可定向执行 `node frontend/tests/run.mjs filePicker.test.ts`。

项目编辑以持久化目录排序首项表示唯一主目录。首页发起对话只选择项目，已有项目会话发送前也读取最新的项目目录。下一条新消息使用主目录作为活动工作区和项目级资源扫描起点，提交当前连接兼容的目录清单。主目录不可用或项目没有目录时保留草稿并提示，次要目录不会替代主目录。保存项目只更新项目配置，正在执行的工作区由引擎继续管理。`workspaceBinding.test.ts`、`workspaceBindingStore.test.ts` 与 `deviceWorkspaceBar.test.ts` 覆盖绑定、设备兼容性、缺失目录和确认信号。

主对话、子代理和侧聊的输入区不提供工作目录切换和 Git 徽标。主对话页头和侧栏项目名支持悬停和键盘聚焦，共用项目详情浮层。浮层逐目录显示设备状态、主目录图标、Git 分支和计数，并区分非仓库和状态不可用。侧栏入口的浮层有单行标题，左侧为项目名，右侧为会话数。`workspaceSelection.browser.mjs` 核对首页只选项目、页头项目目录与 Git、项目编辑更换主目录后旧会话的下一次发送、以及目录不可用时的提示；项目编辑仍覆盖键盘、分栏、目录选择和中英文文案。`deviceDirectories.browser.mjs` 验证目录选择与设备授权边界，`sendIntent.browser.mjs` 调用 `editResend.browser.mjs` 验证附件文件选择和迟到回执隔离。运行使用下文隔离浏览器环境。

<a id="browser-environment-and-services"></a>

## 浏览器环境和服务

浏览器测试通过 `PLAYWRIGHT_MODULE` 与 `PLAYWRIGHT_BROWSERS_PATH` 显式选择匹配的包和缓存。完整的 Anywhere 引擎树声明 Playwright 1.56.1，使用私有缓存中的 Chromium 1194。隔离副本只有冻结输入时，显式指向该轮已准备好的匹配环境。先验证默认 Chromium 可启动。本机缺 1194 时，使用仓内固定替代组合（`browser-env/`，playwright 1.61.0 + 机器缓存 Chromium 1228）：

```sh
export PLAYWRIGHT_MODULE="${PLAYWRIGHT_MODULE:-$(node "$PWD/browser-env/resolve-browser-env.mjs" 2>/dev/null || echo "$PWD/../anywhere-harness/node_modules/playwright")}"
node -e 'const {chromium}=require(process.env.PLAYWRIGHT_MODULE); (async()=>{const b=await chromium.launch({headless:true}); console.log(b.version()); await b.close()})().catch(e=>{console.error(e);process.exitCode=1})'
```

解析脚本按「声明组合优先、仓内垫片次之」自动挑选并打印路径；建立方式与选择顺序见 `browser-env/README.md`。

正式 `browser:prepare` 和 `browser:check` 由完整引擎树提供。缓存缺少对应 headless shell 时，记录环境阻塞，保留现有 launch 参数。

源码浏览器回归使用正式的隔离测试服务，而非产品开发后端。示例端口为 19002，若被占用另选空闲端口，不停止占用者；服务始终 strictPort，不静默换端口：

```sh
CHAT_TEST_URL=http://127.0.0.1:19002 npm --prefix frontend run test:browser:serve -- --port 19002
```

该服务一次性加载 Vite 配置，使用私有临时优化缓存，显式预构建测试所需的 Vue、Pinia 和 Element Plus 默认插件，并兼容既有夹具的依赖 URL。应用源码仍使用官方按需组件入口，不为了测试重新打入全量 UI installer。业务 API/SSE 必须由页面夹具拦截；漏拦截请求被明确拒绝并记账，不代理真实后端、不伪造成功。服务关闭时核对未处理请求、释放端口并回收自己的缓存。默认 `frontend test` 包含 `browserSourceServer.test.mjs` 的真实启动、拒绝、端口占用和退出清理回归。

在运行测试的 shell 中设置上述两个 Playwright 变量。使用源码 Vite 的入口再设置同一回环地址。

<a id="real-rust-background-process-settlement-to-the-browser"></a>

### 真实 Rust 后台进程结案到浏览器

在 macOS 用同轮 `ANYWHERE_ENGINE_BIN`、`ANYWHERE_DEVICE_BIN`、已构建的 `frontend/dist` 和前文已预检的 Playwright 运行独立用例。它在临时 profile 启动真实产品后端和嵌入式 Rust Engine，通过回环端口提供产品页面与 API。两条独立会话分别准备 136 和 1136 条冷历史。固定模型夹具调用 Rust Device 在产品工作区启动 Bash。浏览器核对相同的两页历史，每页 64 项，并从首屏游标发出目录订阅。测试经产品文件接口放行设备，分别等待同一次启动的产品 SSE 和界面显示结案。日志记录实际响应字节和观察耗时，测试核对两档的历史内容、下一页字节和按固定身份与时间值比较的单项增量字节一致。

```sh
(
  cd backend || exit 1
  ANYWHERE_SMOKE_PROCESS_BROWSER=1 node --import tsx --test \
    --test-name-pattern 'real Rust Device settlement reaches the product process panel' \
    scripts/rust-engine-smoke.mjs
)
```

<a id="source-browser-test-address"></a>

### 源码浏览器测试地址

```sh
export CHAT_TEST_URL=http://127.0.0.1:19002
```

`workspaceDirectoryLinks` 和 `aiApproval` 各自启动隔离 Vite。`engineConnections` 使用 `CHAT_TEST_URL` 指定的空闲地址自建 fixture server。`firstScreenLoading` 自建读取构建产物的 fixture server，并从 `CHAT_TEST_URL` 对应的独立源码 Vite 读取组件模块。前两类独立服务使用各自空闲端口。读取 `frontend/dist` 的入口需要本轮构建。桌面 Chromium／Electron 自建本地夹具。`fixtures/browserPage.mjs` 的 `closeFixturePage` 由主入口调用，先在夹具路由仍有效时离开业务文档，再关闭页面。

<a id="on-demand-loading-regression-for-charts-and-the-editor"></a>

## 图表与编辑器按需加载回归

普通 Markdown 不等待图表库；完整 Mermaid/ECharts 围栏进入预览时才加载相应模块。ECharts 使用官方 core、chart、component、feature 和 renderer 入口安装完整能力，未按图型或 option 白名单裁剪。CodeMirror 保留原有语言别名；编辑器通过 compartment 应用迟到的语言扩展，不重建文档、撤销历史或选区。Web 语言仍是 composer 本身所需的同步依赖，其余语言按需加载。

模块下载失败与渲染业务错误分开处理。前者保留原始围栏或可编辑的纯文本，明确显示需要重新载入应用；只有用户主动点击并确认未保存内容风险后才重新载入。取消、关闭、组件失效或账号切换不得刷新页面。不能把清空 Promise 缓存误认为能清除浏览器失败的 ESM URL 缓存，也不能自动刷新丢失用户编辑。业务渲染错误仍保留独立的源码回退与重试路径。

`lazyRendering.browser.mjs` 使用真实 Markdown、Mermaid、ECharts、CodeEditor 和生产 UI 注册入口，覆盖多种图型、SVG/Canvas、dataset/transform、语言延迟与编辑状态保留、模块失败后的确认/取消/重新载入，以及实际弹层 zIndex。入口已单独登记，不由只导出函数的辅助文件冒充覆盖：

```sh
npm --prefix frontend run test:browser:lazy-rendering
```

UI 组件使用官方无全量 installer 的公开入口；模板组件显式按名称注册，程序式消息、确认框和 loading 服务仍安装官方插件并保留 app context。默认 Element Plus 插件的外部消费契约保持不变。`elementPlusRegistration.test.ts` 用真实 Vue app 验证组件、指令、服务、zIndex 和 locale，不以源码字符串检查代替注册。

构建不屏蔽 Rollup 警告或提高 chunk 阈值。VueUse 的定向 override 使用修正无效 PURE 注释的兼容版本。Mermaid 原生异步图型边界保留；其上游预打包公共解析器是约 691KB 的单模块，仍按需加载。该已确认的供应商体积提示必须与应用错误区分并如实记录，不能裁掉图型、把单模块伪装成小资产或添加无收益的压缩依赖来制造零提示。

<a id="appearance-default-preference-regression"></a>

## 外观默认偏好回归

未保存或无法识别的主题、语言偏好均按“跟随系统”处理，不在启动时写入偏好。主题跟随系统深浅并实时更新；语言按系统首选顺序匹配简体中文（`zh` 及地区变体）或英文（`en` 及地区变体），都不匹配时使用英文。已保存的显式主题和语言优先。桌面启动页使用同一优先级。

`appearancePreferences.browser.mjs` 使用上述隔离环境验证 Web 和模拟桌面存储的首次启动、损坏偏好、语言匹配顺序与英文兜底、系统变化、显式选择及刷新恢复；桌面默认测试中的 `branding.test.ts` 验证实际启动页 HTML 的主题与语言解析。

<a id="top-title-bar-geometry-regression-for-sessions"></a>

## 会话顶部标题栏几何回归

`chatStatusbarLayoutChecks.browser.mjs` 是 helper，由已有 `appearancePreferences.browser.mjs` 实际调用，亦随 `frontend test:browser` 执行；不新增独立脚本。使用上述匹配 Playwright 环境与本轮独立源码 Vite，显式设置 `CHAT_TEST_URL` 后可定向运行：

```sh
node frontend/tests/appearancePreferences.browser.mjs
```

该 helper 直接挂载真实 `ChatStatusbar.vue`、产品主题／公共样式、i18n 与拖拽指令，不覆盖组件布局、不访问业务 API。覆盖中英文、浅深主题、控制区展开／折叠、200/260/320/420/680/1280px 容器，短文本、长会话、超长项目、两者均长、无项目及未命名会话。额外覆盖 macOS `data-window-env="darwin"` 折叠控制区的 320px 容器（真实公共样式左侧 190px 保留区），以及 Windows 320px 容器配合 `--tb-right:140px` 的窗口按钮保留区。

断言以浏览器 `getBoundingClientRect()`、文本 Range 与 `scrollWidth/clientWidth` 为依据：空间足够时短文本完整，有限空间先消耗会话宽度、项目保持宽屏实测自然宽度；项目自身耗尽空间后允许裁剪，但会话轨应先耗尽，编辑按钮尺寸、命中、鼠标／Enter 重命名均不受影响；各部分不重叠、不越过内容边缘，容器／标题组／页面无横向溢出。完整标题 tooltip 保留；无项目不残留分隔符或项目占位。仅测量真实 DOM，不锁定 CSS 源码或 grid/flex 写法。

范围不包含净宽连图标、间距、分隔符与编辑按钮都放不下的物理不可行情形：200px 配合折叠控制区仅覆盖无项目，有项目折叠从 260px 起；200px 有项目仍覆盖控制区展开布局。测试预期与真实运行结果须分开记录；未运行浏览器时不能宣称几何验证通过。

<a id="tool-title-regression"></a>

## 工具标题回归

工具卡和「工作过程」统一使用每次调用携带的展示标题，在投影时按当前语言翻译。文件编辑类调用（`apply_patch`、`Write`、`Edit`）在「工作过程」里归为同一个类别「文件编辑 / File edit」，不按创建、修改、删除、移动或参数是否完整再分；一次补丁改动的每个文件在时间线上各是一个工具条目，与分多次调用没有区别：因此一轮里只有一次补丁、它改了两个及以上文件时，这一轮结束后同样折进「工作过程」，个数就是文件数；单个文件在补丁里的位置是它的身份，流式输出时后续文件出现不会让已出现的行重建。每个条目带自己的结局，批量补丁中失败或跳过的文件各自显示失败或跳过。展开后的每一行仍写明具体动作和文件名。`toolDisplayName.test.ts` 与 `workSummaryToolLabel.test.ts` 由前端默认测试发现，覆盖参数流式输出、历史卡片、中英文切换、审批意图、外部工具的原文，以及补丁混用多种操作、参数不完整时的类别与计数。使用本页声明的隔离浏览器环境运行现有 `currentToolCards.browser.mjs`，可验证真实工具组件从流式到结束各阶段的标题，包括 `Write` 覆盖文件时卡片行仍显示引擎声明的工具名称；`fileTabsSave.browser.mjs` 中的 `markdownWorkspaceChecks` 在真实对话视图里核对「工作过程」的类别与行数。

`skeletonMerge.test.ts`、`skeletonFlatModel.test.ts` 和 `currentToolProjection.test.ts` 覆盖连续子代理交互按类型折叠、思考随相邻类型归组、进行中条目保留单行和原卡片内容保留。可使用 `node frontend/tests/run.mjs skeletonMerge.test.ts skeletonFlatModel.test.ts currentToolProjection.test.ts` 定向执行。

子代理折叠组按定义名称汇总参与者，例如「协作过程 · 和 2 个 [头像] 执行者、[头像] 调查员进行了 6 次交互」。每类保留一个头像，仅在同类有多名参与者时在头像前显示人数。参与者按编号去重，交互次数按交互条目统计。`workSummaryToolLabel.test.ts` 核对回执、续发目标及汇报发送者的身份合并，`inlineSubagentAvatar.test.ts` 渲染真实组头并检查中英文、头像顺序与结果卡的发送者翻译。`forkChat.browser.mjs` 的历史子代理用例检查折叠组头和展开后的原始卡片。

续发消息卡与创建代理卡都通过整行点击打开子代理详情。分叉历史中的续发卡使用来源会话的原子代理入口。`inlineSubagentAvatar.test.ts` 覆盖详情入口的可用条件，`currentToolCards.browser.mjs` 和 `forkChat.browser.mjs` 覆盖点击及目标身份。

<a id="icon-color-and-copy-of-the-create-agent-row"></a>

### 创建代理行的图标、颜色与文案

「创建代理」行（DispatchSubagent）此前与「发送消息」「向上汇报」共用同一枚气泡和同一个品牌金，一列卡片里分不出哪一张在派活。现在该行使用魔杖 `dispatch-subagent`（`assets/icons/ui/product-dispatch.svg`）与子代理紫（主题变量 `--color-subagent`），文案为「创建代理」／`Create agent`；两张消息行保持气泡与品牌金不变。子代理紫与收件箱「中途汇报／最终答复」的子代理图标同源同色，调度与结果回传是同一生命周期的首尾。

魔杖的视觉大小按同排 14px 图标槽的光学重量归一：源稿墨迹只占画布 80%×77% 且中心偏左下沉，直接放入会比终端／文件夹／技能小一圈，因此只收紧 viewBox 为 `12 33 976 976`，原 path 一字未改，不在外层 CSS 拉伸。归一后墨迹 11.78×11.35px，落在同排 11.4–12.2px 区间并对中。

`dispatchRowIdentity.test.ts` 由默认前端 `test` 自动发现，可定向执行：

```sh
node frontend/tests/run.mjs dispatchRowIdentity.test.ts toolCallView.test.ts
```

它以 SSR 渲染真实的 `DispatchSummaryRow.vue` 与真实图标模块，覆盖：素材 path 指纹与 viewBox、归一后的墨迹尺寸与四边留白、注册表映射（派遣→魔杖，两张消息行→气泡，身份入口的 `agent` 不受影响）、行内魔杖与 `is-dispatch-identity` 类、共享行样式中身份类取 `--color-subagent` 而消息行仍为 `#f4b63f`、准备中扫光的 `sweeping` 透传（真时动作词扫光，默认与落定后不扫，且整行只有动作词一个扫光元素）、减弱动效下扫光动画停止且静止光带不压在文字上，以及中英文文案。真实布局与明暗主题下的颜色关系由现有 `cardColourHierarchy.browser.mjs`（调度行与收件行同色、消息行保持金色、`dispatch-subagent` 类名存在且气泡缺席）和 `currentToolCards.browser.mjs`（魔杖与动作词、头像、名称、任务共线，行文案为「创建代理」）验证，使用下文声明的匹配浏览器环境；环境缺失时须单列未执行。

「创建代理」行在模型流式输出工具参数期间（`preparing`）对动作词扫光，工具发出后停止，与其它工具行和「发送消息」行使用同一条 `v-scan` 规则；扫光是纯文字叠加层，不改变行高。`dispatchStreamingChecks.browser.mjs` 的 `assertQuiet` 按阶段断言：流式阶段恰有 1 个扫光元素与 1 个运行中的动画（且只落在动作词上），其余阶段仍为 0；无状态徽标、无耗时、无活动行的既有保障不变。减弱动效（`prefers-reduced-motion: reduce`）下所有扫光（单段与整行两种模式）停止动画。

<a id="thinking-body-expansion-regression"></a>

## 思考正文展开回归

`frontend` 的 `test:browser` 已包含 `thinkingExpansion.browser.mjs`。也可在上述隔离 Vite 和浏览器环境中定向执行：

```sh
node frontend/tests/thinkingExpansion.browser.mjs
```

该入口经真实 `renderContentItem` 先渲染离屏 host、再插入页面，验证 160 段流式思考展开后尾部文字可见、折叠期间追加后重新展开、流式结束后重开，以及富文本依赖异步加载期间卸载不得恢复渲染。它覆盖 Markdown 包装层的组件生命周期，不能用直接挂载到已连接节点的示例替代。

<a id="all-browser-and-electron-regressions"></a>

## 全部浏览器及 Electron 回归

在已设置上述变量的 shell 中执行。自建服务的目录定位和引擎专项各使用空闲回环端口。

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

旧引擎管理后台的 `npm --prefix ../anywhere run test:admin-browser` 属参考树入口。

`test:browser:file-read-errors` 使用隔离文件 API 和真实文件面板，覆盖删除文件、读取期间删除、无权限与类型错误的中英文提示，恢复标签的失败占位及重试、图片/二进制不伪造加载成功，以及工作空间外文件可正常打开。提示只依据生产错误码，不根据英文报错文字猜测原因。

`desktop test:app` 已包含 titlebar 和必要前端构建，不另跑同一入口。它使用临时 profile 和 mock keychain，覆盖真实 Electron 隔离；不能替代真实部署、真实登录或 DMG 打包验收。

目前另有未单独登记在 package scripts 的独立前端浏览器入口。需要完整浏览器验收时，补充执行：

```sh
for name in browserMcpSessionLink browserPanelLayout browserSessionLifetime markdownTables sessionDeviceEnv skillCandidatesDevices; do
  node "frontend/tests/$name.browser.mjs" || exit "$?"
done
```

`browserMcpSessionLink` 验证被动 guest intent/state 不展开侧栏，明确的 `tab-focus` 请求仅在所属产品会话处于前台时展开并定位真实标签；后台、禁用及过期请求不得在切会话后重放。测试继续检查产品会话隔离、guest 复用以及设置页不存在旧的通用“自动聚焦”偏好。`browserSessionLifetime` 验证新平铺标签下的 guest 生命周期、视口和租约；对话缩略图与 ready 后自动预览采帧已退役，显式截图和租约契约继续保留。

两项 renderer 夹具的 Chromium `webview` 是 inert 元素，不会自行发出 Electron 原生通知。主进程 intent/state 推送之后，还必须为真实 Surface 提供 `did-navigate` 与 `page-title-updated`，使其本地 URL/title 观察与夹具快照一致；否则 Surface 在初始化、隐藏或稳定性报告时发布空标题，真实标签会回退为 URL，等待 `Fixture …` / `Lifetime …` 标题便会超时。这类失败应补齐夹具原生通知，保留精确标题及生命周期断言。切回会话不重放后台 focus 的检查，还须在离开目标会话前明确保存其收起偏好；当前会话的收起不能覆盖另一会话已保存的展开状态。

`markdownTables` 同时覆盖表格工具栏和文件链接的真实折行布局：表格/普通正文在 90–480px、明暗主题、13/18px 字号下，图标与首行文件名始终同行，短文件名保持完整，长路径及无分隔符文件名可在文字内部折行，且不溢出容器；交互、plain 静态及设备未知链接使用同一排版规则。

下列辅助文件只导出函数，单独 `node` 执行不算覆盖；它们由已列出的主套件实际调用：

| 辅助检查 | 实际入口 |
|---|---|
| `dispatchStreamingChecks` | `currentToolCards.browser.mjs`（参数逐段流入、各阶段保持单行与高度稳定、行尾无状态和耗时、静态行内头像、真实子代理身份与详情恢复） |
| `avatarIsolationChecks` | `currentToolCards.browser.mjs`（独立挂载根的 SVG 引用唯一、运行头像动画、收发头像静止及单个代理完成不影响其他头像） |
| `sidebarSessionActionsChecks` | `sessionStatus.browser.mjs`（会话行 hover/Tab 操作、明暗与窄侧栏几何、真实 pin/rename/archive API、归档成功离开当前会话及失败恢复） |
| `resourceDiscoveryLayoutChecks` | `systemResourceI18n.browser.mjs`（四类资源来源分组与明暗/小屏几何） |
| `subagentStatusbarLayoutChecks` | `cardColourHierarchy.browser.mjs`（真实 ChatInput 与子状态栏同宽对照，200–760px、明暗主题和字号，框内控件、无框外指标占位、底部 padding 及回底和停止事件） |
| `chatStatusbarLayoutChecks` | `appearancePreferences.browser.mjs`（真实 ChatStatusbar 的项目／会话标题优先级，中英×明暗×控制区展开／折叠，200–1280px 容器、macOS 左偏移与 Windows 右侧按钮保留区，真实裁剪／无溢出／编辑按钮命中与键盘事件） |
| `editResend`、`attachmentRoundtrip` | `sendIntent.browser.mjs` |
| `popoverLifetimeChecks`、`composerEntryAlignmentChecks`、`composerPlacementChecks`、`messageTimeChecks` | `userBubble.browser.mjs`（浮层生命周期，入口图标/数字对齐，输入卡片在 DPR 1/2、明暗主题和不同字号下无底部指标占位，目录文字与图标对齐，以及用户消息与 Run Footer 的中英日期层级、悬停/focus 显示和跨午夜更新） |
| `historyReadRecovery`、`inheritedSubagents` | `forkChat.browser.mjs`（真实 A→B→C 分叉、静态继承卡/分组、点击解析来源、源 child focus/刷新、失败与 owner guard 保留草稿） |
| `fileResourceChecks`、`markdownWorkspaceChecks` | `fileTabsSave.browser.mjs` |
| `historyCoverageChecks` | `chatAssembly.browser.mjs` |
| `modelWorkspaceChecks`、`permissionSourceChecks`、`modelPickerViewportChecks` | `chatPermission.browser.mjs` |
| `privateDraftBoundary` | `userBoundary.browser.mjs` |
| `sshDeviceSettingsChecks` | `deviceDirectories.browser.mjs`（旧 SSH 记录仅可删除，普通 SSH 安装入口仍可用） |

新增测试时同步维护入口和此清单，不能把本轮文件数量写成永远有效的完成标准。浏览器请求必须使用当前连接 DTO、产品身份和 bound session 夹具；共享目录 DTO 从 `frontend/tests/fixtures/engineContext.mjs` 构造，不重复维护过期协议。

<a id="fixed-source-model-catalog"></a>

## 固定来源模型目录

目录限定十个供应商分组：OpenAI、Anthropic、DeepSeek、Moonshot AI、智谱、Z.AI、阿里国际、阿里中国、MiniMax 国际和中国。`backend/src/data/model-catalog.json` 随构建分发；在线仅从 OpenCode 的 `api.json` 补同分组缺失字段和新型号。官方域名优先选对应分组的整份同型号配置；第三方候选只有完整配置一致时自动匹配，有差异时返回完整候选供明确选择，不拼接不同来源的思考档位。内置目录和成功缓存保证离线可用。

`model-catalog.test.ts` 覆盖固定范围、内置优先与缺失字段补充、网络/缓存/跳转异常、显式 false 声明、官方优先、候选一致或冲突，以及显式来源整份保留。服务测试和 `sessions.model.test.ts` 保留真实 discovery → 选择候选 → import/list → SDK 的完整参数验证。定向执行：

```sh
npm --prefix backend test -- src/services/model-catalog.test.ts src/services/provider-models.test.ts src/routes/providers.test.ts src/routes/sessions.model.test.ts
```

`providerModels.browser.mjs` 覆盖两个入口的冲突来源选择、未选来源禁止提交、下拉不存在默认配置选项、未匹配项和规则获取失败项不可批量选择、手动配置与零模型入口、切协议/刷新清理过期来源，以及单源窗口和完整定义保存；`modelEditor.browser.mjs` 覆盖重新应用单一供应商配置和无唯一推荐时不覆盖草稿。旧的 canonical 注册表自动归并与 OpenCode 供应商跨源思考回填已退役，原传播断言由完整单源和显式冲突选择场景替代。

<a id="provider-creation-wizard"></a>

## 供应商创建向导

`ProviderCreateWizard` 的纯校验、双语文案和受控组件交互已由前端默认 `test` 自动发现，也可定向执行：

```sh
node frontend/tests/run.mjs providerCreateWizard.test.ts
```

覆盖名称与现有协议选择、可选地址和密钥、本地 HTTP 地址、无效地址草稿保留、确认页密钥脱敏、显式显示密钥后返回仍默认隐藏、重复提交防护、保存失败后继续修改、未保存关闭确认及中英文切换；并覆盖 Element Plus“选择接口 → 填写连接 → 选择模型 → 确认添加”四步、确认前不触发提交、返回保留模型草稿、模型插槽 active、无效选择拦截，以及保存确认后固定确认页仅重试刷新。此测试不建立真实供应商连接。向导不创建请求通道；网络保存与缓存刷新由 `ModelsSettings` 编排。

`providerModels.browser.mjs` 验证确认前预览与取消不落库、最终一次创建供应商和模型、已有供应商“获取模型”使用独立弹窗、底层页面保留、发现失败后同弹窗手动选择、保存与导入确认后的刷新重试不重复写入，以及保存期间关闭与路由保护、迟到响应隔离、窄屏、明暗主题几何和文本输入细边框聚焦。它还使用三个不同的完整模型定义验证预览→多选→协议切换→确认→保存→逐个编辑回显的窗口、图片、请求与思考配置；两条入口均检查目录不可用时不能按空规则选择模型，真实失败状态的重新获取操作，以及无匹配时明确引导用户手动配置。后端 `src/services/provider-models.test.ts` 对 `chat` / `responses` 比较同端点、目录快照下两条链路的持久化定义和实际运行配置，并覆盖 unavailable→恢复及重复导入不覆盖既有配置。`modelEditor.browser.mjs` 验证独立模型编辑弹窗、完整定义保存及窄屏底部按钮。沿用前文隔离 Vite 和浏览器环境，定向执行：

```sh
node frontend/tests/providerModels.browser.mjs
node frontend/tests/modelEditor.browser.mjs
```

<a id="business-icon-assets"></a>

## 业务图标资源

业务图标唯一源根为 `frontend/src/assets/icons/`，UI 素材位于 `ui/`，自维护文件类型 SVG 与映射位于 `file-types/`；网页 Logo、favicon 和桌面加载页使用 256×256 的 `frontend/public/branding/logo_dark.png`。桌面原生图标来自 512×512 的 `frontend/public/branding/app-icon.png`。品牌组件为 `AnywhereLogo`，桌面 `appBundleId` 为 `com.anywhere.code`。迁移与新增约定见 [图标入口](../frontend/src/icons/README.md)。

现有默认前端 `test` 包含文件类型匹配与 Markdown 链接纯测试，以及 `materialIconsAssets.test.mjs`：检查映射目标完整、YAML 自维护红图、Vite 开发 URL 返回原始 SVG；另以内存构建实际 `fileIcon.ts`，逐文件核对独立 SVG 产物 SHA-256，拒绝 SVG 正文或 data URI 进入 JavaScript，不写共享 `dist`。可定向执行：

```sh
node frontend/tests/run.mjs fileIcon.test.ts markdownLinks.test.ts
node frontend/tests/materialIconsAssets.test.mjs
```

`fileIcon.ts` 保持纯函数固定 URL `/assets/icons/file-types/图标名.svg`，遵守现有 harness 对产品模块资源基准 URL 的约束。既有 `vite.config.ts` 的单用途插件从唯一源目录白名单提供开发 SVG，拒绝目录遍历、非 SVG 和不存在文件；生产构建按同一路径输出独立 SVG，不在 public 维护副本、不内联 SVG 正文。完整前端构建后还应核对最终 `dist/assets/icons/file-types` 保留全部文件类型 SVG，生产 JavaScript 没有文件类型 SVG 的 data URI 或退役公开目录 URL。现有 `test:browser:run-file-changes` 按真实 resolver 比较图片 URL 并调用 `decode()`，验证实际文件图标可加载；相关 UI mask、设备图标及登录图标沿用所属浏览器回归。

<a id="mirror-dependency-regression-for-desktop-packaging"></a>

## 桌面打包的镜像依赖回归

macOS 和 Windows 的桌面主进程与后端分别使用各自的锁文件执行 `npm ci`，校验 `@anywhere-x` 包的版本、完整性和实际依赖解析路径。只有产品自己的 `@anywhere-code/local-engine-identity` 从本地打包。macOS 冻结产品输入和引擎协议目录，不构建本地 SDK。Rust 构建复用专用 Cargo 编译缓存。每轮打包从自己的临时输出目录暂存可执行文件，其他构建覆盖共享目录里的旧输出时不会影响本轮暂存。Engine、Device、Linux Runtime 与包内 SDK 仍须通过配对检查。

源码快照按构建所需的目录取文件。有 Git 元数据时，按工作树的忽略规则选取未跟踪文件，并读取当前工作树的字节，因此合法的未提交改动也会参与打包。快照排除本地 dotenv、npm 配置、签名凭证、运行数据和已有构建产物。需要私有 npm 源认证时，用 `NPM_CONFIG_USERCONFIG` 指定快照外的配置文件。源码快照只接受普通文件和目录，遇到符号链接会报错。

App 自检执行冻结源码中的脚本。正式打包暂存经验证的 Rust Linux Device 归档，并在最终 App 中再次检查归档摘要、二进制摘要与协议。`--check-rust-device-runtime` 可在编译产品之前单独执行归档预检。

macOS 的 `test:package` 使用离线镜像夹具，验证即使同级仓里存在过期 SDK，三个消费者也只使用锁定包。安装验收核对 App 根和后端的包摘要、JavaScript、类型声明和嵌套依赖。回归还覆盖敏感文件排除、根内外符号链接拒绝和临时目录回收。定向命令如下。

```sh
node --test --test-name-pattern 'macOS packaging' desktop/test/remote-device-runtime.test.mjs
```

<a id="macos-in-bundle-database-upgrade-regression"></a>

## macOS 包内数据库升级回归

使用 `./package-mac.sh --check-app` 在隔离目录检查包内程序启动。核验全新 profile 使用当前产品和引擎基线；已有库重复打开不重复升级。未知版本、引擎部署锁被占用时不得继续启动或重建数据库。

<a id="windows-x64-installer-acceptance"></a>

## Windows x64 安装包验收

Windows 源码验收先运行 `node shared/local-engine-identity/build-windows-private.mjs`。它使用与安装包相同的本机编译器和权限辅助程序。产物用于当前工作树，不纳入 Git。默认编译器为 MSVC，也可通过 `CC` 指定已安装的 C 编译器。

用户已确认产品 `eea04eee` → 引擎 `47540a41` 的 Windows 验收。该结论仅对应这组提交，不代表当前工作树已重跑或正式发布门禁已满足。

Windows 打包由 `desktop/scripts/package-windows.mjs` 实现，根目录 `package-windows.ps1` 转发参数和退出码，`package:win` 调用同一脚本。需使用 Windows x64、Node.js x64（版本见 [Windows 启动指南](../guide/windows-start-guide.zh.md#preparation)）、各包的锁定依赖，以及同级引擎仓锁定的 Windows x64 Rust/Cargo 工具链和已下载的 Cargo 依赖。先验证引擎，再安装锁定的 SDK 并构建产品。包内自检会真实运行受限命令和终端；请按启动指南为运行打包的 Windows 用户预先配置沙箱账户，自检不会代为配置。

```powershell
npm --prefix desktop run package:win
```

正式打包要求同级原生引擎 checkout 干净，且其 HEAD 等于产品 `engine/REVISION`。引擎 `.harness/results.json` 必须是 `win32` / `x64` 的 `rust-and-node` 完整结果，`outcome` 为 `pass`，`digest` 和 `end_digest` 均匹配当前验证输入摘要。后端 Vitest 启动时列出宿主不适用的用例；`src/dev-launcher.test.ts` 和 `src/routes/https-device-install.test.ts` 仅在 macOS/Linux 收集。文件符号链接回归继续收集，Windows 验证账号须能创建真实文件符号链接。

正式包还必须携带协议配对的 Rust Linux x64 Device 安装包，供普通 SSH 设备使用。默认读取 `release/rust-device-runtime/`，可用 `--rust-device-runtime-dir` 指定，或用 `--check-rust-device-runtime` 单独校验。正式打包在构建前校验清单、归档路径、SHA-256 和实际 ELF，并核对随包资源与源包及设备协议一致。

仅供目标机器安装验证时，显式选择预览：

```powershell
.\package-windows.ps1 --acceptance-preview
```

预览文件名带 `acceptance`。预览不执行 pin 校验，也不装入 Rust Linux Device 安装包；它仍读取引擎门禁文件并记录结果和本轮输入摘要，不要求门禁通过。预览和正式打包都必须通过同一套最终应用自检；预览不能作为合并或正式发布凭证。

脚本从 `windows-artifacts.json` 读取锁定的 Electron 版本和 SHA-256，优先复用 `release/cache/electron/`，缺少时通过官方 Electron 下载器获取；离线时可提供 `--electron-zip` 和 `--electron-sha256`。无论来源，都校验归档 SHA-256。脚本用 Cargo 从声明的引擎源码构建 `anywhere-engine.exe` 和 `anywhere-device.exe`，将两者与 `manifest.json` 装入 `resources/app/engine/`（EXE 位于 `bin/`），并核对随包二进制哈希及与 SDK 的设备协议和本机 IPC 配对。打包后的桌面启动随包 Rust Engine 与产品后端，本机设备由 SDK 连接随包 Rust Device；Python 不随包，也不是启动入口。

打包流程生成品牌 ICO 的 16/20/24/32/48/64/128/256 像素帧，为应用 EXE、安装器、卸载器与快捷方式配置同一图标。Windows 上桌面管理的 Engine 和后端进程以 `windowsHide: true` 启动，不分离到新进程组。

Windows 打包时通过 `CC` 指定的 C 编译器生成私有存储权限帮助程序，默认使用 `cl.exe`。包内桌面和后端分别调用各自安装目录下的帮助程序，使用已打开的文件句柄核对所有者和重解析点，并建立或验证受保护的 DACL。安装包自检覆盖两个副本、Unicode 路径和拒绝目录联接。源代码开发环境在缺少原生助手时才回退 PowerShell ACL 实现。独立会话的本地目录创建使用 SDK 文件设备，命令和终端使用 SDK 运行设备。

包内自检用最终应用目录里的 `Anywhere.exe` 以 Electron Node 模式运行，使用随包 Rust 程序、SDK 和临时 profile。它检查 Rust Engine 的 `/readyz` 就绪（含恢复和巡检）、SQLite、内置本地引擎连接、静态前端、文件浏览与内置资源，还通过本地 HTTP/SSE mock 验证首轮 Chat Completions 对话，不读取真实模型凭据或调用收费模型。设备和终端的断言见 [Windows 包内命令回归](#windows-in-bundle-command-regression)。

包内自检成功后才生成 NSIS 安装器，且只有安装器构建成功才写 `validation.json` 和 `SHA256SUMS.txt`。安装器未签名，按用户安装，可选目录，安装完成后不自动启动，卸载保留用户数据。包内自检不是实际安装、启动 UI 或卸载验证。

桌面默认打包测试含 Windows npm 身份、冷安装闭包、CRLF 文档、ICO 帧校验；Rust 启动路径、进程环境、首帧颜色和窗口显示时机由桌面测试覆盖。额外真实 Electron 顶栏验收：

```powershell
npm --prefix desktop run test:titlebar
```

该入口使用隔离接口与 profile，验证菜单请求、深浅主题原生按钮配色、Windows 独立顶栏和内容让位、macOS/网页原行为、拖拽排除和窗口按钮可点击。必须复用已安装且版本匹配的 Electron，不在回归时自动下载浏览器。

<a id="delivery-threshold"></a>

## 交付门槛

所有必需入口均实际执行且退出 0，未执行/环境失败/跳过必须单独报告，不能合称全绿。修复后的完整套件结果必须对应最终代码；不凭一次定向通过覆盖之前全量失败，不以 `| tail` 的成功退出码代替被测命令退出码。

最终记录：执行命令与环境、测试范围和结果、警告、必要修复、尚未覆盖的真实部署边界。执行 `git diff --check`，审查实质变更，清理本轮临时服务；只有满足用户约定后再提交推送，核对本地分支与远端提交一致。


<a id="glossary"></a>

## 术语表

- 验收预览包：供目标机器安装验证的构建；保留失败门禁，不代表正式发布。
- 包内自检：只使用打包产物与临时数据，验证实际启动和关键本机链路。
- NSIS：生成 Windows 安装与卸载程序的工具，输出真正的安装 EXE。
- 执行子进程：实际运行代理任务的引擎进程；服务端口可访问不代表它已就绪。

<a id="windows-in-bundle-command-regression"></a>

## Windows 包内命令回归

正式和预览打包都由 `desktop/scripts/check-windows-bundle.cjs` 执行最终应用自检。它通过包内 SDK 连接 Windows Rust Device，核对 Ready 声明的版本和协议摘要，验证仅新建冲突保留旧内容、普通覆盖，以及普通本机 PTY 的输入、尺寸变更、连续输出和退出。

`check-windows-sandbox.cjs` 使用同一个随包 Device，检查 NOTICE、普通能力查询不触发探测、首次受限执行后报告 `windows-acl-write`，并显式授权 Device 声明的私有临时根。断言涵盖多根写入、下次执行收窄后拒绝写入但仍能读取，以及收到 `write_denied` 时在启动命令前以 `DEVICE_UNSUPPORTED` 拒绝。它也验证受限 PowerShell PTY：允许根写入成功，未授权根写入被拒绝。产品 `/api/devices/test` 也主动探测这一能力；它只是部分写限制，不是读隔离或网络隔离。

产品首轮对话自检使用本地 fixture，核对请求包含内置技能、设备 OS 和 PowerShell 信息，并验证模型回答和运行结束事件已持久化。随后经 `/api/terminals/open` 打开同一会话的普通本机 PowerShell PTY，发送输入、等待实际流式输出并关闭；此项与受限 PTY 是独立检查。包内自检还在带 `OWNER RIGHTS` 的临时父目录下建立产品 profile，通过真实产品 API 创建工作空间，验证受限 PowerShell 能读取其中的文件，并核对父目录 ACL 除了可能新增的一条非继承导航授权外保持不变。所有互动均使用隔离的临时数据，不等同于全仓门禁或安装器验收。

Windows 原生验证注意：桌面存储的隐私检查使用实际 owner/DACL，不用合成的 `st_mode` 充当 0600；浏览器端口偏好不含密钥，Windows 仍检查普通文件、单链接与禁止链接祖先。前端 source fixture 的 `/@fs/` URL 使用 Vite 原生规范化；CLI 关闭在 POSIX 走 SIGTERM，Windows 测试通过仅父进程持有的继承 IPC 请求关闭，仍断言端口释放和私有 cache 完全回收。

`backend/src/services/subagents/frontmatter.test.ts` 由默认 Vitest 入口自动收集，覆盖 LF/CRLF metadata 解析、中文正文原始换行保留及错误分隔符拒绝；内置手册的示例提取同样接受两种合法换行，不减少示例数量或组装断言。


Windows 文件编辑与退出链还需覆盖以下默认入口（不能用单项成功替代整套门禁）：

- 引擎默认 `npm test` 的 `rust-workspace` 阶段在 Windows 执行 `cargo test --workspace`，宿主用例以 `#![cfg(windows)]` 编入。`packages/engine/crates/device-job-windows/tests/file_access_on_host.rs` 在 NTFS 临时目录上验证访问元数据绑定已打开的句柄而非路径、目录与重解析点不能作为发布目标、`apply_to` 读回确认所有者/访问表/保护位一致、重命名失败只暴露内核错误且不推断目标状态、本账户新建文件仅本账户可读、允许其他账户访问的文件不判为私有。跨账户拒绝项和受保护列表需 `Get-Acl` 与第二账户，按 Q-0068 仍是真机待办。`device-executor/tests/local_ipc/asset_publication.rs` 验证并发独立设备各自发布完整副本，SDK `tests/device-local.test.ts` 验证 `createNew` 冲突返回 `FILE_CONFLICT`、`not_executed` 且不覆盖原文件。宿主用例各自使用临时目录，不依赖用户固定路径。
- 同目录 `on_host.rs`、`stdio_on_host.rs`、`conpty_on_host.rs` 与 `packages/engine/crates/device-executor/tests/windows_reverse_run.rs` 覆盖退出链：目标代码运行前进程树已入 Job，stdin 启动即 EOF，`terminate` 以句柄确认整棵树消失而不以 PID 判活，关闭最后一个 Job 句柄回收已登记的树而释放句柄不影响未登记树，PTY 的尺寸、输入顺序和关闭预算以客户端实测为准，受限后台进程在 leader 退出后仍可终止，设备 EOF 只回收受管进程，受限前台超时会被停止，受限请求被拒绝而不降级。`device-executor/src/local_ipc/windows_exec/tests.rs` 与 `windows_process.rs` 的单元测试另覆盖撤销或取消的准入不进入启动、超时与未确认结束的判定。`device-executor/tests/local_ipc_windows_mcp.rs` 经真实 local-ipc 入口和 PowerShell 对端验证 STDIO MCP，命令、cwd、环境与实例生命周期沿用同一准入。
- SDK Runtime 的 `tests/runtime.test.ts` 随每个宿主的默认套件收集，在 Windows 断言引擎带 `--parent-control` 启动、就绪行属于自有子进程且端口一致、部署配置在写入前收紧为仅本账户/`SYSTEM`/Administrators 的非继承 DACL、硬链接配置在截断前拒绝。`tests/windows-packed-runtime.test.ts` 只在 `win32` 加入 `sdk-engine` 阶段：以真实 Windows 引擎验证 shutdown frame 与父端管道 EOF 都以 0 退出、`/healthz` 就绪并创建 `runtime.db`，且打包内容和交付目录未被改动。
- 桌面默认 `test` 收集 `lifecycle-spawn.test.ts`、`terminate.test.ts`、`private-storage.test.ts`；后端默认 `vitest run` 收集 `parent-control.test.ts` 及真实 backend-entry/history 集成测试。桌面只对自身启动并持有句柄的托管进程发私有停止请求，Windows 上以 `windowsHide` 启动、不 `detached`，先经继承 stdin 排空 IPC 再考虑强制回收；`taskkill /T /F` 只在未确认退出的强制路径，已退出进程不再收信号。后端只接受持继承 IPC 通道的父进程的关闭请求，读取失败时退出状态为未知而不是 0。


Windows 扫描与后台隔离进程回归由同一个 `cargo test --workspace` 在 Windows 收集，没有独立入口。`packages/engine/crates/device-executor/tests/local_ipc/windows_files.rs` 经 `local_ipc.rs` 的 `#[cfg(windows)]` 模块编入：`search` 命中嵌套文件及其行号、`glob` 按模式列出路径；`mklink /J` 建立的目录联接不被跟随（`glob` 结果为空，`asset.pack` 以 `INVALID_ARGUMENT` 拒绝），`file.list` 仍将其作为 `symlink` 条目报告，`file.delete` 只删除链接本身、联接目标中的文件保持不变。`work_files_bounds.rs` 在全部宿主收集，覆盖空文件、EOF、目录以及远超单次响应大小的稀疏文件，验证读取不整读文件。后台进程树的终止与回收见上一节的 `on_host.rs`，本地 MCP 的沙箱、argv、cwd、env 与实例生命周期见 `local_ipc_windows_mcp.rs`。

本文档没有观测以下边界：读取进行期间文件继续增长的上限、超长或深层路径、扫描遍历中途祖先目录被替换时的阻断。控制台标志 `CREATE_NO_WINDOW` 只存在于启动实现，宿主测试只用子进程句柄数上界间接核对继承面，没有直接断言该标志；其注释也说明更强校验需要哨兵句柄。
