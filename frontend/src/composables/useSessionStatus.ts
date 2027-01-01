/** Engine summaries drive both the sidebar poll and current-session SSE. */
import { sideChatTabs, updateSideStatus } from "./sideChatTabs";
import { watch, effectScope } from "vue";
import type { UseSessionSyncOptions } from "./useSessionSync";
import { sessionsCache, sessionStatusCache } from "../caches/resources";
import { sessions, type SessionStatusItem } from "../api";
import { notifySessionDone, notifySessionPaused, desktopNotifyEnabled } from "./desktopNotify";
import { onUserScopeReset, userScopeVersion, assertUserScope, userScopeKnown, userScopeOwner } from "../utils/userScope";

const TIMER_KEY = "__anywhereSessionStatusTimer";
export { mergeSessionStatuses, sessionDotState } from "../utils/sessionStatus";
export type { SessionStatusNotification, SessionStatusMergeResult, SessionDotState } from "../utils/sessionStatus";
import { mergeSessionStatuses } from "../utils/sessionStatus";

const newSessionsAwaitingCompletion = new Set<string>();

function applyStatuses(statuses: SessionStatusItem[]): void {
  for (const item of statuses) {
    const tab = sideChatTabs.get(item.id);
    if (tab) updateSideStatus(item.id, item.result === "ok" ? item.main_agent_id : tab.agentId,
      item.result === "ok" ? item.summary : undefined);
  }
  const result = mergeSessionStatuses(sessionsCache.items.value, statuses, { newSessionIds: newSessionsAwaitingCompletion });
  if (result.changed) sessionsCache.patch(() => result.items);
  for (const item of result.items) if (item.engine_status?.summary?.last_completed) newSessionsAwaitingCompletion.delete(item.id);
  markObservedCompletion();
  for (const event of result.notifications) {
    if (event.kind === "done") notifySessionDone(event.id, event.title, event.identity, event.outcome);
    else notifySessionPaused(event.id, event.paused_reason, event.title, event.identity);
  }
}

/** Sending is an interaction; only a fresh engine read may establish execution state. */
export function refreshSessionStatus(sessionId?: string, newSession = false): void {
  if (sessionId && newSession) newSessionsAwaitingCompletion.add(sessionId);
  void pollSessionStatus();
}

export const syncSessionStatusDocs: NonNullable<UseSessionSyncOptions["onStatus"]> = (sessionId, agentId, docs) => {
  const session = sessionsCache.items.value.find(item => item.id === sessionId);
  const snapshot = docs.snapshot;
  if (sideChatTabs.get(sessionId)?.agentId === agentId && snapshot?.main_agent_id === agentId && snapshot.status_summary) {
    observedDuringPoll?.add(sessionId);
    updateSideStatus(sessionId, agentId, snapshot.status_summary);
  }
  if (!session || session.archived || session.binding_state !== "bound" || session.agent_id !== agentId
    || snapshot?.main_agent_id !== agentId || !snapshot.status_summary) return;
  const summary = snapshot.status_summary;
  if (summary.rev < (session.engine_status?.summary?.rev ?? 0)) return;
  observedDuringPoll?.add(sessionId);
  const seconds = summary.last_activity_at;
  const activityDate = typeof seconds === "number" && seconds > 0 ? new Date(seconds * 1000) : undefined;
  const activityAt = activityDate && Number.isFinite(activityDate.getTime()) ? activityDate.toISOString() : undefined;
  applyStatuses([{ id: sessionId, session_id: sessionId, main_agent_id: agentId, result: "ok",
    lifecycle: "active", activity: snapshot.activity, pending_block_count: snapshot.pending_blocks.length, summary,
    updated_at: activityAt }]);
};

let polling: Promise<void> | null = null;
let observedDuringPoll: Set<string> | undefined;
let activeSession: () => string | null | undefined = () => null;
const marking = new Set<string>();
let viewedCompletion: { sessionId: string; agentId: string; runId: string; rev: number } | null = null;
export function setViewedCompletion(value: typeof viewedCompletion): void {
  viewedCompletion = value;
  markObservedCompletion();
}

