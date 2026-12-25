import type { AnywhereClient } from "@anywhere-x/engine-sdk";
import { mapWithConcurrency } from "./concurrency";
import { engineBackendServices } from "./engine/backend-context";
import type { EngineContext, TrustedEnginePrincipal } from "./engine/context";
import { sessionDirectory } from "./session-search";

/** Each cursor belongs to one session's child directory, independent of list_sessions pagination. */
export async function readSubagentDirectory(client: AnywhereClient, sessionId: string, after?: string, limit = 20) {
  const page = await client.readSessionSubagents(sessionId, { after, limit });
  if ("reset" in page) return { reset: page.reset, items: null };
  const items = page.items.map(({ agent_id, name, label, status, last_title, last_outcome, suspended, awaits_product, last_reason, result_preview }) => ({
    agent_id, name, status,
    ...(label && label !== name ? { label } : {}), ...(last_title ? { last_title } : {}),
    ...(last_outcome ? { last_outcome } : {}), ...(suspended ? { suspended } : {}),
    ...(awaits_product !== undefined ? { awaits_product } : {}), ...(last_reason ? { last_reason } : {}),
    ...(result_preview ? { result_preview } : {}),
  }));
  return { items, ...(page.after ? { next: { after: page.after, limit } } : {}) };
}

export async function listSessionsWithAgents(principal: TrustedEnginePrincipal, requestId: string, offset: number, projectId?: string) {
  const owner = principal.owner_user_id;
  const page = sessionDirectory(owner, offset, { projectId });
  const { resolver, clients } = engineBackendServices();
  const bindings: EngineContext[] = [];
  const rows = await mapWithConcurrency(page.items, 4, async row => {
    const id = row.session_id;
    const summary = { session_id: id, title: row.title, ...(row.project_title ? { project_title: row.project_title } : {}) };
    try {
      const context = resolver.resolveForSession(principal, { product_session_id: id, request_id: requestId });
      if (context.target.scope !== "agent_session") throw new Error("Missing session binding");
      const directory = await readSubagentDirectory(clients.get(context), context.target.engine_session_id, undefined, 5);
      bindings.push(context);
      const subagents = directory.items?.map(({ agent_id, name, status, last_title, last_outcome, awaits_product }) =>
        ({ agent_id, name, status, last_title, last_outcome, ...(awaits_product ? { awaits_product } : {}) })) ?? null;
      return { ...summary, subagents, ...("next" in directory && directory.next ? { subagents_next: directory.next } : {}) };
    } catch {
      return { ...summary, subagents: null };
    }
  });
  for (const binding of bindings) clients.assert(binding);
  const items = rows.filter(row => sessionDirectory(owner, 0, { id: row.session_id, projectId }).items.length);
  return { items, ...(page.next_offset !== null ? { next_offset: page.next_offset } : {}) };
}
