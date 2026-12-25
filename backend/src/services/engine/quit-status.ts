/**
 * Quit-status authority: how many sessions are still working on this computer's built-in local Engine.
 * Only product sessions bound to a `builtin_local` connection count (remote Engines are other computers' work).
 * Side chats are ordinary sessions with their own bindings, so they are included; subagents are covered by the
 * engine's session summary.working, which aggregates the main agent and its children in one committed read.
 * The engine's private database is never opened: statuses come from the SDK's batched session-status read,
 * routed per owner/connection/product through the same captured connection contexts business requests use.
 * Any unreadable group, missing item or malformed summary makes the whole answer unknown (null), never 0.
 */
import { getDb } from "../../db";
import { mapWithConcurrency } from "../concurrency";
import { engineBackendServices } from "./backend-context";
import { type EngineContext, type TrustedEnginePrincipal } from "./context";

/** The engine's status read accepts at most 200 session ids per request (MAX_STATUS_SESSIONS). */
export const QUIT_STATUS_BATCH_SIZE = 200;
/** Same bounded parallelism the product status route uses for its engine batches. */
const QUIT_STATUS_BATCH_CONCURRENCY = 4;
/** The desktop parent waits 3s for this answer; every engine call must finish (or fail) inside that budget. */
const QUIT_STATUS_READ_TIMEOUT_MS = 2_000;

interface LocalSessionRow { owner_user_id: string; connection_id: string; product_id: string; engine_session_id: string }

/** One SQL snapshot: every non-archived bound session on an active built-in local connection, all owners,
 * deduplicated by the engine identity the status read actually addresses. No per-session resolver round trip. */
function localWorkingCandidates(): LocalSessionRow[] {
  const rows = getDb().prepare(
    `SELECT DISTINCT b.owner_user_id, b.connection_id, b.product_id, b.engine_session_id
     FROM engine_session_bindings b
     JOIN sessions s ON s.id = b.product_session_id AND s.owner_user_id = b.owner_user_id
     JOIN engine_connections c ON c.connection_id = b.connection_id AND c.owner_user_id = b.owner_user_id
     WHERE c.kind = 'builtin_local' AND c.state = 'active' AND s.archived = 0
     ORDER BY b.owner_user_id, b.connection_id, b.engine_session_id`,
  ).all() as LocalSessionRow[];
  return rows;
}

/**
 * Count working sessions from the engines' committed summaries. Returns null when any part of the local
 * picture could not be read: an unavailable connection or credential, a failed batch, a missing item or a
 * malformed summary is unknown, not idle. Archived sessions are excluded by the selection (engine
 * close_active settles their runs atomically); an engine-side archived or not_found answer for a bound
 * active session is a binding inconsistency and also keeps the answer unknown.
 */
export async function readLocalWorkingCount(): Promise<number | null> {
  try {
    const rows = localWorkingCandidates();
    if (!rows.length) return 0;
    const backend = engineBackendServices();
    // Group by [owner, connection_id, product_id] first (the SQL DISTINCT already deduplicated engine ids
    // within each group); each group resolves its connection and captures its context exactly once.
    const grouped = new Map<string, { owner: string; connectionId: string; productId: string; engineIds: string[] }>();
    for (const row of rows) {
      const key = JSON.stringify([row.owner_user_id, row.connection_id, row.product_id]);
      const group = grouped.get(key) ?? { owner: row.owner_user_id, connectionId: row.connection_id, productId: row.product_id, engineIds: [] };
      group.engineIds.push(row.engine_session_id);
      grouped.set(key, group);
    }
    const groups: { context: EngineContext; engineIds: string[] }[] = [];
    for (const { owner, connectionId, productId, engineIds } of grouped.values()) {
      // Re-read the connection from the store so credentials/endpoint policy come from the same authorized
      // snapshot business requests use; refuse anything that is not an active, credentialed builtin_local.
      const connection = backend.store.connection(owner, connectionId);
      if (!connection || connection.kind !== "builtin_local" || connection.state !== "active"
        || !connection.credential_configured || !connection.credential_ref
        || connection.product_id !== productId) return null;
      const principal: TrustedEnginePrincipal = Object.freeze({
        owner_user_id: owner, authentication_mode: "trusted_local_single_user", principal_epoch: "1",
      });
      const context = backend.resolver.resolveForNewSession(principal, {
        connection_id: connectionId, window_id: "quit-status", selection_revision: "1", request_id: "quit-status",
      });
      groups.push({ context, engineIds });
    }
    // One deadline for the whole query: after it fires every remaining group/batch aborts instead of
    // continuing to walk the full history.
    const deadline = AbortSignal.timeout(QUIT_STATUS_READ_TIMEOUT_MS);
    const counts = await mapWithConcurrency(groups, QUIT_STATUS_BATCH_CONCURRENCY, async ({ context, engineIds }) => {
      const batches: string[][] = [];
      for (let i = 0; i < engineIds.length; i += QUIT_STATUS_BATCH_SIZE) batches.push(engineIds.slice(i, i + QUIT_STATUS_BATCH_SIZE));
      // The scoped client re-asserts the captured connection before dialing and inside its auth injector;
      // the direct SDK call keeps the timeout effective (the request facade drops options).
      const client = backend.clients.get(context);
      let working = 0;
      await mapWithConcurrency(batches, QUIT_STATUS_BATCH_CONCURRENCY, async batch => {
        deadline.throwIfAborted();
        const reply = await client.readSessionStatuses(batch, { signal: deadline });
        backend.clients.assert(context);
        if (!Array.isArray(reply.items)) throw new Error("invalid engine status response");
        const byId = new Map(reply.items.map(item => [item.session_id, item]));
        for (const id of batch) {
          const item = byId.get(id);
          if (!item || item.result !== "ok" || item.lifecycle !== "active") {
            throw new Error("bound local session has no committed active status");
          }
          if (typeof item.summary?.working !== "boolean") throw new Error("engine status summary is missing working");
          if (item.summary.working) working += 1;
        }
      });
      return working;
    });
    return counts.reduce((total, count) => total + count, 0);
  } catch {
    // Any unreadable part of the local picture keeps the whole answer unknown; the parent asks the user.
    return null;
  }
}
