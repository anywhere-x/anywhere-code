# Engine configuration and integration

[English](engine-configuration.md) | 中文

> 本仓只放产品侧。引擎与设备程序不在此构建：它们来自 npm 平台包 `@anywhere-x/engine-<os>-<cpu>` 与 `@anywhere-x/device-<os>-<cpu>`，经入口包 `@anywhere-x/engine` 与 `@anywhere-x/device` 解析。
> 产品始终自己启动引擎：无论哪种启动方式（Web 开发、Electron 源码开发还是打包 App），后端都把本机引擎作为自己的子进程拉起。不需要手工启动，也没有引擎地址需要配置。
> 产品与引擎通过 SDK 使用 HTTP + JSON + SSE。
> 开发和验证命令见根 README。

<a id="direct-product-device-calls-and-terminal"></a>

## 产品直接设备调用与 Terminal

产品通过 `connectProductDevice()` 获取统一 `Device`，文件、目录事实、Git、工作区资源扫描和交互终端均使用同一组方法。
连接工厂对本机创建 `@anywhere-x/engine-sdk` 的进程内 `LocalDevice`，对远程创建 `@anywhere-x/engine-sdk` 的 HTTP `DeviceClient`；
两者遵循同一设备协议，HTTP Runtime 也复用 LocalDevice 的实现。本机产品操作无需启动 loopback HTTP，也无需智能体引擎在线。
智能体的后台进程观察与停止仍经过引擎，并按 `(session_id, agent_id, process_id)` 校验归属，不使用交互终端记录代替。

交互终端的 Shell、PTY、平台路径和环境变量由设备层处理，前端使用 xterm.js 解析原始输出及输入，产品不拼接平台 Shell 命令模拟终端。
产品库 `terminals` 只持久化 owner、session、device、root/cwd、标签名和顺序；不存传入的 `env`。
刷新页面只停止前端观察，不关闭设备 PTY；恢复同一 terminal ID 并重放设备保留输出。明确关闭交互标签才请求关闭 PTY。
PTY 本身及滚动输出由设备进程持有，不承诺跨设备进程重启复活；明确丢失和已结束的 PTY 不在刷新列表中返回，网络不可达不能被推断成已结束。

设备输出以绝对字节游标续读，单个终端保留最近 16 MiB；`base_offset` 声明被截断的历史边界，前端提示缺口后继续读取。
当前活动终端通过 `terminalOutput(id, offset, {follow: true, signal})` 保持持续 SSE，PTY 有输出就推送，正常交互路径不再每隔 250ms 发起快照读取。切换标签或隐藏面板取消观察，保留 PTY 和游标；恢复后续读。默认不传 `follow` 仍是兼容的有限快照读取。输入使用独立有序 HTTP POST；长连接只对建连设置超时，建立后不因普通请求时限断流，心跳和背压由转发层处理。
`terminalStatus()` 是轻量读面，不通过重下载历史输出判断存活。运行中输入 ID 去重保留最近 4096 项，由设备 facts 明确声明窗口。
设备关闭后会释放输出与去重集合，终态记录和自然退出历史均有界回收。

<a id="run-limit-wiring-contract"></a>

## 运行限制接线契约

产品运行配置 `limit_config.max_iters` 与 `limit_config.max_running_subagents` 默认均为 `null`（不限）；首次开启分别填入 2000 与 10，已有显式自定义值原样保留。关闭提交 `null`，当前账号内的设置草稿保留最近数值供重开；清空已开启数字框恢复 2000/10。“恢复初始设置”保存两项为 `null`，同时重置显示草稿为 2000/10；刷新后从服务端恢复状态及已保存数值，关闭期间的显示草稿不单独持久化。

