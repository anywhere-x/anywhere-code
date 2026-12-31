<template>
  <!--
    Conversation product assembly container: **one instance per (sessionId, agentId)**.

    Identity is the pair: the main agent and any subagent of a session each mount their own copy,
    fully independent of one another (own store, own event stream, own fold memory and scroll
    position), with no sharing or deduplication between instances.

    Component boundary: assembles the data source, the business renderers, the approval/rewind and
    subagent context. The list, node lifecycle, scrolling and folding are managed by the plain-JS
    skeleton.
  -->
  <div class="timeline-shell" :class="{ 'has-run-navigation': props.showRunNavigation }">
  <Teleport :to="props.navigationContainer ?? 'body'" :disabled="!props.navigationContainer">
    <RunNavRail v-if="props.showRunNavigation" :store="source.store" :container="hostEl" :has-more="source.hasMore.value" :load-older="loadOlderForNavigation" @navigate="(key) => view?.scrollToKey(key, 'start', 'start', 'smooth')" />
  </Teleport>
  <div
    ref="hostEl"
    @find-range.prevent.stop="scrollToMatch"
    class="skeleton-timeline"
    :class="{ 'has-detached-scrollbar': props.detachedScrollbar }"
    :style="pinVars"
  >
    <div v-if="props.agentId && source.error.value && (props.showInitialReadError !== false || session.loaded.value)" class="timeline-read-error" role="alert">
      <span>{{ source.error.value }}</span>
      <button type="button" :disabled="source.loading.value" @click="source.refresh()">{{ $t('chat.timeline.retryLoad') }}</button>
    </div>
  </div>
  <!-- Conversation annotation picker: text selection inside assistant replies only. -->
  <ConversationAnnotationPicker
    v-if="annotationSelection"
    :selection="annotationSelection"
    @open-comment="pickerStage = 'comment'"
    @confirm="confirmConversationAnnotation"
    @done="annotationSelection = null"
  />
  </div>
</template>

<script setup lang="ts">
import { runningMetrics as projectRunningMetrics } from "../../services/timeline/usage";
// The original visuals (user bubble, avatar, tool-card row heights) live here and are reused directly
import { visibleProductMessage } from "../../../../backend/src/services/app-message";
import "./MessageTimeline.css";
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";

import { messageRange } from "../../utils/textFind";
import { htmlAnswerInfo, type HtmlAnswers } from "../../view/htmlAnswer";
import type { HtmlAction } from "../../../../backend/src/services/html-action";
import { sessions } from "../../api";
import { markdownWorkspaceDevice } from "../../utils/markdownLinks";
import { ConversationView, deriveRows, type RenderHost } from "@anywhere-x/conversation-skeleton";
import { classic } from "@anywhere-x/conversation-skeleton/classic";
import "@anywhere-x/conversation-skeleton/classic.css";
import { explorationCounts, subagentInteractionParticipants } from "../../view/panelViews";
import ExplorationGroup from "./ExplorationGroup.vue";
import SubagentInteractionHead from "./SubagentInteractionHead.vue";
import { renderVueComponent } from "../../view/vueRender";
import { SESSION_BUS_EVENTS, useSessionBus } from "../../composables/useSessionBus";
import { useReferenceContext } from "../../composables/referenceContext";
import { syncSessionStatusDocs } from "../../composables/useSessionStatus";
import { useSkeletonTimeline } from "../../composables/useSkeletonTimeline";
import { renderContentItem, renderRunBoundary } from "../../view/renderers";
import { ACTIVE_SUBAGENTS_KEY } from "./activeSubagentProjection";
import { SUBAGENT_FACTS_KEY } from "./dispatchCardView";
import { useInheritedSubagentContext } from "./inheritedSubagentContext";
import { userMessagePinOverflowHeight } from "./conversationPin";
import type { SubagentDispatchView } from "./toolCallView";
import type { InlineResendImages, UserMessageAttachmentTarget, UserMessageEditIntent } from "./UserMessageEditor.vue";
import RunNavRail from "./RunNavRail.vue";
import ConversationAnnotationPicker from "./ConversationAnnotationPicker.vue";
import { inboxNodeKey } from "@anywhere-x/conversation-data";
import { createInboxWithdrawal } from "./inboxWithdrawal";
import { withdrawnComposerDraft } from "../../composables/withdrawnComposerDraft";
import type { ComposerDraft } from "../../composables/useComposerDrafts";
import { userScopeVersion } from "../../utils/userScope";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { t } from "../../composables/useLocale";
import type { InheritedSubagentView } from "../../services/timeline/viewTypes";
import type { SideChatSourceAnchorDTO } from "../../../../contracts/side-chat";
import {
  lookupSideChatSource,
  sideChatSourceAnchorBelongsTo,
  sourceEntryKeyOf, sourceRunIdOf,
} from "../../composables/sideChatSource";

const props = withDefaults(defineProps<{
  /** Session id. */
  sessionId: string;
  sendHtmlAnswer?: (sessionId: string, action: HtmlAction) => Promise<boolean>;
  /** Main conversation run navigation; narrow subagent panels keep their compact layout. */
  showRunNavigation?: boolean;
  /** Optional rail host spanning the main conversation and composer; data stays in this timeline. */
  navigationContainer?: HTMLElement | null;
  /** Main chat reports opening failures once via toast; loaded-history recovery remains available. */
  showInitialReadError?: boolean;
  /** The main chat renders its scrollbar beside the whole pane, outside this viewport. */
  detachedScrollbar?: boolean;
  forkFrom?: (checkpointId: string) => Promise<void>;
  /** Fork actions belong to the main conversation; Side Chat is an independent continuation. */
  allowFork?: boolean;
  focusSeq?: number;
  searchTarget?: { run: string; item: string; offset: number; length: number };
  /**
   * Agent id: the other half of session identity (the session row's `agent_id`).
   *
   * The main agent and a subagent are two views of the same session, so this must be given
   * explicitly — the component neither guesses nor falls back. Two instances on one screen then
   * mean two independent event streams rather than one overwriting the other.
   */
  agentId: string;
  /** Only the main conversation may grant withdrawal of its unread user messages. */
  allowInboxWithdraw?: boolean;
  prepareInboxRecovery?: (draft: ComposerDraft) => (() => void | Promise<void>);
  /**
   * Spacer-bar height (px, default 150): the main conversation area gets a surplus, while
   * **narrow panels** such as the subagent detail need only a small value (120) — the panel itself
   * is short, and a large surplus would let bottom whitespace eat most of the visible area.
   */
  pinHeightPx?: number;
  /**
   * Intent context for edit-and-resend of user messages (the same state ref the bottom composer
   * uses). When absent, user messages show no edit button (read-only views such as a subagent
   * detail's initial task).
   */
  editIntent?: Ref<UserMessageEditIntent | null>;
  /** In-flight lookup for edit-and-resend (entry key → whether that row is being resent). */
  editingRequestIds?: { of(entryKey: string): Ref<boolean> | null };
}>(), {
  // Vue casts an omitted Boolean prop to false unless its default is explicit.
  allowFork: true,
});
const hostEl = ref<HTMLElement | null>(null);
const sessionId = computed(() => props.sessionId);
const agentId = computed(() => props.agentId);

