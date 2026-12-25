/**
 * Relative time copy (used at the end of list rows): just now / N minutes ago / N hours ago /
 * yesterday / month-and-day.
 *
 * Pure functions, no DOM dependency: `now` is injectable so tests and snapshots stay stable.
 * An unparseable timestamp returns an empty string — the caller treats that as "no time to show"
 * and renders no placeholder.
 */

import { t } from "../composables/useLocale";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

export function formatRelativeTime(iso: string, now: number = Date.now()): string {
  const text = (iso || "").trim();
  if (!text) return "";
  const at = new Date(text).getTime();
  if (!Number.isFinite(at)) return "";
  const diff = now - at;
  // A future time (clock drift) counts as "just now": the list never shows a negative duration.
  if (diff < MINUTE) return t("utils.relativeTime.justNow");
  if (diff < HOUR) return t("utils.relativeTime.minutesAgo", { n: Math.floor(diff / MINUTE) });
  if (diff < DAY) return t("utils.relativeTime.hoursAgo", { n: Math.floor(diff / HOUR) });
  if (diff < 2 * DAY) return t("utils.relativeTime.yesterday");
  return new Date(at).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

/**
 * Duration copy (subagent elapsed / running time): `12s` / `3m20s` / `1h5m`.
 *
 * The input is milliseconds; a non-finite or negative value returns an empty string (the caller
 * treats that as "no duration to show").
 * A sub-second duration shows `1s` — "0s elapsed" reads as if nothing ran.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const total = Math.floor(ms / 1000);
  if (total < 0) return "";
  if (total < 60) return t("utils.duration.seconds", { n: Math.max(1, total) });
  const minutes = Math.floor(total / 60);
  if (minutes < 60) {
    const seconds = total % 60;
    return seconds
      ? t("utils.duration.minutesSeconds", { m: minutes, s: seconds })
      : t("utils.duration.minutes", { m: minutes });
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest
    ? t("utils.duration.hoursMinutes", { h: hours, r: rest })
    : t("utils.duration.hours", { h: hours });
}

/** Duration copy between two instants; empty string when either instant cannot be parsed. */
export function formatElapsed(startIso: string, endIso?: string, now: number = Date.now()): string {
  const start = new Date((startIso || "").trim()).getTime();
  if (!Number.isFinite(start)) return "";
  const rawEnd = (endIso || "").trim();
  const end = rawEnd ? new Date(rawEnd).getTime() : now;
  if (!Number.isFinite(end)) return "";
  return formatDuration(end - start);
}
