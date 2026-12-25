/** Product-owned callback authority. The signed tuple is produced from an authorized, persisted session binding. */
import { createHash } from "node:crypto";
import { getDb } from "../db";
import type { EngineContext } from "./engine/context";
export const PRODUCT_TOOLS_SCOPE_FIELDS = ["owner_user_id", "connection_id", "product_id", "product_session_id", "engine_session_id"] as const;
export type ProductToolsScope = Readonly<Record<typeof PRODUCT_TOOLS_SCOPE_FIELDS[number], string>>;
export function parseProductToolsScope(value: unknown): ProductToolsScope | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== PRODUCT_TOOLS_SCOPE_FIELDS.length || Object.keys(row).some(key => !(PRODUCT_TOOLS_SCOPE_FIELDS as readonly string[]).includes(key))) return undefined;
  if (!PRODUCT_TOOLS_SCOPE_FIELDS.every(key => typeof row[key] === "string" && Boolean((row[key] as string).trim()) && (row[key] as string).length <= 256 && !Array.from(row[key] as string).some(char => { const code = char.charCodeAt(0); return code <= 31 || code === 127; }))) return undefined;
  return Object.freeze(Object.fromEntries(PRODUCT_TOOLS_SCOPE_FIELDS.map(key => [key, row[key]]))) as ProductToolsScope;
}
export function productToolsScopeKey(scope: ProductToolsScope | undefined): string {
  return scope ? createHash("sha256").update(JSON.stringify(PRODUCT_TOOLS_SCOPE_FIELDS.map(key => scope[key]))).digest("hex") : "catalogue";
}
export function productToolsBindingExists(scope: ProductToolsScope, mainAgentId?: string): boolean {
  return Boolean(getDb().prepare(`SELECT 1 FROM engine_session_bindings b
    JOIN sessions s ON s.id=b.product_session_id AND s.owner_user_id=b.owner_user_id
    JOIN engine_connections c ON c.connection_id=b.connection_id AND c.owner_user_id=b.owner_user_id
    WHERE b.owner_user_id=? AND b.connection_id=? AND b.product_id=?
      AND b.product_session_id=? AND b.engine_session_id=?
      AND c.product_id=b.product_id AND c.state='active'
      ${mainAgentId === undefined ? "" : "AND b.main_agent_id=?"}`).get(...PRODUCT_TOOLS_SCOPE_FIELDS.map(key => scope[key]), ...(mainAgentId === undefined ? [] : [mainAgentId])));
}
export function captureProductToolsScope(owner: string, context: EngineContext | undefined): ProductToolsScope | undefined {
  // Context-free catalogue previews may list the schema, but their credential can never execute a callback.
  if (!context) return undefined;
  if (context.principal.owner_user_id !== owner || context.target.scope !== "agent_session") throw Object.assign(new Error("Product question callbacks require an authorized persisted session binding"), { code: "PRODUCT_TOOLS_SCOPE_REQUIRED", status: 409, retryable: false });
  const scope = parseProductToolsScope({ owner_user_id: owner, connection_id: context.connection.connection_id, product_id: context.connection.product_id, product_session_id: context.target.product_session_id, engine_session_id: context.target.engine_session_id });
  if (!scope || !productToolsBindingExists(scope)) throw Object.assign(new Error("Product question callback binding is unavailable"), { code: "PRODUCT_TOOLS_SCOPE_UNAVAILABLE", status: 409, retryable: false });
  return scope;
}
export function productToolsCallerMatches(scope: ProductToolsScope, owner: string, meta: Record<string, unknown>): boolean {
  if (scope.owner_user_id !== owner || meta.session_id !== scope.engine_session_id) return false;
  // Optional body metadata may only agree; it cannot select or replace the signed authority.
  if (PRODUCT_TOOLS_SCOPE_FIELDS.some(key => meta[key] !== undefined && meta[key] !== scope[key])) return false;
  if (meta.scope !== undefined) {
    const supplied = parseProductToolsScope(meta.scope);
    if (!supplied || productToolsScopeKey(supplied) !== productToolsScopeKey(scope)) return false;
  }
  return typeof meta.agent_id === "string" && productToolsBindingExists(scope, meta.agent_id);
}
