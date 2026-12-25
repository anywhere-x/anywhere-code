import { t } from "../../composables/useLocale";

/** Aligned with the engine's wait_tools.DEFAULT_WAIT_SECONDS / MAX_WAIT_SECONDS. */
export const DEFAULT_WAIT_SECONDS = 300;
export const MAX_WAIT_SECONDS = 900;

/**Parses the budget in seconds from the wait tool arguments; falls back to the schema default
 * and returns null on malformed JSON.
 *
 * The engine parameter is **`timeout_ms`** (milliseconds, 5 seconds to 15 minutes,
 * IB-02/BL-12). This used to read the old engine's `wait_seconds` — a field that does not
 * exist, so it always fell back to the default 300 seconds and the countdown showed a fake
 * budget (a real 2-minute wait displayed as 5 minutes).
 */
export function waitBudgetSeconds(argsJson: string): number | null {
  const raw = (argsJson || "").trim();
  if (!raw) return DEFAULT_WAIT_SECONDS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return DEFAULT_WAIT_SECONDS;
  const value = (parsed as Record<string, unknown>).timeout_ms;
  if (value == null || value === "") return DEFAULT_WAIT_SECONDS;
  const ms = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(MAX_WAIT_SECONDS, Math.max(1, Math.round(ms / 1000)));
}

/** Remaining seconds: the start time and "now" must share a clock (server timestamps against ``serverNow()``). */
export function waitRemainingSeconds(
  startedAtMs: number,
  budgetSeconds: number,
  nowMs: number,
): number {
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(budgetSeconds) || budgetSeconds < 1) {
    return 0;
  }
  const elapsed = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  return Math.max(0, budgetSeconds - elapsed);
}

/** Product countdown: "4:32 left"; "timing out soon" while still waiting after the budget ran out. */
export function formatWaitCountdown(remainingSeconds: number): string {
  if (remainingSeconds <= 0) return t("chat.wait.aboutToTimeout");
  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;
  return t("chat.wait.remaining", { time: `${minutes}:${String(seconds).padStart(2, "0")}` });
}

export function waitCountdownLabel(
  argsJson: string,
  startedAtMs: number | undefined,
  nowMs: number,
): string {
  if (startedAtMs == null || !Number.isFinite(startedAtMs)) return "";
  const budget = waitBudgetSeconds(argsJson);
  if (budget == null) return "";
  return formatWaitCountdown(waitRemainingSeconds(startedAtMs, budget, nowMs));
}

/**Server-declared deadline -> epoch ms; undefined when absent or invalid.
 *
 * The engine sends **epoch seconds** (a float in `wait_request.deadline`, the same basis as
 * every other `occurred_at`), not an ISO string — this used to call `Date.parse(number)`
 * directly, and V8 returns NaN for a bare numeric string, so the countdown could never be
 * computed. The string branch remains only to tolerate payloads serialized as ISO.
 */
export function waitDeadlineMs(
  deadline: number | string | undefined | null,
): number | undefined {
  if (deadline === null || deadline === undefined) return undefined;
  if (typeof deadline === "number") {
    return Number.isFinite(deadline) && deadline > 0 ? deadline * 1000 : undefined;
  }
  const ms = Date.parse(deadline);
  return Number.isFinite(ms) ? ms : undefined;
}

/**Countdown label of the wait card (a declared deadline wins): when the engine explicitly
 * declares a deadline in the external suspension activity snapshot (derived from the
 * suspension deadline_ms), read the declared value — deadline and "now" must share a clock
 * (server timestamps against ``serverNow()``); without a declaration, fall back to the
 * existing startedAt + argument-budget computation (persisted cards on the mat/replay path
 * carry no activity declaration). */
export function waitToolCountdownLabel(
  argsJson: string,
  startedAtMs: number | undefined,
  deadline: number | string | undefined | null,
  nowMs: number,
): string {
  const deadlineMs = waitDeadlineMs(deadline);
  if (deadlineMs != null) {
    return formatWaitCountdown(Math.ceil((deadlineMs - nowMs) / 1000));
  }
  return waitCountdownLabel(argsJson, startedAtMs, nowMs);
}
