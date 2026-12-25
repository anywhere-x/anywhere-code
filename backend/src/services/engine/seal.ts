/** Secret transport always consumes an immutable authorized EngineContext; there is no global key slot. */
import type { EngineContext } from "./context";
import { engineFailure } from "./context";
import { currentEngineRequest, assertEngineConfigurationSharing } from "./request-context";
export interface EncEnvelope { $enc: string }
export async function sealFor(context: EngineContext, plaintext: string): Promise<EncEnvelope> {
  const { engineBackendServices } = await import("./backend-context");
  return engineBackendServices().keys.seal(context, plaintext);
}
/** No-context invalidation is a harmless no-op outside a captured request, never a mutable target switch. */
export function invalidateTransportKeyCache(context?: EngineContext): void {
  const scope = currentEngineRequest();
  if (scope) scope.keys.invalidate(context ?? scope.context);
}
export async function transportPublicKey(): Promise<string> {
  const scope = currentEngineRequest();
  if (!scope?.context) engineFailure("ENGINE_CONTEXT_REQUIRED", "Transport key acquisition requires an authorized immutable Engine context");
  return scope.keys.publicKey(scope.context);
}
export async function sealSecret(plaintext: string): Promise<EncEnvelope> {
  const scope = currentEngineRequest();
  if (!scope?.context) engineFailure("ENGINE_CONTEXT_REQUIRED", "Secret sealing requires an authorized immutable Engine context");
  assertEngineConfigurationSharing();
  return scope.keys.seal(scope.context, plaintext);
}
