# 浏览器脚本接口

[English](browser-script-api.md) | 中文

<a id="goals-and-interaction-rules"></a>

## 目标与交互规则

浏览器模型入口对齐参考实现的组织方式：唯一 `use` MCP 工具、每次调用独立 JavaScript 执行环境、`agent.browsers` 对象 API、浏览器技能说明，以及按宿主能力生成的 API 手册。浏览器页面由 Electron 主进程持有，不随脚本结束而销毁。

对话区域不再显示浏览器缩略图。新建或明确选中浏览器页面时，通过右侧工作台标签展示；只有该操作所属产品会话处于前台时才展开和切换，后台会话不得抢走当前对话。文件、终端多实例与子代理／后台进程各自单例的规则不变。

<a id="model-tool-and-execution-lifecycle"></a>

## 模型工具与执行生命周期

`anywhere-browser` MCP 仅发布 `use({ code, title, timeout_ms? })`，`title` 使用用户语言说明本次操作。默认执行时限 60 秒，最大 120 秒。每次调用新建 Worker；执行完成、报错、超时、取消、请求断开或账号失效后回收 Worker，拒绝继续派发浏览器命令。同一产品会话的脚本调用串行准入；不同会话独立。

JavaScript 支持顶层 await、动态导入官方 bootstrap、显式文本／图片输出及末表达式结果。每次调用重新初始化浏览器 API；变量和模块缓存不跨调用保留。Worker 不接收账号凭据、保险箱密码、完整宿主环境或主进程对象。Worker／VM 不被宣称为操作系统安全沙箱；浏览器操作仍必须通过主进程持有的签名绑定、命令参数校验、标签归属、generation 和资源租约校验。

脚本通过 `await import('anywhere:browser')` 获取 `setupBrowserRuntime`，调用 `await setupBrowserRuntime({ globals: globalThis })` 后使用 `agent.browsers`。允许的辅助模块只声明实际实现的能力，不照搬参考工程中无法执行的路径或 imports。

<a id="object-api-and-documentation"></a>

## 对象 API 与文档

`agent.browsers.list/get/getDefault/getForUrl/open` 提供后端发现、选择与同站点标签复用。当前真实可用后端为桌面内置浏览器 `iab`，不宣称未实现的 extension 或独立 headless 后端。

`browser.documentation()` 返回当前宿主支持的完整 API 与工作流；截图等补充说明经 `agent.documentation.get(name)` 按需读取。方法声明与文档从同一能力登记生成；未实现的方法不能只出现在说明书中。浏览器技能由产品现有可见性规则注入：桌面能力不可用或关闭时不注入失效入口。

`browser.tabs.list/get/new/selected/finalize` 管理稳定逻辑标签，`tab.goto/url/title/reload/close/screenshot` 与 `tab.playwright` 提供页面操作。`playwright` 是产品的高层 API 门面，实际操作经受控命令传到主进程，不能直接获取 Electron、CDP transport 或任意 WebContents。

定位 API 保持严格唯一目标；role、text、label、placeholder、testId、CSS 与 ref 由明确定位描述传递。需要时从新快照重建定位，不因失败自动改为第一个匹配。支持范围、iframe／Shadow DOM 边界和等待时限按真实能力记录；不对不存在的 API 编造成功回执。

每个新逻辑批次先返回当前标签列表供模型核对，再根据 ID／URL／标题事实选定标签。页面读取以 DOM 快照为主，定位器基于快照证据。每次状态改变后先观察结果；截图仅用于视觉证据。失败、严格匹配错误、取消和不确定结果明确返回，不静默重试副作用。

<a id="identity-and-internal-commands"></a>

## 身份与内部命令

脚本不能选择或覆盖 owner、产品、连接、产品会话、引擎会话、scope、partition 或 generation。MCP 请求从凭据中的绑定与引擎 `_meta.session_id` 解析产品会话；主线程为整次脚本捕获该身份，每条 Worker 命令重复检查 scope 和当前执行资格。

内部命令统一为 `{ action, tabId?, params? }`，主线程按登记 schema 校验并调用既有 browser guest owner。该命令分发不再直接作为模型工具发布。跨会话标签、已关闭 ID、裸 guestId、旧 generation 和取消后的迟到请求必须拒绝。

脚本超时／取消结束控制请求，不主动关闭页面。显式 `tab.close()` 只关闭目标标签；`finalize({ keep })` 仅标记交付／移交，不把遗漏页面当作删除请求。用户删除产品会话或切换账号继续走现有产品资源清理契约，不照搬参考实现的会话删除含义。

<a id="verification-requirements"></a>

## 验证要求

覆盖真实 MCP tools/list 唯一工具、严格 schema、bootstrap／动态导入／顶层 await、每调用变量隔离、末表达式和图片结果、循环／异步超时、取消／断开／账号切换、同会话串行、跨会话标签拒绝、文档能力一致性与 packaged worker 落点。

高层 API 用隔离 transport 和真实 guest fixture 验证定位、等待、严格性、页面复用和生命周期；原生 Electron 回归经过真实 HTTP MCP → Worker → API → 主进程 → guest，不仅在测试里模拟脚本结果。
