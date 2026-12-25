# Skeleton entry lifecycle

English | [中文](skeleton-entry-lifecycle.zh.md)

The current entry point is described in [Skeleton and SDK boundary](skeleton-sdk-boundary.md). Neither data transformation nor business presentation takes over the skeleton's structure.

## Data and presentation versions

```text
引擎条目与 live 文档 → TimelineSync → 显式产品策略的投影 → Store.reconcile
                                                           ↓
                                                  deriveRows → RenderList
```

Streaming body text is business payload. The transformation layer produces a complete node from the live document and a complete node with streaming=false from a formal entry; the skeleton has no body-text interface such as applyTextDelta / settleText.

reconcile compares the complete node content (excluding the input rev): identical content keeps the object and the presentation version, any change in business payload advances the presentation rev, and absent fields are deleted. Rendering updates by key / presentation rev. Stale-fact dropping and duplicate-event idempotence are handled in the upstream entry table.

## Mounting, relocation and replacement

- The same key maps to one shared node-pool instance; a version change updates only that host.
- When moving between a standalone row and a fold group, the same node is moved, preserving the identity of the component on display.
- replaces transfers identity through the shared node pool before slots are derived; formal content and live content are never both mounted at the same time.
- A renderer returns a disposer; with patchable it patches in place, otherwise it unmounts first and then draws.
- Entries, fold group headers, run block headers and tails all follow this cleanup contract.

## Restore and live entry

The host explicitly declares history restore with `reconcile(nodes, { presentation: "restore" })`; when omitted, the update is treated as live. The restore flag is recorded only in the change notification of the identities newly added in this batch; it is not written into domain nodes and does not advance the presentation version. Microtask coalescing keeps the origin of each newly added identity, so a historical backfill in the same batch does not cancel the entry animation of a new live entry.

Existing content — first mount, history pagination, detail backfill, reconnect snapshot and manually expanded old content — takes its place directly; only newly added live identities play the entry animation. `useSessionSync` hands over the read sources of entries, live documents and the inbox synchronously, so that reactive merging does not lose the origin. The 6px offset of a user message is decided by host styles; the skeleton does not recognize business kinds.

MCP initialization is aggregated per run by product policy into one live status row and does not take part in process folding. The count and service names come from the current live document, and the success count is not accumulated by inference; when a source is removed the same row updates, and after the last source is removed it exits normally. Live statuses such as retry and compaction are likewise kept outside the process fold group by the notification grouping policy.

## Collapse and disposal

An in-progress run is forced open; all finished states are collapsed by default, including interrupted, failed and runs without a final answer. Manual expand / collapse follows the host's display memory, whose value always means "whether expanded". A pinned row stays displayed after folding.

The exit animation is managed by the list, and the fold animation by FoldMotion. Shared content that has been relocated elsewhere is not destroyed; content actually removed is released after the exit animation ends. Process content is destroyed once collapse completes and is rebuilt from data on expand. Unmounting the whole tree releases subscriptions, scroll listeners, animation timers and all render roots.

Real-browser regression is in `frontend/tests/skeletonDom.browser.ts`; product assembly and API / SSE fixture regression are in `frontend/tests/chatAssembly.browser.mjs`. See the boundary document for how to run them.
