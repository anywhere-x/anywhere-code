import type Database from "better-sqlite3";
import type { SessionCatalogVersionDTO, SessionCatalogCursorPageDTO } from "../../../contracts/session-catalog";
import { engineFailure } from "../services/engine/context";

export function sessionCatalogVersion(db: Database.Database, owner: string): SessionCatalogVersionDTO {
  const row = db.prepare("SELECT epoch,revision FROM session_catalog_revisions WHERE owner_user_id=?").get(owner) as { epoch: string; revision: number } | undefined;
  return { catalog_version: row ? `${row.epoch}:${row.revision}` : "0" };
}

/** Catalog scope is owner-local metadata. An explicit connection filter never resolves an Engine client. */
export function sessionCatalogConnectionFilter(
  db: Database.Database,
  owner: string,
  query: { connection_id?: unknown; include_legacy?: unknown; unresolved_only?: unknown },
): { condition: string; params: string[] } {
  const connectionId = query.connection_id;
  if (connectionId === undefined) {
    return { condition: query.unresolved_only === "1" ? "b.product_session_id IS NULL" : "1", params: [] };
  }
  if (query.unresolved_only === "1") engineFailure("INVALID_ARGUMENT", "Choose an engine or the unresolved session list", 400);
  if (typeof connectionId !== "string" || !connectionId || connectionId !== connectionId.trim()) {
    engineFailure("INVALID_ARGUMENT", "A single nonempty connection_id is required", 400);
  }
  const connection = db.prepare(`SELECT kind, state FROM engine_connections WHERE owner_user_id = ? AND connection_id = ?`)
    .get(owner, connectionId) as { kind: string; state: string } | undefined;
  if (!connection) engineFailure("ENGINE_CONNECTION_NOT_FOUND", "Engine connection not found", 404);
  if (connection.state !== "active") engineFailure("ENGINE_CONNECTION_REMOVED", "Engine connection has been removed");
  const includeLegacy = connection.kind === "builtin_local" && query.include_legacy === "1";
  return { condition: includeLegacy ? "(b.connection_id = ? OR b.product_session_id IS NULL)" : "b.connection_id = ?", params: [connectionId] };
}

/** Resolve project metadata by owner, independent of the session's binding or the Engine's availability. */
export const SESSION_METADATA_FROM = ` FROM sessions s
  LEFT JOIN engine_session_bindings b ON b.product_session_id = s.id AND b.owner_user_id = s.owner_user_id
  LEFT JOIN projects p ON p.id = s.project_id AND p.owner_user_id = s.owner_user_id`;
export const SESSION_PROJECT_ID = "p.id";
export const SESSION_PROJECT_PATH = "CASE WHEN s.project_id IS NULL OR p.id IS NOT NULL THEN s.project_path END";
export const SESSION_METADATA_COLUMNS = [
  "id", "agent_id", "title", "group_name",
  "pinned", "archived", "created_at", "updated_at", "forked_from_session_id", "forked_from_reply_id",
  "active_workspace_id", "last_read_completed_run_id", "last_read_completed_rev",
].map(column => `s.${column}`).concat([
  `${SESSION_PROJECT_ID} AS project_id`, `${SESSION_PROJECT_PATH} AS project_path`,
  "s.updated_at AS last_activity_at",
  "CASE WHEN b.product_session_id IS NULL THEN 'legacy_unresolved' ELSE 'bound' END AS binding_state",
  "b.connection_id", "b.product_id", "b.engine_session_id",
]).join(", ");

export type SessionCatalogCursor = [pinned: number, updatedAt: string, id: string];
export function decodeSessionCatalogCursor(value: string): SessionCatalogCursor {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")); } catch { /* Validated below. */ }
  if (value.length > 4096 || !Array.isArray(parsed) || parsed.length !== 3
    || !Number.isSafeInteger(parsed[0]) || typeof parsed[1] !== "string" || typeof parsed[2] !== "string" || !parsed[2]) {
    throw new Error("INVALID_SESSION_CURSOR");
  }
  return parsed as SessionCatalogCursor;
}
export function encodeSessionCatalogCursor(item: Pick<SessionCatalogCursorPageDTO["items"][number], "pinned" | "updated_at" | "id">): string {
  return Buffer.from(JSON.stringify([item.pinned, item.updated_at, item.id])).toString("base64url");
}
/** Shared by the production Route and SQL-work tests. Row-value comparison seeks the full index tuple. */
export function sessionCatalogCursorQuery(where: string, params: readonly unknown[], limit: number, cursor?: SessionCatalogCursor) {
  const after = cursor ? " AND (s.pinned, s.updated_at, s.id) < (?, ?, ?)" : "";
  return {
    sql: "SELECT " + SESSION_METADATA_COLUMNS + SESSION_METADATA_FROM + where + after
      + " ORDER BY s.pinned DESC, s.updated_at DESC, s.id DESC LIMIT ?",
    params: [...params, ...(cursor ?? []), limit + 1],
  };
}
export function readSessionCatalogCursorPage(db: Database.Database, owner: string, where: string, params: readonly unknown[], limit: number, cursor?: SessionCatalogCursor): SessionCatalogCursorPageDTO {
  const query = sessionCatalogCursorQuery(where, params, limit, cursor);
  const rows = db.prepare(query.sql).all(...query.params) as SessionCatalogCursorPageDTO["items"];
  const has_more = rows.length > limit;
  const items = has_more ? rows.slice(0, limit) : rows;
  return { items, has_more, next_cursor: has_more ? encodeSessionCatalogCursor(items[items.length - 1]) : null, ...sessionCatalogVersion(db, owner) };
}
