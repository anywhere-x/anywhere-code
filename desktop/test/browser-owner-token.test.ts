import assert from "node:assert/strict";
import test from "node:test";
import { SignJWT } from "jose";
import { browserTokenOwner } from "../src/browser/owner-token";
import { fixtureOwnerToken } from "./browser-owner-fixture";

test("浏览器服务凭据只接受闭合的v1用途/算法/受众/签名/账号契约", async () => {
  const secret = "isolated-bridge-secret-for-test-only";
  assert.equal(await browserTokenOwner(await fixtureOwnerToken(secret, "A"), secret), "A");
  const header = { alg: "HS256", typ: "anywhere-browser-service+jwt" };
  const payload = { purpose: "browser-service", version: 1, sub: "A", aud: "anywhere-browser" };
  const sign = (claims: Record<string, unknown>, protectedHeader = header, key = secret) =>
    new SignJWT(claims).setProtectedHeader(protectedHeader).sign(new TextEncoder().encode(key));
  for (const claims of [
    { ...payload, aud: "wrong" }, { ...payload, aud: [payload.aud] },
    { ...payload, purpose: "login" }, { ...payload, version: 2 }, { ...payload, version: "1" },
    { ...payload, sub: "" }, { ...payload, sub: 42 },
    { ...payload, iat: 1 }, { ...payload, exp: 4102444800 }, { ...payload, nbf: 0 },
    { ...payload, extra: true },
    ...Object.keys(payload).map(key => Object.fromEntries(Object.entries(payload).filter(([name]) => name !== key))),
  ]) await assert.rejects(browserTokenOwner(await sign(claims), secret), /无效浏览器账号凭据/);
  for (const protectedHeader of [{ ...header, alg: "HS384" }, { ...header, typ: "JWT" }, { ...header, kid: "unused" }]) {
    await assert.rejects(browserTokenOwner(await sign(payload, protectedHeader), secret));
  }
  await assert.rejects(browserTokenOwner(await sign(payload, header, "wrong-key"), secret));
  const token = await fixtureOwnerToken(secret, "A");
  const [encodedHeader, , signature] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ ...payload, sub: "B" })).toString("base64url");
  await assert.rejects(browserTokenOwner(`${encodedHeader}.${forged}.${signature}`, secret));
  const legacy = await new SignJWT({}).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setSubject("A").setAudience(payload.aud).setIssuedAt().setExpirationTime("24h").sign(new TextEncoder().encode(secret));
  await assert.rejects(browserTokenOwner(legacy, secret));
  await assert.rejects(browserTokenOwner("not-a-token", secret));
  await assert.rejects(browserTokenOwner(token, ""));
});