function markObservedCompletion(): void {
  if (typeof document === "undefined" || document.visibilityState !== "visible"
    || (typeof document.hasFocus === "function" && !document.hasFocus())) return;
  const session = sessionsCache.items.value.find(item => item.id === activeSession());
  const completion = viewedCompletion;
  if (!session || !completion || completion.sessionId !== session.id || completion.agentId !== session.agent_id
    || session.last_read_completed_run_id === completion.runId) return;
  const key = JSON.stringify([session.id, session.agent_id, completion.runId, completion.rev]);
  if (marking.has(key)) return;
  marking.add(key);
  const version = userScopeVersion();
  void Promise.resolve().then(() => {
    assertUserScope(version);
    if (viewedCompletion !== completion || activeSession() !== session.id) return;
    return sessions.markRead(session.id, completion.runId, completion.rev);
  }).then(cursor => {
    if (!cursor || version !== userScopeVersion()) return;
    sessionsCache.patch(items => items.map(item => item.id === session.id && item.agent_id === session.agent_id
      && cursor.last_read_completed_rev >= (item.last_read_completed_rev ?? 0)
      ? { ...item, ...cursor, unread: item.engine_status?.summary?.last_completed?.run_id === cursor.last_read_completed_run_id ? 0 : item.unread }
      : item));
  }).catch(() => { /* A subsequent poll or focus event retries the observed identity. */ })
    .finally(() => { if (version === userScopeVersion()) marking.delete(key); });
}

async function pollSessionStatus(): Promise<void> {
  if (!userScopeKnown() || userScopeOwner() === null) return;
  if (polling) return polling;
  const version = userScopeVersion();
  const current = () => version === userScopeVersion();
  const requested = sessionsCache.items.value.filter(item => item.binding_state === "bound" && !item.archived)
    .map(item => item.id);
  requested.push(...sideChatTabs.keys());
  const observed = new Set<string>();
  observedDuringPoll = observed;
  const task: Promise<void> = (async () => {
    try {
      if (!current()) return;
      const statuses = await sessionStatusCache.get(true);
      if (current()) applyStatuses(statuses.filter(item => item.result === "ok" || !observed.has(item.id)));
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (current()) applyStatuses(requested.filter(id => !observed.has(id))
        .map(id => ({ id, session_id: id, result: "unavailable" })));
    }
  })().finally(() => {
    if (polling === task) {
      polling = null;
      observedDuringPoll = undefined;
    }
  });
  polling = task;
  return task;
}

function shouldPoll(): boolean {
  return document.visibilityState === "visible"
    || (typeof window.anywhereDesktop?.notify === "function" && desktopNotifyEnabled());
}

/** Visible windows check the catalog revision alongside the status poll.
 * The loader checks an O(1) owner revision and only transfers pages after a catalog change.
 */
function refreshSessionCatalog(): void {
  if (!userScopeKnown() || userScopeOwner() === null) return;
  void sessionsCache.get(true).catch(() => { /* Retain the snapshot; the next catalog tick retries. */ });
}

let started = false;
onUserScopeReset(() => { polling = null; observedDuringPoll = undefined; marking.clear(); viewedCompletion = null; newSessionsAwaitingCompletion.clear(); });
export function useSessionStatus(getActiveSessionId: () => string | null | undefined): void {
  activeSession = getActiveSessionId;
  if (started) return;
  started = true;
  effectScope(false).run(() => {
    watch(() => sessionsCache.items.value.map(item => item.id).join("\u0000"), () => { void pollSessionStatus(); });
    watch(() => {
      const session = sessionsCache.items.value.find(item => item.id === activeSession());
      return [session?.id, session?.unread, session?.engine_status?.summary?.agent_rev];
    }, markObservedCompletion, { immediate: true });
    const timers = window as unknown as Record<string, number | undefined>;
    if (timers[TIMER_KEY] != null) return;
    timers[TIMER_KEY] = window.setInterval(() => {
      if (shouldPoll()) void pollSessionStatus();
      if (document.visibilityState === "visible") refreshSessionCatalog();
    }, 5000);
    document.addEventListener("visibilitychange", () => { if (shouldPoll()) void pollSessionStatus(); if (document.visibilityState === "visible") refreshSessionCatalog(); });
    window.addEventListener("focus", () => { markObservedCompletion(); void pollSessionStatus(); refreshSessionCatalog(); });
    if (shouldPoll()) void pollSessionStatus();
  });
}
