# 术语表 / Terminology

本表约定 Anywhere 产品仓库公开文档的中英术语统一译法。翻译任一文档前先读本表；表里有的词必须按表走。引擎侧术语以同级 `anywhere-harness` 仓库的 `.agents/skills/bilingual-docs/references/terminology.md` 和 `semantic/wording.md` 为准，本表只补充产品侧概念。

**通用规则 / General rules**

- “中文”列是中文译文的正文默认用词；该列若写的是英文，则中文正文保留英文不翻译。
- 代码值、字段名、环境变量、枚举值、脚本名、包名、HTTP 路径一律不翻译，原样写在代码体里。

## 产品与身份 / Product and identity

| English | 中文 | 说明 / Notes |
|---|---|---|
| Anywhere | Anywhere | 产品显示品牌，不翻译。 |
| `anywhere-code` | `anywhere-code` | 机器标识；不翻译。 |
| product | 产品方 | 使用引擎的产品。 |
| profile | profile | 不翻译。产品数据的根目录布局；开发 `~/.anywhere-code-dev`，打包 `~/.anywhere-code`。 |
| data root | 数据根 | profile 所在目录。 |
| desktop host | 桌面宿主 | Electron 主进程；负责启动引擎和后端、分配端口。 |
| packaged app | 打包 App | — |
| source mode | 源码模式 | — |
| engine connection | 引擎连接 | 产品导入并选择的一个已部署引擎的地址与凭据。 |
| engine runtime | 引擎运行时 | 本机内嵌或远端连接。 |
| embedded engine | 内嵌引擎 | 由本机产品拉起的引擎。 |
| remote engine | 远端引擎 | 通过引擎连接访问的已部署服务。 |
| local device | 本机设备 / 内置本机设备 | 产品固定提供，不入数据库。 |
| Device | Device | 实际执行文件和命令的环境；中文正文保留 `Device`。 |
| device catalog | 设备目录 | 产品配置的设备定义。 |
| workspace | 工作空间 | — |
| project directory | 项目工作目录 | 独立于数据根选择。 |
| vault | 保险箱 | 桌面端保存凭据的加密存储。 |
| session | 会话 | — |
| side chat | 侧聊 | 从一条消息分出的独立对话。 |
| main chat | 主对话 | — |
| workbench | 工作台 | 右侧可关闭的资源标签区。 |
| composer | 输入框 | 对话底部的输入区域。 |
| timeline | 时间线 | 对话区的条目序列。 |
| skeleton | 骨架 | 前端管结构的层。 |
| engine | 引擎 | — |
| SDK | SDK | 不翻译。 |

## 模块与目录 / Modules and directories

| English | 中文 | 说明 / Notes |
|---|---|---|
| `backend/` | `backend/` | Express API、产品 SQLite、认证、资源与设备配置、引擎接入。 |
| `frontend/` | `frontend/` | Vue 页面。 |
| `desktop/` | `desktop/` | Electron 主进程 / preload、子进程监督、内置浏览器与凭据保险箱。 |
| `tools/` | `tools/` | 开发启动协调入口。 |
| `contracts/` | `contracts/` | 前后端共用的模型策略夹具。 |
| `browser-env/` | `browser-env/` | 固定版本的浏览器测试环境。 |

## 构建与验证 / Build and verification

| English | 中文 | 说明 / Notes |
|---|---|---|
| `./start.sh` | `./start.sh` | 不翻译。 |
| packaging | 打包 | — |
| Release build | Release 构建 | 不翻译 Release。 |
| Debug build | Debug 构建 | 不翻译 Debug。 |
| artifact | 产物 | 不译作 制品。 |
| manifest | manifest | 不翻译。随包产物的清单文件。 |
| protocol digest | 协议摘要 | 随包产物与 SDK 的一致性校验值。 |
| isolated fixture | 隔离夹具 | — |
| browser regression | 浏览器回归 | — |
| smoke test | 冒烟测试 | — |
| lint | lint | 不翻译。 |
| build | 构建 | — |
| signing | 签名 | 代码签名。 |
| notarization | 公证 | Apple 公证。 |
| cross-packaging | 交叉打包 | 在一种架构上打包另一种架构。 |

## 输入语法与浏览器 / Input syntax and browser

| English | 中文 | 说明 / Notes |
|---|---|---|
| input reference | 输入引用 | 在输入框里引用文件或资源的语法。 |
| file reference | 文件引用 | — |
| `@` reference | `@` 引用 | 不翻译 `@`。 |
| built-in browser | 内置浏览器 | — |
| browser script | 浏览器脚本 | 经 MCP `js` 工具执行的页面脚本。 |
| annotation | 标注 | 用户在页面或消息上选中并评论的 tag。 |
| MCP | MCP | 不翻译。 |
| hook | 钩子 | — |
| rule | 规则 | 用户配置的规则文件。 |
| skill | 技能 | — |
| subagent | 子智能体 | 产品 UI 用语；引擎规范里对应“子代理”。 |
| resource | 资源 | 产品管理的模型、智能体、技能、规则、MCP 等的统称。 |

## 不翻译的代码值 / Code values that are never translated

`ANYWHERE_ENGINE_BIN`、`ANYWHERE_DEVICE_BIN`、`ANYWHERE_ENGINE_URL`、`ANYWHERE_ENGINE_RUNTIME`、`ANYWHERE_PRODUCT_DATA_ROOT`、`ANYWHERE_PRODUCT_CONFIG`、`ANYWHERE_LOCAL_DATA_ROOT`、`ANYWHERE_DEFAULT_USER_ID`、`ANYWHERE_DESKTOP_BROWSER_*`、`PLAYWRIGHT_MODULE`、`CHAT_TEST_URL`、`VITE_BACKEND_URL`、`PORT`、`FRONTEND_PORT`、`NODE_ENV`、`product.db`、`product.yaml`、`local-identity.json`、`anywhere-engine`、`anywhere-device`、`@anywhere-x/*`、`com.anywhere.code`，以及全部 npm 脚本名（`test:browser`、`test:app`、`rebuild:native` 等）。

## 旧产品专名 / Retired product names

旧产品体系有一批专名，不是 Anywhere 术语，公开文档中不得出现，公开仓库也不列出这些名字本身。遇到旧材料里的这类词，改用下面的通用词；这些词只用于解释常规的产品架构与接入方式。

| English | 中文 | 说明 / Notes |
|---|---|---|
| conventional configuration plane | 常规配置面 | 只用于解释常规产品架构。 |
| conventional runtime plane | 常规运行面 | 只用于解释常规产品架构。 |
| product / example product | 产品 / 示例产品 | 指被接入的调用方产品。 |
| conventional integration | 常规接入方式 | — |
| conventional tool set | 常规工具集 | — |

Old product-system proper names are not Anywhere terms and MUST NOT appear in public documentation; the public repository does not list the names themselves either. When you meet one in older material, use one of the generic terms above. They are only for describing the conventional product architecture and integration.

## 术语表 / Glossary

- **术语表**：记录全库每个概念唯一中英译法的表。
- **配对**：一篇文档的英文版、中文版和一致性记录三件套。
- **契约值**：由 schema 或机器契约固定拼写的数据值，任何语言下都不翻译。
