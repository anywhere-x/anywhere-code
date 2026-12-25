# Independent package boundary between skeleton and data transformation

English | [中文](skeleton-sdk-boundary.zh.md)

The product composes two Harness packages on the client. The product is only responsible for choosing the style, rendering business cards and handling actions; it does not need to merge the timeline itself or reimplement the fold threshold. The design is described in the skeleton data model document.

## Dependency direction

1. The product gateway is responsible for identity and connection. `@anywhere-x/conversation-data/observation` reuses the browser SDK's observation state, merges history and details, and rejects late results.
2. `@anywhere-x/conversation-data` outputs conversation entries in their original order; it hides no waiting and decides no layout.
3. `view/timelinePolicy.ts` selects `@anywhere-x/conversation-skeleton/classic`, providing standalone interactions, file summaries, title translation and card classification. `composables/timelineSync.ts` only connects the result to the presentation entry.
4. `@anywhere-x/conversation-skeleton` manages rows, the viewport and mounting. `ChatSkeletonTimeline.vue` explicitly loads `@anywhere-x/conversation-skeleton/classic.css`, injects business renderers and page actions.

## Skeleton structure contract

Nodes explicitly declare `key / rev / kind / runKey / seq / idx / cluster / clusterAffinity / gate / gateKey / terminal / pin / replaces`.

`kind=run` together with `runId` is the block structure; other kinds serve only as opaque counting labels. A run block MUST declare `terminal: false | true` explicitly; the transformation layer interprets the source data. The skeleton does not read body text, tool names, approvals, outcome or end time. `loadState` is an opaque DOM marker; its concrete values and the decision to fetch more are the host's responsibility.

Title, trigger input, start and end time, business outcome and fallback position are declared by `RunItem` in the product's `view/items.ts`. Other business payloads MAY be passed through flat; there is no requirement to rewrap them into another data schema.

## Single state entry

`ConversationStore.reconcile(nodes)` receives a complete snapshot:

- identical content keeps the original object and the presentation rev;
- any change in payload content advances the presentation rev; fields that do not appear are cleared by the full replacement;
- the incoming order is the node order; pagination and reordering preserve stable identity;
- subscriptions are notified in a microtask-coalesced batch.

The server version is checked by the SDK and the data package. The skeleton keeps no second copy of the facts, and the presentation version is not used for resuming reads.

## Product policy and business presentation

`classic` owns the fold threshold, notification grouping, final-answer retention, trigger-input promotion and waiting-card removal. Dispatch, continuation, upward reporting, interim reports received and final replies share the subagent interaction types. Two adjacent finished interactions can fold, and thinking groups with the adjacent type. Each card in a group still goes through its original renderer.

- `view/contentAdapter.ts`: adaptation of plain arguments, attachments, approvals and Shell / File / Tool props.
- `view/renderers.ts`: component selection, DOM / Vue mounting and business event binding.
- `ChatSkeletonTimeline.vue`: network actions, data sources, subagent context, lazy loading and the host's scroll configuration.

Adding a business card requires only a business projection / policy and a renderer; the skeleton is not modified. Changes to scrolling, folding and animation touch only the structure contract.

## Lifecycle and default folding

A shared EntryRegistry manages entry identity; moving a group does not rebuild the component currently on display. replaces first transfers identity in the session's shared node pool and then derives slots, covering both in-group supersession and migration across pin regions.

Renderers return a disposer; entries, fold headers and run block heads and tails all hold and release it. A disposer carrying `patchable` means the same host can update in place. Exit timing is managed by the list / fold animation, and removed content is released when it ends; unmounting the whole tree cleans up subscriptions, timers and render roots.

An in-progress run block is forced open; all finished states are collapsed by default, including interruptions, failures and pure tool wrap-ups without a final answer. The display memory stores "whether expanded", and the user's choice takes precedence. A pinned row stays visible when collapsed; process content is destroyed after the collapse animation and rebuilt from data on expand.

## Verification

Run `npm ci` in `frontend` to install the pinned SDK, data-layer and skeleton packages, then run `npm test`, `npm run build` and `npm run lint`. All three resolve the `@anywhere-x` packages from the public npm registry, not from sibling source code.

`renderingLayerBoundary.test.ts` bundles the skeleton and the transformation layer separately, checks the dependency graph and external imports, and loads the JS output in DOM-less Node, preventing framework or product runtime dependencies from flowing back in.

Browser regression, per the [verification guide](../reference/verification.md), explicitly specifies an independent source-service port and a matching Playwright. The side-chat suite needs its own dedicated port. All business requests are intercepted by test fixtures; no real session is touched.

## Glossary

- Conversation entry: client-side data that preserves identity, content and order, carrying no grouping policy.
- Presentation node: the structure and payload a style derives from entries, arranged by the skeleton core and drawn by the product.
