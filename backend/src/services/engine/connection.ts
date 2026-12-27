/** Engine access uses request-captured immutable contexts. Historical singleton credentials are read-only evidence. */
import { AnywhereClient, jwtAuth } from "@anywhere-x/engine-sdk";
import { productConfig } from "../../config";
import { getDb } from "../../db";
import { ENGINE_SDK_TIMEOUT_MS } from "./http-timeout";
import { requestEngineClient } from "./request-context";
import { engineFailure } from "./context";
export { ENGINE_SDK_TIMEOUT_MS };
export { EngineNotRegisteredError } from "./errors";
import { EngineNotRegisteredError } from "./errors";

export interface ProductCredentials { productId: string; privateKeyPem: string; engineUrl: string }
/** Host startup configuration only. Business requests never choose their target from this global value. */
export function engineBaseUrl(): string { return productConfig.engineUrl.replace(/\/+$/, ""); }
/** Historical read surface retained for offline evidence/status. It does not import or bind historical sessions. */
export function readCredentials(): ProductCredentials | null {
  const row = getDb().prepare("SELECT product_code, private_key, engine_url FROM product_credentials WHERE id = 1").get() as { product_code: string; private_key: string; engine_url: string } | undefined;
  return row?.product_code && row.private_key ? { productId: row.product_code, privateKeyPem: row.private_key, engineUrl: row.engine_url } : null;
}
/** Runtime writes to the old plaintext singleton/history are forbidden; use the encrypted connection directory. */
export function saveCredentials(_creds: ProductCredentials): never { return engineFailure("ENGINE_LEGACY_PROTECTED", "Legacy credentials require an authorized offline migration"); }
export function backupCredentials(_creds: ProductCredentials): never { return engineFailure("ENGINE_LEGACY_PROTECTED", "Legacy credentials require an authorized offline migration"); }
export function clearCredentials(): never { return engineFailure("ENGINE_LEGACY_PROTECTED", "The historical product credential cannot be deleted by runtime recovery"); }
/** Explicit legacy fixture constructor. Credentials and live versions are captured. */
export function clientFor(creds: ProductCredentials, identity: { productAuthVersion: string; productKeyVersion: string }): AnywhereClient {
  return new AnywhereClient({ baseUrl: creds.engineUrl.replace(/\/+$/, ""), auth: jwtAuth(creds.privateKeyPem, creds.productId, identity), timeoutMs: ENGINE_SDK_TIMEOUT_MS });
}
export function getClient(userId?: string): AnywhereClient {
  const scoped = requestEngineClient(userId);
  if (scoped) return scoped;
  if (!readCredentials()) throw new EngineNotRegisteredError();
  return engineFailure("ENGINE_CONTEXT_REQUIRED", "Engine calls require an authorized immutable connection/session context");
}
export async function verifyCredentials(_creds: ProductCredentials): Promise<boolean> {
  return engineFailure("ENGINE_LEGACY_UNRESOLVED", "Legacy credentials have no verified deployment binding; explicit offline ownership confirmation is required");
}