const display = new Map<string, boolean>();
const source = useSkeletonTimeline(sessionId, agentId, {
  onStatus: syncSessionStatusDocs,
  expandedRunIds: (): string[] => [...display]
    .filter(([id, open]) => open && source.store.state.nodes.some((node) => node.kind === "run" && node.runId === id))
    .map(([id]) => id),
});
/**
 * The store is intentionally plain, so expose a tiny reactive revision for callers that use
 * `hasSourceAnchor` from a template. It changes on every store commit and is disposed with the
 * timeline; no second sync or history scan is introduced.
 */
const sourceRevision = ref(0);
const stopSourceRevision = source.store.subscribe(() => {
  sourceRevision.value += 1;
});
/**
 * The single session data source for this identity: the `useSessionSync` instance owned by this
 * timeline component. Everything on the page that needs engine snapshots (status dot, pending
 * panels, subagent list, read receipts) reads from here — never a second sync instance.
 */
const session = source.session;
const unreadUserMessage = (requestId: string, entryKey?: string) => source.inbox.value?.items.find(item =>
  item.kind === "user_message" && item.requestId === requestId && inboxNodeKey(item.arrival) === entryKey);
const withdrawal = createInboxWithdrawal({
  allowed: () => props.allowInboxWithdraw === true,
  identity: () => JSON.stringify([userScopeVersion(), sessionId.value, agentId.value]),
  unreadArrival: (requestId, entryKey) => unreadUserMessage(requestId, entryKey)?.arrival,
  withdraw: (requestId, arrival) => sessions.withdraw({
    session_id: sessionId.value, request_id: requestId, expected_arrival: arrival,
  }),
  prepareRecovery: (requestId, entryKey) => {
    const row = unreadUserMessage(requestId, entryKey);
    return row ? props.prepareInboxRecovery?.(withdrawnComposerDraft(row)) : undefined;
  },
  onMissing: () => ElMessage.warning(t("chat.message.withdrawMissing")),
  onError: (error) => ElMessage.error(t("chat.message.withdrawFailed", {
    message: error instanceof Error ? error.message : String(error),
  })),
});
watch(source.inbox, withdrawal.reconcile);
const markdownDeviceId = computed(() => markdownWorkspaceDevice(source.agent.value?.workspace));
const displayMemory = {
  get: (key: string) => display.get(key),
  set: (key: string, expanded: boolean) => { display.set(key, expanded); },
};

/**
 * Session-level injected provider: this component sits in the page component tree (so it can
 * inject), while entry components are independent mount roots (which cannot). The references are
 * taken here and handed to the renderer, and `vueRender` provides them again inside the mount root
 * so tool cards (dispatch/send cards) can read the subagent list and dispatch fact table.
 */
const activeSubagents = inject(ACTIVE_SUBAGENTS_KEY, null);
const subagentFacts = inject(SUBAGENT_FACTS_KEY, null);
/**
 * 会话事件总线：骨架里的入口组件是独立挂载根，看不到页面 provide，
 * 必须显式传下去，否则正文文件链接点击等交互发不出事件。
 */
const sessionBus = useSessionBus();
/** Entry rendering context: injected references plus the "open subagent detail" event (landing in the page component). */
const pendingHtml = ref<string | null>(null);
const htmlAnswers: HtmlAnswers = {
  info(answerId, block, fileSha256) {
    void sourceRevision.value;
    const info = htmlAnswerInfo(source.store.state.nodes, answerId, block, fileSha256);
    if (info.status !== "open") return info;
    if (!session.loaded.value || session.disconnected.value || source.error.value) return { status: "unavailable" };
    return pendingHtml.value ? { status: "sending" } : info;
  },
  async submit(action) {
    if (!props.sendHtmlAnswer || htmlAnswers.info(action.answer_id, action.block, action.file_sha256).status !== "open") return;
    pendingHtml.value = action.answer_id;
    const accepted = await props.sendHtmlAnswer(sessionId.value, action);
    if (pendingHtml.value === action.answer_id && (!accepted || htmlAnswerInfo(source.store.state.nodes, action.answer_id, action.block, action.file_sha256).status !== "open")) {
      pendingHtml.value = null;
    }
  },
};
watch(sourceRevision, () => {
  const id = pendingHtml.value;
  if (id && htmlAnswerInfo(source.store.state.nodes, id, 0).status !== "open") pendingHtml.value = null;
});
const renderContext = {
  htmlAnswers: props.sendHtmlAnswer ? htmlAnswers : undefined,
  subagents: session.subagents,
  provides: {
    activeSubagents, subagentFacts, sessionBus,
    referenceContext: useReferenceContext(
      () => markdownDeviceId.value,
      () => source.agent.value?.workspace?.cwd,
    ),
    inheritedSubagents: useInheritedSubagentContext(
      computed(() => session.agent.value?.inheritedSubagents ?? []),
      session.subagents,
      (reference: InheritedSubagentView) => emit("open-inherited-subagent", reference),
    ),
  },
  allowInboxWithdraw: computed(() => props.allowInboxWithdraw === true),
  get allowFork() { return props.allowFork !== false; },
  withdrawingRequestIds: withdrawal,
  onWithdraw: (requestId: string, entryKey: string) => withdrawal.withdraw(requestId, entryKey),
  onSubagentOpen: (view: SubagentDispatchView) => emit("open-subagent", view),
  /** Edit-and-resend: intent and in-flight state passed through (raw refs; the render layer keeps no snapshot copy). */
  editIntent: props.editIntent,
  editingRequestIds: props.editingRequestIds,
  onResend: (entryKey: string, text: string, attachments: InlineResendImages) => emit("resend", entryKey, text, attachments),
  onEditIntentChange: (kind: "model" | "thinking" | "permission", value: string) =>
    emit("edit-intent-change", kind, value),
  onEditAttach: (target: UserMessageAttachmentTarget) => emit("edit-attach", target),
};

