import type { ToolCallItem } from "./items";
import { t } from "../composables/useLocale";

export interface AiApprovalView {
  state: "running" | "approved" | "rejected" | "timed_out" | "unavailable" | "cancelled" | "ended";
  label: string;
  reason: string;
}

/** Only engine-declared AI ownership and resolution count. Deadlines never resolve a review locally. */
export function aiApprovalView(item: Pick<ToolCallItem, "approvalRequest" | "approvalResult" | "terminal">): AiApprovalView | null {
  if (item.approvalRequest?.reviewer !== "ai") return null;
  const result = item.approvalResult;
  if (!result) {
    // A terminal tool without an approval conclusion cannot still advertise active review.
    return item.terminal ? null : { state: "running", label: t("chat.aiApproval.running"), reason: "" };
  }
  const outcome = result.outcome;
  const state = outcome === "approved" || outcome === "rejected" || outcome === "timed_out"
    || outcome === "unavailable" || outcome === "cancelled" ? outcome : "ended";
  return {
    state,
    label: t(`chat.aiApproval.${state}`),
    reason: typeof result.reason === "string" ? result.reason : "",
  };
}
