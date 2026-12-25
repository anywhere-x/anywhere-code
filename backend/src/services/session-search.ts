import type { SessionSearchHit } from "@anywhere-x/engine-sdk";
import { escapeXmlText, visibleProductMessage } from "./app-message";
import { randomUUID } from "node:crypto";
import { SESSION_METADATA_FROM, SESSION_PROJECT_ID } from "../db/session-catalog";
import { getDb } from "../db";
import { engineBackendServices } from "./engine/backend-context";
import { engineContextKey, engineFailure, type EngineContext, type TrustedEnginePrincipal } from "./engine/context";
import { mapWithConcurrency } from "./concurrency";
import type { SessionSearchItem, SessionSearchResponse } from "../../../contracts/session-search";

export function sessionDirectory(owner: string, offset: number, { id, projectId, lookup }: { id?: string; projectId?: string; lookup?: string } = {}) {
  // Side chats stay out of discovery. An explicit identity can address a live side of a live host.
  const explicit = id !== undefined || lookup !== undefined;
  const rows = getDb().prepare(`SELECT s.id AS session_id, b.connection_id, s.title, s.updated_at, p.title AS project_title,
      ${SESSION_PROJECT_ID} AS project_id, sc.host_session_id AS side_chat_host_id ${SESSION_METADATA_FROM}
    LEFT JOIN session_side_chats sc ON sc.side_session_id=s.id
    WHERE s.owner_user_id=? AND s.archived=0 ${id === undefined ? "" : "AND s.id=?"}
      ${lookup === undefined ? "" : "AND (s.id=? OR b.engine_session_id=?)"}
      ${projectId === undefined ? "" : `AND ${SESSION_PROJECT_ID}=?`}
      AND NOT EXISTS (SELECT 1 FROM session_resource_closures c WHERE c.owner_user_id=s.owner_user_id AND c.session_id=s.id)
      AND (sc.side_session_id IS NULL ${explicit ? `OR (sc.state='active' AND sc.owner_user_id=s.owner_user_id
        AND EXISTS (SELECT 1 FROM sessions h WHERE h.id=sc.host_session_id AND h.owner_user_id=s.owner_user_id AND h.archived=0
          AND NOT EXISTS (SELECT 1 FROM session_resource_closures c WHERE c.session_id=h.id AND c.owner_user_id=h.owner_user_id)))` : ""})
    ORDER BY s.updated_at DESC, s.id LIMIT 33 OFFSET ?`).all(owner, ...(id === undefined ? [] : [id]), ...(lookup === undefined ? [] : [lookup, lookup]), ...(projectId === undefined ? [] : [projectId]), offset) as
    Array<{ session_id: string; side_chat_host_id: string | null; connection_id: string | null; title: string | null; updated_at: string; project_title: string | null; project_id: string | null }>;
  const items = rows.slice(0, 32)
    .map(({ side_chat_host_id, ...row }) => ({ ...row, title: row.title ?? "", ...(side_chat_host_id ? { side_chat_host_id } : {}) }));
  return { items, next_offset: rows.length > 32 ? offset + 32 : null };
}

/** Translate Engine offsets into the text shown by the product, excluding the XML envelope. */
function visibleInputHit(hit: SessionSearchHit, raw: string, metadata: unknown, query: string, literal: boolean): SessionSearchHit | null {
  const message = visibleProductMessage(raw, metadata);
  if (!message) return literal ? hit : null;
  const escaped = query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(escaped, "iu").exec(message.text);
  if (!match) return null;
  const offset = [...message.text.slice(0, match.index)].length;
  const length = [...match[0]].length;
  const snippet_offset = Math.min(80, offset);
  const snippet = [...message.text].slice(offset - snippet_offset, offset + length + 80).join("");
  return { ...hit, snippet, snippet_offset, offset, length };
}

