import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ row: null as { product_code: string; private_key: string; engine_url: string } | null, writes: vi.fn(), options: undefined as unknown, agents: vi.fn(), register: vi.fn(), rotate: vi.fn() }));
vi.mock("../../config", () => ({ productConfig: { engineUrl: "https://new.test/", auth: { defaultUserId: "profile-user" } } }));
vi.mock("../../db", () => ({ getDb: () => ({ prepare: () => ({ get: () => state.row, run: state.writes }) }) }));
vi.mock("@anywhere-x/engine-sdk", async importOriginal => {
  const actual = await importOriginal<typeof import("@anywhere-x/engine-sdk")>();
  return { ...actual, jwtAuth: vi.fn(() => "jwt"), registerProduct: state.register, rotateProductKey: state.rotate, AnywhereClient: class { constructor(options: unknown) { state.options = options; } agents = state.agents; } };
});
import * as connection from "./connection";
const historical = { productId: "prod-old", privateKeyPem: "ONLY-PRIVATE-KEY", engineUrl: "https://old.test/" };
beforeEach(() => { state.row = null; state.writes.mockClear(); state.agents.mockClear(); state.register.mockClear(); state.rotate.mockClear(); });
afterEach(() => vi.unstubAllEnvs());
describe("legacy credential protection and explicit contexts", () => {
  it("reads historical metadata without importing it", () => {
    expect(connection.readCredentials()).toBeNull();
    state.row = { product_code: historical.productId, private_key: historical.privateKeyPem, engine_url: historical.engineUrl };
    expect(connection.readCredentials()).toEqual(historical); expect(state.writes).not.toHaveBeenCalled();
  });
  it("never deletes, backs up to plaintext, or overwrites the unique old credential", () => {
    for (const mutation of [() => connection.saveCredentials(historical), () => connection.backupCredentials(historical), () => connection.clearCredentials()]) expect(mutation).toThrowError(expect.objectContaining({ code: "ENGINE_LEGACY_PROTECTED" }));
    expect(state.writes).not.toHaveBeenCalled();
  });
  it("requires offline ownership evidence before probing an old key against any endpoint", async () => {
    await expect(connection.verifyCredentials(historical)).rejects.toMatchObject({ code: "ENGINE_LEGACY_UNRESOLVED" }); expect(state.agents).not.toHaveBeenCalled();
  });
  it("never automatically registers a remote product even when no key exists", async () => {
    await expect(connection.ensureProductRegistered()).rejects.toMatchObject({ code: "ENGINE_REGISTRATION_FORBIDDEN" }); expect(state.register).not.toHaveBeenCalled(); expect(state.writes).not.toHaveBeenCalled();
  });
  it("refuses legacy rotation and preserves the original credential", async () => {
    state.row = { product_code: historical.productId, private_key: historical.privateKeyPem, engine_url: historical.engineUrl };
    await expect(connection.rotateProductCredentials()).rejects.toMatchObject({ code: "ENGINE_LEGACY_PROTECTED" }); expect(state.rotate).not.toHaveBeenCalled(); expect(state.writes).not.toHaveBeenCalled();
  });
  it("refuses a business client without a captured context", () => {
    expect(() => connection.getClient()).toThrow(connection.EngineNotRegisteredError);
    state.row = { product_code: historical.productId, private_key: historical.privateKeyPem, engine_url: historical.engineUrl };
    expect(() => connection.getClient("alice")).toThrowError(expect.objectContaining({ code: "ENGINE_CONTEXT_REQUIRED" }));
  });
  it("captures fixture client endpoint from its argument rather than current process config", () => {
    connection.clientFor(historical, { productAuthVersion: "1", productKeyVersion: "1" }); expect(state.options).toMatchObject({ baseUrl: "https://old.test", timeoutMs: connection.ENGINE_SDK_TIMEOUT_MS });
  });
  it("keeps host startup URL separate from business targets", () => {
    expect(connection.engineBaseUrl()).toBe("https://new.test");
  });
});
