/**
 * Projection of the subagent observation list: **engine `docs.subagents` snapshot -> two display
 * lists**.
 *
 * The new engine exposes a single read-only snapshot (the same content as
 * `GET /v1/sessions/subagents`), with neither the old `/v1/subagents/active` and
 * `/v1/subagents/finished` endpoints nor the SSE `state_changed(state=active_subagents)` slice.
 * The two old lists were mutually exclusive (a dispatch appeared on one side only at any instant),
 * so here they are split back in two by **one single criterion**:
 *
 * - final rows = `status === "idle"` with a `last_outcome` (completed/failed/interrupted);
 * - everything else is an active row (`running` / `dispatched` / an `idle` that has not settled).
 *
 * Why the split must be clean, and final rows must not be mixed into the active list:
 * - `resolveFocusTarget` prefers the **active** side (it looks up the active list by childAgentId
 *   first, then the final list), so leaving final rows on the active side makes a finished subagent
 *   show up as "running" in the detail header;
 * - the active list is the basis for "resolving subagent identity during execution" (send card
 *   titles, ownership of pending items), and finished dispatches must not take part.
 *
 * Single source of truth: both lists derive from the same snapshot the caller passes in; there is
 * no second stream.
 */

import type { InjectionKey, Ref } from "vue";
import type { ActiveSubagentItem, SubagentTodoItem } from "../../api";
import type { SubagentView } from "../../services/timeline/viewTypes";
import { t } from "../../composables/useLocale";
import type { FinishedSubagentItem } from "./subagentView";

/**Injection key of the active subagent list: `useSubagents` (the list's only owner) provides it,
 * and deep tool-card components inject it to resolve execution-time subagent identity by
 * child_agent_id instead of threading params through every level. */
export const ACTIVE_SUBAGENTS_KEY: InjectionKey<Ref<ActiveSubagentItem[]> | null> =
  Symbol("active-subagents");

/** First-round settlement vocabulary (`ActiveSubagentItem.first_round_state` / the state of a final row). */
const AGENT_KINDS = new Set(["custom", "template", "fork", "builtin"]);

/**
 * Engine `last_outcome` -> product final-state vocabulary (`interrupted` maps to "stopped").
 *
 * null means the dispatch **received no final state** (null or unknown word) and consumers treat it
 * as still running. Only these three values count as final: when the engine adds a new outcome this
 * returns null, because assuming "still running" beats guessing.
 */
function terminalStateOf(
  lastOutcome: string | null,
): FinishedSubagentItem["state"] | null {
  if (lastOutcome === "completed") return "completed";
  if (lastOutcome === "failed") return "failed";
  if (lastOutcome === "interrupted") return "cancelled";
  return null;
}

/** Final-row criterion (the dividing line between the two lists, defined once): idle with an outcome. */
export function isTerminalSubagent(row: SubagentView): boolean {
  return row.status === "idle" && terminalStateOf(row.lastOutcome) !== null;
}

/** Agent family: the engine now reports only the agent definition name, with no template/fork/builtin distinction. */
function agentKindOf(row: SubagentView): ActiveSubagentItem["agent_kind"] {
  const kind = String(row.name ?? "");
  return (AGENT_KINDS.has(kind) ? kind : "custom") as ActiveSubagentItem["agent_kind"];
}

/**
 * Active-row state (the existing vocabulary, **no new words**):
 * - `running` -> `"running"`;
 * - `dispatched` (dispatched, subagent not yet registered) -> `"created"`: the card still shows the
 *   "preparing/running" tier, and `running` takes over once the subagent actually registers;
 * - `idle` with no outcome (an idle subagent waiting for the next dispatch) -> `"created"`.
 *
 * The engine's `waiting_*` mechanism states do not exist in the new contract, so they are never
 * produced here.
 */
function activeStateOf(row: SubagentView): ActiveSubagentItem["state"] {
  return row.status === "running" ? "running" : "created";
}

/** Only the creating-delivery run supplies the dispatch outcome; latest agent outcome belongs to the dock. */
function firstRoundStateOf(row: SubagentView): ActiveSubagentItem['first_round_state'] {
  return terminalStateOf(row.dispatchRun?.outcome ?? null);
}

/** Todo rows: the engine already normalized them to three keys; dropping malformed rows is projection.ts's job, so this passes them straight through. */
function todosOf(row: SubagentView): SubagentTodoItem[] {
  return row.todos ?? [];
}

/** Display-name fallback: label -> name -> generic. The engine may lack both (a dispatch whose definition was never resolved). */
function agentLabelOf(row: SubagentView): string {
  return row.label || row.name || t("chat.subagent.generic");
}

/** Sort a copy by the selected run timestamp. Unknown times go last and ties retain snapshot order. */
function byLatestTime(
  rows: ReadonlyArray<SubagentView>,
  field: "startedAt" | "finishedAt",
): SubagentView[] {
  const timeOf = (value: string | null): number => {
    const time = value ? Date.parse(value) : NaN;
    return Number.isFinite(time) ? time : -Infinity;
  };
  return [...rows].sort((a, b) => {
    const aTime = timeOf(a[field]);
    const bTime = timeOf(b[field]);
    return aTime === bTime ? 0 : aTime > bTime ? -1 : 1;
  });
}

