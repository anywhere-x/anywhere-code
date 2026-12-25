import { describe, expect, it, vi } from "vitest";
import { sealSecret, transportPublicKey, invalidateTransportKeyCache } from "./seal";
import { withEngineRequest, type EngineRequestScope } from "./request-context";
import type { EngineContext } from "./context";
function scope(allowed: boolean) {
  const context = { context_id: "captured-a", connection: { kind: "manual_remote", configuration_sharing_allowed: allowed } } as EngineContext;
  const keys = { publicKey: vi.fn(async () => "KEY-A"), seal: vi.fn(async () => ({ $enc: "SEALED-A" })), invalidate: vi.fn() };
  return { context, keys, request: { context, keys } as unknown as EngineRequestScope };
}
describe("context-only secret sealing entry points", () => {
  it("never acquires a global key or seals without a captured authorized request", async () => {
    await expect(transportPublicKey()).rejects.toMatchObject({ code: "ENGINE_CONTEXT_REQUIRED" });
    await expect(sealSecret("private")).rejects.toMatchObject({ code: "ENGINE_CONTEXT_REQUIRED" });
    expect(() => invalidateTransportKeyCache()).not.toThrow();
  });
  it("uses the same context for public key, secret envelope and invalidation", async () => {
    const { request, keys, context } = scope(true);
    await withEngineRequest(request, async () => {
      expect(await transportPublicKey()).toBe("KEY-A"); expect(await sealSecret("private")).toEqual({ $enc: "SEALED-A" }); invalidateTransportKeyCache();
    });
    expect(keys.publicKey).toHaveBeenCalledWith(context); expect(keys.seal).toHaveBeenCalledWith(context, "private"); expect(keys.invalidate).toHaveBeenCalledWith(context);
  });
  it("does not seal implicit remote secrets before explicit deployment sharing authorization", async () => {
    const { request, keys } = scope(false);
    await withEngineRequest(request, async () => { await expect(sealSecret("private")).rejects.toMatchObject({ code: "ENGINE_RESOURCE_SHARING_REQUIRED" }); });
    expect(keys.seal).not.toHaveBeenCalled();
  });
});
