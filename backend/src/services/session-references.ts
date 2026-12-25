import { createHash } from "node:crypto";
import { engineFailure } from "./engine/context";
import { productToolsScopeKey, type ProductToolsScope } from "./product-tools-scope";
import type { ReadOptions } from "./session-reading";

// Coordinates only. Looking up a reference does not bypass the normal target ownership checks.
type Position = { kind: "read"; options: ReadOptions } | { kind: "interrupt"; runId: string };
const positions = new Map<string, { caller: string; sessionId: string; position: Position }>();

export function sessionReference(scope: ProductToolsScope, sessionId: string, position: Position) {
  const entry = { caller: productToolsScopeKey(scope), sessionId, position };
  const key = createHash("sha256").update(JSON.stringify(entry)).digest("base64url").slice(0, 16);
  positions.delete(key);
  positions.set(key, entry);
  if (positions.size > 4096) positions.delete(positions.keys().next().value!);
  return key;
}

export function resolveSessionReference(scope: ProductToolsScope, key: string) {
  const entry = positions.get(key);
  if (!entry || entry.caller !== productToolsScopeKey(scope)) {
    engineFailure("REFERENCE_EXPIRED", "Refresh the original search or read to obtain a new reference");
  }
  return entry;
}
