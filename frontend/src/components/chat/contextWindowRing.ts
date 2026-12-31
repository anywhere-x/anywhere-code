/** Current context usage ring and token formatting; only consumes used/total. */
import { formatTokenCount } from "../../utils/contextSize";
import type { ContextWindowSnapshot } from "../../api";

/**
 * Ring CSS variables: a solid-colour progress ring (the ring body is a single thin solid-colour
 * line; the ring only expresses the ratio of currently known usage to the window).
 * Arc length = used/total, quantised to whole percent steps and applied through `--ring-pct` so the
 * ring only repaints when the integer percent actually changes: data refreshes that jitter usage by
 * a few tokens (sub-percent, basis/complete flag flips) keep the same variable value and never make
 * the tiny ring visibly twitch, and a custom-property transition smooths the steps that do repaint.
 * With usage below 5% show at least 5% so low ratios do not degrade into an invisible hairline.
 * Returns an empty style (the caller's is-empty class then paints the empty grey ring) when usage
 * is unknown, total<=0 or used is 0.
 */
export function buildRingStyle(
  snapshot: ContextWindowSnapshot | null | undefined,
): Record<string, string> {
  if (!snapshot || snapshot.used === null || snapshot.total <= 0) {
    return {};
  }
  const ratio = Math.max(0, Math.min(1, snapshot.used / snapshot.total));
  // Unknown usage (used=null) and true zero both repaint the empty ring; above that, quantise to
  // whole percents so sub-percent token jitter cannot move the arc.
  if (ratio <= 0) return {};
  const pct = Math.max(5, Math.round(ratio * 100));
  return { "--ring-pct": String(pct) };
}

/** Token number formatting: K / M shorthand. */
export function formatTokens(value: number): string {
  return formatTokenCount(value) || "0";
}

/** Whether usable context data exists (total > 0). */
export function hasContextData(snapshot: ContextWindowSnapshot | null | undefined): boolean {
  return !!snapshot && snapshot.used !== null && snapshot.total > 0;
}
