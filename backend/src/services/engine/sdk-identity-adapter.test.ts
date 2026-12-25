import { createHash, createPublicKey } from "node:crypto";
import { generateKeyPair } from "@anywhere-x/engine-sdk";
import { describe, expect, it, vi } from "vitest";
import { installedEngineIdentitySDK } from "./sdk-identity-adapter";
import { EngineIdentityVerifier, identityFetch } from "./identity";
describe("published SDK product identity adapter", () => {
  it.each(["https://engine.test", "http://engine.test:8000/prefix"])("probes %s and signs only the verified tenant and dual versions", async (endpoint) => {
    const product = generateKeyPair(), transport = generateKeyPair();
    const revision = "sha256-spki-der:" + createHash("sha256").update(createPublicKey(transport.publicPem).export({ type: "spki", format: "der" })).digest("hex");
    let probeClaims: Record<string, unknown> = {};
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe("error");
      if (String(url) === `${endpoint}/v1/transport-key`) return Response.json({ engine_api_version: "1", transport_key_revision: revision, public_key_pem: transport.publicPem, algorithm: "rsa-oaep-sha256+aes-256-gcm" });
      expect(String(url)).toBe(`${endpoint}/v1/product-identity`);
      const token = new Headers(init?.headers).get("authorization")!.slice(7);
      probeClaims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
      return Response.json({ product_id: "product-a", product_auth_version: "7", product_key_version: "11", product_revision: '13', probe_nonce: probeClaims.nonce, engine_api_version: "1", supported_transports: ["http"], features: [] });
    });
    const sdk = installedEngineIdentitySDK();
    const result = await new EngineIdentityVerifier(sdk, identityFetch(fetchFn)).verify({ owner_user_id: "local-account", authentication_mode: "authenticated_user", principal_epoch: "1" }, { endpoint, product_id: "product-a", private_key_pem: product.privatePem });
    expect(probeClaims).toMatchObject({ purpose: "product_identity_probe", aud: "anywhere-engine:identity-probe" });
    expect(Object.keys(probeClaims).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'nonce', 'purpose']);
    expect(result.identity).toMatchObject({ product_auth_version: "7", product_key_version: "11" });
    const token = sdk.signProductJwt({ privateKeyPem: product.privatePem, productId: "product-a", productAuthVersion: result.identity.product_auth_version, productKeyVersion: result.identity.product_key_version });
    const business = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    expect(business).toMatchObject({ iss: 'product-a', aud: 'anywhere-engine', product_auth_version: "7", product_key_version: "11" });
    expect(Object.keys(business).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'product_auth_version', 'product_key_version']);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
