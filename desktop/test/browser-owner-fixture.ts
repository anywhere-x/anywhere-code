import { encodeBrowserCredential } from "@anywhere-code/browser-credential";
import type { BrowserBindingScope } from "../../contracts/browser-service";

export function fixtureBinding(userId = "fixture-user", productSession = "product-s1", engineSession = "engine-s1", connection = "connection-1", product = "product-1"): BrowserBindingScope {
  return { owner_user_id: userId, connection_id: connection, product_id: product, product_session_id: productSession, engine_session_id: engineSession };
}
/** The credential the product backend issues. `_secret` is accepted so existing call sites keep their
 *  shape, and ignored on purpose: the credential no longer depends on any per-launch bridge secret. */
export function fixtureOwnerToken(_secret: string, userId = "fixture-user", binding?: BrowserBindingScope) {
  return Promise.resolve(encodeBrowserCredential(userId, binding).slice("Bearer ".length));
}
