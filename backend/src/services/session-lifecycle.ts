import { randomUUID } from "node:crypto";
import type { OfflineRemovalOffer, RemovedSessionReferences, RemoveSessionReferenceRequest } from "../../../contracts/session-catalog";
import { getDb } from "../db";
import { getClient } from "./engine/connection";
import { engineFailure } from "./engine/context";
import { currentEngineRequest } from "./engine/request-context";
import { closeSessionTerminals, withSessionTerminalLock } from "./session-terminals";
import { destroyDesktopBrowser, restoreDesktopBrowser, suspendDesktopBrowser } from "./browser-settings";
import { deletedHostedSideChatIds, hostedSideChatIds, isDeletedSideChat, isSideChatSession } from "./side-chat-registry";
import { deleteStandaloneWorkspaceReceipt } from "./standalone-workspace";

function resourceCleanup(closed: readonly string[], deleted: readonly string[]) {
  return { closed_session_ids: [...new Set(closed)], deleted_side_chat_ids: [...new Set(deleted)] };
}
export type SessionResourceCleanup = ReturnType<typeof resourceCleanup>;
export function mergeSessionResourceCleanup(items: readonly (SessionResourceCleanup | undefined)[]): SessionResourceCleanup {
  return resourceCleanup(items.flatMap(item => item?.closed_session_ids ?? []), items.flatMap(item => item?.deleted_side_chat_ids ?? []));
}

