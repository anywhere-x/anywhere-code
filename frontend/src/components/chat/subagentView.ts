/**
 * Subagent view model: normalizes the two display lists (the "alive" and "settled" halves of the engine's
 * `docs.subagents` snapshot, see `activeSubagentProjection.ts`) and the dispatch tool-card snapshots into the
 * single shape the detail view needs, and provides the pure resolution of "which subagent to open".
 *
 * Ownership: presentation-layer facts shared by the details panel (the "subagents" tab on the right) and the
 * observation entries; it holds no reactive state and is all pure functions/types, so it is easy to unit test.
 */

import type { ActiveSubagentItem, SubagentTodoItem } from "../../api";
import type { AgentStatusView, PendingView } from "../../services/timeline/viewTypes";
import { pendingNeedsUser } from "../../services/timeline/projection";
import { t } from "../../composables/useLocale";
import { findActiveDispatchChild } from "./toolCallView";

/**The fact set the detail view needs (active list / dispatch card / final list normalized into one). */
export interface SubagentInfo {
  id: string;
  task: string;
  mode: "sync" | "async";
  agentKind?: "custom" | "template" | "fork" | "builtin";
  agentLabel?: string;
  /** Original definition identity used by the avatar catalogue; display labels may be renamed. */
  agentName?: string;
  /** The subagent's own name as dispatched (engine BL-30), shown verbatim. The instance, not the definition. */
  ownName?: string | null;
  result: string;
  status: "unknown" | "preparing" | "running" | "paused" | "done" | "failed" | "stopped";
  /**Subagent identity (addressing the detail timeline); a synthesized view during an in-flight dispatch may omit it. */
  childAgentId?: string;
  /**Start instant (carried by both the active and the final list; omitted by a synthesized view when the
   * dispatch failed before it started). **Currently unread**: elapsed/relative-time readouts come from the list
   * row's own time fields, and the detail header shows none. */
  startedAt?: string | null;
  /**Final completion instant (carried by the final list only). **Currently unread** (same as above). */
  finishedAt?: string | null;
  /**An unanswered question or human approval owned by this subagent. */
  awaitsProduct?: boolean;
}

/**Final-list row (an "idle with an outcome" row in the engine's `docs.subagents` snapshot, see
 * `projectFinishedFromSnapshot`). */
export interface FinishedSubagentItem {
  dispatchId: string;
  childAgentId: string;
  toolCallId: string;
  task: string;
  mode: "sync" | "async";
  state: "completed" | "failed" | "cancelled";
  /**Final state of the first round (first-round perspective): `state` is the most recent round, so the two differ for a re-dispatched dispatch. */
  firstRoundState: "completed" | "failed" | "cancelled" | null;
  firstRoundKnown?: boolean;
  dispatchRunId?: string | null;
  agentKind: "custom" | "template" | "fork" | "builtin";
  agentLabel: string;
  agentName?: string;
  /** The subagent's own name as dispatched (engine BL-30); null when the engine sent none. */
  ownName?: string | null;
  /** Time fields: the engine's `docs.subagents` snapshot gives the start/end of the **most recent execution**
   * (`started_at` / `finished_at`, with the second basis already converted to a millisecond ISO at the projection
   * site); `created_at` is not sent by the engine -> null. A consumer that finds them empty skips the
   * elapsed/relative-time column and never fills in local time — a readout that starts counting mid-session is
   * worse than none. */
  createdAt: string | null;
  /**Start/end on the most recent round basis (the list shows "the most recent run"). */
  startedAt: string | null;
  finishedAt: string | null;
  /**Start/end on the first-round basis: the engine only sends "the most recent execution" and has no first-round
   * basis -> null. The dispatch card (`dispatchCardView`) then shows no duration instead of passing a recent round
   * off as the first. */
  firstRoundStartedAt: string | null;
  firstRoundFinishedAt: string | null;
  /**Outcome reason written by `run.ended` (may be an empty string) — the failure row's secondary copy reads it. */
  /** Summary of the text handed back last time (truncated by the engine, SV-10). Completed rows show it on their secondary line. */
  resultPreview: string;
  lastReason: string;
}

/**Time anchor at the row end of the list: active rows read the start instant, final rows the completion instant.
 * Any of the three may be missing (not sent by the engine / a synthesized view after an early dispatch failure) — then
 * an empty string is returned and the caller skips the relative-time copy instead of borrowing some other session
 * time. */
export function finishedItemTime(item: FinishedSubagentItem): string {
  return item.finishedAt || item.startedAt || item.createdAt || "";
}

/**
 * One-line preview of a result/failure note: strips common Markdown markers and collapses it into one line.
 *
 * A list row cannot render markup, and markers (`##`/`**`/backticks) only become noise here — so this **strips**
 * rather than renders: paired emphasis and inline code keep their content, headings and quotes lose their prefix
 * markers, and newlines collapse to spaces. Underscores are preserved (`snake_case` is an identifier, not emphasis)
 * and no semantics are guessed.
 */
