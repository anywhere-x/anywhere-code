import { getDb } from "../db";
import { engineFailure } from "./engine/context";

/** A product panel owns side sessions as resources; the engine still sees independent mains. */
export function hostedSideChatIds(userId: string, hostSessionId: string): string[] {
  return (getDb().prepare("SELECT side_session_id FROM session_side_chats WHERE owner_user_id=? AND host_session_id=? AND state='active' ORDER BY side_session_id")
    .all(userId, hostSessionId) as Array<{ side_session_id: string }>).map(row => row.side_session_id);
}
export function deletedHostedSideChatIds(userId: string, hostSessionId: string): string[] {
  return (getDb().prepare("SELECT side_session_id FROM session_side_chats WHERE owner_user_id=? AND host_session_id=? AND state='deleted' ORDER BY side_session_id")
    .all(userId, hostSessionId) as Array<{ side_session_id: string }>).map(row => row.side_session_id);
}
export function isHostedSideChat(userId: string, hostSessionId: string, sideSessionId: string): boolean {
  return Boolean(getDb().prepare("SELECT 1 FROM session_side_chats WHERE owner_user_id=? AND host_session_id=? AND side_session_id=? AND state='active'").get(userId, hostSessionId, sideSessionId));
}
/** Whether this product session is registered as a Side Chat, regardless of lifecycle state. */
export function isSideChatSession(userId: string, sessionId: string): boolean {
  return Boolean(getDb().prepare("SELECT 1 FROM session_side_chats WHERE owner_user_id=? AND side_session_id=?").get(userId, sessionId));
}
export function isDeletedSideChat(userId: string, sideSessionId: string): boolean {
  return Boolean(getDb().prepare("SELECT 1 FROM session_side_chats r JOIN sessions h ON h.id=r.host_session_id AND h.owner_user_id=r.owner_user_id WHERE r.owner_user_id=? AND r.side_session_id=? AND r.state='deleted'").get(userId, sideSessionId));
}
export function sessionResourceClosurePending(userId: string, sessionId: string): boolean {
  return Boolean(getDb().prepare("SELECT 1 FROM session_resource_closures WHERE owner_user_id=? AND session_id=?").get(userId, sessionId));
}
/** Call while holding the host's resource/terminal lock, and recheck before the product commit. */
export function assertSideChatHost(userId: string, hostSessionId: string): void {
  const row = getDb().prepare("SELECT archived FROM sessions WHERE owner_user_id=? AND id=?").get(userId, hostSessionId) as { archived: number } | undefined;
  if (!row) engineFailure("SESSION_NOT_FOUND", "Side Chat host was not found", 404);
  if (row.archived) engineFailure("SESSION_ARCHIVED", "Archived sessions cannot create Side Chat resources");
  if (sessionResourceClosurePending(userId, hostSessionId)) engineFailure("SESSION_ARCHIVE_PENDING", "Session resource closure is pending; retry archive before creating new resources");
  if (getDb().prepare("SELECT 1 FROM session_side_chats WHERE owner_user_id=? AND side_session_id=?").get(userId, hostSessionId)) engineFailure("SIDE_CHAT_NESTING_FORBIDDEN", "A Side Chat cannot own another Side Chat", 400);
}
export function registerHostedSideChat(userId: string, hostSessionId: string, sideSessionId: string): void {
  assertSideChatHost(userId, hostSessionId);
  if (hostSessionId === sideSessionId) engineFailure("SIDE_CHAT_NESTING_FORBIDDEN", "A session cannot own itself", 400);
  const existing = getDb().prepare("SELECT owner_user_id,host_session_id,state FROM session_side_chats WHERE side_session_id=?").get(sideSessionId) as { owner_user_id: string; host_session_id: string; state: string } | undefined;
  if (existing) {
    if (existing.owner_user_id !== userId || existing.host_session_id !== hostSessionId) engineFailure("SIDE_CHAT_HOST_MISMATCH", "Side Chat resource ownership cannot be changed", 409);
    if (existing.state === "deleted") engineFailure("SESSION_DELETED", "This Side Chat was permanently deleted", 409);
    return;
  }
  if (!getDb().prepare("SELECT 1 FROM sessions WHERE id=? AND owner_user_id=?").get(sideSessionId, userId)) engineFailure("SESSION_NOT_FOUND", "Side Chat was not saved", 404);
  if (getDb().prepare("SELECT 1 FROM session_side_chats WHERE owner_user_id=? AND host_session_id=?").get(userId, sideSessionId)) engineFailure("SIDE_CHAT_NESTING_FORBIDDEN", "A host session cannot become a Side Chat", 400);
  getDb().prepare("INSERT INTO session_side_chats(side_session_id,owner_user_id,host_session_id,state,created_at) VALUES(?,?,?,'active',?)")
    .run(sideSessionId, userId, hostSessionId, new Date().toISOString());
}
