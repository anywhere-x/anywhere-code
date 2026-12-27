# 业务图标入口

全部业务图标的唯一源根为 `frontend/src/assets/icons/`，不从素材来源目录或 public 目录直接引用。资源来自既有 Codex、Anywhere、产品 SVG 与自维护文件类型素材，完整保留在本仓库，无运行时跨仓依赖。

- `ui/`：界面图标。Codex 保留原文件名，Anywhere 使用 `anywhere-` 前缀，产品原 icons 素材使用 `product-` 前缀，避免同名来源相互覆盖。全部素材保留，未使用素材也不删除；新增 UI 素材必须放入此目录，先核对文件名、禁止覆盖其他来源。
- `file-types/`：文件类型 SVG、`icon-map.json` 及素材说明，继续自维护，不从 npm 覆盖。`utils/fileIcon.ts` 保留现有文件名、扩展名、目录名匹配，YAML 使用自维护红底 Y，未知文件使用横线 text。URL 固定为 `/assets/icons/file-types/图标名.svg`；既有 `vite.config.ts` 中的单用途插件在开发时只提供源目录白名单 SVG，构建时按同一路径输出独立图片，按实际展示请求，不把整库 SVG 内联到 JavaScript，也不在 public 维护副本。此机制遵守 `harnessDefineContract.test.mjs` 的约束，产品模块不使用被测试 runner 全局替换的资源基准 URL。
- 品牌 Logo 保留原有品牌 assets 位置，不属于本目录的业务图标。

Vue 通用图标从相对 `icons/element` 路径按名导入（如 `Connection`、`Delete`、`Plus`）。兼容产品现有 Element 图标名；`main.ts` 继续全局注册这些导出。

Vue 对话图标使用 `components/chat/ChatIcon.vue`，支持旧 `ChatIconName` 以及 Anywhere 的 `fork`、`compact`、`send`、`stop` 等名称。名称到字形映射唯一维护在 `icons/chat.ts`。`switch` 命名为“切换”，复用 `ui/product-switch.svg` 双向箭头，仅用于聊天中的设置目录与切换工作空间工具条目；项目设置的更换目录使用 `FolderOpened`，刷新仍使用 `Refresh`。

非 Vue DOM / CodeMirror 使用 `iconSvg(name, size)`；聊天 slash 与 skill 优先复用 `components/chat/chatIcons.ts` 的 `commandIcon`、`skillIcon`。不要硬编码 viewBox 或复制 path。新增适配先在 `icons/svg.ts` 登记本仓资产，再调用 `createIcon` 或添加聊天名称映射。SVG 根属性（包括 fill、stroke、viewBox）会保留，颜色跟随 currentColor。

产品约定：通信工具身份 `send-message` 使用 `assets/icons/ui/product-send-message.svg` 气泡消息字形，SendParentMessage 与 SendSubagentMessage 共享此源；完整保留原 path、`44 48 932 932` viewBox 和 currentColor，不改变卡片布局或统一图标槽。`paper-plane` 与其他纸飞机用途继续使用 Anywhere。

产品约定：子代理创建身份 `dispatch-subagent` 使用 `assets/icons/ui/product-dispatch.svg` 魔杖字形（用户提供的 `创造.svg`），仅用于 DispatchSubagent 的「创建代理」行，与发送消息／向上汇报的气泡区分。原 path 一字未改，fill 为 currentColor；源稿墨迹只占画布 80%×77% 且中心偏左下沉，直接放进 14px 图标槽会比终端／文件夹／技能等同排图标小一圈，因此只把 viewBox 从 `0 0 1024 1024` 收紧为 `12 33 976 976`（墨迹外扩约 1.1px、中心对齐），不在外层 CSS 拉伸。行首颜色为子代理生命周期的主题变量 `--color-subagent`（浅色 `#8b5cf6`、深色 `#c4b5fd`），与收件箱「中途汇报／最终答复」的子代理图标同源同色；发送消息与向上汇报两行继续使用品牌金 `#f4b63f` 的气泡。默认单测 `toolCallView.test.ts` 守注册表映射，浏览器回归 `cardColourHierarchy.browser.mjs` 守真实行的图标、颜色关系与明暗主题。