export function previewLine(raw: string): string {
  let text = String(raw || "");
  if (!text) return "";
  text = text.replace(/[\r\n\t]+/g, " ");
  // Heading/quote/list prefix markers (at line start or after a space).
  text = text.replace(/(^|\s)#{1,6}\s+/g, "$1");
  text = text.replace(/(^|\s)>\s+/g, "$1");
  // Paired emphasis and inline code: keep the content, drop the markers.
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/\*([^*\s][^*]*)\*/g, "$1");
  text = text.replace(/`([^`]+)`/g, "$1");
  // Broken markers (crossing a truncation boundary): degrade to plain text.
  text = text.replace(/\*\*|`/g, "");
  return text.replace(/\s+/g, " ").trim();
}

/**Activity copy of an in-progress row (bottom of the list row): picks "what is being done right now" from the
 * todos.
 *
 * Selection order: the current in-progress item -> the last completed item -> the first todo item. Returns null
 * when there are no todos (the caller falls back to ``runningWorkingText()``, "working now...").
 * Only one item is picked — a list row is a one-line summary and the full list is in the details panel.
 */
export function runningActivityLine(
  todos: SubagentTodoItem[],
): { text: string; state: SubagentTodoItem["state"] } | null {
  if (!todos.length) return null;
  const current = todos.find((item) => item.state === "in_progress");
  if (current) return { text: current.subject, state: current.state };
  const done = [...todos].reverse().find((item) => item.state === "completed");
  if (done) return { text: done.subject, state: done.state };
  const first = todos[0];
  return first ? { text: first.subject, state: first.state } : null;
}

/**Fallback copy for an in-progress row without todos: the subagent is running, it just wrote no todo list. */
export function runningWorkingText(): string {
  return t("chat.subagent.runningWorking");
}

/**Final state -> detail view state / list label (a single mapping source, so the two displays cannot diverge). */
export function finishedStatusLabel(state: FinishedSubagentItem["state"]): string {
  if (state === "failed") return t("chat.subagent.stateFailed");
  if (state === "cancelled") return t("chat.subagent.stateCancelled");
  return t("chat.subagent.stateDone");
}

function finishedStatus(state: FinishedSubagentItem["state"]): SubagentInfo["status"] {
  if (state === "failed") return "failed";
  if (state === "cancelled") return "stopped";
  return "done";
}

/**Active-list entry -> detail view shape.
 *
 * The engine's `waiting_*` mechanism states are not mapped to paused: machine waits fall into them too, so the state
 * is always presented as running; "waiting for the product" is expressed separately by `awaits_product` (the detail
 * header's "waiting for handling" pill reads only that). */
export function toSubagentInfo(item: ActiveSubagentItem): SubagentInfo & { childAgentId: string } {
  let status: SubagentInfo["status"] = "running";
  if (item.state === "created" || item.state === "scheduled") status = "preparing";
  return {
    id: item.dispatch_id,
    task: item.task,
    mode: item.mode,
    agentKind: item.agent_kind,
    agentLabel: item.agent_label,
    agentName: item.agent_name,
    ownName: item.own_name ?? null,
    result: "",
    status,
    childAgentId: item.child_agent_id,
    startedAt: item.started_at || item.created_at,
    awaitsProduct: item.awaits_product,
  };
}

/**Final-list row -> detail view shape.
 *
 * A final row has no pending blocking (the criterion is idle with an outcome), so `awaitsProduct` is always false —
 * the detail header pill never appears on a finished row. */
export function finishedToSubagentInfo(
  item: FinishedSubagentItem,
): SubagentInfo & { childAgentId: string } {
  return {
    id: item.dispatchId,
    task: item.task,
    mode: item.mode,
    agentKind: item.agentKind,
    agentLabel: item.agentLabel,
    agentName: item.agentName,
    ownName: item.ownName,
    result: item.resultPreview,
    status: finishedStatus(item.state),
    childAgentId: item.childAgentId,
    startedAt: item.startedAt || item.createdAt,
    finishedAt: item.finishedAt,
    awaitsProduct: false,
  };
}

/** Durable UI selection. Display facts are always read again from the current engine snapshots. */
export interface SubagentTarget {
  childAgentId: string;
  toolCallId: string;
}

