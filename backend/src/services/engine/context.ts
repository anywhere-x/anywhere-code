import { randomUUID } from "node:crypto";
import type { EngineConnectionDTO, EngineSessionBindingDTO } from "../../../../contracts/engine-connections";

export interface TrustedEnginePrincipal {
  readonly owner_user_id: string;
  readonly authentication_mode: "authenticated_user" | "trusted_local_single_user";
  readonly principal_epoch: string;
}
let principalGeneration = 0n;
/** Call only with the owner verified by request authentication or the signed product callback. */
export function newEnginePrincipal(owner: string, authenticated: boolean): TrustedEnginePrincipal {
  return Object.freeze({ owner_user_id: owner, authentication_mode: authenticated ? "authenticated_user" : "trusted_local_single_user", principal_epoch: String(++principalGeneration) });
}
export interface EngineConnectionRecord extends EngineConnectionDTO {
  credential_ref: string;
  engine_api_version: string;
  client_sdk_version: string;
  endpoint_policy: "verified_https" | "explicit_http" | "trusted_host_loopback";
  principal_scope: "user" | "backend_service";
  /** Verified remote subject; distinct from the product-local owner namespace. */
  engine_subject: string;
  transport_key_revision: string;
}
type DirectDeviceIdentity = Readonly<
  | { device_id: string; authorization_revision: string; authorization_context_ref: string }
  // The cloud source resolves the registered reference to the verified Runtime identity.
  | { device_endpoint: string }
>;
type DirectDeviceSelection = Readonly<{ device_ref: string; authorization_context_id: string; root: string }>;
export type EngineTarget =
  | { readonly scope: "new_session"; readonly window_id: string; readonly selection_revision: string }
  | ({ readonly scope: "agent_session" } & Readonly<EngineSessionBindingDTO>)
  | ({ readonly scope: "direct_device" } & DirectDeviceSelection & DirectDeviceIdentity);
