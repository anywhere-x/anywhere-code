import { SignJWT } from "jose";
import type { BrowserBindingScope } from "../../contracts/browser-service";

export function fixtureBinding(userId = "fixture-user", productSession = "product-s1", engineSession = "engine-s1", connection = "connection-1", product = "product-1"): BrowserBindingScope {
  return { owner_user_id: userId, connection_id: connection, product_id: product, product_session_id: productSession, engine_session_id: engineSession };
}
/** Independent fixture. Omit binding for the legacy discover-only credential. */
export function fixtureOwnerToken(secret: string, userId = "fixture-user", binding?: BrowserBindingScope) {
  return new SignJWT({ purpose: "browser-service", version: binding ? 2 : 1, ...(binding ? { binding } : {}) })
    .setProtectedHeader({ alg: "HS256", typ: "anywhere-browser-service+jwt" })
    .setSubject(userId).setAudience("anywhere-browser").sign(new TextEncoder().encode(secret));
}
