import { describe, expect, it, vi } from "vitest";
import { ScopedTransportKeyCache } from "./scoped-seal";
import type { EngineContext } from "./context";
import type { EngineIdentitySDK, EngineTransportDiscovery } from "./identity";
function context(id: string): EngineContext {
  return { context_id: id, request_id: "r", captured_at: "", principal: { owner_user_id: "alice", authentication_mode: "authenticated_user", principal_epoch: "1" }, connection: { connection_id: id, owner_user_id: "alice", name: id, kind: "manual_remote", endpoint: `https://${id}.test`, product_id: "prod", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: false, created_at: "", updated_at: "", credential_ref: id, engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "remote-alice", transport_key_revision: "1" }, target: { scope: "new_session", window_id: "w", selection_revision: "1" } };
}
function key(_connection: string, pem: string): EngineTransportDiscovery { return { engine_api_version: "1", transport_key_revision: "1", public_key_pem: pem, algorithm: "rsa-oaep-sha256+aes-256-gcm" }; }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
describe("deployment-scoped transport cache", () => {
  it("keeps a delayed A key out of B and deduplicates within one context", async () => {
    const a = deferred<EngineTransportDiscovery>(), b = deferred<EngineTransportDiscovery>();
    const sdk = { discover: vi.fn(({ baseUrl }) => baseUrl.includes("a.test") ? a.promise : b.promise) } as unknown as EngineIdentitySDK;
    const cache = new ScopedTransportKeyCache(sdk, () => {});
    const first = cache.publicKey(context("a")), duplicate = cache.publicKey(context("a")), second = cache.publicKey(context("b"));
    b.resolve(key("b", "KEY-B")); expect(await second).toBe("KEY-B");
    a.resolve(key("a", "KEY-A")); expect(await first).toBe("KEY-A"); expect(await duplicate).toBe("KEY-A");
    expect(await cache.publicKey(context("b"))).toBe("KEY-B"); expect(sdk.discover).toHaveBeenCalledTimes(2);
  });
  it("an invalidated old promise cannot publish or clear a newer in-flight slot", async () => {
    const old = deferred<EngineTransportDiscovery>(), next = deferred<EngineTransportDiscovery>();
    const sdk = { discover: vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise) } as unknown as EngineIdentitySDK;
    const cache = new ScopedTransportKeyCache(sdk, () => {}), a = context("a");
    const stale = cache.publicKey(a); const rejected = expect(stale).rejects.toMatchObject({ code: "ENGINE_TRANSPORT_KEY_STALE" });
    cache.invalidate(a); const fresh = cache.publicKey(a);
    old.resolve(key("a", "OLD")); await rejected;
    const duplicate = cache.publicKey(a); expect(sdk.discover).toHaveBeenCalledTimes(2);
    next.resolve(key("a", "NEW")); expect(await fresh).toBe("NEW"); expect(await duplicate).toBe("NEW");
    expect(await cache.publicKey(a)).toBe("NEW");
  });
  it("checks the captured transport key revision before accepting key material", async () => {
    const sdk = { discover: vi.fn(async () => ({ ...key("a", "WRONG"), transport_key_revision: "other" })) } as unknown as EngineIdentitySDK;
    await expect(new ScopedTransportKeyCache(sdk, () => {}).publicKey(context("a"))).rejects.toMatchObject({ code: "ENGINE_TRANSPORT_KEY_UNSUPPORTED" });
  });
});
