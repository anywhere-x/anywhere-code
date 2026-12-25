import type { EngineConnectionTestDTO } from "../../../../contracts/engine-connections";
import { engineFailure, requireRevision, type TrustedEnginePrincipal } from "./context";
import { measureStartupPhase } from "../startup-timing";
export interface EngineTransportDiscovery {
  engine_api_version: string;
  transport_key_revision: string;
  public_key_pem: string;
  algorithm: string;
}
export interface AuthenticatedEngineIdentity extends EngineConnectionTestDTO { nonce: string }
export interface ProductJwtInput {
  privateKeyPem: string;
  productId: string;
  productKeyVersion: string;
  productAuthVersion: string;
}
export interface EngineIdentitySDK {
  readonly version: string;
  discover(input: { baseUrl: string; fetch: typeof fetch }): Promise<EngineTransportDiscovery>;
  identity(input: { baseUrl: string; authorization: string; nonce: string; product_id: string; fetch: typeof fetch }): Promise<AuthenticatedEngineIdentity>;
  createIdentityProbe(input: { privateKeyPem: string; productId: string }): { token: string; nonce: string };
  signProductJwt(input: ProductJwtInput): string;
}
export const unsupportedEngineIdentitySDK: EngineIdentitySDK = {
  version: "0.0.0",
  async discover() { return engineFailure("ENGINE_IDENTITY_UNSUPPORTED", "The installed Engine SDK does not support product identity", 501); },
  async identity() { return engineFailure("ENGINE_IDENTITY_UNSUPPORTED", "The installed Engine SDK does not support product identity", 501); },
  createIdentityProbe() { return engineFailure("ENGINE_IDENTITY_UNSUPPORTED", "The installed Engine SDK does not support identity-only probes", 501); },
  signProductJwt() { return engineFailure("ENGINE_IDENTITY_UNSUPPORTED", "The installed Engine SDK does not support product JWTs", 501); },
};
/** Never send Authorization to another origin through an automatic redirect. */
export function identityFetch(fetchFn: typeof fetch = fetch): typeof fetch {
  return async (input, init) => fetchFn(input, { ...init, redirect: "error", signal: init?.signal ?? AbortSignal.timeout(15_000) });
}
export function parseEngineEndpoint(endpoint: string): URL {
  let url: URL;
  try { url = new URL(endpoint); } catch { return engineFailure("ENGINE_ENDPOINT_INVALID", "A valid Engine endpoint is required", 400); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
    engineFailure("ENGINE_ENDPOINT_INVALID", "Engine endpoints must be HTTP or HTTPS without credentials, query or fragment", 400);
  }
  return url;
}

export function validateEngineEndpoint(endpoint: string, trustedBuiltin = false): string {
  const url = parseEngineEndpoint(endpoint);
  if (trustedBuiltin && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    engineFailure("ENGINE_ENDPOINT_INVALID", "The trusted built-in endpoint must be host loopback", 400);
  }
  return url.href.replace(/\/+$/, "");
}
export class EngineIdentityVerifier {
  constructor(readonly sdk: EngineIdentitySDK, private readonly fetchFn: typeof fetch = identityFetch()) {}
  async verify(_principal: TrustedEnginePrincipal, input: { endpoint: string; product_id: string; private_key_pem: string; product_key_version?: string; trusted_builtin?: boolean }): Promise<{ endpoint: string; discovery: EngineTransportDiscovery; identity: AuthenticatedEngineIdentity; principal_scope: "backend_service" }> {
    const endpoint = validateEngineEndpoint(input.endpoint, input.trusted_builtin);
    const discovery = await measureStartupPhase("engine_transport_discovery", () => this.sdk.discover({ baseUrl: endpoint, fetch: this.fetchFn }));
    if (!discovery.engine_api_version || !discovery.public_key_pem || discovery.algorithm !== "rsa-oaep-sha256+aes-256-gcm" || !discovery.transport_key_revision) engineFailure("ENGINE_IDENTITY_UNSUPPORTED", "Engine transport discovery is incomplete or incompatible", 502);
    if (input.product_key_version !== undefined) requireRevision(input.product_key_version);
    const { nonce, token } = this.sdk.createIdentityProbe({ privateKeyPem: input.private_key_pem, productId: input.product_id });
    const identity = await measureStartupPhase("engine_product_identity", () => this.sdk.identity({ baseUrl: endpoint, authorization: `Bearer ${token}`, nonce, product_id: input.product_id, fetch: this.fetchFn }));
    if (identity.nonce !== nonce || identity.product_id !== input.product_id || identity.engine_api_version !== discovery.engine_api_version || (input.product_key_version !== undefined && identity.product_key_version !== input.product_key_version)) engineFailure("ENGINE_IDENTITY_MISMATCH", "Authenticated product identity does not match the product or probe");
    requireRevision(identity.product_auth_version); requireRevision(identity.product_key_version);
    return { endpoint, discovery, identity, principal_scope: "backend_service" };
  }
}
