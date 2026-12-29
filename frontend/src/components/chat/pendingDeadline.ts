/**
 * The deadline of a block the product can answer — an approval the engine timed, or a wait the product
 * itself opened with a deadline (a question or a key form waits ten minutes; engine TL-10 `deadline_at`).
 *
 * The deadline is in epoch seconds on the engine's clock, so "now" must come from `serverNow() / 1000`
 * and not `Date.now()`, or a skewed local clock would move the countdown. Both are passed in: the
 * functions stay pure and a test can fix time.
 *
 * Formatting only. The translated "timed out" string is supplied by the caller, so this module has no
 * locale dependency and one formatting rule serves every panel that shows a deadline.
 */

/** The placeholder `deadlineLabel` returns once the deadline has passed; callers map it to their own string. */
export const TIMED_OUT = "__timedOut__";

/** Whether a deadline is a real point in time. Anything else is "no deadline", never a NaN countdown. */
function validDeadline(deadline: number | null | undefined): deadline is number {
  return typeof deadline === "number" && Number.isFinite(deadline) && deadline >= 0;
}

/** Whole seconds left before the deadline, floored; 0 once it has passed. */
export function deadlineLeftSeconds(deadline: number | null | undefined, nowSec: number): number {
  if (!validDeadline(deadline)) return 0;
  return Math.max(0, Math.floor(deadline - nowSec));
}

/** The engine closes the wait the instant the deadline arrives, so an answer from then on is refused. */
export function isDeadlineExpired(deadline: number | null | undefined, nowSec: number): boolean {
  return validDeadline(deadline) && deadline <= nowSec;
}

/** Both facts a panel needs, from one read of the clock. */
export function deadlineState(deadline: number | null | undefined, nowSec: number): { expired: boolean; leftSeconds: number } {
  return { expired: isDeadlineExpired(deadline, nowSec), leftSeconds: deadlineLeftSeconds(deadline, nowSec) };
}

/**
 * How long is left, in the units a person reads: seconds under a minute, then minutes and seconds,
 * then hours (and minutes while they still matter). Empty with no deadline; `TIMED_OUT` once passed.
 */
export function deadlineLabel(deadline: number | null | undefined, nowSec: number): string {
  if (!validDeadline(deadline)) return "";
  const left = Math.floor(deadline - nowSec);
  if (left <= 0) return TIMED_OUT;
  if (left > 3600) {
    const hours = Math.floor(left / 3600);
    const minutes = Math.ceil((left % 3600) / 60);
    return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (left > 60) return `${Math.floor(left / 60)}m ${left % 60}s`;
  return `${left}s`;
}
