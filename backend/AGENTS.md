# Anywhere 后端开发规则

本文件适用于 `backend/`。

## 启动形态与数据路径

- 两种引擎形态共用同一套代码。默认连接 `ANYWHERE_ENGINE_URL` 指定的远端引擎。`ANYWHERE_ENGINE_RUNTIME=1` 或 `engine.runtime: true` 由产品通过 `services/engine/runtime.ts` 调用 SDK 启动内嵌引擎。
- 运行时模式下引擎地址由 `startEngine()` 返回（端口自选），经 `setRuntimeEngineUrl()` 写回进程内配置；`connection.ts` 的 `engineBaseUrl()` 每次现读，凭证逻辑（注册、验证、轮换）对两种形态零差别。
- 引擎数据根固定为 `<产品数据根>/engine/`（SQLite 库、锁、临时配置都在里面，重启数据还在）；退出钩子先停引擎（SIGTERM 优雅退出）再关产品库，顺序不得反。
- 仓库根 `start.sh` 是一键启动入口：`./start.sh --data <路径>` 把产品（`product.db`）、引擎（`engine/`）、本机设备（`devices/local/`）全部统一到该路径下；不给 `--data` 默认当前用户主目录下的 `~/.anywhere-code-dev`。直接后端无显式根时始终使用 `~/.anywhere-code-dev`，`NODE_ENV=production` 不改变数据根或使其读取 App 配置。源码 Electron 显式传入开发 profile；只有打包 App 默认选择 `~/.anywhere-code` 并显式传给后端。相对数据路径从仓库根解析，目录由应用创建，不删除已有数据来排错。

## 职责与数据归属

- 产品后端拥有用户、产品配置、模型目录、项目资源发现和前端业务编排；引擎拥有 Agent 执行、会话运行状态、事件投影和设备能力。
- 引擎是独立的 anywhere 服务；当前请求与读面契约以安装的 `@anywhere-x/engine-sdk` 类型和 `docs/reference/engine-configuration.md` 为准。
- 不在产品后端复制引擎状态机，不从展示文案、HTTP 状态码或前端缓存反推 Agent 状态。
- 数据库 Schema、服务层和 Route 的字段语义保持一致；历史产品配置仅在数据库或配置迁移边界转换，业务调用不保留旧引擎兼容。
- 产品库以 `src/db/baseline.sql` 为唯一建库基线，`schema.ts` 导出 `SCHEMA_SQL` 供运行时和测试共用。新空库直接初始化为当前版本（起点 v1）；启动时仅对已登记的连续版本备份并事务升级，拒绝未知库。产品在启动内嵌引擎前通过 SDK 调用引擎独占升级，不碰远端库。验证使用临时库。
- 项目目录归认证 owner。会话执行仍以固定引擎绑定为准。配置下发使用 `configuration_snapshot`，远程本机通道使用独立的 `local_device`。

## 配置与调用

- 配置合并明确来源、优先级、完整替换或增量合并语义，以及 create/chat 中的生效时机。
- 项目资源扫描遵守文件缺失或格式错误不阻塞会话的契约；不支持的子代理字段须明确诊断。
- 引擎调用处理超时、部分成功、重试和凭证失效；非幂等请求复用稳定业务身份或幂等键。
- Route 负责校验、鉴权和协议转换，持久化及引擎调用放在明确的服务边界。

## 安全与验证

- API Key、私钥、JWT、Cookie 和 Token 不进入日志、普通 API 响应或明文下发配置。
- 产品和会话查询保持产品与用户边界，知道 ID 不等于获得访问权限。
- 修改契约或配置传播时运行 `npm test`、`npm run build`、`npm run lint`，并覆盖真实 Route → SDK stub 路径。
- 后端全量测试串行运行，不同时启动多个本包套件；测试使用临时产品目录、内存数据库和动态端口，不写用户数据根、不依赖真实模型密钥。
