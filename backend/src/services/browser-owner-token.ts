import jwt from "jsonwebtoken";
import type { BrowserBindingScope } from "../../../contracts/browser-service";
import { parseProductToolsScope } from "./product-tools-scope";

/** Stable product-signed browser credential. No timestamp/expiry: lifetime follows the persisted bridge secret. */
export const BROWSER_OWNER_AUDIENCE = "anywhere-browser";
export function browserOwnerToken(userId: string, bridgeSecret: string, binding?: BrowserBindingScope): string {
  if (!userId || !bridgeSecret) throw new Error("Browser call is missing the account or bridge credential");
  const scope = binding === undefined ? undefined : parseProductToolsScope(binding);
  if (binding !== undefined && (!scope || scope.owner_user_id !== userId)) throw new Error("Browser credential requires a valid account session binding");
  // v1 remains discover-only. Only a captured, persisted session binding may mint callable v2 authority.
  return jwt.sign({ purpose: "browser-service", version: scope ? 2 : 1, ...(scope ? { binding: scope } : {}) }, bridgeSecret, {
    algorithm: "HS256",
    header: { alg: "HS256", typ: "anywhere-browser-service+jwt" },
    subject: userId,
    audience: BROWSER_OWNER_AUDIENCE,
    noTimestamp: true,
  });
}