/** Resolve only stable identity; task text, old outcomes and catalogue labels are never navigation facts. */
export function resolveSubagentTarget(
  target: SubagentTarget,
  active: ReadonlyArray<ActiveSubagentItem>,
  finished: ReadonlyArray<FinishedSubagentItem>,
): ResolvedSubagentFocus {
  const live = active.find(item => target.childAgentId
    ? item.child_agent_id === target.childAgentId
    : !!target.toolCallId && item.tool_call_id === target.toolCallId);
  if (live) return toSubagentInfo(live);
  const done = finished.find(item => target.childAgentId
    ? item.childAgentId === target.childAgentId
    : !!target.toolCallId && item.toolCallId === target.toolCallId);
  if (done) return finishedToSubagentInfo(done);
  return { id: target.childAgentId || target.toolCallId, childAgentId: target.childAgentId,
    task: "", mode: "async", result: "", status: "unknown" };
}

/** Header animation and stop capability share the child timeline's own authority, including product-only pending. */
export function subagentRuntimeAppearance(agent: AgentStatusView | null, pending: readonly PendingView[], childAgentId?: string): {
  avatarState: "idle" | "working" | "waiting" | "finished" | "failed" | "stopped";
  awaitsProduct: boolean;
  stoppable: boolean;
} {
  if (!agent) return { avatarState: "idle", awaitsProduct: false, stoppable: false };
  if (agent.status === "running") {
    const awaitsProduct = pending.some(item => item.agentId === childAgentId && pendingNeedsUser(item));
    return { avatarState: awaitsProduct ? "waiting" : "working", awaitsProduct, stoppable: true };
  }
  const avatarState = agent.lastOutcome === "completed" ? "finished"
    : agent.lastOutcome === "failed" ? "failed" : agent.lastOutcome === "interrupted" ? "stopped" : "idle";
  return { avatarState, awaitsProduct: false, stoppable: false };
}

/**Observation entry -> the "open one subagent's details" request for the right panel (one click bumps seq once). */
export interface SubagentFocusRequest extends SubagentTarget {
  /**Monotonic sequence number: a repeated click on the same subagent must reopen the details too. */
  seq: number;
  /**Known subagent identity; an empty string while the dispatch is in flight (tool result not ready). */
  childAgentId: string;
  /**Parent tool-call id — historical dispatch cards without an identity declaration use it to match the final list. */
  toolCallId: string;
  task: string;
  mode: "sync" | "async";
  agentLabel: string;
  /** Canonical definition identity propagated from the dispatch facts or card args. */
  agentName?: string;
  /** The subagent's own name as dispatched (engine BL-30), propagated from the dispatch facts or card args. */
  ownName?: string | null;
  /**Identity family (decides the label colour in the detail header): resolved by the engine when the list hits and
   * filled by the host from the dispatch facts while the dispatch is in flight / the list is not ready; defaults to
   * "custom". */
  agentKind?: SubagentInfo["agentKind"];
  status: SubagentInfo["status"];
  result: string;
  /**Source marker of the send card (SendSubagentMessage): the subagent identity is matched by childAgentId only and
   * takes no part in task-text/mode resolution (a send's tool_call has no dispatch counterpart). */
  sendOrigin?: boolean;
}

/**Focus resolution result: the detail view shape + the resolved subagent identity (which may still be empty). */
export type ResolvedSubagentFocus = SubagentInfo & { childAgentId: string };

/**
 * Focus request -> detail target (resolved locally, no network).
 *
 * Priority: known subagent identity > final list matched by parent tool-call id > active list bound by task/mode
 * (dispatch cards only) > the request snapshot as-is. The last two are the fallbacks for "dispatch in flight" and
 * "no counterpart row" — the snapshot's own task/label keep the detail header readable.
 */
export function resolveFocusTarget(
  request: SubagentFocusRequest,
  active: ReadonlyArray<ActiveSubagentItem>,
  finished: ReadonlyArray<FinishedSubagentItem>,
): ResolvedSubagentFocus {
  const snapshot: ResolvedSubagentFocus = {
    id: request.childAgentId || request.toolCallId || `focus:${request.seq}`,
    task: request.task,
    mode: request.mode,
    agentKind: request.agentKind || "custom",
    agentLabel: request.agentLabel,
    agentName: request.agentName,
    ownName: request.ownName ?? null,
    status: request.status,
    result: request.result,
    childAgentId: request.childAgentId,
  };
  // A dispatch's settled result belongs to its originating call, not a later run on the same child.
  if (!request.sendOrigin && request.toolCallId && ['done', 'failed', 'stopped'].includes(request.status)) return snapshot;
  if (request.childAgentId) {
    const live = active.find((item) => item.child_agent_id === request.childAgentId);
    if (live) return toSubagentInfo(live);
    const done = finished.find((item) => item.childAgentId === request.childAgentId);
    if (done) return finishedToSubagentInfo(done);
    return snapshot;
  }
  if (request.toolCallId) {
    const done = finished.find((item) => item.toolCallId === request.toolCallId);
    if (done) return finishedToSubagentInfo(done);
  }
  if (!request.sendOrigin) {
    const bound = findActiveDispatchChild(active, request.task, request.mode);
    if (bound) return toSubagentInfo(bound);
  }
  return snapshot;
}
