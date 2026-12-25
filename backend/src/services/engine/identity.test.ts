import { describe, expect, it, vi } from "vitest";
import { EngineIdentityVerifier, identityFetch, type EngineIdentitySDK } from "./identity";
const principal = { owner_user_id: "alice", authentication_mode: "authenticated_user", principal_epoch: "1" } as const;
export function identityFixture() {
  const discovery = { engine_api_version: "1", transport_key_revision: "1", public_key_pem: "PUBLIC", algorithm: "rsa-oaep-sha256+aes-256-gcm" };
  const identity = { nonce: "", product_id: "prod-a", product_auth_version: "1", product_key_version: "3", engine_api_version: "1" };
  const sdk: EngineIdentitySDK = { version: "0.4.0", discover: vi.fn(async () => discovery), identity: vi.fn(async ({ nonce }) => ({ ...identity, nonce })), createIdentityProbe: vi.fn(() => ({ token: "probe", nonce: "generated-nonce" })), signProductJwt: vi.fn(() => "jwt") };
  return { sdk, discovery, identity };
}
describe("Engine product identity verification", () => {
  const input = { endpoint: "https://a.test/", product_id: "prod-a", product_key_version: "3", private_key_pem: "PRIVATE" };
  it("validates the product proof without issuing a business JWT", async () => {
    const { sdk } = identityFixture();
    const reply = await new EngineIdentityVerifier(sdk).verify(principal, input);
    expect(reply.endpoint).toBe("https://a.test"); expect(reply.principal_scope).toBe("backend_service");
    expect(sdk.createIdentityProbe).toHaveBeenCalledWith({ privateKeyPem: "PRIVATE", productId: "prod-a" });
    expect(sdk.signProductJwt).not.toHaveBeenCalled();
    expect(sdk.identity).toHaveBeenCalledWith(expect.objectContaining({ authorization: "Bearer probe", nonce: "generated-nonce", product_id: "prod-a" }));
  });
  it("rejects another product even when anonymous transport discovery succeeds", async () => {
    const { sdk, identity } = identityFixture(); identity.product_id = "other";
    await expect(new EngineIdentityVerifier(sdk).verify(principal, input)).rejects.toMatchObject({ code: "ENGINE_IDENTITY_MISMATCH" });
    expect(sdk.signProductJwt).not.toHaveBeenCalled();
  });
  it("rejects inconsistent live versions and probe nonce", async () => {
    const { sdk, identity } = identityFixture(); identity.product_key_version = '4';
    await expect(new EngineIdentityVerifier(sdk).verify(principal, input)).rejects.toMatchObject({ code: "ENGINE_IDENTITY_MISMATCH" });
    vi.mocked(sdk.identity).mockResolvedValueOnce({ ...identity, product_key_version: '3', nonce: 'other' });
    await expect(new EngineIdentityVerifier(sdk).verify(principal, input)).rejects.toMatchObject({ code: "ENGINE_IDENTITY_MISMATCH" });
  });
  it("does not forward JWTs across redirects", async () => {
    const fetchFn = vi.fn(async () => new Response("{}"));
    await identityFetch(fetchFn)("https://a.test", { headers: { Authorization: "Bearer fake" } });
    expect(fetchFn).toHaveBeenCalledWith("https://a.test", expect.objectContaining({ redirect: "error" }));
  });
  it.each(["http", "https"])("verifies the remote identity over explicitly supplied %s", async (scheme) => {
    const { sdk } = identityFixture();
    const endpoint = `${scheme}://a.test:8000/engine`;
    await expect(new EngineIdentityVerifier(sdk).verify(principal, { ...input, endpoint: `${endpoint}/` })).resolves.toMatchObject({ endpoint });
    expect(sdk.discover).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: endpoint }));
    expect(sdk.identity).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: endpoint, product_id: input.product_id }));
  });
  it.each(["a.test:8000", "file:///engine", "http://user:pass@a.test", "http://a.test?query=1", "https://a.test#path", "http://a.test?", "https://a.test#"])("rejects malformed endpoint %s before probing", async (endpoint) => {
    const { sdk } = identityFixture();
    await expect(new EngineIdentityVerifier(sdk).verify(principal, { ...input, endpoint })).rejects.toMatchObject({ code: "ENGINE_ENDPOINT_INVALID" });
    expect(sdk.discover).not.toHaveBeenCalled();
  });
  it("keeps the host-managed builtin connection on loopback", async () => {
    const { sdk } = identityFixture();
    const verifier = new EngineIdentityVerifier(sdk);
    await expect(verifier.verify(principal, { ...input, trusted_builtin: true, endpoint: "http://a.test:8000" })).rejects.toMatchObject({ code: "ENGINE_ENDPOINT_INVALID" });
    expect(sdk.discover).not.toHaveBeenCalled();
    await expect(verifier.verify(principal, { ...input, trusted_builtin: true, endpoint: "http://127.0.0.1:8000/" })).resolves.toMatchObject({ endpoint: "http://127.0.0.1:8000" });
  });
});
