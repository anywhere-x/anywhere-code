# Skeleton data model

English | [中文](skeleton-data-model.zh.md)

The current architecture and dependency boundary are described in [Skeleton and SDK boundary](skeleton-sdk-boundary.md); the layering of data transformation and business presentation is described in the SDK boundary document.

A session has a single ordered `nodes` array. Run blocks and fold groups are derived from it; no second business structure tree is stored.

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

- key is the stable identity, rev is the presentation version, runKey is the ownership, and seq / idx are the ordering coordinates within a block.
- `kind=run` delimits a run block. Consecutive, finished nodes with the same `cluster` can fold. Body text, nodes that cannot be grouped and in-progress nodes cut the fold; run blocks are each derived on their own.
- `clusterAffinity: "adjacent"` lets a node group with its adjacent type. At the start of a segment, such a node follows the first fixed type after it; in the middle or at the end of a segment, it follows the type on its left. When a whole segment consists only of such nodes, the declared `cluster` is used and each keeps its original counting rule. The fold row exposes the resolved `cluster` to the host.
- `gate` counts by `kind` by default. Nodes that declare the same `gateKey` can be counted together across `kind`. Each counting category takes the largest `gate` declared by its nodes, and the group folds as soon as any category reaches its threshold.
- A finished run states terminal explicitly; the skeleton does not infer it from outcome or time.
- pin means the node stays visible when collapsed; which entry counts as the final answer is product policy.
- replaces declares which live nodes a formal node supersedes; the node pool transfers identity in place.
- loadState is only passed through; the host decides whether to fetch more on expand.
- Body text, tool arguments, approvals, titles, business outcomes and the like are interpreted by the transformation layer; the skeleton only passes them through.

History, SSE and expansion results are merged by TimelineSync into a single set of facts and turned into nodes through the same transformation entry. The Store has only reconcile to align the whole set: it compares the complete content excluding rev, keeps the object when nothing changed, advances the presentation rev when something changed, and clears absent fields. Dropping a stale server rev belongs to the upstream entry table, not to the skeleton.

An in-progress run is forced open; all finished states are collapsed by default, including interruptions and runs without a final answer; the user's manual display memory takes precedence. State is driven by the server's facts and is not inferred from whether the body text is empty or whether a component exists.