function ownedSession(sessionId: string, userId: string): { archived: number } {
  const row = getDb().prepare("SELECT archived FROM sessions WHERE id=? AND owner_user_id=?")
    .get(sessionId, userId) as { archived: number } | undefined;
  if (!row) engineFailure("SESSION_NOT_FOUND", "Session not found", 404);
  return row;
}
const lifecycleKey = (sessionId: string) => `internal.session_lifecycle_request.v1:${sessionId}`;
type LifecycleRequest = { requestId: string; target: string } & (
  { archived: boolean; force?: true; offline?: { confirmation: string; bindingRevision: string; connectionRevision: string } } | { operation: "delete"; confirmed: boolean }
);
const readLifecycleRequest = (sessionId: string, userId: string): LifecycleRequest | undefined => {
  const row = getDb().prepare("SELECT value FROM settings WHERE owner_user_id=? AND key=?")
    .get(userId, lifecycleKey(sessionId)) as { value: string } | undefined;
  return row && JSON.parse(row.value) as LifecycleRequest;
};
function clearLifecycleRequest(sessionId: string, userId: string): void {
  getDb().prepare("DELETE FROM settings WHERE owner_user_id=? AND key=?").run(userId, lifecycleKey(sessionId));
}
function writeLifecycleRequest(sessionId: string, userId: string, request: LifecycleRequest): void {
  getDb().prepare(`INSERT INTO settings (owner_user_id,key,value,updated_at) VALUES (?,?,?,?)
    ON CONFLICT(owner_user_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
    .run(userId, lifecycleKey(sessionId), JSON.stringify(request), new Date().toISOString());
}

function lifecycleTarget(sessionId: string) {
  const scope = currentEngineRequest();
  const context = scope?.sessions.get(sessionId);
  if (!scope || !context || context.target.scope !== "agent_session") {
    engineFailure(scope?.unavailableSessions?.get(sessionId) ?? "ENGINE_BINDING_REQUIRED", "Session was not authorized at request entry");
  }
  scope.clients.assert(context);
  const { connection_id, product_id, engine_session_id } = context.target;
  return { scope, context, bindingRevision: context.target.binding_revision, target: JSON.stringify([connection_id, product_id, engine_session_id]) };
}

function reserveClosure(sessionId: string, userId: string): void {
  getDb().prepare("INSERT OR IGNORE INTO session_resource_closures(session_id,owner_user_id,phase) VALUES(?,?,'requested')").run(sessionId, userId);
}
// Cleanup failures are diagnostic only. Never log a device response or mark an
// unconfirmed resource deleted. Permanent deletion still requires full cleanup.
async function tryArchiveCleanup(resource: string, action: () => Promise<void>): Promise<void> {
  try { await action(); }
  catch { console.warn(`Archive cleanup incomplete: ${resource}`); }
}

/** Only registered product resources are captured, each through its own authorized SDK binding.
 * A new side created before this host lock was acquired is resolved by the same middleware factory. */
async function deleteHostedSideChats(hostId: string, userId: string, mode: "archive" | "delete"): Promise<void> {
  async function remove(sideId: string) {
    const scope = currentEngineRequest();
    if (scope) {
      if (!scope.captureHostedSideSession) engineFailure("ENGINE_BINDING_REQUIRED", "Side Chat cleanup requires the registry-backed context factory");
      scope.captureHostedSideSession(hostId, sideId);
    }
    await withSessionTerminalLock(sideId, userId, async () => {
      if (isDeletedSideChat(userId, sideId)) return;
      if (hostedSideChatIds(userId, sideId).length) engineFailure("SIDE_CHAT_NESTING_FORBIDDEN", "Nested Side Chat resource ownership is invalid", 409);
      // This is the first half of a removal the user already confirmed (deleting the side chat, or
      // archiving its host, whose whole-session wind-down AR-15 covers the hosted side chats too),
      // not an archive the user asked to check first: a side chat still running is wound down here.
      await archiveLocked(sideId, userId, true, undefined, true);
      await deleteArchivedLocked(sideId, userId);
    });
  }
  for (const sideId of hostedSideChatIds(userId, hostId)) {
    if (mode === "archive") await tryArchiveCleanup("side chat", () => remove(sideId));
    else await remove(sideId);
  }
}

/** What the engine reported when it refused an archive that only checks (SK-07): the session's
 * activity, the pending-response count and the queued input count, exactly as the engine sent them. */
export interface ArchiveBlockedDetails { activity: "idle" | "running"; pending_block_count: number; queued_input_count: number }
/** The engine still has work in this session. Nothing was stopped; the caller decides whether to ask again with a confirmed wind-down. */
export class ArchiveBlockedError extends Error {
  constructor(readonly code: string, readonly status: number, readonly details: ArchiveBlockedDetails) {
    super("The session still has work");
  }
}

export class OfflineArchiveError extends Error implements OfflineRemovalOffer {
  constructor(readonly code: string, readonly status: number, readonly retryable: boolean, readonly removal_confirmation_id: string) {
    super("Engine unavailable; archive not confirmed");
  }
}

/** A separate, explicitly confirmed product operation. Never contact the engine or device. */
export async function removeSessionReference(userId: string, input: RemoveSessionReferenceRequest): Promise<RemovedSessionReferences> {
  const { id, removal_confirmation_id } = input;
  const scope = currentEngineRequest();
  if (!scope || scope.principal.owner_user_id !== userId) engineFailure("ENGINE_OWNER_MISMATCH", "Account changed", 403);
  return withSessionTerminalLock(id, userId, async () => {
    const db = getDb();
    return db.transaction(() => {
      const host = ownedSession(id, userId);
      const request = readLifecycleRequest(id, userId);
      const binding = scope.store.session(userId, id);
      if (host.archived || isSideChatSession(userId, id) || !request || !("archived" in request) || !request.archived
        || !request.offline || request.offline.confirmation !== removal_confirmation_id || !binding
        || request.target !== JSON.stringify([binding.connection_id, binding.product_id, binding.engine_session_id])
        || request.offline.bindingRevision !== binding.binding_revision
        || request.offline.connectionRevision !== scope.store.connection(userId, binding.connection_id)?.connection_revision) {
        engineFailure("SESSION_REMOVAL_STALE", "Local removal is not confirmed for this archive attempt");
      }
      const sides = hostedSideChatIds(userId, id);
      db.prepare("DELETE FROM session_side_chats WHERE owner_user_id=? AND host_session_id=?").run(userId, id);
      for (const sessionId of [...sides, id]) removeProductRecord(userId, sessionId);
      return { id, removed_side_chat_ids: sides };
    }).immediate();
  });
}

function removeProductRecord(userId: string, sessionId: string) {
  const db = getDb();
  db.prepare("DELETE FROM terminals WHERE session_id=? AND owner_user_id=?").run(sessionId, userId);
  db.prepare("DELETE FROM engine_session_bindings WHERE product_session_id=? AND owner_user_id=?").run(sessionId, userId);
  db.prepare("DELETE FROM sessions WHERE id=? AND owner_user_id=?").run(sessionId, userId);
  deleteStandaloneWorkspaceReceipt(db, userId, sessionId);
  clearLifecycleRequest(sessionId, userId);
}

/** Use one durable identity until the engine and product finish the same archive or restore.
 *
 * An archive first only checks the engine's preconditions (SK-07, AR-01): the product never winds a
 * session down on its own. `force` is the user's explicit confirmation to stop the session's execution
 * and abandon its background-result tracking, and only then does the request carry `close_active`
 * (AR-15). The confirmed retry is a new request: a check that was refused left nothing to confirm. */
async function archiveLocked(sessionId: string, userId: string, archived: boolean, commit?: () => void, force = false): Promise<SessionResourceCleanup | undefined> {
  const current = ownedSession(sessionId, userId);
  const { scope, context, bindingRevision, target } = lifecycleTarget(sessionId);
  const db = getDb();
  let pending = readLifecycleRequest(sessionId, userId);
  if (pending && pending.target !== target) {
    engineFailure("ENGINE_CONTEXT_STALE", "Pending lifecycle request belongs to a different Engine session");
  }
  if (pending && "operation" in pending) {
    if (archived && current.archived) {
      commit?.();
      const deleted = deletedHostedSideChatIds(userId, sessionId);
      return resourceCleanup([sessionId, ...deleted], deleted);
    }
    engineFailure("SESSION_ARCHIVE_PENDING", "Retry the pending deletion before changing archive state");
  }
  if (pending && pending.archived !== archived) {
    engineFailure("SESSION_ARCHIVE_PENDING", "Retry the pending archive or restore before changing direction");
  }
  // A retry of a refused archive is a new archive attempt: its earlier request id was cleared with the refusal.
  if (pending && archived && force && !pending.force) {
    const operation = { requestId: randomUUID(), archived, force, target };
    db.transaction(() => { writeLifecycleRequest(sessionId, userId, operation); reserveClosure(sessionId, userId); })();
    pending = operation;
  }
  if (!pending && Boolean(current.archived) === archived) {
    commit?.();
    if (!archived) return undefined;
    await deleteHostedSideChats(sessionId, userId, "archive");
    const deleted = deletedHostedSideChatIds(userId, sessionId);
    return resourceCleanup([sessionId, ...deleted], deleted);
  }
  if (!pending) {
    const operation = { requestId: randomUUID(), archived, ...(archived && force ? { force: true as const } : {}), target };
    db.transaction(() => {
      writeLifecycleRequest(sessionId, userId, operation);
      if (archived) reserveClosure(sessionId, userId);
    })();
    pending = operation;
  }

  if (pending.offline) {
    // A new attempt invalidates the old prompt but keeps the engine idempotency key.
    pending = { requestId: pending.requestId, archived, target, ...("force" in pending && pending.force ? { force: true as const } : {}) };
    writeLifecycleRequest(sessionId, userId, pending);
  }
  const client = getClient(userId);
  const request = { session_id: sessionId, request_id: pending.requestId };
  const closeActive = archived && "force" in pending && pending.force === true;
  try {
    if (archived) await client.archiveSessionNext(closeActive ? { ...request, close_active: true } : request);
    else await client.restoreSession(request);
  } catch (error) {
    const { code, status: httpStatus, retryable } = error as { code?: string; status?: number; retryable?: boolean };
    if (archived && code && ["ENGINE_UNAVAILABLE", "ENGINE_UNREACHABLE", "ENGINE_TIMEOUT"].includes(code)
      && !isSideChatSession(userId, sessionId)) {
      scope.clients.assert(context);
      const offline = { confirmation: randomUUID(), bindingRevision, connectionRevision: context.connection.connection_revision };
      writeLifecycleRequest(sessionId, userId, { ...pending, offline });
      throw new OfflineArchiveError(code, httpStatus ?? 503, retryable ?? false, offline.confirmation);
    }
    if (archived && code === "ARCHIVE_BLOCKED") {
      db.transaction(() => {
        clearLifecycleRequest(sessionId, userId);
        db.prepare("DELETE FROM session_resource_closures WHERE session_id=? AND owner_user_id=? AND phase='requested'")
          .run(sessionId, userId);
      })();
      // The engine refused and stopped nothing. Hand the caller the blockers it stated so the
      // user can decide whether to confirm the wind-down; the details are the engine's, never inferred.
      if (!closeActive && httpStatus !== undefined) throw new ArchiveBlockedError(code, httpStatus, (error as { archiveDetails?: ArchiveBlockedDetails }).archiveDetails!);
    }
    if (archived || code !== "SESSION_NOT_FOUND") throw error;
    // Earlier product versions could mark a session archived while the engine kept it hot.
    const status = await client.readSessionStatuses([sessionId]);
    if (!status.items.some(item => item.session_id === sessionId && item.result === "ok" && item.lifecycle === "active")) throw error;
  }
  if (!archived) await restoreDesktopBrowser(sessionId, { required: true });
  scope.clients.assert(context);
  // Commit the lifecycle independently of any device or side-chat cleanup.
  db.transaction(() => {
    if (commit) commit();
    else {
      const result = db.prepare("UPDATE sessions SET archived=? WHERE id=? AND owner_user_id=?").run(archived ? 1 : 0, sessionId, userId);
      if (!result.changes) engineFailure("SESSION_NOT_FOUND", "Session not found", 404);
    }
    db.prepare("DELETE FROM session_resource_closures WHERE session_id=? AND owner_user_id=?").run(sessionId, userId);
    clearLifecycleRequest(sessionId, userId);
  })();
  if (!archived) return undefined;
  await Promise.all([
    tryArchiveCleanup("terminal", () => closeSessionTerminals(sessionId, userId)),
    tryArchiveCleanup("browser", () => suspendDesktopBrowser(sessionId, { required: true })),
    tryArchiveCleanup("side chats", () => deleteHostedSideChats(sessionId, userId, "archive")),
  ]);
  const deleted = deletedHostedSideChatIds(userId, sessionId);
  return resourceCleanup([sessionId, ...deleted], deleted);
}

/** Serialize engine confirmation, all panel resource cleanup and the product commit. */
export async function updateSessionArchive(sessionId: string, userId: string, archived: boolean, commit?: () => void, force = false): Promise<SessionResourceCleanup | undefined> {
  return withSessionTerminalLock(sessionId, userId, () => {
    // Host cleanup may have deleted this side while the request waited for the lock.
    if (archived && isDeletedSideChat(userId, sessionId)) return Promise.resolve(resourceCleanup([sessionId], [sessionId]));
    return archiveLocked(sessionId, userId, archived, commit, force);
  });
}

async function deleteArchivedLocked(sessionId: string, userId: string): Promise<void> {
  if (!ownedSession(sessionId, userId).archived) engineFailure("SESSION_NOT_ARCHIVED", "Archive the session before permanently deleting it", 400);
  const { scope, context, target } = lifecycleTarget(sessionId);
  let pending = readLifecycleRequest(sessionId, userId);
  if (pending && "archived" in pending) {
    engineFailure("SESSION_ARCHIVE_PENDING", "Retry the pending archive or restore before deleting the session");
  }
  if (pending && pending.target !== target) {
    engineFailure("ENGINE_CONTEXT_STALE", "Pending deletion belongs to a different Engine session");
  }
  const db = getDb();
  if (!pending) {
    const operation = { operation: "delete" as const, requestId: randomUUID(), target, confirmed: false };
    db.transaction(() => {
      writeLifecycleRequest(sessionId, userId, operation);
      reserveClosure(sessionId, userId);
    })();
    pending = operation;
  }
  if (!pending.confirmed) {
    const request = { session_id: sessionId, request_id: pending.requestId };
    try {
      const result = await getClient(userId).deleteSession(request);
      if (result?.status !== "deleted" || result.session_id !== sessionId || result.request_id !== request.request_id) {
        engineFailure("ENGINE_PROTOCOL", "Engine did not confirm permanent deletion", 502);
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "ARCHIVE_DELETE_DISABLED" || code === "SESSION_NOT_ARCHIVED") {
        db.transaction(() => {
          clearLifecycleRequest(sessionId, userId);
          db.prepare("DELETE FROM session_resource_closures WHERE session_id=? AND owner_user_id=? AND phase='requested'")
            .run(sessionId, userId);
        })();
      }
      throw error;
    }
    writeLifecycleRequest(sessionId, userId, { ...pending, confirmed: true });
  }
  await closeSessionTerminals(sessionId, userId);
  await destroyDesktopBrowser(sessionId, { required: true });
  await deleteHostedSideChats(sessionId, userId, "delete");
  scope.clients.assert(context);
  db.transaction(() => {
    db.prepare("DELETE FROM session_side_chats WHERE host_session_id=? AND owner_user_id=?").run(sessionId, userId);
    db.prepare("UPDATE session_side_chats SET state='deleted' WHERE side_session_id=? AND owner_user_id=?").run(sessionId, userId);
    removeProductRecord(userId, sessionId);
  })();
}

/** Only confirmed engine deletion permits removing product metadata; side tombstones are receipts. */
export async function deleteArchivedSession(sessionId: string, userId: string): Promise<void> {
  await withSessionTerminalLock(sessionId, userId, async () => {
    if (isDeletedSideChat(userId, sessionId)) return;
    await deleteArchivedLocked(sessionId, userId);
  });
}
