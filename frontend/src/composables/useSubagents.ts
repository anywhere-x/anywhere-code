/**
 * Session-level state for the subagent observability surface: active list, terminal list, dispatch
 * fact table, panel focus and the stop action.
 *
 * Ownership: the subagent part of ChatView (inventory injection, panel interaction); extracted from
 * the view component to keep its size down — the view only lays out and wires clicks in here.
 *
 * Two injection keys: the active list (run-time identity resolution) and the dispatch fact table
 * (dispatch card status decisions).
 *
 * Observation supplies live rows. The directory page supplies additional rows on demand.
 */

import { computed, onScopeDispose, provide, ref, watch, type Ref } from "vue";
import type { ActiveSubagentItem } from "../api";
import { sessions as sessionApi } from "../api";
import type { SubagentView } from "../services/timeline/viewTypes";
import { projectSubagentRows } from "../services/timeline/projection";
import {
  ACTIVE_SUBAGENTS_KEY,
  projectActiveSubagents,
  projectFinishedFromSnapshot,
} from "../components/chat/activeSubagentProjection";
import {
  SUBAGENT_FACTS_KEY,
  dispatchFocusIdentity,
  indexDispatchFacts,
} from "../components/chat/dispatchCardView";
import type {
  FinishedSubagentItem,
  SubagentFocusRequest,
} from "../components/chat/subagentView";
import type { SubagentDispatchView } from "../components/chat/toolCallView";
import { t } from "./useLocale";

export interface UseSubagentsOptions {
  /**Current session id; the stop action uses it to build the route. */
  currentSessionId: () => string | null;
  /**The current session's engine subagent snapshot (single data source; the host passes `useSessionSync().subagents` directly). */
  snapshot: Ref<SubagentView[]>;
  openingAfter?: Ref<string | null | undefined>;
  loaded: Ref<boolean>;
  /**Switch the right panel to the subagent tab (layout belongs to the host: the first click in the collapsed state only expands). */
  revealPanel: () => void;
  /**Scenarios that need a hint, such as a failed stop (presentation belongs to the host). */
  notifyError: (message: string) => void;
}

export interface UseSubagentsApi {
  activeSubagents: Ref<ActiveSubagentItem[]>;
  finishedSubagents: Ref<FinishedSubagentItem[]>;
  hasMoreSubagents: Ref<boolean>;
  loadingSubagents: Ref<boolean>;
  loadSubagentPage: () => Promise<void>;
  stoppingSubagentIds: Ref<string[]>;
  subagentFocus: Ref<SubagentFocusRequest | null>;
  focusSubagentPanel: (request?: Omit<SubagentFocusRequest, "seq">) => void;
  openSubagentFromCard: (view: SubagentDispatchView) => void;
  stopSubagent: (childAgentId: string) => Promise<void>;
  resetSubagentState: () => void;
}

