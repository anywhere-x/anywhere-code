# 参与开发 Anywhere Code

[English](CONTRIBUTING.md) | 中文

这份指南告诉你拿到 Anywhere 产品仓库的源码之后怎么开始开发：环境怎么搭、目录怎么组织、一个改动走什么流程、怎么验证它没破坏别的东西、改文档要守什么规则。

**如果你是 agent：** 先读 [AGENTS.md](AGENTS.md)。它是这个仓库的施工规则，规定了环境约定、验证顺序和交付门槛；目录内的 [backend/AGENTS.md](backend/AGENTS.md) 和 [frontend/AGENTS.md](frontend/AGENTS.md) 补充局部约束。本指南是给人读的同一条流程。

<a id="what-this-repository-is"></a>

## 这个仓库是什么

Anywhere 是一个本地优先的 AI 工作客户端，有 Web 和桌面两种形态。**这个仓库只有产品侧**——界面、产品数据库、认证、资源与设备配置。执行（Agent 运行、工具调用、会话恢复）属于 Anywhere Harness 引擎，源码在同级的 `anywhere-harness` 仓库。产品通过 `@anywhere-x/*` SDK 包与引擎对话。它是什么、能做什么见 [README](README.zh.md)。

<a id="setting-up"></a>

## 搭环境

需要：

- **Node.js 与 npm**——版本以脚本里的检查为准：macOS 打包要求 22.12 及以上（`package-mac.sh`），Windows 的 `start.ps1` 要求 22.13 及以上的 22.x 版本或 24 及以上版本，且拒绝 23
- **Rust 工具链**——运行和打包都不需要。只有自己构建引擎或设备的平台包时才需要，做法见引擎仓的贡献指南
- **Git**

检出 `anywhere-code`。引擎、设备程序和 SDK 就是各锁文件钉住的 `@anywhere-x` npm 包；打包从那里取它们，发布包携带的 Linux 设备包按 backend 的锁文件下载。

根目录没有运行时依赖，后端、前端和桌面端分别安装。

```sh
npm --prefix backend ci
npm --prefix frontend ci
npm --prefix desktop ci
./start.sh                 # macOS / Linux，启动开发后端与前端
```

打开 `http://127.0.0.1:9002`。Windows 的步骤不同，见 [Windows 启动指南](docs/guide/windows-start-guide.zh.md)。

`start.sh` 只是一个开发启动器：它读仓库根目录的 `.env`，启动后端（后端从已安装的平台包启动本机引擎），等后端真正就绪后再起前端，退出时回收本轮拉起的进程。开发数据默认放在 `~/.anywhere-code-dev`，和打包版的 `~/.anywhere-code` 隔离；用 `./start.sh --data <路径>` 或 `ANYWHERE_PRODUCT_DATA_ROOT` 可以指定另一个数据根。配置项见 [.env.example](.env.example) 和 [config/product-dev.yaml](config/product-dev.yaml)。

<a id="where-things-live"></a>

## 目录怎么组织

仓库不是 npm workspace，而是几个各自带锁文件的包加一个根脚本：

| 目录 | 职责 | 自己的测试入口 |
|---|---|---|
| `backend/` | Express API、产品 SQLite、认证、资源与设备配置、引擎接入；`src/db/baseline.sql` 是唯一建库基线 | `npm --prefix backend test` |
| `frontend/` | Vue 页面与业务展示。对话骨架来自 `@anywhere-x/conversation-skeleton` 与 `@anywhere-x/conversation-data` 两个包，不在本仓库内 | `npm --prefix frontend test` |
| `desktop/` | Electron 主进程与 preload、子进程监督、内置浏览器、凭据保险箱；打包脚本在 `desktop/scripts/` | `npm --prefix desktop test` |
| `shared/local-engine-identity/` | 前后端共用的内嵌引擎身份包 | `npm --prefix shared/local-engine-identity test` |
| `contracts/` | 前后端共用的模型策略夹具（类型声明与 JSON 夹具） | 随各包测试 |
| `tools/` | 开发启动协调：`dev.mjs` 等后端就绪再起前端，`find-cargo.mjs` 定位 Cargo | `backend/src/dev-launcher.test.ts` |
| `docs/` | 架构说明、使用指南、参考 | — |
| `engine/REVISION` | 正式 Windows 打包要求的引擎提交，由 `scripts/check-engine-pin.mjs` 校验 | — |

