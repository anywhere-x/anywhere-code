import { describe, expect, it, vi } from "vitest";
import { ScopedEngineClients } from "./scoped-clients";
import type { EngineContext } from "./context";
import type { EngineIdentitySDK } from "./identity";
import type { EngineCredentialVault } from "./credential-vault";
vi.mock("@anywhere-x/engine-sdk", async original => ({ ...await original<typeof import("@anywhere-x/engine-sdk")>(), AnywhereClient: class { constructor(readonly options: { auth(): unknown }) {} health() { return this.options.auth(); } } }));
function context(id: string): EngineContext {
  return { context_id: id, request_id: "r", captured_at: "", principal: { owner_user_id: "local-user", authentication_mode: "authenticated_user", principal_epoch: "1" }, connection: { connection_id: "a", owner_user_id: "local-user", name: "A", kind: "manual_remote", endpoint: "https://a.test", product_id: "prod", connection_revision: "1", product_auth_version: "2", product_key_version: "3", state: "active", credential_configured: true, configuration_sharing_allowed: false, created_at: "", updated_at: "", credential_ref: "handle", transport_key_revision: "spki", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "remote-account" }, target: { scope: "agent_session", product_session_id: id, owner_user_id: "local-user", connection_id: "a", product_id: "prod", engine_session_id: `engine-${id}`, main_agent_id: "main", binding_revision: "1" } };
}
describe("versioned scoped SDK clients", () => {
  it("does not reuse another session's authorization closure even on the same connection/version", () => {
    const revoked = new Set<string>(), signer = vi.fn(() => "jwt");
    const sdk = { signProductJwt: signer } as unknown as EngineIdentitySDK;
    const vault = { read: vi.fn(() => "PRIVATE") } as unknown as EngineCredentialVault;
    const clients = new ScopedEngineClients(sdk, vault, ctx => { if (revoked.has(ctx.context_id)) throw new Error("revoked session"); });
    const a = context("a"), b = context("b"), clientA = clients.get(a), clientB = clients.get(b);
    expect(clientA).not.toBe(clientB); expect(clients.get(b)).toBe(clientB);
    revoked.add("a"); expect(() => clientA.health()).toThrow("revoked session"); expect(() => clientB.health()).not.toThrow();
    expect(signer).toHaveBeenCalledWith({ privateKeyPem: "PRIVATE", productId: "prod", productAuthVersion: "2", productKeyVersion: "3" });
  });
});
