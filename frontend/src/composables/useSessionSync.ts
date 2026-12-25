import { getCurrentInstance, onBeforeUnmount, ref, shallowRef } from "vue";
import {
  emptyLiveDocument,
  type AgentStatusSummary,
  type DocsEvent,
  type LiveDocument,
  type ObservationSnapshot,
  type ObservationState,
  type TimelineItem,
} from "@anywhere-x/engine-sdk/browser";

import { TIMELINE_INVALID_RESPONSE } from "../services/timeline/gateway";
import { sessionTimelineEntries, type TimelineReadOrigin } from "@anywhere-x/conversation-data";
import { startSessionObservation } from "../services/timeline/sessionObservation";
import { onUserScopeReset } from "../utils/userScope";
import { asString } from "../services/timeline/json";
import { projectSessionLive } from "@anywhere-x/conversation-data/observation";
import { projectSessionObservation } from "../services/timeline/projection";
import type {
  AgentStatusView,
  InboxView,
  PendingView,
  SubagentView,
  TimelineReadError,
} from "../services/timeline/viewTypes";
import { t } from "./useLocale";

/** Default runs per page (aligned with the engine's per-run pagination, which caps `runs` at 100; 50 rounds is enough for the first screen without slowing cold start). */
const DEFAULT_RUNS_PER_PAGE = 50;
/**
 * Newest finished runs the engine returns **in full** on the first screen (`expand_recent`): the
 * page shows them expanded right away and no per-run_id follow-up is fired for them. Older runs
 * stay collapsed (SV-02) and load their process lazily when the user expands them.
 */
const DEFAULT_EXPAND_RECENT = 3;
/** The history read provider declares its result explicitly; an identity cancellation impersonates neither failure nor an empty page. */
export type TimelinePageReadResult =
  | { status: "loaded" }
  | { status: "failed"; error: TimelineReadError }
  | { status: "cancelled" };

export interface UseSessionSyncOptions {
  onSessionState?: (
    entries: TimelineItem[], live: LiveDocument, inbox: NonNullable<InboxView>["items"],
    completeRunIds: ReadonlySet<string>, origin: TimelineReadOrigin,
  ) => void;
  runsPerPage?: number;
  /** Newest finished runs returned in full by the engine on the first screen (`expand_recent`). */
  expandRecent?: number;
  /** Read-path error exit (triggered on a permanent error / budget overrun stopping the connection; the text is for display only). */
  onReadError?: (error: TimelineReadError) => void;
  onStatus?: (sessionId: string, agentId: string, docs: Pick<DocsEvent, "waits" | "subagents"> & {
    agent?: Omit<AgentStatusSummary, "last_completed"> & { last_completed?: AgentStatusSummary["last_completed"] };
    snapshot?: ObservationSnapshot;
  }) => void;
}

