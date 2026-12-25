/**
 * Wire a real session into the skeleton (plan_04): this only fetches and assembles — the history
 * page, expanding one run and the single event stream all come from `useSessionSync`, and this layer
 * builds no connection of its own.
 *
 * The data package projects the SDK snapshot. The product selects the style and provides the card renderers.
 */

import { onBeforeUnmount, ref, toValue, watch, type MaybeRef, type Ref } from "vue";

import { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { chatViewPolicy } from "../view/timelinePolicy";
import { isCompactionOnlyRun } from "../view/panelViews";
import type { RunItem } from "../view/items";
import { TimelineSync } from "./timelineSync";
import { useSessionSync, type UseSessionSyncOptions } from "./useSessionSync";
import { locale, t } from "./useLocale";
import type { AgentStatusView, InboxView } from "../services/timeline/viewTypes";

export interface TimelineSource {
  store: ConversationStore;
  /** Page-level state: loading / failure reason (engine errors pass through as-is, no invented copy). */
  loading: Ref<boolean>;
  error: Ref<string | null>;
  /** This identity's ((session, agent)) own engine snapshot: run state / model / permission / usage / todo.
   * The subagent detail reads it to render the status bar — the parent session's config must not
   * impersonate a subagent's. */
  agent: Ref<AgentStatusView | null>;
  inbox: Ref<InboxView | null>;
  /**
   * The underlying session sync (the page's single engine read source for this identity). The
   * timeline component is its **only owner**; the page chrome reads the projected refs through the
   * component's `defineExpose` instead of building a second `useSessionSync` (a second instance
   * would re-send the first-screen `runs` page and hold a parallel SSE stream).
   */
  session: ReturnType<typeof useSessionSync>;
  /** Refetch once (paging/retry); force invalidates reads started before a history rewrite. */
  refresh: (options?: { force?: boolean }) => Promise<void>;
  /** Page upwards: use the earliest run of the current page as the cursor. */
  loadOlder: () => Promise<void>;
  hasMore: Ref<boolean>;
  /** Expand all entries of one round (lazy loading). */
  expandRun: (runId: string) => Promise<void>;
}

/** The UI owns the expanded state; when not supplied only the most recent runs are prefetched and the rest stay on demand. */
export interface SkeletonTimelineOptions {
  expandedRunIds?: () => readonly string[];
  /** Forwards to the sync's `onStatus` (the host may mirror engine docs into its own caches). */
  onStatus?: UseSessionSyncOptions["onStatus"];
}

/**
 * Wire **one (session, agent)** into the skeleton.
 *
 * The identity is the pair `session_id + agent_id`: the engine locates the view by it, and the main
 * agent and a subagent are two different views of the same session, each with its own event stream
 * and store. So this function **never guesses the agent id** — guessing yields
 * `AGENT_NOT_FOUND: <sid>/m`, and also degrades "main/subagent on one screen" into overwriting each
 * other.
 *
 * One call = one fully independent instance (store / connection / paging state / expanded state),
 * with nothing shared between instances; mounting the same (sid, aid) pair twice gives two streams
 * and two copies of data.
 *
 * @param sessionId session id
 * @param agentId   agent id (the `agent_id` on the session row, supplied by the server; for a
 *                  subagent, `subagents[].agent_id` from the main agent's snapshot)
 */
export function useSkeletonTimeline(sessionId: Ref<string>, agentId: MaybeRef<string>, options: SkeletonTimelineOptions = {}): TimelineSource {
  // The key is only a debug marker (`data-hv-key`): the pair makes multiple instances distinguishable in the DOM
  const store = new ConversationStore(`${sessionId.value}:${toValue(agentId)}`);
  const loading = ref(false);
  const error = ref<string | null>(null);
  let sync = new TimelineSync(store, chatViewPolicy);
  // Locale switch: node copy (tool titles, stop reasons) is finalized at projection time, so the
  // whole projection re-runs once with the new locale and the store is replaced wholesale.
  watch(locale, () => sync.reproject());

  /** The single session sync source (plan_04): one SDK connection, entries plus the live document. */
  const session = useSessionSync({
    ...(options.onStatus ? { onStatus: options.onStatus } : {}),
    onReadError: (failure) => {
      error.value = failure.message;
    },
    onSessionState: (entries, live, inbox, completeRunIds, origin) => {
      sync.setSessionState(entries, live, inbox, completeRunIds, origin);
      if (origin.kind === "summary") {
        const token = refreshToken;
        queueMicrotask(() => {
          if (token === refreshToken) void backfillCompactionCards();
        });
      }
    },
  });

  /** An in-progress refresh (reused when triggered concurrently, so the first screen does not fire several identical requests). */
  let refreshing: Promise<void> | null = null;
  /** Refresh generation: when the identity changes the in-flight one is voided (no state written, no lock cleared). */
  let refreshToken = 0;

  function refresh(options: { force?: boolean } = {}): Promise<void> {
    // A completed rewind invalidates even an in-flight first screen from before the write.
    // reopen() resets the old read generation synchronously before starting the replacement.
    if (options.force) return reopen();
    if (refreshing) return refreshing;
    const token = refreshToken;
    refreshing = refreshOnce(token).finally(() => {
      if (token === refreshToken) refreshing = null;
    });
    return refreshing;
  }

  /**
   * The identity (session or agent) changed: **the stream must be reopened**, it may not be swallowed
   * by "a refresh is in progress".
   *
   * On cold start `agentId` is often a placeholder first (the session row has not arrived) and
   * becomes the real value later; going straight through refresh()'s concurrency dedupe at that point
   * would hand back the previous promise and leave the page permanently on the wrong agent. So the
   * old generation is voided first and a new one started here.
   */
  async function reopen(): Promise<void> {
    refreshToken += 1;
    refreshing = null;
    session.close();
    loading.value = false;
    error.value = null;
    await refresh();
  }

  async function refreshOnce(token: number): Promise<void> {
    if (!sessionId.value) return;
    const aid = toValue(agentId);
    // The agent id is half of the identity: when missing it is never guessed (guessing "m" yields AGENT_NOT_FOUND or someone else's view)
    if (!aid) {
      error.value = t("composables.skeletonTimeline.missingAgentId");
      return;
    }
    loading.value = true;
    try {
      // The engine may have rewritten history (the view is recomputed after a rollback/fork, so
      // discarded entries vanish from every docs frame — deletion is implicit): clear the entry table
      // before refetching, letting the new projection reconcile against the old store to produce
      // removed, so the skeleton drops rows by node key. Without clearing, a merge table that only
      // ever grows would keep dead entries in the projection forever.
      sync.reset();
      const result = await session.open(sessionId.value, aid);
      if (token !== refreshToken || result.status === "cancelled") return;
      if (result.status === "failed") { error.value = result.error.message; return; }
      error.value = null;
      await autoExpandLatest(token);
    } catch (err) {
      if (token !== refreshToken) return;
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (token === refreshToken) loading.value = false;
    }
  }

  /** Compact-only history summaries can omit the very result the product displays inline. */
  async function backfillCompactionCards(): Promise<void> {
    const token = refreshToken;
    const nodes = store.state.nodes;
    const compactionResults = new Set(nodes
      .filter((node) => node.kind === "notice" && node.noticeKind === "compaction" && !node.transient)
      .map((node) => node.runKey));
    const pending = nodes.filter((node): node is RunItem => node.kind === "run" && node.loadState === "summary")
      .filter((run) => isCompactionOnlyRun(run) && !compactionResults.has(run.runId));
    for (const run of pending) {
      if (token !== refreshToken) return;
      // Success for one result must not clear a read error from another result in this page.
      await session.expandRun(run.runId);
    }
  }

  /** Restore details for ordinary runs the user expanded on a previous visit. */
  async function autoExpandLatest(token: number): Promise<void> {
    const wanted = new Set(options.expandedRunIds?.() ?? []);
    const pending = store.state.nodes
      .filter((node): node is RunItem => node.kind === "run" && node.loadState === "summary")
      .filter((run) => !isCompactionOnlyRun(run) && wanted.has(run.runId));
    for (const run of pending) {
      if (token !== refreshToken) return;
      try {
        await expandRun(run.runId);
      } catch (err) {
        // A failed round must not affect the first screen: keep the input + answer card, the user can retry on expand
        console.warn(`[timeline] 展开 ${run.runId} 失败:`, err);
      }
    }
  }

  async function loadOlder(): Promise<void> {
    if (!session.hasMore.value) return;
    const token = refreshToken;
    const result = await session.loadOlder();
    if (token !== refreshToken || result.status === "cancelled") return;
    if (result.status === "failed") { error.value = result.error.message; return; }
    error.value = null;
    await backfillCompactionCards();
    if (token === refreshToken) await autoExpandLatest(token);
  }

  async function expandRun(runId: string): Promise<void> {
    if (!sessionId.value) return;
    const token = refreshToken;
    // The inner sync source holds in-flight dedupe and successful-backfill cache per current identity; failures are not cached.
    await session.expandRun(runId);
    if (token === refreshToken && session.loadedRunIds.value.has(runId)) error.value = null;
  }

  /**
   * Reopen whenever either part of `(sessionId, agentId)` changes: the pair is the identity, and
   * neither part alone is enough.
   *
   * Switching session and "same session, different agent view" travel the same path with identical
   * behavior — clear the nodes and refetch the first screen.
   */
  watch(
    [sessionId, () => toValue(agentId)],
    ([nextSid, nextAid], prev) => {
      // The first immediate invocation has no prev (undefined) and cannot be destructured
      const [prevSid, prevAid] = prev ?? [];
      if (nextSid === prevSid && nextAid === prevAid) return;
      sync = new TimelineSync(store, chatViewPolicy);
      store.reconcile([]);
      void reopen();
    },
    { immediate: true },
  );

  onBeforeUnmount(() => { session.close(); });

  return {
    store,
    loading,
    error,
    agent: session.agent,
    inbox: session.inbox,
    session,
    refresh,
    loadOlder,
    hasMore: session.hasMore,
    expandRun,
  };
}