产品约定：`Speed` 映射到用户提供的 `速度.svg` 对应资产 `assets/icons/ui/product-speed.svg`，完整保留原 3 个 path 与 `0 0 1024 1024` viewBox，移除来源元数据及固定宽高，填充继承 currentColor。对话输入和子代理状态栏不再展示底部速度与缓存命中指标。`tests/productSpeedIcon.test.ts` 保留素材及 Speed/Histogram/Coin 渲染检查。

产品约定：模型身份 `model` 统一使用 `assets/icons/ui/product-model.svg`，保留原 `0 0 1024 1024` viewBox 和全部 path；模型设置、导航和子代理状态栏均共享此源，不通过外层 CSS 拉伸图形。ModelSelect 普通及只读状态沿用当前文字展示，没有独立模型身份图标。

产品约定：引擎身份 `engine`/`Engine` 使用 `assets/icons/ui/product-engine.svg` 火箭；规则身份 `rules`/`rule` 使用 `assets/icons/ui/product-rules.svg` 书本。环境变量菜单的专用 `EnvironmentSetting` 使用用户提供的 `环境变量.svg`，登记为 `assets/icons/ui/product-environment-setting.svg`；保留全部 path，既有 currentColor 跟随明暗主题，不改变其他 Setting/Operation 用途。规则书本仅在共享源将 viewBox 从 `0 0 1024 1024` 裁切为 `96 96 832 832`，保留全部 path、不改变图标槽 CSS；火箭和环境变量图标保留原 viewBox。引擎切换卡片与引擎详情卡片的产品 Logo 保留品牌用途。

产品约定：提问身份 `ask-user` 使用 `assets/icons/ui/product-ask-user.svg`，`question` 使用 `assets/icons/ui/product-question.svg`；`ChatIcon name="think"` 使用 `assets/icons/ui/product-brain.svg`；`ChatIcon name="subagent"` 始终使用 `assets/icons/ui/product-box.svg`；设置导航、子代理设置等身份入口的 `agent`、兼容导出 `Robot` 及收件箱子代理消息的 `agent-inbox` 均使用 `assets/icons/ui/product-agent.svg`，不得映射为 Anywhere robot。这些身份入口保留产品既有字形。Bash 命令执行条目继续使用 `ChatIcon name="terminal"` 与 `assets/icons/ui/tool_terminal_light_16.svg`。`inbox.background_process` 进程通知使用专用 `ChatIcon name="process-notification"`，映射到 `assets/icons/ui/process_notification.svg`；沿用用户指定的小喇叭语义，整理为适合小尺寸的扬声器轮廓与单条声波，`0 0 16 16` viewBox、1.05px 描边与圆角线端/转角。仅进程通知使用独立 16px 图标槽，其他收件图标保持原有 14px；颜色继承 currentColor，沿用装饰图标的 aria-hidden。旧 `inbox-terminal` 名称保留兼容映射，不再用于后台进程回执。模型连接测试使用 `Link`（Anywhere 链环），设备连接等现有 `Connection` 仍使用 plug。产品额外事件名称（send-message、agent-inbox、switch、ask-user、interrupted、git-branch、git-pull、compaction、engine、rules、runtime-config）保留为兼容映射。

后台进程资源入口统一使用 `ChatIcon name="background-process"` 与 `assets/icons/ui/background_process.svg`，覆盖输入框底部、Newtab 与后台进程标签；该资产来自用户的 `后台管理.svg`，保留完整 path，将固定颜色改为 currentColor，并使用 `-96 -96 1216 1216` viewBox 留对称光学边距，各上下文沿用各自图标槽。Bash 与终端入口继续使用 `terminal`，对话中的进程通知继续使用小喇叭 `process-notification`。

图标线宽按最终 viewport 统一视觉重量：上述 `tool_terminal_light_16.svg`、`background_process.svg`、`product-agent.svg` 保留既有 path 与 viewBox，在 SVG 源根添加 currentColor 轮廓描边，宽度分别为 0.28、32、12（子智能体还沿用既有 1.1 倍光学缩放）。叠加原有填充笔画后，外框在 22px 图标槽中约为 1.8px，与文件、侧聊、浏览器的 24 网格／2px 线宽接近；共享入口一起生效，不在面板 CSS 中额外加粗或放大。

技能图标只通过带完整根属性（含源 viewport）的 `skillIcon()` 导出；原 body-only 的 `SKILL_ICON_PATH` 与 `commandIconPath` 已无调用方，随死代码一并移除。
