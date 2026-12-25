/**
 * Mounting **raw Vue components** inside the skeleton's DOM host.
 *
 * Why `render(vnode, host)` does not work directly: these components (tool cards, thinking regions, message bubbles…)
 * depend on `inject` (the session bus) and pinia, and a bare-rendered vnode has no appContext and no parent chain, so
 * inject fails and the stores are unavailable.
 *
 * The approach:
 *   - attach the main app's `appContext` to the vnode (global components/directives come from it);
 *   - `provide` the session bus inside `Wrapper`'s setup;
 *   - use `render()` instead of `createApp().mount()`: the former can be **called repeatedly** (it patches internally),
 *     so refreshing the same host over and over is safe; the latter reports "already mounted" on a second mount, and
 *     `unmount()` throws `nextSibling of null` when the container was emptied from outside.
 *
 * **A standalone mount root cannot see the host page's provides**: `render()` starts a new tree, so instance-level
 * injections the page component (ChatView, say) put in with `provide()` are not on its parent chain. Session-level
 * values that cross layers (the subagent list, the dispatch fact table, …) must therefore be handed down explicitly by
 * the caller through `RenderProvides` and **provided once more** in `Wrapper` — which is what the session bus has
 * always done.
 */

import { defineComponent, h, provide, render, type AppContext, type Component, type Ref, type VNode } from "vue";
import { setActivePinia, type Pinia } from "pinia";

import { provideSessionBus, SESSION_BUS_KEY, type SessionBus } from "../composables/useSessionBus";
import { REFERENCE_CONTEXT_KEY, type ReferenceContextRef } from "../composables/referenceContext";
import { ACTIVE_SUBAGENTS_KEY } from "../components/chat/activeSubagentProjection";
import { SUBAGENT_FACTS_KEY, type DispatchFact } from "../components/chat/dispatchCardView";
import { SUBAGENT_DIRECTORY_KEY, type SubagentDirectoryRef } from "../components/chat/subagentDirectory";
import { INHERITED_SUBAGENT_CONTEXT_KEY, type InheritedSubagentContext } from "../components/chat/inheritedSubagentContext";
import type { ActiveSubagentItem } from "../api";

let appContext: AppContext | null = null;
let activePinia: Pinia | null = null;

/** Registered from the app entry: only then can independently mounted components reach pinia through `useStore()`. */
export function setRenderPinia(pinia: Pinia | null): void {
  activePinia = pinia;
}

/** Called once from the app entry: registers the main app's context (which carries global components / directives). */
export function setAppContext(context: AppContext | null): void {
  appContext = context;
}

/**
 * Session-level injections that must reach the standalone mount root (each was provided once by the page component;
 * they are provided again here for entry components detached from the parent chain).
 *
 * Only **the references themselves** (computed/ref) go in, never snapshot values: `Wrapper`'s setup does not run again
 * on patch, so snapshot values would lose later changes, while references keep the reactive dependencies inside
 * components working as usual.
 */
export interface RenderProvides {
  activeSubagents?: Ref<ActiveSubagentItem[]> | null;
  subagentFacts?: Ref<Map<string, DispatchFact>> | null;
  subagentDirectory?: SubagentDirectoryRef | null;
  inheritedSubagents?: InheritedSubagentContext | null;
  /** Agent-owned resource scope; keep the ref so workspace switches reach standalone roots. */
  referenceContext?: ReferenceContextRef | null;
  /**
   * 页面组件的会话事件总线。
   *
   * 入口组件是独立挂载根，看不到页面组件树上的 provide；不透传的话 Wrapper 会新建一个
   * 孤立总线，组件 emit 的事件（文件链接 → 打开文件面板、chips 点击等）就没人接收。
   * 必须由页面侧注入后显式传下来。
   */
  sessionBus?: SessionBus | null;
}

/**
 * Fill in the session-level dependencies (event bus + session injections handed down by the caller), then render the
 * real component.
 *
 * Defined once globally: when the same host is `render()`ed repeatedly the component type stays the same, so Vue
 * patches and keeps the component's internal state (expanded state, typing progress); creating a new type each time
 * means unmount-and-remount each time.
 */
const Wrapper = defineComponent({
  name: "SkeletonEntryHost",
  props: {
    target: { type: [Object, Function], required: true },
    targetProps: { type: Object, default: () => ({}) },
    targetSlots: { type: Function, default: undefined },
    provides: { type: Object, default: () => ({}) },
  },
  setup(wrapper) {
    const extra = wrapper.provides as RenderProvides;
    // 优先复用页面侧传入的总线；没有才退化为独立总线（保持原有行为）
    if (extra.sessionBus) provide(SESSION_BUS_KEY, extra.sessionBus);
    else provideSessionBus();
    if (extra.activeSubagents) provide(ACTIVE_SUBAGENTS_KEY, extra.activeSubagents);
    if (extra.subagentFacts) provide(SUBAGENT_FACTS_KEY, extra.subagentFacts);
    if (extra.subagentDirectory) provide(SUBAGENT_DIRECTORY_KEY, extra.subagentDirectory);
    if (extra.inheritedSubagents) provide(INHERITED_SUBAGENT_CONTEXT_KEY, extra.inheritedSubagents);
    if (extra.referenceContext) provide(REFERENCE_CONTEXT_KEY, extra.referenceContext);
    return () => h(
      wrapper.target as Component,
      wrapper.targetProps,
      ((wrapper.targetSlots as (() => Record<string, unknown>) | undefined)?.() ?? {}) as never,
    );
  },
});

/** Hosts this module currently has components mounted in: their DOM belongs to Vue and must not be emptied from outside. */
const mountedHosts = new WeakSet<HTMLElement>();

/** Whether the host currently has a component mounted (if so, only Vue may patch it; `replaceChildren` is forbidden). */
export function hostsVueComponent(host: HTMLElement): boolean {
  return mountedHosts.has(host);
}

/**
 * Mount a Vue component into a host node and return an unmount function (handed to the skeleton's disposer).
 *
 * It can be called repeatedly on the same host (the skeleton does so on every repaint); internally it patches rather
 * than rebuilding.
 */
export function renderVueComponent(
  component: Component,
  props: Record<string, unknown>,
  host: HTMLElement,
  slots?: () => Record<string, unknown>,
  provides?: RenderProvides,
): () => void {
  if (activePinia) setActivePinia(activePinia);

  const vnode: VNode = h(Wrapper, {
    target: component,
    targetProps: props,
    targetSlots: slots,
    provides: provides ?? {},
  });
  if (appContext) vnode.appContext = appContext;
  render(vnode, host);
  mountedHosts.add(host);
  const dispose = () => {
    mountedHosts.delete(host);
    render(null, host);
  };
  // Calling this again on the same host is a patch: the skeleton need not unmount before a repaint (see EntryRegistry.rerender)
  return Object.assign(dispose, { patchable: true });
}
