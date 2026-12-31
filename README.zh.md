# Anywhere

[English](README.md) | 中文

**Anywhere 是一个本地优先的 AI 工作客户端。** 你在里面和 agent 对话，agent 替你读写文件、跑命令、操作浏览器、派子智能体并行干活；设备、模型、技能和权限都由你自己配置。它有 Web 和桌面两种形态，桌面版是一个 Electron 应用。

它建立在开源的 [Anywhere Harness](https://github.com/anywhere-x/anywhere-harness) 引擎之上：**引擎负责执行，Anywhere 负责使用。** 这个仓库只有产品侧——界面、产品数据库、认证和资源配置；引擎的源码在另一个仓库。

<a id="what-it-does"></a>

## 它能做什么

| 能力 | 具体来说 |
|---|---|
| **和 agent 对话** | 流式的对话界面。agent 的每一次工具调用、子智能体派遣和等待审批都显示在时间线上，可以展开看细节、回退到之前某一步重新来、从某一步分叉出新会话。 |
| **连接多台设备** | 本机、SSH、HTTPS 设备用同一种方式添加。一个会话的工作目录可以在任何一台设备上，文件操作和命令都在那台设备上执行。 |
| **用自己的模型** | 配置任意 Anthropic 或 OpenAI 系协议的模型，按需设置思考档位、重试和超时。模型凭据加密保存。 |
| **内置浏览器** | agent 可以打开网页、读取页面、点击、填表、截图。浏览器桥只监听本机回环地址，凭据按账号隔离。 |
| **扩展 agent** | 技能按需加载给模型看；子智能体有自己的模型、工具和权限；MCP 服务器把第三方工具接进来。内置三个技能和一个通用 worker 子智能体。 |
| **控制权限** | 三档预设（默认、AI 审查、完全访问），也可以按路径和规则自定义。子智能体的权限不能超过派它的代理。 |
| **多引擎** | 同时保存多个引擎连接，本机内嵌一个、远端部署的再加几个，按会话选用。 |

<a id="how-it-splits-the-work-with-the-engine"></a>

## 它和引擎怎么分工

理解这个分工能省掉很多困惑：

| 事情 | 谁管 |
|---|---|
| 谁能登录、看到哪些会话、能不能用某台设备 | **Anywhere**——账号、会话目录、设备授权都在产品的 SQLite 里 |
| 一次执行怎么推进、工具怎么调、崩了怎么恢复 | **引擎**——Anywhere 通过 SDK 把配置随每次请求交过去 |
| 模型列表和 API Key | **Anywhere**——引擎不维护模型目录 |
| 对话历史和执行记录 | **引擎**——Anywhere 只保存已读位置和会话归属，不存历史正文 |

所以 Anywhere **不是**引擎的“界面皮肤”：它是一个完整的产品，有自己独立的账号体系和资源管理，只是把“执行”这件事交给引擎。这也是为什么你可以把 Anywhere 接到自己部署的引擎上。

<a id="layout"></a>

## 目录

| 目录 | 职责 |
|---|---|
| `frontend/` | Vue 页面。`skeleton/` 管结构，`timeline-connector/` 把引擎条目转成视图，`view/` 管业务展示 |
| `backend/` | Express API、产品 SQLite、认证、资源与设备配置、引擎接入 |
| `desktop/` | Electron 主进程与 preload、子进程启动监督、内置浏览器、凭据保险箱 |
| `shared/` | 前后端共用的包，例如内嵌引擎的身份管理 |
| `tools/` | 开发启动协调：等后端就绪再起前端，退出时回收进程 |
| `contracts/` | 前后端共用的模型策略夹具 |
| `docs/` | 架构说明、使用指南、参考 |

<a id="getting-started"></a>

## 开始使用

<a id="desktop-app"></a>

### 桌面版

[下载 Anywhere 桌面版](https://github.com/anywhere-x/anywhere-code/releases/latest)。安装包已包含引擎和本地设备程序。请按处理器架构选择文件，下载后用 `SHA256SUMS.txt` 核对校验值。

| 系统 | 架构 | 安装包 |
| --- | --- | --- |
| macOS | Apple 芯片（arm64）、Intel（x64） | DMG，临时签名，未经 Apple 公证 |
| Windows | x64 | EXE，未签名 |
| Linux | x64、arm64 | Debian 或 Ubuntu 可用 DEB，也可选择便携版 AppImage |

[桌面端流水线](.github/workflows/desktop.yml) 在各目标平台上构建和自检。PR 和手动运行只生成测试产物。在已合入 `main` 的提交上推送与 `desktop/package.json` 版本一致的 `v<版本>` 标签后，流水线会统一发布 7 个安装包。各平台验收范围见[验证说明](docs/reference/verification.zh.md#windows-x64-installer-acceptance)。

<a id="from-source"></a>

### 从源码运行

需要 Node.js 和 npm。引擎、设备程序和 SDK 以 `@anywhere-x` npm 包的形式安装，版本由各锁文件钉住；运行和打包都不需要同级仓库，也不需要 Rust 工具链。

```sh
npm --prefix backend ci
npm --prefix frontend ci
npm --prefix desktop ci
./start.sh                 # macOS / Linux
.\start.ps1                # Windows
```

两个启动脚本是同一个启动器的两种写法：macOS 和 Linux 上的 `./start.sh` 与 Windows 上的 `.\start.ps1` 接受相同的选项，各用自己 shell 的拼法。

| 选项（macOS / Linux） | 选项（Windows） | 启动什么 |
| --- | --- | --- |
| `--web`（默认） | `-Web`（默认） | 后端和前端开发服务器，浏览器打开 `http://127.0.0.1:9002`。 |
| `--app` | `-App` | 已构建的桌面 App，需要后端、前端和桌面的构建产物。 |

后端自己启动并持有本机引擎。引擎和设备程序来自 npm 平台包；要运行同级 `../anywhere-harness` 当前构建的那一对，加上 `--engine`（`-Engine`），`--engine build`（`-Engine build`）先构建，`--engine restore`（`-Engine restore`）换回发布版。 不需要导入或配置任何东西。

开发数据默认放在 `~/.anywhere-code-dev`，和打包版用的 `~/.anywhere-code` 隔离。配置项见 [.env.example](.env.example) 和 [config/product-dev.yaml](config/product-dev.yaml)。

<a id="going-deeper"></a>

## 深入了解

| 想知道 | 读 |
|---|---|
| 引擎怎么接、请求配置怎么组装、产品和引擎的全部契约 | [引擎配置与接入](docs/reference/engine-configuration.zh.md) |
| 前端骨架怎么分层、引擎条目怎么变成视图 | [骨架与数据转换](docs/architecture/skeleton-sdk-boundary.zh.md) |
| 骨架的数据模型与条目生命周期 | [骨架数据模型](docs/architecture/skeleton-data-model.zh.md)、[条目生命周期](docs/architecture/skeleton-entry-lifecycle.zh.md) |
| 添加 SSH 或 HTTPS 设备 | [SSH 设备](docs/guide/ssh-devices.zh.md)、[HTTPS 设备](docs/guide/https-devices.zh.md) |
| 输入框里的 `@` 引用语法 | [输入与 Markdown 引用语法](docs/guide/input-reference-syntax.zh.md) |
| 动态工作台、侧聊、浏览器脚本 | [动态工作台](docs/guide/dynamic-workbench.zh.md)、[侧聊](docs/guide/side-chat.zh.md)、[浏览器脚本 API](docs/guide/browser-script-api.zh.md) |
| 在 Windows 上从源码启动 | [Windows 启动指南](docs/guide/windows-start-guide.zh.md) |
| 怎么验证改动 | [验证说明](docs/reference/verification.zh.md) |
| 打包桌面版 | [引擎配置与接入](docs/reference/engine-configuration.zh.md)里的打包边界、[验证说明](docs/reference/verification.zh.md) |

<a id="taking-part"></a>

## 参与开发

- **给 agent：** 先读 [AGENTS.md](AGENTS.md)——这个仓库的施工规则、环境约定和验证顺序。
- **给人：** 上面“从源码运行”搭好环境后，按[验证说明](docs/reference/verification.zh.md)跑测试。改文档遵守 [bilingual-docs](.agents/skills/bilingual-docs/SKILL.zh.md) 的配对规则。

```sh
npm --prefix backend test
npm --prefix frontend test
npm --prefix desktop test
npm run check:i18n
```

<a id="glossary"></a>

## 术语表

- **产品 / 引擎**：产品管谁可以做什么，引擎管一次执行怎么推进。本仓库是产品。
- **会话**：一段对话及其全部执行记录。归属和排序在产品里，历史在引擎里。
- **设备**：文件、命令和工作目录实际所在的地方；本机、SSH 或 HTTPS。
- **工作空间**：会话当前操作的目录及其所在设备。
- **骨架（skeleton）**：前端里只管结构和生命周期的那一层，不含业务逻辑。
- **内置技能**：随产品打包、默认可用的技能说明，例如浏览器操作指南。
- **子智能体**：由主 agent 派遣、有自己的模型和权限的下级 agent。
- **引擎连接**：一个可用的引擎实例（本机内嵌或远端部署）及其产品凭据。
