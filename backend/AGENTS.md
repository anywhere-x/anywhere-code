# Anywhere 后端开发规则

本文件适用于 `backend/`。

## 启动形态与数据路径

- 只有一种引擎形态：后端始终自己启动本机引擎，没有开关，也不默认连接远端引擎。可执行文件由 `services/engine/executable.ts` 的 `resolveEngineExecutable()` 解析——打包 App 用 `<产品根>/engine/bin`，开发检出经入口包 `@anywhere-x/engine` 取已安装的引擎平台包；本机设备由 `localDeviceExecutable()` 以同样顺序解析，开发检出经入口包 `@anywhere-x/device` 取设备自己的平台包 `@anywhere-x/device-<os>-<cpu>`（引擎平台包只带引擎，产品把解析到的设备路径经部署配置 `server.local_runtime.device_executable` 告诉引擎）。没有任何环境变量指名引擎或设备程序。开发时要用同级 `../anywhere-harness` 当前构建的引擎和设备，用仓库根的 `./start.sh --engine`（先构建再拷用 `--engine build`，换回发布版用 `--engine restore`）：它在应用启动前把那一对可执行文件拷进 `backend/node_modules/@anywhere-x/` 已安装的平台包并改写清单里的摘要，应用的解析逻辑不变、也不知道文件被换过；引擎和设备成对替换，缺一个就拒绝启动。
- 引擎地址由 `startEngine()` 返回（端口自选），经 `setRuntimeEngineUrl()` 写回进程内配置；`connection.ts` 的 `engineBaseUrl()` 每次现读。引擎是后端的子进程，由 `services/engine/runtime.ts` 监督：意外退出先立即重启，之后指数退避（封顶 30s）且不限次数，期间 `/api/health` 报 `engine.state=degraded`，就绪后回到 `healthy`；正常停机不计故障。因为端口会变，每次启动都要重新写回地址。桌面壳只启动后端，不再启动引擎。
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