let view: ConversationView | null = null;

/**
 * Pins are measured against the actual message viewport. The composer occupies normal layout
 * space, so no covered-area inset belongs in the scroll range or the user-message pin.
 * Run/fold pins retain their independent surplus for collapse animations.
 */
const PIN_HEIGHT_PX = 150;
const conversationHeight = ref(0);
let resizeObserver: ResizeObserver | null = null;

function measureConversationHeight(): void {
  conversationHeight.value = hostEl.value?.clientHeight ?? 0;
}

const pinVars = computed(() => ({
  "--user-msg-pin-h": `${userMessagePinOverflowHeight(conversationHeight.value)}px`,
  "--hv-pin-h": `${props.pinHeightPx ?? PIN_HEIGHT_PX}px`,
}));

function collectRunItems(runKey: string) {
  return source.store.state.nodes.filter((item) => (item as { kind?: string }).kind !== undefined && item.runKey === runKey);
}

async function handleAction(action: {
  type: string; runKey?: string; checkpointId?: string; toSeq?: number; sessionId?: string; childId?: string;
}): Promise<void> {
  if (action.type === "forkRun" && typeof action.checkpointId === "string" && action.checkpointId) {
    await props.forkFrom?.(action.checkpointId);
    return;
  }
  if (action.type === "openMessageSource" && action.sessionId) emit("open-message-source", action.sessionId, action.childId);
  if (action.type === "openForkSource" && typeof action.sessionId === "string" && typeof action.toSeq === "number") {
    emit("open-fork-source", action.sessionId, action.toSeq);
  }
}

const host = {
  displayMemory,
  showRunBoundaries: classic.showRunBoundaries,
  entryMotion: classic.entryMotion,
  /** Paging only delivers the input card plus the answer card; when the process is needed it is fetched once by run_id (lazy loading). */
  onExpandRun: (runId: string) => void source.expandRun(runId),
  renderItem(item: never, el: HTMLElement) {
    return renderContentItem(item, el, {
      ...renderContext,
      sessionId: sessionId.value,
      currentDeviceId: markdownDeviceId,
      onAction: handleAction,
      runItems: collectRunItems,
      renderRunActions: host.renderRunActions,
      answerTextOf: host.answerTextOf,
    });
  },
  /**
   * Actions at the foot of a run block: **no standalone action is offered today**.
   *
   * "Rewind to the previous round" is not an interaction the product has — what the user wants is
   * "re-edit some user message and resend it", and the rewind and the new message belong to one
   * transaction (both succeed or neither takes effect). So this is left empty and will be wired to
   * the new semantics once that interface exists.
   */
  /** Final answer text of one round (for the copy button): the text of that round's `pin` row. */
  answerTextOf(runId: string) {
    const nodes = source.store.state.nodes as Array<{ runKey?: string; pin?: boolean; text?: string }>;
    const hit = nodes.find((n) => n.runKey === runId && n.pin && typeof n.text === "string");
    return hit?.text ?? "";
  },
  renderRunActions() {
    /* Intentionally empty */
  },
  renderRun(item: never, el: HTMLElement, part: "start" | "end") {
    return renderRunBoundary(item, el, {
      ...renderContext,
      onAction: handleAction,
      runItems: collectRunItems,
      renderRunActions: host.renderRunActions,
      answerTextOf: host.answerTextOf,
    }, part);
  },
  renderFoldHead(ctx: Parameters<NonNullable<RenderHost["renderFoldHead"]>>[0], el: HTMLElement) {
    const isSubagentGroup = ctx.cluster === "subagent";
    let own = el.querySelector<HTMLElement>(":scope > [data-fold-summary]");
    if (!own) {
      own = document.createElement("span");
      own.dataset.foldSummary = "";
      own.style.display = "contents";
      el.replaceChildren(own);
    }
    // The agent summary uses FoldPanel's own button. ExplorationGroup emits its own toggle.
    own.toggleAttribute("data-fold-own-toggle", !isSubagentGroup);
    el.classList.toggle("subagent-fold-toggle", isSubagentGroup);
    const provides = { ...renderContext.provides, subagentDirectory: session.subagents };
    if (isSubagentGroup) {
      return renderVueComponent(SubagentInteractionHead, {
        participants: subagentInteractionParticipants(ctx.items),
        interactionCount: ctx.items.filter(item => item.cluster === ctx.cluster).length,
        expanded: ctx.expanded,
      }, own, undefined, provides);
    }
    return renderVueComponent(ExplorationGroup, {
      collapsible: true,
      counts: explorationCounts(ctx.items),
      expanded: ctx.expanded,
      active: false,
      trailing: false,
      onToggle: () => ctx.onToggle?.(),
    }, own, undefined, provides);
  },
};

/**
 * Follow-state reporting: the host decides where the bottom-pin button is drawn (here, above the
 * input); this component only reports whether the user left the bottom.
 */
const emit = defineEmits<{
  "stick-change": [stuck: boolean];
  "open-message-source": [sessionId: string, childId?: string];
  "open-fork-source": [sessionId: string, toSeq: number];
  "focus-error": [message: string];
  /** Tool card "open subagent detail": the landing place is the host's decision (the subagent panel on the right). */
  "open-subagent": [view: SubagentDispatchView];
  "open-inherited-subagent": [reference: InheritedSubagentView];
  /** User message edit-and-resend by committed entry key. */
  resend: [entryKey: string, text: string, attachments: InlineResendImages];
  /** Intent change from inside the editor (the same handler chain as the bottom composer). */
  "edit-intent-change": [kind: "model" | "thinking" | "permission", value: string];
  /** File chooser recipient produced by the originating inline editor. */
  "edit-attach": [target: UserMessageAttachmentTarget];
}>();
/** Cleanup returned by `ConversationView.mount`: skipping it leaks subscriptions, scroll listeners and the node pool. */
let disposeView: (() => void) | null = null;

// ── Conversation annotation: text selection inside assistant replies ──
/**
 * Pending selection awaiting the picker: verbatim text plus the owning entry's identity. The
 * selection must start and end inside one answer entry-row (cross-entry selections show nothing).
 */
const annotationSelection = ref<{
  text: string; agentId: string; entryKey: string; seq?: number; runId?: string; x: number; y: number;
} | null>(null);
/** Stage mirror of the mounted picker ("hint" until the comment popover opens). */
const pickerStage = ref<"hint" | "comment">("hint");
watch(annotationSelection, selection => { if (selection) pickerStage.value = "hint"; });
let selectionTimer: number | null = null;