`@anywhere-x/*` 包按各包锁文件里的 registry 版本安装，不从同级引擎仓链接；只有 `@anywhere-code/local-engine-identity` 是 `file:../shared/local-engine-identity` 的本地链接。要换 SDK 版本，改对应 `package.json` 并更新锁文件。

<a id="how-a-change-goes"></a>

## 每次改动怎么走

<a id="1-work-out-what-you-are-changing"></a>

### 1. 先弄清改什么

这个仓库的边界很清楚：**产品管谁可以做什么，引擎管一次执行怎么推进。** 动手前先判断你要改的行为落在哪一侧——产品不复制引擎的状态机，也不从展示文案、HTTP 状态码或前端缓存反推 Agent 状态。涉及引擎契约的改动先去引擎仓改，再回来对齐 SDK。契约的权威定义是安装的 `@anywhere-x/engine-sdk` 类型和[引擎配置与接入](docs/reference/engine-configuration.zh.md)。

<a id="2-change-the-code-and-its-tests"></a>

### 2. 改代码，同时改测试

改后端契约或配置传播时，测试要覆盖真实的 Route → SDK stub 路径。前端的纯归约和组件交互写单测，跨页面工作流、刷新恢复和 SSE／历史一致性写浏览器测试。测试断言用户可见行为，不锁 DOM 层级、CSS 类名或实现源码文本。

新增可独立运行的测试时，同步登记它的入口和文档——`package.json` 的脚本、[验证说明](docs/reference/verification.zh.md)的清单。只导出检查函数的辅助文件必须由实际入口调用，空执行不算覆盖。

<a id="3-verify"></a>

### 3. 验证

