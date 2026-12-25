# 骨架数据模型

[English](skeleton-data-model.md) | 中文

当前架构与依赖边界见[骨架与 SDK 边界](skeleton-sdk-boundary.zh.md)，数据转换与业务展示的分层见 SDK 边界文档。

会话只有一个有序 `nodes` 数组，执行块和折叠组由它派生，不保存第二棵业务结构树。

```ts
interface Conversation { key: string; nodes: TimelineNode[] }
interface TimelineNode {
  key: string;
  rev: number;
  kind: string;
  runKey?: string;
  seq?: number;
  idx?: number;
  cluster?: string;
  clusterAffinity?: "adjacent";
  gate?: number;
  gateKey?: string;
  terminal?: boolean;
  pin?: boolean;
  replaces?: string[];
  [businessField: string]: unknown;
}
interface TimelineRun extends TimelineNode {
  kind: "run";
  runId: string;
  terminal: boolean;
  loadState?: string;
}
```

- key 是稳定身份，rev 是展示版本，runKey 是归属，seq / idx 是块内排序坐标。
- `kind=run` 界定执行块。连续、已结束、同 `cluster` 的节点可以折叠。正文、不可归组节点和进行中节点切断折叠，执行块各自派生。
- `clusterAffinity: "adjacent"` 让节点随相邻类型归组。段首的此类节点跟随后面第一个固定类型，段中或段尾跟随左侧类型。整段只有此类节点时，使用声明的 `cluster`，各自保留原计数规则。折叠行向宿主提供解析后的 `cluster`。
- `gate` 默认按 `kind` 计数。声明同一 `gateKey` 的节点可以跨 `kind` 一起计数。每个计数类别取该类别节点声明的最大 `gate`，有任一类别达到门槛就折叠。
- 执行终态显式给出 terminal，骨架不从 outcome 或时间推断。
- pin 表示收起后保留可见；谁算最终回答属于产品策略。
- replaces 声明正式节点取代哪些实时节点，节点池原地转交身份。
- loadState 只透传；展开补读由宿主判断。
- 正文、工具参数、审批、标题与业务结局等由转换层解释，骨架只透传。

历史、SSE 和展开结果由 TimelineSync 合并为唯一事实集，经同一转换入口得到节点。Store 只有 reconcile 整份对齐：比较排除 rev 的完整内容，不变保留对象，变化推进展示 rev，缺席字段清除。服务端旧 rev 的丢弃属于上游条目表，不属于骨架。

进行中执行强制展开，所有终态默认收起，包括打断和无最终回答；用户手动显示记忆优先。状态由服务端事实驱动，不根据正文是否为空或组件是否存在推断。
