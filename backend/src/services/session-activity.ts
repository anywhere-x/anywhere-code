import type Database from "better-sqlite3";

interface ActivityStatus {
  session_id: string;
  result: string;
  /** Engine clock, in Unix seconds. Null means no known activity. */
  last_activity_at?: number | null;
}

/** Status reads observe activity; their own request time is never an activity.
 * The existing indexed updated_at column stores the product's activity watermark,
 * also exposed as last_activity_at. Keeping the physical column avoids rebuilding
 * existing product databases or losing the catalog's indexed cursor ordering.
 */
export function syncSessionActivity(
  db: Database.Database,
  owner: string,
  statuses: readonly ActivityStatus[],
  ids: readonly string[],
): Map<string, string> {
  if (!ids.length) return new Map();
  return db.transaction(() => {
    // Re-read after the engine request: another client may have sent a message
    // while that request was in flight. Never overwrite its newer watermark.
    const rows = db.prepare(`SELECT id,updated_at FROM sessions WHERE owner_user_id=? AND id IN (${ids.map(() => "?").join(",")})`)
      .all(owner, ...ids) as Array<{ id: string; updated_at: string }>;
    const times = new Map(rows.map(row => [row.id, row.updated_at]));
    const update = db.prepare("UPDATE sessions SET updated_at=? WHERE id=? AND owner_user_id=?");
    for (const item of statuses) {
      const before = times.get(item.session_id);
      const seconds = item.last_activity_at;
      if (before === undefined || item.result !== "ok" || typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) continue;
      const milliseconds = seconds * 1000;
      const date = new Date(milliseconds);
      if (!Number.isFinite(date.getTime())) continue;
      const next = date.toISOString();
      const previous = Date.parse(before);
      if (Number.isFinite(previous) && date.getTime() <= previous) continue;
      update.run(next, item.session_id, owner);
      times.set(item.session_id, next);
    }
    return times;
  })();
}