/** One observation, history cursor and run-detail reader per selected session agent. */
export function useSessionSync(options: UseSessionSyncOptions = {}) {
  const runsPerPage = options.runsPerPage ?? DEFAULT_RUNS_PER_PAGE;
  const expandRecent = options.expandRecent ?? DEFAULT_EXPAND_RECENT;

  const agent = shallowRef<AgentStatusView | null>(null);
  const subagents = shallowRef<SubagentView[]>([]);
  const subagentsAfter = ref<string | null>();
  const pending = shallowRef<PendingView[]>([]);
  const inbox = shallowRef<InboxView | null>(null);
  const visibleCompletion = shallowRef<{ sessionId: string; agentId: string; runId: string; rev: number } | null>(null);
  /** The live document (one of the only two render inputs): maintained by the SDK applier, stored whole here. */
  const live = shallowRef<LiveDocument>(emptyLiveDocument());

  const rev = ref(0);
  const loading = ref(false);
  const loaded = ref(false);
  const loadingOlder = ref(false);
  const hasMore = ref(false);
  /** Earliest timeline position covered by an opening or a history page. */
  const historyStartSeq = ref<number | null>(null);
  /** Backward paging cursor (an opaque string from the engine; null means there is nothing older). */
  const olderCursor = ref<string | null>(null);
  const connected = ref(false);
  const disconnected = ref(false);
  const readError = shallowRef<TimelineReadError | null>(null);
  /** Runs whose full-history entries have been backfilled (each run is backfilled once; SV-02's `run_id`). */
  const loadedRunIds = shallowRef<ReadonlySet<string>>(new Set());
  let observation: ReturnType<typeof startSessionObservation> | null = null;
  let observationHistoryFailure: TimelineReadError | undefined;
  let currentSessionId: string | null = null;
  let currentAgentId = "";
  /** Read-path request generation: responses from an older generation are discarded after a session switch/reopen. */
  let generation = 0;
  /** Opening or replacing history invalidates pages requested with an earlier cursor. */
  let pagingEpoch = 0;
  let pendingOlder: Promise<TimelinePageReadResult> | null = null;
  function openObservation(sessionId: string, agentId: string, token: number): Promise<TimelinePageReadResult> {
    loading.value = true;
    let epoch = -1;
    let liveRenderRevision = 0;
    let publishedSnapshotRevision: number | undefined;
    let projectedItems: ObservationState["items"] | undefined;
    let entries: TimelineItem[] = [];
    return new Promise(resolve => {
      const failStream = (failure: TimelineReadError) => {
        readError.value = failure;
        connected.value = false;
        disconnected.value = true;
        options.onReadError?.(failure);
        loading.value = false;
        resolve({ status: "failed", error: failure });
      };
      const handle = startSessionObservation(sessionId, {
        limit: runsPerPage,
        expandRecent,
        agentId,
        onHistoryReset() {
          if (token === generation) void open(sessionId, agentId);
        },
        onReady() {
          if (token !== generation) return;
          connected.value = true;
          disconnected.value = false;
          readError.value = null;
        },
        onReconnect() {
          if (token === generation) connected.value = false;
        },
        onState(state: ObservationState, completeRunIds, coveredFromSeq, origin) {
          if (token !== generation) return;
          const snapshot = state.snapshot;
          const target = snapshot?.agents.find(agent => agent.agent_id === agentId);
          const view = projectSessionObservation(state);
          if (snapshot && ((snapshot.agent_id ?? snapshot.main_agent_id) !== agentId || !target)) {
            failStream({
              code: TIMELINE_INVALID_RESPONSE, status: 200, retryable: false,
              message: t("api.requestFailed"),
            });
            handle.close();
            return;
          }
          const newEpoch = epoch !== state.epoch;
          if (newEpoch) {
            publishedSnapshotRevision = undefined;
            pagingEpoch += 1;
            pendingOlder = null;
            loadingOlder.value = false;
            observationHistoryFailure = undefined;
          }
          if (state.reset) connected.value = false;
          epoch = state.epoch;
          if (state.items !== projectedItems) {
            projectedItems = state.items;
            entries = sessionTimelineEntries(state.items.values());
          }
          agent.value = view.agent;
          subagents.value = view.subagents;
          subagentsAfter.value = state.subagentsAfter;
          pending.value = view.pending;
          inbox.value = state.snapshot ? { rev: null, items: view.queuedInputs } : null;
          rev.value = view.agent?.rev ?? 0;
          const completedRun = view.lastCompleted && state.items.get(view.lastCompleted.run_id);
          visibleCompletion.value = view.lastCompleted && view.agent
            && completedRun?.kind === "run" && completedRun.run_id === view.lastCompleted.run_id
            && typeof completedRun.seq === "number" && typeof completedRun.idx === "number" && asString(completedRun.outcome) !== null
            ? { sessionId, agentId, runId: view.lastCompleted.run_id, rev: view.agent.rev } : null;
          loadedRunIds.value = completeRunIds;
          historyStartSeq.value = coveredFromSeq;
          olderCursor.value = state.before ?? null;
          hasMore.value = olderCursor.value !== null;
          loading.value = state.reset !== undefined;
          loaded.value = state.snapshot !== undefined;
          live.value = projectSessionLive(state, agentId, ++liveRenderRevision);
          // Child and pending documents can change without advancing the selected agent's own revision.
          if (snapshot && target && snapshot.rev > (publishedSnapshotRevision ?? -1)) {
            publishedSnapshotRevision = snapshot.rev;
            options.onStatus?.(sessionId, agentId, {
              snapshot,
              agent: {
                rev: target.rev,
                status: target.status,
                run_id: target.status === "running" ? target.run_id : null,
                suspended: target.suspended,
                metadata: snapshot.metadata ?? null,
                last_outcome: target.last_outcome ?? null,
                last_completed: target.last_completed ?? null,
              },
            });
          }
          options.onSessionState?.(entries, live.value, view.queuedInputs, completeRunIds, origin);
          if (state.snapshot) resolve({ status: "loaded" });
        },
        onFailure(failure, source) {
          if (token !== generation) return;
          if (source === "stream") {
            failStream(failure);
            return;
          }
          if (source === "history") observationHistoryFailure = failure;
          options.onReadError?.(failure);
        },
      });
      observation = handle;
      void handle.done.then(() => {
        if (observation === handle) observation = null;
        resolve({ status: "cancelled" });
      });
    });
  }

  async function open(sessionId: string, agentId: string): Promise<TimelinePageReadResult> {
    close();
    if (!sessionId || !agentId) return { status: "cancelled" };
    currentSessionId = sessionId;
    currentAgentId = agentId;
    return openObservation(sessionId, agentId, generation);
  }

  /** Close all reads for this identity and clear the published view. */
  function close(): void {
    generation += 1;
    pagingEpoch += 1;
    observation?.close();
    observation = null;
    observationHistoryFailure = undefined;
    currentSessionId = null;
    currentAgentId = "";
    agent.value = null;
    visibleCompletion.value = null;
    subagents.value = [];
    subagentsAfter.value = undefined;
    pending.value = [];
    inbox.value = null;
    live.value = emptyLiveDocument();
    loadedRunIds.value = new Set();
    options.onSessionState?.([], live.value, [], loadedRunIds.value, { kind: "summary" });
    rev.value = 0;
    loading.value = false;
    loaded.value = false;
    loadingOlder.value = false;
    pendingOlder = null;
    hasMore.value = false;
    historyStartSeq.value = null;
    olderCursor.value = null;
    readError.value = null;
    connected.value = false;
    disconnected.value = false;
  }

  function reconnect(): void {
    if (currentSessionId) void open(currentSessionId, currentAgentId);
  }

  function loadOlder(): Promise<TimelinePageReadResult> {
    if (pendingOlder) return pendingOlder;
    const handle = observation;
    if (!handle || loading.value || !hasMore.value) return Promise.resolve({ status: "cancelled" });
    const token = generation;
    const pageToken = pagingEpoch;
    loadingOlder.value = true;
    observationHistoryFailure = undefined;
    const pending = handle.loadOlder().then((status): TimelinePageReadResult => {
      if (token !== generation || pageToken !== pagingEpoch) return { status: "cancelled" };
      if (status === "failed" && observationHistoryFailure) return { status, error: observationHistoryFailure };
      return { status: status === "loaded" ? status : "cancelled" };
    }).finally(() => {
      if (pendingOlder === pending) {
        pendingOlder = null;
        loadingOlder.value = false;
      }
    });
    pendingOlder = pending;
    return pending;
  }

  async function expandRun(runId: string): Promise<void> {
    if (runId) await observation?.loadRun(runId);
  }

  const stopScopeReset = onUserScopeReset(close);
  if (getCurrentInstance()) onBeforeUnmount(() => { stopScopeReset(); close(); });

  return {
    visibleCompletion,
    agent,
    subagents,
    subagentsAfter,
    pending,
    inbox,
    live,
    rev,
    loading,
    loaded,
    loadingOlder,
    hasMore,
    historyStartSeq,
    olderCursor,
    connected,
    disconnected,
    readError,
    loadedRunIds,
    open,
    close,
    loadOlder,
    reconnect,
    expandRun,
  };
}
