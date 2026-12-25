# 骨架与数据转换的独立包边界

[English](skeleton-sdk-boundary.md) | 中文

产品在客户端组合两个 Harness 包。产品只负责选择风格、渲染业务卡片和处理操作；不需要自行合并时间线或重复实现折叠门槛。设计见骨架数据模型文档。

<a id="dependency-direction"></a>

## 依赖方向

1. 产品网关负责身份和连接。`@anywhere-x/conversation-data/observation` 复用浏览器 SDK 的观察状态，合并历史和详情，拒绝迟到结果。
2. `@anywhere-x/conversation-data` 输出按原顺序排列的对话条目，不隐藏等待，不决定布局。
3. `view/timelinePolicy.ts` 选择 `@anywhere-x/conversation-skeleton/classic`，提供独立交互、文件摘要、标题翻译和卡片分类。`composables/timelineSync.ts` 只把结果接到展示入口。
4. `@anywhere-x/conversation-skeleton` 管理行、视口和挂载。`ChatSkeletonTimeline.vue` 显式加载 `@anywhere-x/conversation-skeleton/classic.css`、注入业务渲染器和页面动作。

<a id="skeleton-structure-contract"></a>

## 骨架结构契约

节点显式声明 `key / rev / kind / runKey / seq / idx / cluster / clusterAffinity / gate / gateKey / terminal / pin / replaces`。

`kind=run` 与 `runId` 是块结构；其他 kind 仅用作不透明计数标签。执行块必须显式声明 `terminal: false | true`，由转换层解释源数据。骨架不读取正文、工具名、审批、outcome 或结束时间。`loadState` 是不透明 DOM 标记，具体取值和补读判定由宿主负责。

标题、触发输入、开始结束时间、业务结局和回退位置由产品的 `view/items.ts` 中 `RunItem` 声明。其他业务载荷可平铺透传，不要求重包成另一套数据 schema。

<a id="single-state-entry"></a>

## 唯一状态入口

`ConversationStore.reconcile(nodes)` 接收完整快照：

- 相同内容保留原对象和展示 rev；
- 任意载荷内容变化推进展示 rev；未出现的字段被完整替换清除；
- 传入顺序就是节点顺序，分页与重排保留稳定身份；
- 订阅按 microtask 合并通知。

服务端版本由 SDK 和数据包核对。骨架不维护第二份事实，展示版本不用于续读。

<a id="product-policy-and-business-presentation"></a>

## 产品策略和业务展示

`classic` 负责折叠门槛、通知分组、最终回答保留、触发输入提升和等待卡移除。派遣、续发、向上汇报、收到中途汇报与最终答复共享子代理交互类型。相邻的两条已结束交互可折叠，思考随相邻类型归组。分组后的每条卡片继续走原渲染器。

- `view/contentAdapter.ts`：纯参数、附件、审批与 Shell / File / Tool props 适配。
- `view/renderers.ts`：组件选择、DOM / Vue 挂载和业务事件绑定。
- `ChatSkeletonTimeline.vue`：网络动作、数据源、子代理上下文、懒加载和宿主滚动配置。

新增业务卡片只需业务投影 / 策略与渲染器，不修改骨架。滚动、折叠与动效修改只涉及结构契约。

<a id="lifecycle-and-default-folding"></a>

## 生命周期和默认折叠

共享 EntryRegistry 管理条目身份；分组搬家不重建正在展示的组件。replaces 在会话共享节点池中先转交身份，再派生槽位，覆盖组内取代和跨 pin 区迁移。

渲染器返回 disposer；条目、折叠头和执行块头尾均持有并释放。带 `patchable` 的 disposer 表示同一宿主可原地更新。离场时间由列表 / 折叠动效管理，结束后释放已移除内容；整树卸载清理订阅、定时器与渲染根。

进行中的执行块强制展开；所有终态默认折叠，包括没有最终回答的打断、失败与纯工具收尾。显示记忆存的是“是否展开”，用户选择优先。pin 行在收起时仍可见；过程内容在收起动效后销毁，展开时按数据重建。

<a id="verification"></a>

## 验证

在 `frontend` 执行 `npm ci` 安装锁定的 SDK、数据层和骨架包，再执行 `npm test`、`npm run build` 和 `npm run lint`。三者都从 npm 公共 registry 解析 `@anywhere-x` 包，不从同级源码导入。

`renderingLayerBoundary.test.ts` 分别 bundle 骨架与转换层，检查依赖图及外部 imports，并在无 DOM 的 Node 中加载 JS 产物，防止框架或产品运行时依赖倒灌。

浏览器回归按[验证说明](../reference/verification.zh.md)显式指定独立源码服务端口和匹配的 Playwright。侧聊专项需要独占自己的端口。所有业务请求由测试夹具拦截，不操作真实会话。

<a id="glossary"></a>

## 术语表

- 对话条目：保留身份、内容及顺序的客户端数据，不带分组策略。
- 展示节点：风格从条目派生的结构和载荷，供骨架核心排列、供产品绘制。