function entryIdentityOf(row: HTMLElement): { entryKey: string; seq?: number; runId?: string } | null {
  const entryKey = row.dataset.hvKey;
  if (!entryKey || row.dataset.hvKind !== "answer") return null;
  const node = source.store.state.nodes.find(item => item.key === entryKey);
  return {
    entryKey,
    ...(node?.seq !== undefined ? { seq: node.seq } : {}),
    ...(node?.runKey ? { runId: node.runKey } : {}),
  };
}

/** document mouseup (deferred one tick — the selection is not computed yet at mouseup time). */
function onDocMouseup(event: MouseEvent): void {
  if (selectionTimer != null) window.clearTimeout(selectionTimer);
  selectionTimer = window.setTimeout(() => {
    selectionTimer = null;
    if (annotationSelection.value) return;
    const sel = window.getSelection();
    const text = sel?.toString().trim() ?? "";
    if (!sel || !sel.rangeCount || !text) { annotationSelection.value = null; return; }
    if (event.target instanceof Element && event.target.closest(".ca-hint, .ca-comment")) return;
    const anchorNode = sel.anchorNode, focusNode = sel.focusNode;
    if (!anchorNode || !focusNode || !hostEl.value?.contains(anchorNode)) { annotationSelection.value = null; return; }
    const anchorRow = (anchorNode.nodeType === Node.ELEMENT_NODE ? anchorNode as Element : anchorNode.parentElement)
      ?.closest<HTMLElement>('[data-hv="entry-row"]');
    const focusRow = (focusNode.nodeType === Node.ELEMENT_NODE ? focusNode as Element : focusNode.parentElement)
      ?.closest<HTMLElement>('[data-hv="entry-row"]');
    if (!anchorRow || anchorRow !== focusRow || !hostEl.value.contains(anchorRow)) { annotationSelection.value = null; return; }
    const identity = entryIdentityOf(anchorRow);
    if (!identity || text.length > 16384) { annotationSelection.value = null; return; }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    // The timeline's own agent identity is the selection's author — main or a subagent.
    annotationSelection.value = { text, agentId: agentId.value, ...identity, x: rect.left, y: rect.bottom };
  }, 0);
}

/** A vanished selection dismisses the hint stage; the comment stage owns its payload and stays. */
function onSelectionChangeDismiss(): void {
  if (pickerStage.value === 'hint' && annotationSelection.value && !window.getSelection()?.toString().trim()) {
    annotationSelection.value = null;
  }
}

function confirmConversationAnnotation(payload: { comment: string; target: { agentId: string; entryKey: string; seq?: number; runId?: string; text: string } }): void {
  const id = crypto.randomUUID();
  window.getSelection()?.removeAllRanges();
  sessionBus?.emit(SESSION_BUS_EVENTS.conversationAnnotationCreated, {
    kind: "messageText", id, comment: payload.comment, target: { role: "assistant", ...payload.target },
  });
}

onMounted(() => {
  document.addEventListener("mouseup", onDocMouseup);
  document.addEventListener("selectionchange", onSelectionChangeDismiss);
  measureConversationHeight();
  if (typeof ResizeObserver !== "undefined" && hostEl.value) {
    resizeObserver = new ResizeObserver(() => measureConversationHeight());
    resizeObserver.observe(hostEl.value);
  }
  view = new ConversationView({
    store: source.store,
    host: host as never,
    displayMemory,
    /** Whether expanding a round still needs process data: required when paging only delivers the input and answer cards (the product rule). */
    runNeedsDetail: (runId: string) => {
      const run = source.store.state.nodes.find(
        (node) => node.kind === "run" && (node as { runId?: string }).runId === runId,
      ) as { loadState?: string } | undefined;
      return run?.loadState !== "complete";
    },
    /** Scrolling belongs to the skeleton: bottom-follow, release on scroll-up, paging at the top and button visibility are all callbacks. */
    scroll: {
      onStickChange: (stuck: boolean) => {
        emit("stick-change", stuck);
      },
      /**
       * Automatically loads the previous page when scrolled to the top.
       *
       * Inserting content above pushes away the row the user is reading, so the height is recorded
       * first and compensated by the height difference afterwards; the compensation runs after
       * `nextTick` (the new height cannot be measured before the nodes are in the DOM).
       */
      onReachTop: () => { void loadOlderForNavigation(); },
    },
  });
  if (hostEl.value) disposeView = view.mount(hostEl.value);
});

function scrollToMatch(event: Event) {
  view?.scrollToRange((event as CustomEvent<Range>).detail);
}

watch([() => props.searchTarget, () => props.agentId, source.loading], async ([hit, identity, loading], _, onCleanup) => {
  if (!hit || !identity || loading) return;
  let active = true;
  let highlight: Highlight | undefined;
  onCleanup(() => {
    active = false;
    if (highlight && CSS.highlights.get("session-match") === highlight) CSS.highlights.delete("session-match");
  });
  const current = () => active;
  const find = () => source.store.state.nodes.find(node => sourceEntryKeyOf(node) === hit.item &&
    (sourceRunIdOf(node) === hit.run || (node.kind === "userMessage" && source.store.state.nodes.some(run =>
      run.kind === "run" && sourceRunIdOf(run) === hit.run && run.triggerEntryKey === hit.item))));
  try {
    while (active && !source.store.state.nodes.some(node => node.kind === "run" && sourceRunIdOf(node) === hit.run)) {
      if (!source.hasMore.value) throw new Error(t("chat.timeline.sourceMissing"));
      const cursor = source.session.olderCursor.value;
      await source.loadOlder();
      if (cursor === source.session.olderCursor.value) throw new Error(t("chat.timeline.sourceHistoryFailed"));
    }
    if (!active) return;
    if (!find()) await source.expandRun(hit.run);
    await nextTick();
    if (!active) return;
    const node = find();
    if (!node) throw new Error(t("chat.timeline.sourceMissing"));
    if (!exactSourceAnchorElement(node)) await expandRunForSource(hit.run, current);
    if (!exactSourceAnchorElement(node)) await expandFoldForSource(node, current);
    if (!active) return;
    const target = exactSourceAnchorElement(find());
    if (!target) throw new Error(t("chat.timeline.sourceUnavailable"));
    if (!view?.scrollToKey(node.key, "start", "center")) target.scrollIntoView({ block: "center" });
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.querySelector<HTMLButtonElement>(".user-msg-bubble-shell:has(.user-msg-clip:not(.expanded)) .user-message-toggle")?.click();
    await nextTick();
    if (!active) return;
    const body = target.querySelector<HTMLElement>(".markdown-renderer-content");
    const sourceText = typeof node.text === "string" ? node.text : "";
    const text = node.kind === "userMessage" ? visibleProductMessage(sourceText, node.metadata)?.text ?? sourceText : sourceText;
    const range = body && messageRange(body, text, hit.offset, hit.length);
    if (range) {
      highlight = new Highlight(range);
      CSS.highlights.set("session-match", highlight);
      view?.scrollToRange(range);
    }
  } catch (error) {
    if (active) emit("focus-error", error instanceof Error ? error.message : String(error));
  }
}, { flush: "post", immediate: true });