/** The directory chooses the scope. Never combine IDs from different deployments. */
export async function searchSessions(principal: TrustedEnginePrincipal, query: string, offset: number, signal?: AbortSignal, projectId?: string): Promise<SessionSearchResponse> {
  if (typeof query !== "string" || !query.trim() || [...query].length > 128 || !Number.isSafeInteger(offset) || offset < 0) {
    engineFailure("INVALID_ARGUMENT", "Expected search text and a nonnegative offset", 400);
  }
  const owner = principal.owner_user_id;
  const { items, next_offset } = sessionDirectory(owner, offset, { projectId });
  const { clients, resolver } = engineBackendServices();
  const groups = new Map<string, { context: EngineContext; ids: Map<string, string> }>();
  const contexts: EngineContext[] = [];
  const results = new Map<string, SessionSearchItem>();
  let unavailable = 0;
  for (const { session_id, title, project_id } of items) {
    results.set(session_id, { session_id, title, project_id, matches: [] });
    try {
      const context = resolver.resolveForSession(principal, { product_session_id: session_id, request_id: randomUUID() });
      if (context.target.scope !== "agent_session") engineFailure("ENGINE_BINDING_REQUIRED", "Missing session binding");
      const key = engineContextKey(context);
      const group = groups.get(key) ?? { context, ids: new Map<string, string>() };
      group.ids.set(context.target.engine_session_id, session_id);
      groups.set(key, group);
      contexts.push(context);
    } catch { unavailable++; }
  }
  const needle = query.trim();
  // The Engine searches stored text and caps each query at 128 code points.
  // Check the complete original query again after restoring the visible text.
  const encodedNeedle = [...escapeXmlText(needle)].slice(0, 128).join("");
  await mapWithConcurrency([...groups.values()], 4, async ({ context, ids }) => {
    signal?.throwIfAborted();
    try {
      const client = clients.get(context);
      const engineIds = [...ids.keys()];
      const { hits } = await client.searchSessions(engineIds, needle, { signal });
      const candidates = hits.map(hit => ({ hit, literal: true }));
      if (encodedNeedle !== needle) {
        const alternate = await client.searchSessions(engineIds, encodedNeedle, { signal });
        const keyOf = (hit: SessionSearchHit) => JSON.stringify([hit.session_id, hit.item_id]);
        const found = new Set(hits.map(keyOf));
        for (const hit of alternate.hits) {
          if (hit.kind !== "input" || found.has(keyOf(hit))) continue;
          candidates.push({ hit, literal: false });
        }
      }
      const runs = new Map<string, ReturnType<typeof client.readSessionTimeline>>();
      const missing = new Set<string>();
      const visible = await mapWithConcurrency(candidates, 2, async ({ hit, literal }) => {
        if (hit.kind !== "input") return hit;
        signal?.throwIfAborted();
        const key = JSON.stringify([hit.session_id, hit.run_id]);
        let detail = runs.get(key);
        if (!detail) {
          detail = client.readSessionTimeline(hit.session_id, { run_id: hit.run_id, signal });
          runs.set(key, detail);
        }
        try {
          const { items } = await detail;
          const row = items.find(item => item.item_id === hit.item_id);
          const raw = (row?.input as { text?: unknown } | undefined)?.text;
          if (typeof raw === "string") return visibleInputHit(hit, raw, row?.metadata, needle, literal);
        } catch {
          signal?.throwIfAborted();
        }
        missing.add(hit.session_id);
        return null;
      });
      unavailable += missing.size;
      for (const hit of visible) {
        if (!hit) continue;
        const id = ids.get(hit.session_id);
        if (id) results.get(id)!.matches.push({ run_id: hit.run_id, item_id: hit.item_id, kind: hit.kind,
          snippet: hit.snippet, snippet_offset: hit.snippet_offset, offset: hit.offset, length: hit.length });
      }
    } catch { signal?.throwIfAborted(); unavailable += ids.size; }
  });
  for (const context of contexts) clients.assert(context);
  const titleNeedle = needle.toLowerCase();
  return { items: [...results.values()].filter(item => (item.matches.length || item.title.toLowerCase().includes(titleNeedle))
    && sessionDirectory(owner, 0, { id: item.session_id, projectId }).items.length), next_offset, unavailable };
}
