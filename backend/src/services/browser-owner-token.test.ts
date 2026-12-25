import { afterEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { browserOwnerToken } from "./browser-owner-token";
import { browserTokenOwner } from "../../../desktop/src/browser/owner-token";

const secret = "isolated-browser-service-contract-key";
const header = { alg: "HS256", typ: "anywhere-browser-service+jwt" };
const payload = { purpose: "browser-service", version: 1, sub: "account-A", aud: "anywhere-browser" };
const sign = (claims: Record<string, unknown>, extraHeader: Record<string, unknown> = {}) =>
  jwt.sign(claims, secret, { algorithm: "HS256", noTimestamp: true, header: { ...header, ...extraHeader } });

afterEach(() => vi.useRealTimers());

describe("browser service credential producer → desktop consumer", () => {
  it("has an exact versioned shape and remains identical and valid beyond 24h and consumer reload", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const token = browserOwnerToken("account-A", secret);
    expect(jwt.decode(token, { complete: true })).toMatchObject({ header, payload });
    const decoded = jwt.decode(token, { complete: true })!;
    expect(decoded.header).toEqual(header);
    expect(decoded.payload).toEqual(payload);
    expect(await browserTokenOwner(token, secret)).toBe("account-A");
    vi.setSystemTime(new Date("2036-01-03T00:00:00Z"));
    expect(browserOwnerToken("account-A", secret)).toBe(token);
    vi.resetModules();
    const restarted = await import("../../../desktop/src/browser/owner-token");
    expect(await restarted.browserTokenOwner(token, secret)).toBe("account-A");
    expect(browserOwnerToken("account-B", secret)).not.toBe(token);
    await expect(browserTokenOwner(token, "rotated-service-key")).rejects.toThrow("无效浏览器账号凭据");
    expect(await browserTokenOwner(browserOwnerToken("account-A", "rotated-service-key"), "rotated-service-key")).toBe("account-A");
  });

  it("rejects wrong audience, purpose, version, missing/extra fields and header extensions", async () => {
    for (const claims of [
      { ...payload, aud: "wrong" }, { ...payload, aud: [payload.aud] },
      { ...payload, purpose: "login" }, { ...payload, version: 2 }, { ...payload, version: "1" },
      { ...payload, sub: "" },
      { ...payload, exp: 4102444800 }, { ...payload, nbf: 0 }, { ...payload, extra: true },
      ...Object.keys(payload).map(key => Object.fromEntries(Object.entries(payload).filter(([name]) => name !== key))),
    ]) {
      await expect(browserTokenOwner(sign(claims), secret)).rejects.toThrow("无效浏览器账号凭据");
    }
    for (const extension of [{ typ: "JWT" }, { kid: "unused" }]) {
      await expect(browserTokenOwner(sign(payload, extension), secret)).rejects.toThrow("无效浏览器账号凭据");
    }
    const withIat = jwt.sign({ ...payload, iat: 1 }, secret, { header });
    await expect(browserTokenOwner(withIat, secret)).rejects.toThrow("无效浏览器账号凭据");
    const legacy = jwt.sign({}, secret, { subject: "account-A", audience: payload.aud, expiresIn: "24h" });
    await expect(browserTokenOwner(legacy, secret)).rejects.toThrow("无效浏览器账号凭据");
  });

  it("rejects changed signatures, forged account subjects and wrong algorithms", async () => {
    const token = browserOwnerToken("account-A", secret);
    const [encodedHeader, , signature] = token.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({ ...payload, sub: "account-B" })).toString("base64url");
    await expect(browserTokenOwner(`${encodedHeader}.${forgedPayload}.${signature}`, secret)).rejects.toThrow();
    await expect(browserTokenOwner(browserOwnerToken("account-A", "wrong-key"), secret)).rejects.toThrow();
    const wrongAlgorithm = jwt.sign(payload, secret, { algorithm: "HS384", noTimestamp: true, header: { ...header, alg: "HS384" } });
    await expect(browserTokenOwner(wrongAlgorithm, secret)).rejects.toThrow();
    for (const invalid of ["not-a-token", secret, ""]) await expect(browserTokenOwner(invalid, secret)).rejects.toThrow();
    await expect(browserTokenOwner(token, "")).rejects.toThrow();
    expect(() => browserOwnerToken("", secret)).toThrow();
    expect(() => browserOwnerToken("account-A", "")).toThrow();
  });
});