let focusGeneration = 0;
watch([() => props.focusSeq, () => props.agentId, source.loading], async ([seq, identity, loading]) => {
  const generation = ++focusGeneration;
  if (seq === undefined || !identity || loading) return;
  if (source.error.value) { emit("focus-error", source.error.value); return; }
  try {
    while (generation === focusGeneration) {
      const run = source.store.state.nodes.find((item) => item.kind === "run" && item.forkToSeq === seq);
      if (run) {
        await nextTick();
        if (generation !== focusGeneration) return;
        if (!view?.scrollToKey(run.key, "end")) throw new Error(t("chat.timeline.sourceUnavailable"));
        return;
      }
      if (!source.hasMore.value) throw new Error(t("chat.timeline.sourceMissing"));
      const before = source.store.state.nodes.length;
      await source.loadOlder();
      if (source.error.value) throw new Error(source.error.value);
      if (source.hasMore.value && source.store.state.nodes.length === before) throw new Error(t("chat.timeline.sourceHistoryFailed"));
    }
  } catch (error) {
    if (generation === focusGeneration) emit("focus-error", error instanceof Error ? error.message : String(error));
  }
}, { flush: "post", immediate: true });

let loadingOlderForNavigation: Promise<void> | null = null;
function loadOlderForNavigation(): Promise<void> {
  if (loadingOlderForNavigation) return loadingOlderForNavigation;
  const before = view?.markHeight() ?? 0;
  loadingOlderForNavigation = (async () => {
    await source.loadOlder();
    await nextTick();
    view?.restoreHeight(before);
  })().finally(() => { loadingOlderForNavigation = null; });
  return loadingOlderForNavigation;
}

// Called by ChatView: method names kept identical to the old component so callers did not change
function scrollToBottom(): void {
  view?.scrollToBottom();
}

function sourceAnchorLookup(anchor: SideChatSourceAnchorDTO) {
  // Reading this ref is intentional: ConversationStore is plain, and callers also query
  // the current target from Vue without triggering any history or detail reads.
  void sourceRevision.value;
  if (!sideChatSourceAnchorBelongsTo(anchor, sessionId.value, agentId.value)) return undefined;
  return lookupSideChatSource(source.store.state.nodes, anchor, {
    hasMore: source.hasMore.value,
    historyStartSeq: source.session.historyStartSeq.value,
    completeRunIds: source.session.loadedRunIds.value,
  });
}

function sourceAnchorNode(anchor: SideChatSourceAnchorDTO) {
  const lookup = sourceAnchorLookup(anchor);
  return lookup?.kind === "node" ? lookup.node : undefined;
}

function timelineElementIsHidden(element: HTMLElement): boolean {
  if (!element.isConnected || element.closest('[data-hv-state="leaving"]')) return true;
  const inPinnedRunTail = Boolean(element.closest('[data-hv="run-block-pin"]'));
  for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
    if (parent.dataset.hv === "run-block"
      && parent !== element
      && parent.dataset.hvCollapsed === "true"
      && !inPinnedRunTail) return true;
    if (parent.dataset.hv === "fold"
      && parent !== element
      && parent.dataset.hvExpanded !== "true") return true;
  }
  return false;
}

function elementsWithTimelineKey(key: string): HTMLElement[] {
  const host = hostEl.value;
  if (!host) return [];
  return [...host.querySelectorAll<HTMLElement>("[data-hv-key]")]
    .filter((element) => element.dataset.hvKey === key);
}

function exactSourceAnchorElement(node: ReturnType<typeof sourceAnchorNode>): HTMLElement | null {
  if (!node) return null;
  const elements = elementsWithTimelineKey(node.key);
  const preferred = node.kind === "run"
    ? elements.find((element) => element.dataset.hv === "run-block")
    : elements.find((element) => element.dataset.hv === "entry-row")
      ?? elements.find((element) => element.dataset.hv === "entry")
      ?? elements[0];
  return preferred && !timelineElementIsHidden(preferred) ? preferred : null;
}

function runBlockElement(runId: string): HTMLElement | null {
  const host = hostEl.value;
  if (!host) return null;
  return [...host.querySelectorAll<HTMLElement>('[data-hv="run-block"]')]
    .find((element) => element.dataset.hvKey === runId || element.dataset.hvRun === runId) ?? null;
}

function foldElementForNode(node: NonNullable<ReturnType<typeof sourceAnchorNode>>): HTMLElement | null {
  const fold = deriveRows(source.store.state.nodes)
    .flatMap((row) => row.kind === "runBlock" ? row.rows : [row])
    .find((row) => row.kind === "fold" && row.items.some((item) => item.key === node.key));
  if (!fold || fold.kind !== "fold") return null;
  const host = hostEl.value;
  if (!host) return null;
  return [...host.querySelectorAll<HTMLElement>('[data-hv="fold"]')]
    .find((element) => element.dataset.hvKey === fold.key) ?? null;
}

function sourceAnchorElement(anchor: SideChatSourceAnchorDTO): HTMLElement | null {
  const node = sourceAnchorNode(anchor);
  return exactSourceAnchorElement(node);
}

function refreshTimelineView(): void {
  // ConversationView refresh reuses the skeleton's existing run/group DOM and only reapplies the
  // remembered expansion state; it does not create a second source or alter skeleton internals.
  view?.refresh();
}

/** Only an explicit click may fill the history/detail gaps that could hide a closer entry. */
async function ensureSourceAnchorLoaded(anchor: SideChatSourceAnchorDTO, current: () => boolean) {
  const visitedCursors = new Set<string | null>();
  while (current()) {
    const lookup = sourceAnchorLookup(anchor);
    if (lookup?.kind === "node") return lookup.node;
    if (!lookup || lookup.kind === "missing") return undefined;
    const cursor = source.session.olderCursor.value;
    if (lookup.kind === "older") {
      if (visitedCursors.has(cursor)) return undefined;
      visitedCursors.add(cursor);
    }
    try {
      if (lookup.kind === "run") await source.expandRun(lookup.runId);
      else await source.loadOlder();
    } catch { return undefined; }
    if (!current()) return undefined;
    await nextTick();
    if (!current()) return undefined;
    const next = sourceAnchorLookup(anchor);
    // A returned promise is not a successful read receipt: failed/in-flight reads can return
    // without changing coverage. Keep the button retryable, never accept an incomplete neighbour.
    if ((lookup.kind === "run" && next?.kind === "run" && next.runId === lookup.runId)
      || (lookup.kind === "older" && next?.kind === "older" && cursor === source.session.olderCursor.value)) return undefined;
  }
  return undefined;
}

