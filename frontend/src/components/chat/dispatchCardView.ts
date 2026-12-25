import type { InjectionKey, Ref } from "vue";
import type { ActiveSubagentItem, SubagentTodoItem } from "../../api";
import type { FinishedSubagentItem } from "./subagentView";
import { toolCallIdOf } from "./toolCallView";

/** Facts about the creating dispatch, keyed by its parent tool call. */
export interface DispatchFact {
  toolCallId: string;
  firstRoundState: "completed" | "failed" | "cancelled" | null;
  /** True only when observation supplied the exact creating-delivery binding. */
  firstRoundKnown: boolean;
  dispatchRunId?: string | null;
  dispatchPhase?: ActiveSubagentItem["dispatch_phase"];
  /** Definition identity, never a display label. */
  agentName?: string;
  /** The subagent's own name as dispatched (engine BL-30); null when the engine sent none. */
  ownName?: string | null;
  state: string;
  agentLabel: string;
  agentKind: "custom" | "template" | "fork" | "builtin";
  /** These timestamps belong to the creating run, even when a later delivery runs. */
  firstRoundStartedAt: string | null;
  firstRoundFinishedAt: string | null;
  todos: SubagentTodoItem[];
  /** Explicit engine signal for product-facing blocking. */
  awaitsProduct: boolean;
}

export const SUBAGENT_FACTS_KEY: InjectionKey<Ref<Map<string, DispatchFact>> | null> =
  Symbol("subagent-facts");

/** Timeline entries may use either the bare tool call ID or the message-source key. */
export function lookupDispatchFact(
  facts: Map<string, DispatchFact> | null | undefined,
  cardId: string,
): DispatchFact | null {
  if (!facts || !cardId) return null;
  return facts.get(cardId) ?? facts.get(toolCallIdOf(cardId)) ?? null;
}

/** Resolve the identity for opening details even before the dock has loaded its directory. */
export function dispatchFocusIdentity(
  view: { toolCallId: string; agentLabel: string; agentName?: string; ownName?: string | null },
  facts: Map<string, DispatchFact> | null | undefined,
): { agentLabel: string; agentName: string; agentKind: DispatchFact["agentKind"]; ownName: string | null } {
  const fact = lookupDispatchFact(facts, view.toolCallId);
  return {
    agentLabel: fact?.agentLabel || view.agentLabel,
    agentName: fact?.agentName || view.agentName || "",
    agentKind: fact?.agentKind || "custom",
    // The directory row is authoritative; the dispatch arguments only stand in before the row exists.
    ownName: fact?.ownName ?? view.ownName ?? null,
  };
}

/** Active facts take precedence if a dispatch is on both sides of the projection. */
export function indexDispatchFacts(
  active: ReadonlyArray<ActiveSubagentItem>,
  finished: ReadonlyArray<FinishedSubagentItem>,
): Map<string, DispatchFact> {
  const facts = new Map<string, DispatchFact>();
  for (const item of finished) {
    if (!item.toolCallId) continue;
    facts.set(item.toolCallId, {
      toolCallId: item.toolCallId,
      firstRoundState: item.firstRoundState,
      firstRoundKnown: item.firstRoundKnown === true,
      dispatchRunId: item.dispatchRunId,
      state: item.state,
      agentLabel: item.agentLabel,
      agentName: item.agentName,
      ownName: item.ownName,
      agentKind: item.agentKind,
      firstRoundStartedAt: item.firstRoundStartedAt,
      firstRoundFinishedAt: item.firstRoundFinishedAt,
      todos: [],
      awaitsProduct: false,
    });
  }
  for (const item of active) {
    if (!item.tool_call_id) continue;
    facts.set(item.tool_call_id, {
      toolCallId: item.tool_call_id,
      firstRoundState: item.first_round_state,
      firstRoundKnown: item.first_round_known === true,
      dispatchRunId: item.dispatch_run_id,
      dispatchPhase: item.dispatch_phase,
      state: item.state,
      agentLabel: item.agent_label,
      agentName: item.agent_name,
      ownName: item.own_name ?? null,
      agentKind: item.agent_kind,
      firstRoundStartedAt: item.first_round_started_at,
      firstRoundFinishedAt: item.first_round_finished_at,
      todos: item.todos ?? [],
      awaitsProduct: item.awaits_product === true,
    });
  }
  return facts;
}

export type DispatchCardStatus =
  | "preparing"
  | "running"
  | "awaits_product"
  | "done"
  | "failed"
  | "stopped"
  | "unknown";

/** A later delivery never changes the first round's outcome. A receipt alone does not establish that outcome. */
export function dispatchCardStatus(
  fact: DispatchFact | null | undefined,
  awaitsProduct = false,
): DispatchCardStatus | null {
  if (!fact) return null;
  if (!fact.firstRoundKnown || !fact.dispatchRunId) {
    return fact.dispatchPhase === "dispatched" ? "preparing" : "unknown";
  }
  if (fact.firstRoundState === "completed") return "done";
  if (fact.firstRoundState === "failed") return "failed";
  if (fact.firstRoundState === "cancelled") return "stopped";
  if (awaitsProduct) return "awaits_product";
  return "running";
}

export function isDispatchSettled(status: DispatchCardStatus | null): boolean {
  return status === "done" || status === "failed" || status === "stopped";
}
