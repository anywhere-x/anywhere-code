import type { SessionItem } from "../api";

type ActivitySession = Pick<SessionItem, "id" | "pinned" | "updated_at" | "last_activity_at">;

/** Metadata exposes ISO activity time; legacy objects use updated_at with the same meaning. */
export function sessionActivityAt(session: Pick<ActivitySession, "last_activity_at" | "updated_at">): string {
  return session.last_activity_at ?? session.updated_at;
}

/** Unknown timestamps stay unknown; they must never become browser-local activity. */
export function sessionActivityTime(session: Pick<ActivitySession, "last_activity_at" | "updated_at">): number {
  const time = Date.parse(sessionActivityAt(session));
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

export function compareSessionActivity(a: ActivitySession, b: ActivitySession): number {
  return Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
    || compareTime(sessionActivityTime(a), sessionActivityTime(b))
    || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

function compareTime(a: number, b: number): number {
  return a > b ? -1 : a < b ? 1 : 0;
}

/** Call only when order keys change; return the same array when it is already ordered. */
export function sortSessionsByActivity<T extends ActivitySession>(items: T[]): T[] {
  for (let index = 1; index < items.length; index++) {
    if (compareSessionActivity(items[index - 1], items[index]) > 0) return [...items].sort(compareSessionActivity);
  }
  return items;
}
