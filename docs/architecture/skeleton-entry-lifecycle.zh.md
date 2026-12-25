# 骨架条目生命周期

[English](skeleton-entry-lifecycle.md) | 中文

当前入口见[骨架与 SDK 边界](skeleton-sdk-boundary.zh.md)。数据转换和业务展示均不接管骨架结构。

<a id="data-and-presentation-versions"></a>

## 数据与展示版本

```text
引擎条目与 live 文档 → TimelineSync → 显式产品策略的投影 → Store.reconcile
                                                           ↓
                                                  deriveRows → RenderList
```

流式正文属于业务载荷。转换层从 live 文档生成完整节点，从正式条目生成 streaming=false 的完整节点；骨架没有 applyTextDelta / settleText 之类正文接口。

reconcile 比较完整节点内容（不含输入 rev）：相同内容保留对象和展示版本，任意业务载荷变化推进展示 rev，缺席字段删除。渲染按 key / 展示 rev 更新。旧事实丢弃和重复事件幂等在上游条目表完成。

<a id="mounting-relocation-and-replacement"></a>

## 挂载、搬家与取代

- 同 key 对应一个共享节点池实例，版本变化只更新该宿主。
- 独立行与折叠组之间移动时搬动同一节点，保留展示中组件身份。
- replaces 在派生槽位前由共享节点池转交身份，正式内容与 live 不同时挂两份。
- 渲染器返回 disposer；带 patchable 表示原地 patch，否则先卸载再绘制。
- 条目、折叠组头、执行块头和尾均遵循这个清理契约。

<a id="restore-and-live-entry"></a>

## 恢复与实时入场

宿主通过 `reconcile(nodes, { presentation: "restore" })` 显式声明历史恢复；省略时按实时更新处理。恢复标记只记录在本批新增身份的变更通知中，不写入领域节点或推进展示版本。微任务合并保留每个新增身份的来源，同批历史补读不会取消实时新条目的入场。

已有内容首次挂载、历史分页、详情补读、重连快照和手动展开旧内容直接就位；只有实时新增身份播放入场。`useSessionSync` 同步交出条目、live 文档与收件箱的读取来源，避免响应式合并丢失来源。用户消息的 6px 位移由宿主样式决定，骨架不识别业务种类。

MCP 初始化由产品策略按执行聚合为一条实时状态行，不参与过程折叠。数量与服务名来自当前 live 文档，不累计推断成功数；源移除时同一行更新，最后一个源移除后正常离场。重试、压缩等实时状态也通过通知分组策略保持在过程折叠组外。

<a id="collapse-and-disposal"></a>

## 收起与销毁

进行中执行强制展开；所有终态默认折叠，包括打断、失败和无最终回答。用户手动展开 / 收起以宿主显示记忆为准，记忆值的含义始终是“是否展开”。pin 行在折叠后继续展示。

离场动效由列表管理，折叠动效由 FoldMotion 管理。共享内容已搬到别处时不销毁；实际移除的内容在离场结束后释放。收起完成后销毁过程内容，展开时按数据重建。整树卸载释放订阅、滚动监听、动效定时器及所有渲染根。

真实浏览器回归见 `frontend/tests/skeletonDom.browser.ts`；产品装配与 API / SSE 夹具回归见 `frontend/tests/chatAssembly.browser.mjs`。执行方式见边界文档。
