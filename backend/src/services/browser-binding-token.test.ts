import { afterEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { browserOwnerToken } from "./browser-owner-token";
import { browserTokenPrincipal, browserSessionFromMeta } from "../../../desktop/src/browser/owner-token";

const secret = "isolated-scoped-browser-secret";
const binding = { owner_user_id: "owner-A", connection_id: "connection-A", product_id: "product", product_session_id: "product-session-A", engine_session_id: "engine-session" };
afterEach(() => vi.useRealTimers());
describe("stable captured browser binding producer to desktop", () => {
  it("signs the full tuple and remains identical across restart and beyond 24h", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01"));
    const token = browserOwnerToken("owner-A", secret, binding);
    expect(jwt.decode(token)).toEqual({ purpose: "browser-service", version: 2, binding, sub: "owner-A", aud: "anywhere-browser" });
    expect(await browserTokenPrincipal(token, secret)).toEqual({ userId: "owner-A", binding });
    vi.setSystemTime(new Date("2036-01-01")); vi.resetModules();
    const restarted = await import("../../../desktop/src/browser/owner-token");
    expect(await restarted.browserTokenPrincipal(token, secret)).toEqual({ userId: "owner-A", binding });
    expect(browserOwnerToken("owner-A", secret, binding)).toBe(token);
    expect(browserSessionFromMeta(binding, { _meta: { session_id: "engine-session", agent_id: "child" } })).toBe("product-session-A");
    for (const [key, value] of Object.entries(binding)) {
      const changed = { ...binding, [key]: `${value}-other` };
      const owner = changed.owner_user_id;
      expect(browserOwnerToken(owner, secret, changed)).not.toBe(token);
    }
  });
  it("rejects malformed, extended, mismatched-owner and forged binding claims", async () => {
    const claims = { purpose: "browser-service", version: 2, binding, sub: "owner-A", aud: "anywhere-browser" };
    const sign = (payload: Record<string, unknown>) => jwt.sign(payload, secret, { algorithm: "HS256", noTimestamp: !("iat" in payload), header: { alg: "HS256", typ: "anywhere-browser-service+jwt" } });
    for (const invalid of [undefined, null, [], {}, { ...binding, extra: true }, { ...binding, owner_user_id: "B" }, { ...binding, engine_session_id: "invalid/id" }, { ...binding, product_session_id: "invalid/id" }, ...Object.keys(binding).map(key => ({ ...binding, [key]: "" }))]) {
      await expect(browserTokenPrincipal(sign({ ...claims, binding: invalid }), secret)).rejects.toThrow();
    }
    for (const change of [{ version: 1 }, { version: 3 }, { exp: 4102444800 }, { iat: 1 }, { nbf: 0 }, { extra: true }]) {
      await expect(browserTokenPrincipal(sign({ ...claims, ...change }), secret)).rejects.toThrow();
    }
    const token = browserOwnerToken("owner-A", secret, binding);
    const [header, , signature] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...claims, binding: { ...binding, product_session_id: "victim" } })).toString("base64url");
    await expect(browserTokenPrincipal(`${header}.${forged}.${signature}`, secret)).rejects.toThrow();
    expect(() => browserOwnerToken("B", secret, binding)).toThrow();
    expect(() => browserSessionFromMeta(undefined, { _meta: { session_id: "engine-session", product_session_id: "victim" } })).toThrow("已绑定会话");
  });
});
