/**
 * Status copy for a thinking entry (pure functions, stateless).
 *
 * Design contract: streaming = "Thinking…" (the depth wording only lands once the thinking
 * has ended). A terminal state has two depths — under 5 seconds is "Brief thinking", at or
 * above 5 seconds is "Deep thinking" — and both carry the timer on the right (floored at 1s,
 * see useThinkTimer.thinkTimerText). An interrupted state takes priority over the depth
 * decision. Entries without a measurable elapsed time (legacy data, no startedAt) fall to
 * "Brief thinking" and show no timer.
 */
import { t } from "../composables/useLocale";

/** At or above this the thinking reads as "deep". */
export const DEEP_THINK_MS = 5000;

export function thinkingStatusLabel(
  entry: { streaming: boolean; interrupted?: boolean },
  elapsedMs?: number | null,
): string {
  if (entry.streaming) return t("utils.thinking.streaming");
  if (entry.interrupted) return t("utils.thinking.interrupted");
  if (typeof elapsedMs === "number" && elapsedMs >= DEEP_THINK_MS) return t("utils.thinking.deep");
  return t("utils.thinking.brief");
}
