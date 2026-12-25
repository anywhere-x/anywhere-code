import { registerProduct } from "@anywhere-x/engine-sdk";
import type { EngineConnectionDTO } from "../../../../contracts/engine-connections";
import type { engineBackendServices } from "./backend-context";
import { engineFailure, type TrustedEnginePrincipal } from "./context";
import { identityFetch, validateEngineEndpoint } from "./identity";

/** The host's current product has one independently owned builtin reference per user. */
export function ensureBuiltinReferenceForPrincipal(backend: ReturnType<typeof engineBackendServices>, principal: TrustedEnginePrincipal, hostOwnerId: string): string | null {
  const source = backend.store.primaryBuiltin(hostOwnerId);
  if (!source) return null;
  if (principal.owner_user_id === hostOwnerId) return source.connection_id;
  if (principal.authentication_mode !== "authenticated_user") return null;
  if (source.principal_scope !== "backend_service") return null;
  const owned = backend.store.ownedBuiltin(principal.owner_user_id);
  if (owned && owned.product_id !== source.product_id) engineFailure("ENGINE_LOCAL_PRIMARY_UNRESOLVED", "Owned local reference differs from the host current product");
  if (owned && owned.principal_scope !== "backend_service") engineFailure("ENGINE_LOCAL_PRIMARY_UNRESOLVED", "Owned primary reference requires explicit service authorization");
  if (owned && owned.endpoint === source.endpoint && owned.transport_key_revision === source.transport_key_revision && owned.product_auth_version === source.product_auth_version && owned.product_key_version === source.product_key_version) return owned.connection_id;
  const verified = { owner_user_id: principal.owner_user_id, name: owned?.name ?? source.name, kind: "builtin_local" as const, endpoint: source.endpoint, product_id: source.product_id, product_auth_version: source.product_auth_version, product_key_version: source.product_key_version, transport_key_revision: source.transport_key_revision, engine_api_version: source.engine_api_version, client_sdk_version: source.client_sdk_version, endpoint_policy: source.endpoint_policy, principal_scope: source.principal_scope, engine_subject: owned?.engine_subject ?? principal.owner_user_id, private_key_pem: backend.vault.read(source) };
  return owned ? backend.store.edit(principal.owner_user_id, owned.connection_id, owned.connection_revision, { verified }).connection_id : backend.store.create(verified).connection_id;
}
/** Start only the host's current product; other users retain the existing trusted reference-sync path. */
export async function initializeBuiltinEngineConnection(backend: ReturnType<typeof engineBackendServices>, input: { principal: TrustedEnginePrincipal; endpoint: string; initializeNewProfile: boolean; hasHistoricalData: boolean }): Promise<EngineConnectionDTO> {
  const endpoint = validateEngineEndpoint(input.endpoint, true), owner = input.principal.owner_user_id;
  const existing = backend.store.ownedBuiltin(owner);
  if (existing) {
    const primary = backend.store.primaryBuiltin(owner);
    if (!primary) engineFailure("ENGINE_LOCAL_PRIMARY_UNRESOLVED", "Local reference has no confirmed host registration");
    return backend.directory.ensureBuiltin(input.principal, {
      name: primary.name, endpoint, product_id: primary.product_id, private_key_pem: backend.vault.read(primary),
    }, primary.connection_id);
  }
  // With no local reference yet, resume only the explicit registration reservation.
  let credential = backend.vault.readLocalRegistration(owner);
  if (!credential) {
    if (!input.initializeNewProfile || input.hasHistoricalData) engineFailure("ENGINE_LEGACY_UNRESOLVED", "Local profile history requires offline ownership confirmation");
    credential = backend.vault.reserveLocalRegistration(owner);
  }
  if (!credential.privateKeyPem) {
    const result = await registerProduct({ baseUrl: endpoint, name: "anywhere-local", productId: credential.productId, fetch: identityFetch() });
    if (result.product_id !== credential.productId || !result.private_key_pem) engineFailure("ENGINE_LOCAL_REGISTRATION_UNCERTAIN", "Local product registration returned an inconsistent credential");
    backend.vault.saveLocalRegistration(owner, credential.connectionId, credential.productId, result.private_key_pem);
    credential = { ...credential, privateKeyPem: result.private_key_pem };
  }
  const privateKeyPem = credential.privateKeyPem;
  if (!privateKeyPem) engineFailure("ENGINE_CREDENTIAL_UNAVAILABLE", "Local registration has no private key", 503);
  return backend.directory.ensureBuiltin(input.principal, { name: "Local Engine", endpoint, product_id: credential.productId, private_key_pem: privateKeyPem }, credential.connectionId);
}