export function useSubagents(options: UseSubagentsOptions): UseSubagentsApi {
  const pageRows = ref<SubagentView[]>([]);
  const after = ref(options.openingAfter?.value);
  const loadingSubagents = ref(false);
  const hasMoreSubagents = computed(() => options.loaded.value && after.value !== null);
  let pageRequest: AbortController | undefined;

  function clearPages(): void {
    pageRequest?.abort();
    pageRequest = undefined;
    pageRows.value = [];
    after.value = options.openingAfter?.value;
    loadingSubagents.value = false;
  }

  watch([options.currentSessionId, options.loaded, () => options.openingAfter?.value], clearPages, { flush: "sync" });
  onScopeDispose(clearPages);

  async function loadSubagentPage(): Promise<void> {
    const sessionId = options.currentSessionId();
    if (!sessionId || !hasMoreSubagents.value || pageRequest) return;
    const request = new AbortController();
    pageRequest = request;
    loadingSubagents.value = true;
    try {
      let page = await sessionApi.readSubagentPage(sessionId, after.value ?? undefined, request.signal);
      if (pageRequest !== request) return;
      if ("reset" in page) {
        pageRows.value = [];
        after.value = undefined;
        page = await sessionApi.readSubagentPage(sessionId, undefined, request.signal);
        if (pageRequest !== request) return;
      }
      if ("reset" in page) throw new Error(t("chat.timeline.retryLoad"));
      const byId = new Map(pageRows.value.map(row => [row.agentId, row]));
      for (const row of projectSubagentRows(page.items)) byId.set(row.agentId, row);
      pageRows.value = [...byId.values()];
      after.value = page.after;
    } catch (error) {
      if (pageRequest === request) options.notifyError(error instanceof Error ? error.message : String(error));
    } finally {
      if (pageRequest === request) {
        pageRequest = undefined;
        loadingSubagents.value = false;
      }
    }
  }

  /** Active list: holds only "live" dispatches (terminal rows go to the terminal list, see the criterion at the top of the projection file). */
  const activeSubagents = computed<ActiveSubagentItem[]>(() =>
    projectActiveSubagents(options.snapshot.value),
  );
  // Active subagent list injection: deep child components of the tool card (run-time identity
  // resolution for the send card) read it by child_agent_id through inject — this host remains the only
  // owner of the list.
  provide(ACTIVE_SUBAGENTS_KEY, activeSubagents);

  /**Terminal subagent list: the fact source the chat area's dispatch card uses to decide "has this dispatch ended".
   * Derived from the same snapshot as the active list (there is no terminal endpoint anymore), so the two
   * sides always agree. */
  const finishedSubagents = computed<FinishedSubagentItem[]>(() => {
    const byId = new Map(pageRows.value.map(row => [row.agentId, row]));
    for (const row of options.snapshot.value) byId.set(row.agentId, row);
    return projectFinishedFromSnapshot([...byId.values()]);
  });
  /**Dispatch fact table (active + terminal normalized by parent tool-call id): a dispatch card picks its
   * own row by toolCallId after inject, rather than guessing from task text/mode (concurrency or
   * re-dispatching under the same name would guess wrong). */
  const subagentFacts = computed(() =>
    indexDispatchFacts(activeSubagents.value, finishedSubagents.value),
  );
  provide(SUBAGENT_FACTS_KEY, subagentFacts);

  const stoppingSubagentIds = ref<string[]>([]);
  /**Detail focus request for the right-hand "subagents" panel (the panel owns open/close and resolution; the host only sends the request). */
  const subagentFocus = ref<SubagentFocusRequest | null>(null);
  let subagentFocusSeq = 0;

  /**Observability entry click → expand the right panel and switch to the subagent tab; no request = land on
   * the list (clear the focus, do not reuse the previously opened detail). */
  function focusSubagentPanel(request?: Omit<SubagentFocusRequest, "seq">): void {
    if (request) {
      subagentFocusSeq += 1;
      subagentFocus.value = { ...request, seq: subagentFocusSeq };
    } else {
      subagentFocus.value = null;
    }
    options.revealPanel();
  }

  /**Dispatch tool card / send card click → open the subagent detail in the right panel (without expanding
   * the dispatch info).
   * The identity (name + family) is first completed from the dispatch facts: the request may only carry
   * the raw name from args, and opening directly would show an untranslated catalog name in the header
   * and color it by the wrong family. */
  function openSubagentFromCard(view: SubagentDispatchView): void {
    const identity = dispatchFocusIdentity(view, subagentFacts.value);
    focusSubagentPanel({
      childAgentId: view.childAgentId || "",
      toolCallId: view.toolCallId || "",
      task: view.task,
      mode: view.mode,
      agentLabel: identity.agentLabel,
      agentName: identity.agentName,
      ownName: identity.ownName,
      agentKind: identity.agentKind,
      status: view.status,
      result: view.output,
      sendOrigin: view.sendOrigin === true,
    });
  }

  async function stopSubagent(childAgentId: string): Promise<void> {
    const sessionId = options.currentSessionId();
    if (!sessionId || stoppingSubagentIds.value.includes(childAgentId)) return;
    stoppingSubagentIds.value = [...stoppingSubagentIds.value, childAgentId];
    try {
      await sessionApi.stopSubagent(sessionId, childAgentId);
    } catch (error) {
      options.notifyError(error instanceof Error ? error.message : t("composables.subagents.stopFailed"));
      // No local "re-hydration" after a failure: the new engine's inventory is already derived from the
      // same snapshot, so if the engine did not accept it nothing changed — state follows the snapshot,
      // never a local guess.
    } finally {
      stoppingSubagentIds.value = stoppingSubagentIds.value.filter(
        (id) => id !== childAgentId,
      );
    }
  }

  /**Session switch: clear local interaction state (focus and the in-flight stop flag).
   * The two lists are derived values computed from the snapshot and are recomputed automatically with
   * the new session's snapshot, so they are not cleared here — clearing them would fight the data
   * source for the same state. */
  function resetSubagentState(): void {
    clearPages();
    subagentFocus.value = null;
    stoppingSubagentIds.value = [];
  }

  return {
    activeSubagents,
    finishedSubagents,
    hasMoreSubagents,
    loadingSubagents,
    loadSubagentPage,
    stoppingSubagentIds,
    subagentFocus,
    focusSubagentPanel,
    openSubagentFromCard,
    stopSubagent,
    resetSubagentState,
  };
}