export interface EngineContext {
  readonly context_id: string;
  readonly request_id: string;
  readonly captured_at: string;
  readonly principal: Readonly<TrustedEnginePrincipal>;
  readonly connection: Readonly<EngineConnectionRecord>;
  readonly target: Readonly<EngineTarget>;
}
/** Device authorization remains owned by the device authorization resolver, not this connection directory. */
export type DirectEngineAuthorization = DirectDeviceSelection & DirectDeviceIdentity & {
  owner_user_id: string;
  connection_id: string;
  product_id: string;
};
const validatedDirectAuthorizations = new WeakSet<object>();
declare const directAuthorizationBrand: unique symbol;
export type ValidatedDirectEngineAuthorization = Readonly<DirectEngineAuthorization> & { readonly [directAuthorizationBrand]: true };
/** The device owner supplies its real authorization check. Only its successful output gains provenance. */
export function createDirectEngineAuthorizationAuthority(verify: (principal: TrustedEnginePrincipal, selectionId: string) => Promise<DirectEngineAuthorization>): {
  resolve(principal: TrustedEnginePrincipal, selectionId: string): Promise<ValidatedDirectEngineAuthorization>;
} {
  return Object.freeze({ async resolve(principal: TrustedEnginePrincipal, selectionId: string) {
    const verified = Object.freeze({ ...await verify(principal, selectionId) }) as ValidatedDirectEngineAuthorization;
    validatedDirectAuthorizations.add(verified);
    return verified;
  } });
}
export interface EngineContextStore {
  connection(ownerUserId: string, connectionId: string): EngineConnectionRecord | undefined;
  session(ownerUserId: string, productSessionId: string): EngineSessionBindingDTO | undefined;
  ownsSession(ownerUserId: string, productSessionId: string): boolean;
}
export class EngineContextError extends Error {
  readonly retryable = false;
  constructor(readonly code: string, message: string, readonly status = 409) { super(message); }
}
export function engineFailure(code: string, message: string, status = 409): never {
  throw new EngineContextError(code, message, status);
}
export function requireRevision(value: string): string {
  if (!/^[1-9][0-9]*$/.test(value)) engineFailure("INVALID_ENGINE_REVISION", "A positive decimal revision is required", 400);
  return value;
}
export function engineContextKey(context: EngineContext): string {
  const c = context.connection;
  return JSON.stringify([context.principal.owner_user_id, context.principal.principal_epoch, c.connection_id, c.product_id, c.connection_revision, c.product_auth_version, c.product_key_version, c.credential_ref, c.engine_subject, c.transport_key_revision, c.endpoint]);
}
/** Capture and freeze owned copies; caller mutation cannot change a request while sealing or awaiting HTTP. */
function capture(principal: TrustedEnginePrincipal, connection: EngineConnectionRecord, target: EngineTarget, requestId: string): EngineContext {
  if (!/^[ -~]{1,128}$/.test(requestId)) engineFailure("INVALID_REQUEST_ID", "A stable request_id is required", 400);
  requireRevision(principal.principal_epoch);
  return Object.freeze({ context_id: randomUUID(), request_id: requestId, captured_at: new Date().toISOString(), principal: Object.freeze({ ...principal }), connection: Object.freeze({ ...connection }), target: Object.freeze({ ...target }) });
}
export class EngineContextResolver {
  constructor(private readonly store: EngineContextStore) {}
  private owned(principal: TrustedEnginePrincipal, connectionId: string, refreshBuiltin?: () => void): EngineConnectionRecord {
    let connection = this.store.connection(principal.owner_user_id, connectionId);
    if (connection?.kind === "builtin_local" && refreshBuiltin) {
      refreshBuiltin();
      connection = this.store.connection(principal.owner_user_id, connectionId);
    }
    if (!connection || connection.owner_user_id !== principal.owner_user_id) engineFailure("ENGINE_CONNECTION_NOT_FOUND", "Engine connection not found", 404);
    if (connection.state !== "active") engineFailure("ENGINE_CONNECTION_REMOVED", "Engine connection has been removed");
    if (!connection.credential_configured || !connection.credential_ref) engineFailure("ENGINE_CREDENTIAL_UNAVAILABLE", "Engine credential is unavailable", 503);
    return connection;
  }
  resolveForNewSession(principal: TrustedEnginePrincipal, input: { connection_id: string; window_id: string; selection_revision: string; request_id: string }, refreshBuiltin?: () => void): EngineContext {
    requireRevision(input.selection_revision);
    if (!input.window_id) engineFailure("ENGINE_WINDOW_REQUIRED", "Window selection is required", 400);
    return capture(principal, this.owned(principal, input.connection_id, refreshBuiltin), { scope: "new_session", window_id: input.window_id, selection_revision: input.selection_revision }, input.request_id);
  }
  resolveForSession(principal: TrustedEnginePrincipal, input: { product_session_id: string; request_id: string }, refreshBuiltin?: () => void): EngineContext {
    if (!this.store.ownsSession(principal.owner_user_id, input.product_session_id)) engineFailure("SESSION_NOT_FOUND", "Session not found", 404);
    const binding = this.store.session(principal.owner_user_id, input.product_session_id);
    if (!binding) engineFailure("ENGINE_LEGACY_UNRESOLVED", "Session engine ownership requires offline confirmation");
    const connection = this.owned(principal, binding.connection_id, refreshBuiltin);
    if (binding.owner_user_id !== principal.owner_user_id || binding.product_id !== connection.product_id) engineFailure("ENGINE_BINDING_MISMATCH", "Session engine binding does not match the connection");
    return capture(principal, connection, { scope: "agent_session", ...binding }, input.request_id);
  }
  /** Accept only an authorization already verified by the device owner; never accept this object from HTTP bodies. */
  resolveForDirectDevice(principal: TrustedEnginePrincipal, authorization: ValidatedDirectEngineAuthorization, requestId: string): EngineContext {
    if (!validatedDirectAuthorizations.has(authorization)) engineFailure("ENGINE_DEVICE_AUTHORIZATION_REQUIRED", "Device authorization must come from the trusted device authority", 403);
    const connection = this.owned(principal, authorization.connection_id);
    if (authorization.owner_user_id !== principal.owner_user_id || authorization.product_id !== connection.product_id) engineFailure("ENGINE_DEVICE_AUTHORIZATION_MISMATCH", "Device authorization does not match the connection", 403);
    const { device_ref, authorization_context_id, root } = authorization;
    const selection = { scope: "direct_device", device_ref, authorization_context_id, root } as const;
    if (![device_ref, authorization_context_id, root].every(Boolean)) engineFailure("ENGINE_DEVICE_AUTHORIZATION_REQUIRED", "Explicit device authorization is required", 403);
    if ("device_endpoint" in authorization) {
      if (!authorization.device_endpoint) engineFailure("ENGINE_DEVICE_AUTHORIZATION_REQUIRED", "A registered device Endpoint is required", 403);
      return capture(principal, connection, { ...selection, device_endpoint: authorization.device_endpoint }, requestId);
    }
    const { device_id, authorization_revision, authorization_context_ref } = authorization;
    requireRevision(authorization_revision);
    if (!device_id || !authorization_context_ref) engineFailure("ENGINE_DEVICE_AUTHORIZATION_REQUIRED", "Explicit device authorization is required", 403);
    return capture(principal, connection, { ...selection, device_id, authorization_revision, authorization_context_ref }, requestId);
  }
  assertCurrent(context: EngineContext): void {
    if (context.target.scope === "agent_session") {
      const target = context.target;
      if (!this.store.ownsSession(context.principal.owner_user_id, target.product_session_id)) engineFailure("SESSION_NOT_FOUND", "Session authorization has been revoked", 404);
      const binding = this.store.session(context.principal.owner_user_id, target.product_session_id);
      if (!binding || binding.connection_id !== target.connection_id || binding.product_id !== target.product_id || binding.engine_session_id !== target.engine_session_id || binding.main_agent_id !== target.main_agent_id || binding.binding_revision !== target.binding_revision) engineFailure("ENGINE_CONTEXT_STALE", "Session binding changed after context capture");
    }
    const current = this.owned(context.principal, context.connection.connection_id);
    if (engineContextKey({ ...context, connection: current }) !== engineContextKey(context)) engineFailure("ENGINE_CONTEXT_STALE", "Engine connection or credential changed; resolve a new request context");
  }
}