日常改动先运行影响范围内的测试。以真实退出码为准，不用 `command | tail` 掩盖失败。命令见下面的[验证命令](#verification-commands)。

<a id="4-update-the-documentation"></a>

### 4. 更新文档

公开文档中英成对维护，规则见[改文档](#changing-documentation)。

<a id="verification-commands"></a>

## 验证命令

所有命令从仓库根目录执行。

<a id="day-to-day"></a>

### 日常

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

定向跑一个前端测试文件：`node frontend/tests/run.mjs <文件名>`；定向跑后端：`npm --prefix backend test -- <文件路径>`。

几条和测试有关的硬约束：

- **先引擎，后产品。** 引擎的 `npm test` 会删除并重建共享的 SDK `dist`。先完成引擎构建与验证，再跑依赖 SDK 的产品构建和测试；两者不得并行。
- **后端全量测试串行运行**，不同时启动多个本包套件。
- **不要用 `rebuild:native` 准备系统 Node 测试**——它会按 Electron ABI 重建后端的 SQLite 原生模块。桌面源码开发需要 Electron ABI 时才用。
- `desktop build` 会检查内置浏览器手册是否与运行时一致；改了 `desktop/src/browser/script-documentation.ts` 后先运行 `node desktop/scripts/sync-browser-manual.cjs --write` 再构建。

<a id="the-complete-product-check"></a>

### 完整产品验证

要求“产品全绿”或整仓交付时，范围是上面日常清单的全部，外加真实引擎冒烟：在 `backend` 里用本轮构建的 `anywhere-engine` 与 `anywhere-device` 运行 `scripts/rust-engine-smoke.mjs`。`ANYWHERE_TEST_ENGINE_BIN` 和 `ANYWHERE_TEST_DEVICE_BIN` 都不设时，运行的是本检出安装的那一对；两者同时设置则指定一份冻结构建。Electron 验证还需要 Electron 的 dist 路径。完整的隔离脚本、退出码处理和各入口说明见[验证说明](docs/reference/verification.zh.md#package-level-tests-builds-and-static-checks)。

<a id="browser-and-electron-regressions"></a>

### 浏览器与 Electron 回归

浏览器专项不在默认测试里，从仓库根目录用一条命令显式运行：`npm --prefix frontend run test:browser`。它没有前提条件：Playwright runner 自己起一个隔离的源码服务器（`frontend/tests/browserSourceServer.mjs`，固定端口 19002），跑完即关闭，所以不需要先开着 dev 服务器，`CHAT_TEST_URL` 也不再被读取。Playwright 与 `@playwright/test` 是 `frontend` 的 devDependency，`npm ci` 就会安装；Chromium 二进制每台机器首次用 `npx --prefix frontend playwright install chromium` 安装，测试运行本身不下载浏览器。单独跑一个套件：`npx --prefix frontend playwright test tests/<name>.spec.mjs`。

浏览器测试只保留行为测试：每个测试断言的都是用户能观察到的结果，锁实现细节的套件已删除。浏览器测试不锁 DOM 层级、CSS 类名或源码文本。测试使用隔离夹具，不碰真实会话、profile、保险箱或数据库；不要运行会停掉既有服务的命令，不要终止用户进程。日常改动跑覆盖所改范围的那个套件；明确要求“所有现存测试入口”时才跑全部。

真实 Electron 入口（`npm --prefix desktop run test:app`、`test:workbench-layout`、`test:terminal-surface`）要串行执行，避免多个原生窗口抢焦点影响 trusted 输入。

<a id="changing-documentation"></a>

## 改文档

这个仓库的公开文档中英成对维护：`foo.md` 是英文，`foo.zh.md` 是中文，`foo.i18n.yaml` 是一致性记录。改一侧就要同步另一侧，然后重新记录：

```sh
node .agents/skills/bilingual-docs/scripts/sync-code-blocks.mjs <文件>
node .agents/skills/bilingual-docs/scripts/verify-translation-pairing.mjs --write <文件>
npm run check:i18n
```

范围在 `translation-pairing.manifest.json` 里声明：根目录 `README.md`、`CONTRIBUTING.md` 和 `docs/` 下的全部内容。`AGENTS.md` 给智能体读，只用仓库语言维护，不在配对范围。规则见 [bilingual-docs](.agents/skills/bilingual-docs/SKILL.zh.md)，术语以[术语表](.agents/skills/bilingual-docs/references/terminology.md)为准。

<a id="a-few-rules-to-know"></a>

## 几条要知道的规矩

- **工作树里已有的改动不是你的。** 不要 `stash`、`reset`、`restore`、`clean` 别人的工作；提交前核对改动范围并保留用户原有改动。
- **测试只用临时目录、临时 profile 或虚拟 home。** 不写用户数据根，不依赖真实模型密钥。
- **不得用跳过测试、吞异常、删掉仍有效的业务断言或任意加超时来制造全绿。** 失败先分清是环境、夹具还是产品逻辑，再修根因。
- **全绿指本轮全部必需检查真实退出 0。** 未执行、环境失败或跳过必须单独报告，不能合称全绿；lint 警告和构建提示如实列出。
- **API Key、私钥、JWT、Cookie 和 Token 不进日志、不进普通 API 响应、不进仓库。**
- **不推送、不发 npm、不代替用户提交。** 报告提交号和推送结果之前先取得用户约定。

完整的规则见 [AGENTS.md](AGENTS.md)。

<a id="glossary"></a>

## 术语表

| 术语 | 含义 |
|---|---|
| 产品方 | 使用引擎的产品；本仓库是 Anywhere 产品侧。 |
| 引擎 | Anywhere Harness；负责一次执行怎么推进、工具怎么调、崩了怎么恢复。 |
| profile | 产品数据的根目录布局；开发用 `~/.anywhere-code-dev`，打包用 `~/.anywhere-code`。 |
| 数据根 | profile 所在目录。 |
| 桌面宿主 | Electron 主进程；负责启动引擎和后端、分配端口。 |
| 内嵌引擎 | 由本机产品拉起的引擎。 |
| 引擎连接 | 产品导入并选择的一个已部署引擎的地址与凭据。 |
| Device | 实际执行文件和命令的环境；中文正文保留 `Device`。 |
| 工作空间 | 会话当前操作的目录及其所在设备。 |
| 骨架 | 前端里只管结构和生命周期的那一层，不含业务逻辑；由 `conversation-skeleton` 包提供。 |
| 配对 | 一篇文档的英文版、中文版和一致性记录三件套。 |