请求组装将轮数映射到 `config.budget.max_steps`；并发数只作为引擎顶层 `config.max_running_subagents` 下发，显式 `null` 同样保留，不放入 `budget` 或 `subagents[]` 定义。运行时长仍初始化为 `budget.max_wall_s = 86400`，独立开关可保存 `null`。模型重试、网络超时和输出停滞超时分别由运行配置初始化为 10、120 秒和 180 秒，向主模型、显式子模型及 reviewer 透传。产品 Route 在写库前原子校验限制与 context；非法值不得部分更新其他配置。回归入口见 [验证说明](verification.zh.md#model-runtime-parameter-regression)。

`max_running_subagents` 是入口的活动子代理限制。活动以任务尚未终局为准：已接受的派遣、续发，以及名义 `running` 的子代理均计入，阻塞和等待不释放活动名额；同一子代理按身份只计一次。新建或唤醒空闲子代理时达到上限，工具直接返回可重试的 `subagent_capacity_exceeded`，拒绝不创建子代理或投递任务；给活动子代理追加消息不增加名额。已接受任务的暂停、恢复和故障接手不受这个上限拦截，不因该限制引入排队或新的 SSE 状态。执行租约继续负责唯一执行权与失效隔离，不承担这项活动配额。

<a id="message-level-metadata-contract"></a>

## 消息级 metadata 契约

`SessionChatInput` / `sessions.chat` → `POST /api/sessions/chat` → SDK `submitSessionInput`。产品的顶层可选 `metadata` 映射到 `input.metadata`，值为产品自定义的自由 JSON 对象。省略或 `null` 表示无声明，空对象 `{}` 保留；数组、标量被 Route 以 `400 INVALID_ARGUMENT` 拒绝，不另设 metadata 大小限制，沿用总请求上限。

metadata 独立于 `content`、图片和 `config`。引擎保存并投影到 inbox 与 timeline，不进入模型输入；键名、来源含义与解释由产品自行定义，本产品不根据 `source` 等任意键自动推断身份或新增展示卡片。前端 `InboxItemView`、未读占位节点、`input.received` 和 `inbox.message` 节点均保留外层 metadata，历史与 SSE 共用同一投影。发送意图重试、撤回草稿保存/恢复、编辑重发保存/恢复保留原对象值，并沿用既有请求身份规则。

<a id="permission-wiring-contract"></a>

## 权限接线契约

产品用 `permission.preset` 选择引擎已定义的常用配置，引擎负责完整查表展开与显式合并。
产品自组模式用 `permission.name` 标记，并提供具体配置；显示名原样透传回显，不参与引擎权限计算或 AI 审查。
两字段可共存，不能归一化成一个字段，也不能因“不直接决策”而删掉。
权威见引擎仓权限规范 PM-25、PM-26、PM-28；子代理文件格式见内置技能 `anywhere-usage-guide` 的"注册 Subagent"一篇。

子代理支持 `preset` 引用；先展开再按原收窄规则检查父权限上限，违反上限时返回具体扩权字段错误。
父级 `presence`、`attitude`、`reviewer` 仍由父代理提供，不能把“只能收窄”变成禁用预设选择。
引用及产品显示名在保存、请求、代理回显和重载中保持；有效权限是计算结果，不反向覆盖源选择。

```json
{
  "permission": {
    "preset": "workspace_default",
    "name": "产品工作区模式"
  }
}
```

子代理的权限片段放在 `subagents[].permission`，例如父级 `full_ask` 下使用
`{"preset":"readonly","name":"代码审查模式"}`。没有引擎预设的产品自组子模式可以使用：

```json
{
  "permission": {
    "name": "产品临时目录模式",
    "paths": { "write": { "allow": ["{tmp}"] } },
    "description": "产品声明的临时目录限制，父权限上限仍适用"
  }
}
```

当前没有自定义预设注册入口。未知 `preset` 明确报 `INVALID_CONFIG`，不当成标签或按完整字段兜底。

产品权限选择器只提供三档：

| 产品选项 | 下发声明 |
|---|---|
| 默认权限 | `permission.preset = workspace_default`，由引擎完整展开 |
| AI 审批 | 引用 `preset = workspace_default`，仅覆盖 `name = ai_review`、`attitude = ai_review`、审批模型 `reviewer` 及准确说明；`presence`、`paths`、`rules` 由引擎默认 preset 展开 |
| 完全访问 | `permission.preset = full_access`，由引擎完整展开 |

AI 审批模型在「设置 → 模型」的供应商列表下方统一配置。所有启用 AI 审批的会话共用这一设置。默认跟随各会话的主模型，也可以按模型 ID 固定一个可用模型。切换供应商或会话不会改变固定选择。固定模型被删除或供应商停用后，AI 审批请求会被拒绝，直到用户重新选择或恢复跟随。

后端使用解析出的审批模型组装 `permission.reviewer.model`，`timeout_s` 固定为 120 秒。审批使用该模型公开 `thinking_options` 数组的第 0 项。如果模型支持关闭思考，第 0 项为 `off`。没有档位的模型使用基础 `off` 配置。模型身份、协议、连接和加密凭证与普通模型走同一组装流程。主模型的思考档位独立生效。

历史八个引擎 preset 保留原引用和兼容回显，可继续原样发送，但不再作为产品下拉选项；不把历史档位映射为更宽权限。`/sessions/chat` 的完整权限对象是本轮请求覆盖，不承诺保存为产品会话默认值。客户端继续发送任意自组模式必须持有完整原声明；代理摘要只有 `name` 而没有可恢复的预设或完整原声明时，会话页保持“未选择权限”并要求明确选择，不能自动补 `workspace_default`，也不能从名称反建路径或规则。产品内置 AI 审批在 `preset = workspace_default`、`name = ai_review`、`attitude = ai_review` 的明确回显组合下恢复选择；其他 preset 不因 AI 名称或态度被替换。无 preset 的旧 AI 摘要无法恢复完整路径和规则，沿用“未选择权限”语义阻止普通续发并提示明确重选；只有用户重选 AI 审批才生成新的默认 preset 组合。已有完整发送意图与编辑重发稿按原对象重试，不自动重写其路径。新 AI 选择保留默认工作区与临时目录写边界和五条 `ask` 规则（`git push`、`git commit`、`sudo`、`| sh`、`| bash`）；命中这些规则或需要确认的越界操作进入 AI 审批。真实 SDK → 引擎 `load_config` → `restore_config` → `derived` 集成验证规则不丢失、不重复，子代理保留自己的 preset/name/更窄路径并继承父 AI 态度与审批模型。

AI 审批仍保留工作区默认边界，不代表已经获得额外权限。给主智能体的 `permission.description` 明确要求：普通范围内操作照常执行；用户任务确需 Bash 脱箱时，先提交非空 `sandbox_escape_reason` 说明必要性，由 AI 批准或拒绝，无需用户点击且不保证批准。确认是沙箱限制导致失败后可带理由重新申请，不能反复原样重试或绕过限制。脱箱不授予 sudo／管理员身份，禁访路径、红线与凭据保护仍有效；界面上的简短描述与这段模型指引分开维护。

审批器结合被审批代理当前及之前两次有效执行的全部已读合法用户请求判断，先排除回退死区，按旧到新排列且较新的修改／取消优先；不跨父代理读取历史。主代理使用人类请求，子代理使用收到的任务和续发消息。用户无需提供精确 Shell 语法，审批判断具体操作是否为完成任务合理必要、范围适当；脱箱理由是待评估的数据，不是已经批准的授权。

审批仅回答本次审批块，不提供记住规则、查看或管理历史审批规则的入口与 API。后续请求只使用当前显式 `permission.rules`，不从历史会话列自动追加规则。历史数据库列和迁移仅为存储兼容保留，不再读取或下发。

`name` 本身不产生限制，不凭名字猜只读或完全访问。产品不维护另一套权限默认值，也不只展开写路径而漏掉预设的 `ask` 规则。

<a id="session-archive-and-deletion-contract"></a>

## 会话归档与删除契约

归档与恢复以引擎确认结果为准。点击归档先只检查引擎的归档前提：产品通过持久化绑定调用 SDK `archiveSessionNext`，不带 `close_active`，不自行停止任何执行。引擎以 `ARCHIVE_BLOCKED` 拒绝时什么都没有被停止；产品把引擎报告的未完成事项（运行中的任务、等待答复的事项、排队的输入）展示给用户，询问是否停止该会话并归档。只有用户明确确认，才以新的请求编号、带 `close_active: true` 重发请求，因此用户不必另行停止主、子代理或放弃遗留后台登记。单会话与批量入口接受同一个严格布尔 `force`，只允许伴随归档；批量操作中，被引擎拒绝的会话只询问一次，只对确认的那些重发。引擎在同一个会话事务中收回全部执行权、按停止契约结束执行、处理未生效投递并放弃后台进程登记，再打包归档；成功前不开放新的热事实写入，事务失败整体回滚。放弃登记不杀设备上的系统进程，也不伪造正常完成结果。普通归档模式仍保留前提检查，产品不通过分步重试绕过守卫。关闭侧聊是用户已确认的移除，其归档步骤直接收尾该侧聊；宿主归档以同样方式收尾它托管的侧聊。

产品只在引擎确认后更新目录的 `archived` 标记；授权错误、引擎不可达或事务失败时保留原标记并返回具体错误，不把可自动收尾的运行状态当作需要用户手工处理的前置条件。单个与批量操作共用此规则，批量响应的 `updated` 只包含已确认成功的会话，失败项单独返回。绑定解析按明确的会话路由识别 `id`，不把其他资源的同名字段当成会话。

归档成功后不能读取或继续该会话；当前正在查看该会话时跳回首页。归档页只提供恢复与永久删除，不提供历史内容预览。恢复同样必须获得引擎确认，失败的会话留在归档列表。收尾归档保留排队消息，但清除其自动唤醒声明；取消归档不因旧任务自动重新执行，新的用户请求才继续工作。操作期间切换账号、引擎或会话，迟到响应不得修改新范围的界面状态。

引擎部署配置 `server.archive_retention_s` 指定归档内容保留秒数，默认 **604800 秒（7 天）**；期限从成功归档时起算，由引擎巡检到期清理，重复归档确认不延长期限。`server.allow_archive_delete` 默认 `false`，关闭时产品不能提前清除。Anywhere 的后端内嵌运行时与桌面宿主都显式开启此开关，保留时长沿用引擎默认值；独立远端引擎由部署方配置，例如：

```yaml
server:
  archive_retention_s: 604800
  allow_archive_delete: true
```

产品永久删除仅用于已归档会话。SDK `deleteSession` 向 `POST /sessions/delete` 提交会话编号和稳定请求编号。产品核对并保存成功回执，再清理本地资源、目录项和绑定。收到回执后的清理失败可以继续处理。首次成功回执未收到时，后续 `SESSION_NOT_FOUND` 无法确认该次删除，产品保留目录项并返回错误。删除保留引擎的会话清除记号与产品权属，设备工作目录和文件仍由设备管理。

<a id="web-development-environment"></a>

## Web 开发环境

Web 开发使用三个进程。前端和后端由开发者启动；引擎由后端自己启动，是它的子进程：

| 进程 | 谁起 | 默认地址 |
|---|---|---|
| 产品后端 | `cd backend && npm run dev`，或在仓库根执行 `./start.sh` | `http://127.0.0.1:9001` |
| 引擎（anywhere） | 后端，作为它自己的子进程 | 引擎启动时自选：一个空闲的 loopback 端口，回报给后端 |
| 前端 | `cd frontend && npm run dev` | `http://127.0.0.1:9002` |

<a id="how-the-engine-is-configured"></a>

### 引擎是如何配置的

没有手工编写的引擎部署文件。后端在每次启动时自行组装引擎配置，经 `@anywhere-x/engine-runtime` 交给引擎，由它落盘供引擎读取；只运行产品的开发者不需要编辑任何一份。后端写进去的内容是固定的：

| 配置段 | 后端写入什么 | 用途 |
|---|---|---|
| `server.deployment_mode` | `single` | 单进程，SQLite 存储与进程内消息总线 |
| `server.host` | `127.0.0.1` | 仅 loopback。不写端口，`@anywhere-x/engine-runtime` 随后让引擎自选空闲端口（端口 `0`） |
| `server.transport_key` | 本 profile 的传输私钥 | 为产品发往引擎的请求签名 |
| `server.master_keys` | 本 profile 的主密钥及其密钥标识 | 解开产品送来的 `$enc` 信封 |
| `server.local_devices` | `allow` | 产品经本机设备操作这台电脑上的文件 |
| `server.local_runtime` | 本机设备可执行文件、它的 profile 目录和宿主范围 | 告诉引擎设备程序在哪里；只要配置了 `local_runtime` 就必须给出 |
| `server.allow_archive_delete` | `true` | 允许产品在保留期满之前删除已归档会话 |
| `auth.allow_product_registration` | `true` | 放行产品对本 profile 的注册；开放注册要求监听 loopback |
| `components` | SQLite 存储与进程内总线，除非产品 YAML 另有指定 | 产品为引擎做出的存储选择 |

密钥来自产品数据根下 `engine/local-identity.json` 这份 profile 身份记录：产品在首次启动时创建它，对已有 profile 绝不重新生成。

传输私钥和主密钥是以明文写进这份启动配置的，所以该配置文件只在引擎需要读取它的时候存在：引擎在启动时读取一次，读取先于就绪通告；引擎一起来，后端就删除该文件。profile 之下不保留密钥材料的第二份副本，删除 `engine/local-identity.json` 即是轮换。

独立引擎自己的配置属于不由产品运行的部署，以引擎仓库为准；产品不读取它，本文也不描述它。

<a id="product-side-environment-variables"></a>

### 产品侧环境变量

| 变量 | 说明 |
|---|---|
| `ANYWHERE_ENGINE_URL` | 引擎地址。产品并不通过配置的地址去连它的引擎：每次启动都用刚拉起的引擎所回报的地址覆盖它。不需要设置 |
| `ANYWHERE_PRODUCT_CONFIG` | 显式指定产品 YAML；否则使用用户配置与代码默认值，见根 README |
| `ANYWHERE_PRODUCT_DATA_ROOT` | 产品数据根（SQLite product.db 落这里）；后端无显式根始终默认 `~/.anywhere-code-dev`；只有打包 App 默认选 `~/.anywhere-code` 并显式传给后端，`NODE_ENV` 不决定 profile |
| `ANYWHERE_DEFAULT_USER_ID` | 可选身份覆盖；默认当前系统登录账户（进 JWT 的 `sub`） |
| `PORT` | 后端监听端口，缺省 9001 |

```sh
cd backend && npm run dev
```

启动后端时不需要任何引擎设置。每次启动都会打开 profile 的产品库、启动本机引擎、为新 profile 向它注册一次产品、把产品的持久连接绑定到引擎回报的地址，然后才开始监听。profile 的首次启动和之后的每次启动走同一条路径：没有单独的首次注册步骤，也没有哪一次启动会复用先前的注册。

产品访问引擎的凭证保存在 profile 的加密凭证保险箱里，挂在产品库的内建连接之下，每个请求都用它；之后的启动不再注册。已有 profile 的身份记录缺失时会被拒绝，而不是发给它一把新钥匙，因为新钥匙读不出旧钥匙封存的内容。

<a id="electron-source-development-and-release-boundary"></a>

### Electron 源码开发与发布边界

先构建 `backend` / `frontend`，再按 Electron ABI 重建 `better-sqlite3`，运行桌面
`npm run dev`。后端始终自己启动本机引擎，桌面壳只启动后端。打包 App 使用 `engine/bin/` 下的引擎；开发检出经 `@anywhere-x/engine` 取运行所在操作系统与架构的 npm 平台包中的引擎。引擎平台包只带引擎。Device 来自它自己的平台包 `@anywhere-x/device-<os>-<cpu>`，经入口包 `@anywhere-x/device` 解析；后端再经 `server.local_runtime.device_executable` 告诉引擎它在哪里，只要配置了 `local_runtime`，引擎就要求这个键。没有任何环境变量指名引擎或设备程序。
源码 `start.sh`、未打包桌面与开发后端默认使用当前用户主目录下的 `~/.anywhere-code-dev`，打包 App 默认使用当前用户的 `~/.anywhere-code`。每个 profile 的 `product.db` 在根目录，内嵌引擎在 `engine/`，本机设备在 `devices/local/`；桌面 KV、保险箱与日志同属所选 profile。引擎的启动配置 `engine/engine-config.json` 在每次启动时写在数据库旁边，引擎开始服务后即被删除，所以在运行中的 profile 里不应找到它；密钥材料本身位于 `engine/local-identity.json`。目录由应用创建，YAML 的相对数据路径从仓库根解析。`ANYWHERE_PRODUCT_DATA_ROOT` 可明确覆盖根，源码与打包桌面都显式传给后端。后端无显式根时始终使用 `~/.anywhere-code-dev`；`NODE_ENV=production` 只参与仓库 YAML 选择，不选择 App profile，也不使后端读取 `~/.anywhere-code/product.yaml`。同一数据根内的启动方式复用持久密钥材料，不生成彼此不兼容的独立密钥；不同 profile 彼此隔离，不删除或重建存量密钥。独立部署的引擎保持原有 cwd 下 `engine.db` 默认行为。产品配置只读取所选 profile，不隐式读取其他 profile，桌面不会强制指定不存在的生产 YAML。

桌面安装包交付配套的 Rust Engine、Device 与 Node SDK。构建和验证入口见[产品 README](../README.zh.md)。

桌面登录使用密码认证，Web 保留现有扫码 OAuth。桌面主窗口的 origin 守卫保持启用；
当前没有桌面 OAuth 回流能力，不展示桌面扫码入口，不向外站授予产品 preload。

产品名称、桌面桥与产品配置统一为 `anywhere`、`window.anywhereDesktop` 和
`ANYWHERE_*`。默认产品身份取当前系统登录账户（`os.userInfo().username`），可用
`ANYWHERE_DEFAULT_USER_ID` 显式覆盖。当前用户空间不导入或兼容旧用户数据；旧目录、
环境名、偏好、保险箱、密钥和数据库均不读取或迁移，也不删除真实旧数据。

内置浏览器 MCP 保留当前引擎的平铺 `_meta.session_id = engine_session_id`；产品后端在已绑定的 chat context 中签发的浏览器凭据稳定不变，以可读文本携带账号与完整 `{owner_user_id, connection_id, product_id, product_session_id, engine_session_id}`，不签名、不过期（`Bearer anywhere-browser.<base64url JSON>`）。desktop 解码该凭据，要求 engine metadata 与其中的绑定一致，只用该 `product_session_id` 操作 guest、autofill 和发布 agent activity，renderer/IPC/cleanup 仍统一使用产品 ID。metadata 中已声明的 scope、owner、connection、product 或产品 session 冲突明确拒绝；不接受自报产品 ID 选 guest，不根据相同 engine ID 反查连接。主/子代理共享同一 session 映射，同账号同 product 同 engine ID 在不同 connection 上仍保持独立产品 guest。旧账号 only v1 JWT 和 catalogue/probe 凭据仅可发现目录，不能执行工具。create 仅创建并持久化 binding，后续正常 chat 才下发可调用配置。

浏览器桥仅监听 `127.0.0.1`，首次优先端口 9003，之后优先复用当前桌面 profile 的实际端口；只有端口已占用才
分配其他可用端口，并保存新端口供下次启动复用。端口冲突换口后，保存旧地址的会话允许失效；
引擎只按声明配置执行，不提供地址发现、配置刷新或旧地址兼容。

产品后端签发上述账号绑定的浏览器凭据，并通过 MCP header 下发一次，产品在提交引擎前用 `$enc` 封存该值。
引擎把它重封为 `$secret` 写入流水，因此没有明文凭据落库；每次调用时再解封，把完全相同的文本原样带回来。
凭据不含时间、随机数或启动密钥，所以桌面重启后引擎恢复的 Run 仍被接受——Run 首次输入时存下的凭据永不改变。
守护桥内部 suspend/restore/delete 端点的管理密钥另行处理：它每次桌面启动在内存中重新生成，
不落盘、不读取系统钥匙串（持久化密钥需要启动时读 macOS 登录钥匙串，adhoc 签名下会反复触发系统密码弹窗）；
仅端口偏好以明文 JSON 保存于桌面 profile 的 `browser-service-port.json`（旧 `browser-service-state.json` 的端口仍被采纳）。
每次请求仍检查当前账号与在途 scope。退出登录或切换账号后，旧账号不能操作当前浏览器；同账号重新登录后，该会话的凭据会重新签发。
管理凭据只能探测和清理，不能执行浏览器工具；引擎子进程环境不持有浏览器凭据或管理密钥。
清理按产品 ID 销毁 guest，不撤销已签发凭据，因此已存下的凭据后续仍可能重建 guest（没有撤销 registry 或动态 binding 回调）；凭据不签名、不过期，任一已存副本都同样如此。更换配置后下一次正常 chat 才重新装配，不涉及用户数据迁移，未重启的安装实例不能视为已经生效。

浏览器桥的可达范围是桌面自身 loopback 网络空间，不因向远端引擎分享配置而变为远端可达。
当前传输不提供旧自定义域名策略头，因此没有产品侧浏览器域名 deny 配置；文档导航仍拒绝
危险 scheme、非 HTML 本地文件和远程页面进入本地文件。截图工具返回 JPEG，工具 schema
只声明实际消费的参数。

<a id="backend-responsibilities"></a>

## 后端职责

| 层 | 位置 | 职责 |
|---|---|---|
| 连接层 | `services/engine/connection.ts` | 引擎当前地址（`engineBaseUrl()`），读自最近一次启动的回报；请求作用域的客户端（`getClient(userId)`）。注册、轮换以及旧单例凭证的明文写入均已退役：旧入口点只为拒绝而存在 |
| 封存层 | `services/engine/seal.ts` | `$enc` 封存（RSA-OAEP-SHA256 + AES-256-GCM、TTL 缓存、幂等） |
| 事件流 | `services/engine/stream-proxy.ts` | `POST /api/sessions/updates/subscribe` 透传目标代理的观察事件。提交更新携带游标，写入后确认原帧 |
| SSE 写入 | `services/engine/sse-write.ts` | 安全写 + 背压等待（与引擎无关的通用件） |
| 读路径转发 | `routes/timeline.ts` | `POST /api/sessions/timeline/read` 按目标代理读取首屏、较早历史页或完整 Run。子代理目录随主代理快照交付 |
| 会话写路径 | `routes/sessions.ts` + `_sessionHelpers.ts` | 29 个端点（8 个读、21 个写）走 SDK；请求配置由 `_sessionHelpers.ts` 装配 |
| 设备与文件 | `routes/files.ts`、`routes/devices.ts`、`services/device-*.ts` | 产品目录、用户授权、统一 Device 接口；连接工厂选择 LocalDevice 或 HTTP DeviceClient，业务层不分传输 |
| git 检查 | `routes/git.ts`、`services/device-runtime-client.ts` | 使用同一 Device.exec，在目标设备执行固定的平台脚本，不把产品系统平台当成设备平台 |
| 交互终端 | `routes/terminals.ts`、`services/local-device-runtime.ts` | 产品持久化会话归属、名称和顺序；设备拥有 PTY 与生命周期，xterm.js 负责前端终端模拟 |
| 权限/工具目录 | `services/engine-catalogs.ts` | 8 个内置权限组 + 19 个内置工具名（协议封闭集的本地副本） |
| 会话状态 | `routes/sessions.ts` → `client.sessionStatuses` | 按用户鉴权后批量读取 agent/waits/children；产品只保存已读完成游标，运行态不落产品库 |

<a id="frontend-read-path"></a>

## 前端读路径

当前读路径使用 `@anywhere-x/engine-sdk/browser`，正文走骨架 / 转换 / 业务展示分层：

```text
ChatView / SubagentDetailPanel
  └─ ChatSkeletonTimeline + useSkeletonTimeline
       ├─ useSessionSync（按代理读取首屏并接续 SDK 订阅）
       └─ TimelineSync（entry_key + rev 合并）
            └─ timeline-connector → skeleton/store + skeleton/view
                                      └─ view/entryViews + view/renderers
```

`skeleton/` 只处理结构与生命周期；`timeline-connector/` 以纯函数解释引擎条目与 live 文档；
产品策略、组件选择、Vue 挂载和业务请求保留在 `view/` 与装配层。
`services/timeline/projection.ts` 将观察快照、实时预览和调用计时转换成产品视图。
详细边界与验证入口见 [骨架与数据转换](../architecture/skeleton-sdk-boundary.zh.md)。


`stop_reason: {kind, text}` 是当前执行卡的终止原因；存量会话中旧 `reason` 字符串仅作为历史数据读取。

<a id="capability-decisions"></a>

## 能力取舍

| 能力 | 处理 | 说明 |
|---|---|---|
| 会话列表/改名/置顶/未读 | 产品侧自管 | 引擎不存会话元数据 |
| 会话删除 | 仅已归档会话，调用受部署策略控制的 `deleteSession` 并核对回执后删除产品目录项 | 引擎未确认清除时保留产品行；到期清理默认 7 天，提前删除由引擎开关控制 |
| 权限目录 | 产品侧维护名称、标签等展示信息 | 发送 `preset` 引用，由引擎完整展开；自组模式用 `name + 具体权限`，不复制默认路径或规则作为另一权威 |
| 工具目录 | 产品侧本地副本（19 个） | 同上（协议封闭集） |
| git 检查 | 需要时走设备 `exec` | 引擎没有 git 能力，产品侧 `GET /api/git/status` 在目标设备上用一条 `sh -c` 的 git 查询读出分支/提交/上游/领先落后/改动数；目录经 `cwd` 交给设备解析，命令正文不含调用方输入 |
| hooks 死信/重投 | 删除 | 通用 Hook 无死信存储；产品状态使用批量视图与 SSE，不订阅状态 Hook |
| `virtualfs` 设备 | 400 `DEVICE_UNSUPPORTED` | 引擎只有 `local`/`http`，不静默降级 |
| MCP `env` | 保留，值**一律封成 `$enc`** | 引擎的 stdio 传输有 `env` 段；不按键名猜哪个值是密钥（猜漏就是明文落库），所以全量加密——普通配置也变密文，代价只是排查时要解密 |
| MCP 自定义 headers | 丢弃 + 一次性告警（`Authorization` 的 Bearer 令牌转成 `auth`） | 引擎只认 `auth` 一个凭证位置 |
| 权限的网络轴 | 丢弃 + 告警 | 网络可达性由设备能力决定 |
| 技能资源 | 随请求下发技能设备路径及真实描述 `{name, description, device, path}` | 主代理与子代理均引用配置设备上的技能路径；不执行内容寻址上传或写完成标记 |

<a id="known-limitations"></a>

## 已知限制

1. **SDK 的 `filesRead`/`filesWrite` 没有 `AbortSignal`/超时**：客户端断连只能在 16 MiB 分块之间被观察到，引擎中途挂住时唯一上界是 socket。需上游补 `signal`。
2. **`/api/sessions/stream` 使用统一控制帧**：`docs/live` 载荷不变，逐事件保留 SDK 的 `eventId`； 代理成功写入下游并在必要时等到 drain 后才 `acknowledge(event)`，不使用解析器末尾位置； drain 受 SDK `AGENT_STREAM_LIMITS.write_timeout_s` 约束，超时销毁下游且不确认、不向堵塞 socket 继续写 control。 session ID 转换层把确认映射回原始事件，`lastEventId()` 只代表已确认位置。 `control` 永远不带 SSE `id`，载荷为 `{protocol_version:1,stream_id,action,reason,mode?,retry_after_ms?}`。 `ready` 必有 `mode:snapshot|resume`：SDK 在 snapshot 清除旧 live，在 resume 保留已提交状态。 `reconnect_required` 保留已提交 docs/live 并由 SDK 按退避及 `retry_after_ms` 重连，`closed` 停止。 reason 封闭为 `opening|cursor_expired|retention_lost|stream_unavailable|slow_consumer|frame_too_large|access_revoked|protocol_error`。 上游建连前不发 200；HTTP 拒绝保留 `code/retryable`，引擎凭证 401 映射为 502，不能退出产品登录。 已开流后的代理瞬时错误发 `reconnect_required/stream_unavailable`（`retry_after_ms:500`）；权限错误发 `closed/access_revoked`，协议错误发 `closed/protocol_error`。stream_id 沿用 ready，未收到 ready 则生成本连接身份。 前端透传 SDK 显式 rev（含 0），只在缺席时补产品版本。撤回通过当前事件流的 `docs.inbox` 和 `docs.agent` 更新未读消息与待生效配置。 失败只按结构化标记和封闭 code 判级；产品 HTTP envelope 在 gateway 转换为 SDK 标准错误形态， 非引擎闭集的产品错误码按显式 retryable 映射为 `DEVICE_UNAVAILABLE` 或 `INVALID_ARGUMENT`，本层保留原 code。 ready、重复帧及错误不清失败预算，仅成功应用且版本推进的 docs/live 清预算；保留现有预算上限和手工重连。
3. **轮次首条消息的设备绑定**：`/api/sessions/create` 现在接受 `devices` + `current_device_id` 并落库；首页带图发送仍被拦（create 只收字符串 `content`）。

<a id="product-model-identity"></a>

## 产品模型身份

产品将所选模型记录身份写入 `model.id`，引擎原样保存、重载和回传。`model.name` 仍是实际调用型号，`model.provider` 仍是调用协议；`id` 不参与模型调用。主代理与子代理同样处理：未指定子模型继承完整父模型，显式子模型保留自己的 `id`，不补父身份。前端只按声明的 `id` 回显选择；缺失或为空保持未选择，目录已删除保留原身份提示重选，不能按型号或协议反查。

<a id="session-status-read"></a>

## 会话状态读面

`POST /api/sessions/status` 接收最多 200 个 `session_ids`，产品先过滤用户归属，再一次调用 SDK `sessionStatuses`。响应保留引擎独立版本的 `agent`、`waits`、`children`；当前会话 SSE 使用同源文档。机器等待不提醒，人工审批和产品 `question` 等待按稳定 block 身份通知。已读只记录实际看到的 `last_completed.run_id` 和版本，不通过两次轮询的运行态变化推断完成。ContextPanel 保留 Debug 流水页，经独立 journal 接口按序号分页展示原始事件；普通状态查询不扫描流水或时间线恢复当前状态。

<a id="glossary"></a>

## 术语表

| 术语 | 含义 |
|---|---|
| 权限预设引用 | `permission.preset`，引擎查找并完整展开、同时保留回显的引用 |
| 权限显示名 | `permission.name`，产品模式标识，只透传回显、不参与权限计算 |
| 有效权限 | 展开和显式合并、通过父权限上限校验后实际用于判定的权限 |
| 父权限上限 | 子代理最终有效权限不能超出的父级边界 |