/** Wait for finite fold/entry transitions without waiting on a running spinner or heartbeat. */
async function settleTimelineMotion(root: HTMLElement | null): Promise<void> {
  await nextTick();
  if (!root || typeof root.getAnimations !== "function") return;
  const animations = root.getAnimations({ subtree: true }).filter((animation) => {
    const timing = animation.effect?.getComputedTiming?.();
    return timing?.iterations !== Infinity && timing?.duration !== Infinity;
  });
  if (!animations.length) return;
  await Promise.all(animations.map((animation) => animation.finished.catch(() => undefined)));
  await nextTick();
}

async function expandRunForSource(runId: string, current: () => boolean): Promise<void> {
  if (!current()) return;
  display.set(runId, true);
  refreshTimelineView();
  await settleTimelineMotion(runBlockElement(runId));
}

async function expandFoldForSource(node: NonNullable<ReturnType<typeof sourceAnchorNode>>, current: () => boolean): Promise<void> {
  if (!current()) return;
  const fold = foldElementForNode(node);
  if (!fold || fold.dataset.hvExpanded === "true") return;
  const head = fold.querySelector<HTMLElement>('[data-hv="fold-head"]');
  if (!current()) return;
  head?.click();
  await settleTimelineMotion(fold);
}

let sourceLocateGeneration = 0;
async function locateSourceAnchor(anchor: SideChatSourceAnchorDTO, isCurrent: () => boolean = () => true): Promise<HTMLElement | null> {
  const generation = ++sourceLocateGeneration;
  // The parent retires tab/scope visits; a newer click or unmount also invalidates this local generation.
  const current = () => generation === sourceLocateGeneration && isCurrent()
    && sideChatSourceAnchorBelongsTo(anchor, sessionId.value, agentId.value);
  const attemptedStates = new Set<string>();
  while (current()) {
    const node = await ensureSourceAnchorLoaded(anchor, current);
    if (!node || !current()) return null;
    const state = JSON.stringify([node.key, node.rev, sourceRevision.value]);
    if (attemptedStates.has(state)) return null;
    attemptedStates.add(state);

    let target = exactSourceAnchorElement(node);
    const targetRunId = sourceRunIdOf(node);
    if (!target && targetRunId) {
      const block = runBlockElement(targetRunId);
      if (block?.dataset.hvCollapsed === "true") {
        await expandRunForSource(targetRunId, current);
        if (!current()) return null;
        if (sourceAnchorNode(anchor)?.key !== node.key) continue;
        target = exactSourceAnchorElement(node);
      }
    }
    if (!target) {
      await expandFoldForSource(node, current);
      if (!current()) return null;
      if (sourceAnchorNode(anchor)?.key !== node.key) continue;
      target = exactSourceAnchorElement(node);
    }
    if (!target || !current()) return null;

    // Settling motion can outlive a WaitMailbox card. Re-resolve a changed target through
    // the same coverage checks and expansion path, without scrolling the removed old row.
    const motionRoot = target.closest<HTMLElement>('[data-hv="fold"]')
      ?? target.closest<HTMLElement>('[data-hv="run-block"]');
    await settleTimelineMotion(motionRoot);
    if (!current()) return null;
    if (sourceAnchorNode(anchor)?.key !== node.key) continue;
    target = sourceAnchorElement(anchor);
    if (!target) return null;

    // Keep the established ConversationView scroll path as the only managed-scroll implementation.
    if (!view?.scrollToKey(node.key, "start", "center", "smooth")) {
      if (!current()) return null;
      target.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    await nextTick();
    if (!current()) return null;
    if (sourceAnchorNode(anchor)?.key !== node.key) continue;
    return sourceAnchorElement(anchor);
  }
  return null;
}
/**
 * The exposed sync source is the page's **single session data source**: this component's
 * `useSessionSync` instance is the only owner of the engine timeline + SSE stream for this
 * (session, agent) identity. The page chrome (status dot, runtime model echo, subagent list, read
 * receipts, pending panels) must consume these refs instead of creating a second sync instance —
 * a second instance would re-send the same first-screen `runs` page and open a parallel stream,
 * paying double transport and double rev-merging for the same facts.
 */
const runningMetrics = computed(() => projectRunningMetrics(source.agent.value, session.live.value));

defineExpose({
  runningMetrics,
  scrollToBottom,
  scrollContainer: hostEl,
  beginScrollbarScroll: () => view?.beginUserScroll(),
  endScrollbarScroll: (allowFollow = true) => view?.endUserScroll(allowFollow),
  refresh: source.refresh,
  loadOlder: source.loadOlder,
  agent: source.agent,
  loading: source.loading,
  error: source.error,
  inbox: source.inbox,
  hasMore: source.hasMore,
  /** Current loaded-node revision for parent template consumers of hasSourceAnchor. */
  sourceRevision,
  /** Queries the original or proven nearest loaded target; never fetches during rendering. */
  hasSourceAnchor: (anchor: SideChatSourceAnchorDTO) => Boolean(sourceAnchorNode(anchor)),
  /** Returns the current visible target after locateSourceAnchor has expanded its run/group. */
  sourceAnchorElement,
  /** Locate the original card, or its nearest survivor after filling relevant history/detail gaps. */
  locateSourceAnchor,
  /** Node store (read-only use: one-off scans such as looking up a rewind target at the page level). */
  store: source.store,
  /** ── Single-source read-path state (consumed by ChatView instead of a private sync) ── */
  pending: session.pending,
  subagents: session.subagents,
  visibleCompletion: session.visibleCompletion,
  subagentsAfter: session.subagentsAfter,
  loaded: session.loaded,
  connected: session.connected,
  disconnected: session.disconnected,
  readError: session.readError,
  reconnect: session.reconnect,
  close: session.close,
});

onBeforeUnmount(() => {
  document.removeEventListener("mouseup", onDocMouseup);
  document.removeEventListener("selectionchange", onSelectionChangeDismiss);
  if (selectionTimer != null) window.clearTimeout(selectionTimer);
  withdrawal.dispose();
  focusGeneration++;
  sourceLocateGeneration++;
  stopSourceRevision();
  resizeObserver?.disconnect();
  resizeObserver = null;
  disposeView?.();
  disposeView = null;
  view = null;
});
</script>

<style>
::highlight(session-match) { background-color: #ffcb58; color: #231900; }
/* Everything uses theme variables: the light and dark sets follow automatically (`:root.dark` is switched
   by the theme stylesheet). Neither the skeleton nor the product renderers carry colours; colours appear only here. */
/* The composer is a normal-flow sibling; this flex item is the actual visible message window. */
.timeline-shell {
  position: relative;
  display: flex;
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
}
.timeline-shell.has-run-navigation > .skeleton-timeline {
  --run-navigation-gutter: var(--space-9);
  /* Balance the rail's left gutter for expanded questions, including any scrollbar space outside the viewport. */
  --question-body-right-inset: max(0px, calc(var(--run-navigation-gutter) - var(--timeline-side-padding) - var(--timeline-scrollbar-gutter, 0px)));
  padding-left: var(--run-navigation-gutter);
}
.timeline-shell.has-run-navigation [data-hv-key] { scroll-margin-top: 24px; }
.timeline-read-error {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3);
  color: var(--color-danger);
  background: var(--color-bg-primary);
}
.timeline-read-error button { flex-shrink: 0; cursor: pointer; }
.skeleton-timeline {
  --timeline-side-padding: var(--space-3);
  --timeline-bottom-inset: var(--space-2);
  --answer-tail-clearance: 24px;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: var(--space-2) var(--timeline-side-padding) var(--timeline-bottom-inset);
  color: var(--color-text-primary);
}
.skeleton-timeline.has-detached-scrollbar { scrollbar-width: none; }
.skeleton-timeline.has-detached-scrollbar::-webkit-scrollbar { display: none; }
.skeleton-timeline > * { max-width: var(--size-225); margin-left: auto; margin-right: auto; }

/* Run-block header: mirrors ReplyWorkPanel's form (icon + elapsed time + arrow), with no colour block and no card
   frame — the original component was a single line of plain text. */
[data-hv="run-block-head"] {
  display: flex; align-items: center; gap: var(--space-1-25);
  padding: var(--space-0-5) 0 var(--space-2); cursor: pointer;
  border-bottom: 1px solid var(--color-border-light, #e8e2d8);
  color: var(--color-text-tertiary, #9e978d);
  font-size: var(--font-size-xs);
  transition: color 0.2s ease, opacity 160ms ease;
}
[data-hv="run-block-head"]:hover { color: var(--color-text-secondary, #6e6860); }
/* Not collapsible while running: no pointer feedback */
[data-hv="run-block"][data-hv-ended="false"] [data-hv="run-block-head"] { cursor: default; }
/* Run-block state icon shares the Anywhere monitor glyph and follows the theme via its mask. */
[data-role="run-icon"] {
  width: var(--size-3-75); height: var(--size-3-75); flex: none; transform: translateY(-1px);
  background-color: var(--color-text-tertiary, #9e978d);
  -webkit-mask: url("../../assets/icons/ui/monitor.svg") center / contain no-repeat;
  mask: url("../../assets/icons/ui/monitor.svg") center / contain no-repeat;
}
[data-role="run-label"] { font-variant-numeric: tabular-nums; }
[data-hv="run-block"][data-hv-ended="true"] > [data-hv="run-block-head"]::after {
  content: "";
  width: var(--size-3-25); height: var(--size-3-25); flex: none; opacity: 0.6;
  background-color: currentColor;
  -webkit-mask: url("../../assets/icons/ui/disclosure_work.svg") center / contain no-repeat;
  mask: url("../../assets/icons/ui/disclosure_work.svg") center / contain no-repeat;
  transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.2s;
}
[data-hv="run-block"][data-hv-ended="true"] > [data-hv="run-block-head"][aria-expanded="true"]::after { transform: rotate(90deg); }
[data-hv="run-block"][data-hv-ended="true"] > [data-hv="run-block-head"]:hover::after { opacity: 1; }
/* A run block's head and foot are "action areas": the time, icon and expand arrow must not be selectable
   (the body stays selectable — this applies to those two areas only) */
[data-hv="run-block-head"], [data-hv="run-block-foot"], .run-footer { user-select: none; }

/* Icons inside action buttons: sized like the original component's .reply-action svg */
.run-action-icon { display: inline-flex; align-items: center; justify-content: center; }
.run-action-icon svg { width: var(--size-3-5); height: var(--size-3-5); display: block; }

/* ===== The whole block below is copied from ReplyFooter.vue's styles (class names run-*, values unchanged) ===== */

.run-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  min-height: var(--size-7);
  /* No vertical spacing: the foot row (elapsed time/fork/copy) hugs the content and the next block */
  margin-top: 0;
  margin-bottom: var(--space-6);
  gap: var(--space-3);
  color: var(--color-text-tertiary, #9e978d);
  font-size: var(--font-size-xs);
}
.run-footer-summary {
  display: inline-flex;
  align-items: center;
}
/* Status icon before the error text (failed/interrupted/ended early): it takes the text colour and follows the font
   size, one step larger than the copy (12px) so it neither looks flat nor weak */
.run-footer-note-icon {
  display: inline-flex;
  align-items: center;
  flex: none;
  margin-right: var(--space-1);
  font-size: var(--font-size-md);
  /* The glyph font's baseline sits low: nudge the icon up half the size
     difference so it optically centers against the 12px copy. */
  transform: translateY(-1px);
  color: var(--color-warning, #b8863c);
}
.run-footer--failed .run-footer-note-icon { color: var(--color-danger); }
/* Routine tail notes (compaction done, CP-12): ordinary information in the muted colour the
   completed run already uses — no amber, or a finished compaction reads as a warning. */
.run-footer-note-icon--routine { color: var(--color-text-tertiary, #9e978d); }
.run-duration {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-height: var(--size-7);
  padding: 0 var(--space-1-5);
  border-radius: var(--radius-compact);
  line-height: 1;
  font-variant-numeric: tabular-nums;
  cursor: default;
  transition: color 0.15s ease, background 0.15s ease;
}
.run-duration:hover,
.run-duration:focus-visible {
  color: var(--color-primary, #3d7a6e);
  background: var(--color-bg-secondary, #f2eee6);
}
.run-duration:focus-visible {
  outline: 2px solid var(--color-primary, #3d7a6e);
  outline-offset: 1px;
}
.run-duration-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: var(--size-3);
  height: var(--size-3);
  color: inherit;
  vertical-align: middle;
}
.run-duration-text {
  line-height: 1;
}
/* Inline terminal reason (failed / stopped early / interrupted): a short hint in the same area as the elapsed
 * time, truncated when it does not fit. The text is the engine's own wording (for a failure: the recorded
 * detail, verbatim and untranslated); hovering reads the full untruncated value from the native title. */
.run-footer-note {
  /* The width follows the available space: **no truncation while it fits**, ellipsis only when it does not */
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-warning, #b8863c);
  font-size: var(--font-size-xs);
  line-height: 1;
  cursor: default;
  transition: color 0.15s ease;
}
.run-footer-note--failed {
  color: var(--color-danger);
}
/* Same reasoning as .run-footer-note-icon--routine: the muted colour, never the warning one. */
.run-footer-note--routine {
  color: var(--color-text-tertiary, #9e978d);
}
.run-footer--failed .run-duration {
  color: var(--color-danger);
}
.run-footer--interrupted .run-duration {
  color: var(--color-warning, #b8863c);
}
.run-footer-actions {
  margin-left: auto;
  flex-wrap: wrap;
  justify-content: flex-end;
  display: inline-flex;
  align-items: center;
  gap: var(--space-0-5);
}
/* Completion time: muted, first item on the right, with spacing before the following buttons */
.run-completed-at {
  font-variant-numeric: tabular-nums;
  opacity: 0.6;
  margin-right: var(--space-1-5);
}
.run-action-wrap {
  display: inline-flex;
}
.run-action {
  width: var(--size-7);
  height: var(--size-7);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-1-25);
  border: 0;
  border-radius: var(--radius-subtle);
  color: inherit;
  background: transparent;
  cursor: pointer;
  transition: color 0.15s ease, background 0.15s ease;
}
.run-action svg {
  width: var(--size-3-75);
  height: var(--size-3-75);
  font-size: var(--font-size-body);
}
.run-action:hover:not(:disabled),
.run-action:focus-visible {
  color: var(--color-primary, #3d7a6e);
  background: var(--color-bg-secondary, #f2eee6);
}
.run-action:focus-visible {
  outline: 2px solid var(--color-primary, #3d7a6e);
  outline-offset: 1px;
}
.run-action:disabled {
  cursor: not-allowed;
  opacity: 0.35;
}


[data-hv="fold-head"].subagent-fold-toggle { cursor: pointer; font: inherit; }
[data-hv="fold-head"].subagent-fold-toggle:focus-visible {
  outline: 2px solid var(--color-border-focus);
  outline-offset: 2px;
  border-radius: var(--radius-tight);
}
/* Component roots own their interior; the timeline alone owns their outer spacing. */
.skeleton-timeline [data-hv="entry"] > :not([data-hv="pin"]) { margin-block: 0; }
/* Renderer wrappers can carry the first/last Markdown block; trim only the answer's outer edge. */
[data-hv="entry"] > .markdown-body .md-renderer > :first-child,
[data-hv="entry"] > .markdown-body .md-renderer > :first-child > :first-child { margin-top: 0; }
[data-hv="entry"] > .markdown-body .md-renderer > :first-child:empty + p,
[data-hv="entry"] > .markdown-body .md-renderer > :first-child:empty + p > :first-child { margin-top: 0; }
[data-hv="entry"] > .markdown-body .md-renderer > p:has(+ .md-pending-host),
[data-hv="entry"] > .markdown-body .md-renderer > p:has(+ .md-pending-host) > :last-child,
[data-hv="entry"] > .markdown-body .md-renderer > :first-child:has(+ p:empty + .md-pending-host) > :last-child { margin-bottom: 0; }
/* A bottom-anchored pin extends the scroll range without separating the answer from its footer.
   This is intentional answer clearance, independent of the normal-flow composer. */
[data-hv="entry-row"][data-hv-kind="answer"] { position: relative; }
[data-hv="entry-row"][data-hv-kind="answer"]::after {
  content: "";
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  height: calc(var(--answer-tail-clearance) + var(--timeline-bottom-inset));
  pointer-events: none;
}
/* User message: **the whole bubble sits on the right** (positioning comes from `.user-msg-main`'s flex-end), but the
   text inside reads left-aligned — right alignment is right only for "the block hugs the right", and applied to
   multi-line body text it makes every line ragged. */
[data-hv="entry-row"][data-hv-kind="userMessage"] { text-align: left; }
[data-role="answer-text"] {
  padding: var(--space-2) var(--space-2-5); border-radius: 0 var(--radius-compact) var(--radius-compact) 0;
  background: var(--color-bg-secondary);
  border-left: 3px solid var(--color-primary);
  color: var(--color-text-primary);
}
[data-role="thinking-text"] {
  padding: var(--space-1-5) var(--space-2-5); border-radius: 0 var(--radius-compact) var(--radius-compact) 0; font-size: var(--font-size-sm);
  background: var(--color-bg-tertiary); border-left: 3px solid #9b7fd4;
  color: var(--color-text-secondary);
}
[data-role="tool-name"] {
        flex: none; padding: 0 var(--space-1-5); border-radius: var(--radius-xs); font-size: var(--font-size-xs);
        font-family: ui-monospace, monospace; font-weight: 600;
        background: #fdf3e0; border: 1px solid #f0dcb5; color: #8a5a00;
      }
[data-role="tool-status"] {
        flex: none; padding: 0 var(--space-1-5); border-radius: var(--radius-full); font-size: var(--font-size-caption);
        border: 1px solid #e6d5a8; background: #fdf8ec; color: #8a5a00;
      }
[data-role="tool-status"][data-status="completed"] { border-color: #3f7d54; color: #6fbf8a; }
[data-role="tool-status"][data-status="failed"], [data-role="tool-status"][data-status="denied"] { border-color: #8a4038; color: #e06c60; }
[data-role="tool-args"] {
        flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        color: #6e6860; font-family: ui-monospace, monospace; font-size: var(--font-size-xs);
      }
      [data-role="tool-result"] {
        display: none;   /* 结果放进 title，不在时间线里铺开 */
      }
[data-role="unknown"] { color: #e06c60; font-size: var(--font-size-xs); }
@media (prefers-reduced-motion: reduce) {
  [data-hv="entry-row"], [data-hv="fold"], [data-hv="run-block-head"],
  [data-hv="fold-body"], [data-hv="run-block-body"] { transition: none; }
  [data-hv-state="entering"], [data-hv-state="leaving"],
  [data-hv-state="leaving"] > * { animation: none; }
}
</style>
