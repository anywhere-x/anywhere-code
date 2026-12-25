import { createHash } from "node:crypto";

/** Shared product-session read contract for isolated browser mocks; rows remain fixture-owned. */
export function isSessionCatalogRequest(path) {
  return ["/api/sessions", "/api/sessions/metadata", "/api/sessions/catalog-version"].includes(path);
}
export function sessionCatalogFixtureResponse(input, rows) {
  const url = new URL(input);
  const items = rows.map(row => ({ project_id: null, forked_from_session_id: null, forked_from_reply_id: null,
    last_read_completed_run_id: null, last_read_completed_rev: 0, ...row }));
  const catalog_version = createHash("sha256").update(JSON.stringify(items.map(({ last_read_completed_run_id, last_read_completed_rev, engine_status, unread, ...row }) => row))).digest("hex");
  if (url.pathname.endsWith("/catalog-version")) return { json: { catalog_version } };
  if (url.pathname.endsWith("/metadata")) {
    const item = items.find(row => row.id === url.searchParams.get("id"));
    return item ? { json: { item } } : { status: 404, json: { code: "SESSION_NOT_FOUND", error: "Fixture session not found", retryable: false } };
  }
  const connection = url.searchParams.get("connection_id");
  const includeLegacy = url.searchParams.get("include_legacy") === "1";
  const archived = ["1", "true"].includes(url.searchParams.get("archived"));
  const filtered = items.filter(row => Boolean(row.archived) === archived
    && (!connection || row.connection_id === connection || includeLegacy && row.binding_state === "legacy_unresolved")
    && (url.searchParams.get("unresolved_only") !== "1" || row.binding_state === "legacy_unresolved"));
  const limit = Number(url.searchParams.get("limit"));
  if (url.searchParams.get("paging") === "cursor") {
    const descendingText = (a, b) => a < b ? 1 : a > b ? -1 : 0;
    const ordered = filtered.toSorted((a, b) => (b.pinned ?? 0) - (a.pinned ?? 0)
      || descendingText(String(a.updated_at ?? ""), String(b.updated_at ?? "")) || descendingText(a.id, b.id));
    let cursor;
    try {
      const raw = url.searchParams.get("cursor");
      if (raw !== null) {
        cursor = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
        if (!Array.isArray(cursor) || cursor.length !== 3 || !Number.isSafeInteger(cursor[0]) || typeof cursor[1] !== "string" || typeof cursor[2] !== "string" || !cursor[2]) throw new Error("cursor");
      }
    } catch { return { status: 400, json: { code: "INVALID_ARGUMENT", error: "Invalid fixture session cursor", retryable: false } }; }
    const after = cursor ? ordered.filter(row => (row.pinned ?? 0) < cursor[0]
      || (row.pinned ?? 0) === cursor[0] && (String(row.updated_at ?? "") < cursor[1]
        || String(row.updated_at ?? "") === cursor[1] && row.id < cursor[2])) : ordered;
    const size = limit > 0 ? limit : 200;
    const page = after.slice(0, size);
    const has_more = after.length > size;
    const last = page.at(-1);
    const next_cursor = has_more ? Buffer.from(JSON.stringify([last.pinned ?? 0, last.updated_at ?? "", last.id])).toString("base64url") : null;
    return { json: { items: page, has_more, next_cursor, catalog_version } };
  }
  const offset = Number(url.searchParams.get("offset")) || 0;
  return { json: { items: limit > 0 ? filtered.slice(offset, offset + limit) : filtered, total: filtered.length, catalog_version } };
}
export function fulfillSessionCatalog(route, rows) {
  return route.fulfill(sessionCatalogFixtureResponse(route.request().url(), rows));
}

/** A declared idle status for a product session in a browser fixture. */
export function idleSessionStatus({ id, agent_id }) {
  return {
    id, session_id: id, main_agent_id: agent_id, result: "ok", lifecycle: "active",
    activity: "idle", pending_block_count: 0,
    summary: { rev: 1, agent_rev: 1, working: false, last_outcome: null, last_completed: null, last_activity_at: null, attention: [] },
  };
}