/**
 * Snapshot -> active list (the value of `ACTIVE_SUBAGENTS_KEY`).
 *
 * Timestamps carry only the engine-declared basis, and the two bases are never mixed: `started_at`
 * is the start of the **most recent execution** (the list row's "elapsed" reads it), while
 * `first_round_*` is the **first round** (the dispatch card's duration reads it; a re-dispatch does
 * not rewrite the duration of the round that already ended). Active rows do not carry
 * `finished_at` / `last_reason`: only consumers of the final list need those, and no active-row
 * reader uses them.
 *
 * `created_at` is not sent by the engine -> null; `task` is filled with `last_title` ("what it was
 * last doing") instead: the new engine does not send the dispatch text, and the detail header and
 * list need readable text, so show whatever the engine gives and invent nothing.
 */
export function projectActiveSubagents(
  rows: ReadonlyArray<SubagentView>,
): ActiveSubagentItem[] {
  return byLatestTime(rows, "startedAt").flatMap((row) => {
    if (!row.agentId || isTerminalSubagent(row)) return [];
    return [{
      // Stable key: prefer the dispatch tool-call id (one dispatch, one place); otherwise fall back
      // to the subagent identity (session-level or dispatch-less subagents still locate stably in the list).
      dispatch_id: row.parentCallId || row.agentId,
      child_agent_id: row.agentId,
      // Empty string = no counterpart (existing semantics): rows without a parent_call_id do not
      // take part in dispatch-card matching; the card falls back to the tool's own state rather than
      // guessing from task text.
      tool_call_id: row.parentCallId ?? "",
      task: row.lastTitle ?? "",
      // Dispatches in the new engine are all asynchronous (a dispatch that finishes synchronously no longer gets a card).
      mode: "async",
      state: activeStateOf(row),
      first_round_state: firstRoundStateOf(row),
      first_round_known: Boolean(row.dispatchRun),
      dispatch_run_id: row.dispatchRun?.runId ?? null,
      dispatch_phase: row.status === "dispatched" || row.status === "running" || row.status === "idle" ? row.status : undefined,
      agent_kind: agentKindOf(row),
      agent_label: agentLabelOf(row),
      agent_name: row.name ?? "",
      own_name: row.ownName ?? null,
      created_at: null,
      started_at: row.startedAt,
      // The first-round basis now has real values: the dispatch card's "elapsed/duration" reads this pair (a re-dispatch does not rewrite it).
      first_round_started_at: row.dispatchRun?.startedAt ?? null,
      first_round_finished_at: row.dispatchRun?.finishedAt ?? null,
      awaits_product: row.awaitsProduct,
      todos: todosOf(row),
    }];
  });
}

/**
 * Snapshot -> final list (the finished side of `indexDispatchFacts` / `resolveFocusTarget`).
 *
 * Replaces the old engine's `/v1/subagents/finished`: rows in the same snapshot that are "idle with
 * an outcome" are the final rows, so the two lists cannot disagree and no second fetch or paging is
 * needed.
 *
 * The engine sends the start/end timestamps and the outcome reason (`started_at` / `finished_at` /
 * `last_reason`), which is what gives the list's "duration", "N minutes ago" and the failure
 * secondary line their content. The result summary and error code are not sent, so those fields are
 * gone (the old endpoint's `GET /v1/subagents/finished` near-name resolution retires with them).
 * Final rows do not use `awaits_product`: the criterion is "idle with an outcome", so they can never
 * be waiting for a human action.
 */
export function projectFinishedFromSnapshot(
  rows: ReadonlyArray<SubagentView>,
): FinishedSubagentItem[] {
  return byLatestTime(rows, "finishedAt").flatMap((row) => {
    const state = terminalStateOf(row.lastOutcome);
    if (!row.agentId || row.status !== "idle" || !state) return [];
    return [{
      dispatchId: row.parentCallId || row.agentId,
      childAgentId: row.agentId,
      toolCallId: row.parentCallId ?? "",
      task: row.lastTitle ?? "",
      mode: "async" as const,
      state,
      firstRoundState: firstRoundStateOf(row),
      firstRoundKnown: Boolean(row.dispatchRun),
      dispatchRunId: row.dispatchRun?.runId ?? null,
      agentKind: agentKindOf(row),
      agentLabel: agentLabelOf(row),
      agentName: row.name ?? "",
      ownName: row.ownName ?? null,
      createdAt: null,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      firstRoundStartedAt: row.dispatchRun?.startedAt ?? null,
      firstRoundFinishedAt: row.dispatchRun?.finishedAt ?? null,
      resultPreview: row.resultPreview,
      lastReason: row.lastReason,
    }];
  });
}
