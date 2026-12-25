import { describe, expect, it } from "vitest";
import { EngineContextResolver, createDirectEngineAuthorizationAuthority, type EngineConnectionRecord, type EngineContextStore, type ValidatedDirectEngineAuthorization } from "./context";
const principal = { owner_user_id: "alice", authentication_mode: "authenticated_user", principal_epoch: "1" } as const;
function fixture() {
  const connection: EngineConnectionRecord = { connection_id: "a", owner_user_id: "alice", name: "A", kind: "manual_remote", endpoint: "https://a.test", product_id: "product-a", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: false, created_at: "", updated_at: "", credential_ref: "secret-handle", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "remote-alice", transport_key_revision: "1" };
  const binding = { product_session_id: "product-session", owner_user_id: "alice", connection_id: "a", product_id: "product-a", engine_session_id: "same-engine-id", main_agent_id: "main", binding_revision: "1" };
  const store: EngineContextStore = { connection: (owner, id) => owner === "alice" && id === "a" ? connection : undefined, session: () => binding, ownsSession: (owner) => owner === "alice" };
  return { connection, binding, store, resolver: new EngineContextResolver(store) };
}
describe("immutable EngineContext", () => {
  it("captures the authorized session binding, with separate product and engine IDs", () => {
    const { resolver, connection, binding } = fixture();
    const context = resolver.resolveForSession(principal, { product_session_id: "product-session", request_id: "r" });
    connection.endpoint = "https://b.test"; binding.engine_session_id = "wrong";
    expect(context.connection.endpoint).toBe("https://a.test");
    expect(context.target).toMatchObject({ product_session_id: "product-session", engine_session_id: "same-engine-id" });
    expect(Object.isFrozen(context)).toBe(true); expect(Object.isFrozen(context.connection)).toBe(true);
    expect(() => resolver.assertCurrent(context)).toThrow(/changed/);
  });
  it("returns 404 before revealing another user's binding", () => {
    const { resolver } = fixture();
    expect(() => resolver.resolveForSession({ ...principal, owner_user_id: "bob" }, { product_session_id: "product-session", request_id: "r" })).toThrowError(expect.objectContaining({ code: "SESSION_NOT_FOUND" }));
  });
  it("keeps historical sessions unresolved instead of using the selected engine", () => {
    const { store } = fixture(); store.session = () => undefined;
    expect(() => new EngineContextResolver(store).resolveForSession(principal, { product_session_id: "old", request_id: "r" })).toThrowError(expect.objectContaining({ code: "ENGINE_LEGACY_UNRESOLVED" }));
  });
  it("rejects direct device authorization for another product", async () => {
    const { resolver } = fixture();
    const authority = createDirectEngineAuthorizationAuthority(async () => ({ owner_user_id: "alice", connection_id: "a", product_id: "product-b", device_ref: "device", device_id: "stable-device", authorization_context_id: "grant", authorization_revision: "1", authorization_context_ref: "ref", root: "/tmp" }));
    const authorization = await authority.resolve(principal, "selection");
    expect(() => resolver.resolveForDirectDevice(principal, authorization, "r")).toThrowError(expect.objectContaining({ code: "ENGINE_DEVICE_AUTHORIZATION_MISMATCH" }));
  });
  it("rejects a browser body cast to a validated direct authorization", () => {
    const { resolver } = fixture();
    expect(() => resolver.resolveForDirectDevice(principal, {} as ValidatedDirectEngineAuthorization, "r")).toThrowError(expect.objectContaining({ code: "ENGINE_DEVICE_AUTHORIZATION_REQUIRED" }));
  });
});
