import assert from "node:assert/strict";
import test from "node:test";
import { BROWSER_CREDENTIAL_PREFIX, encodeBrowserCredential } from "@anywhere-code/browser-credential";
import { browserTokenOwner, browserTokenPrincipal } from "../src/browser/owner-token";
import { fixtureOwnerToken } from "./browser-owner-fixture";

// The credential is readable text with no expiry, nonce or signature. What the bridge still insists on
// is that the text is exactly one the product grammar could have issued: right prefix, right audience,
// a complete account and, when present, a complete binding owned by that account.
const prefix = `Bearer ${BROWSER_CREDENTIAL_PREFIX}`;
const encode = (fields: unknown[]) => `${prefix}${Buffer.from(JSON.stringify(fields)).toString("base64url")}`;
const audience = "anywhere-browser-service";
const binding = ["A", "connection", "product", "product-session", "engine-session"];

test("浏览器服务凭据是可读的固定文本：同一账号恒定，不依赖任何桥密钥", async () => {
  const token = await fixtureOwnerToken("any-launch-secret", "A");
  // The fixture yields the bare credential; the bridge reads the whole Authorization header.
  assert.equal(await browserTokenOwner(`Bearer ${token}`), "A");
  assert.equal(await browserTokenOwner(`Bearer ${await fixtureOwnerToken("a-different-launch-secret", "A")}`), "A", "a restart changes nothing");
  assert.equal(await fixtureOwnerToken("any-launch-secret", "A"), token, "the launch secret never enters the credential");
  assert.deepEqual(browserTokenPrincipal(encodeBrowserCredential("A", {
    owner_user_id: "A", connection_id: "connection", product_id: "product", product_session_id: "product-session", engine_session_id: "engine-session",
  })), { userId: "A", binding: Object.fromEntries(
    ["owner_user_id", "connection_id", "product_id", "product_session_id", "engine_session_id"].map((key, index) => [key, binding[index]])) });
});

test("拒绝非本语法、错误受众、缺账号、残缺或他人绑定的凭据", async () => {
  for (const bad of [
    undefined, "", "not-a-token", "Bearer ", "Basic abc", prefix, `${prefix}@@@`,
    encode(["other-audience", "A", []]), encode([audience, "", []]), encode([audience, 42, []]),
    encode([audience]), encode([audience, "A", [], "extra"]),
    encode([audience, "A", "binding"]), encode([audience, "A", ["A", "connection"]]),
    encode([audience, "A", ["B", "connection", "product", "product-session", "engine-session"]]),
    encode([audience, "A", ["A", "connection", "product", "product-session", "bad/id"]]),
    encode([audience, "A", ["A", "connection", "product", "product-session", ""]]),
  ]) await assert.rejects(browserTokenOwner(bad), /无效浏览器账号凭据/, String(bad));
  // The product-tools grammar is a different credential and is not accepted here.
  await assert.rejects(browserTokenOwner(`Bearer anywhere-v1.${Buffer.from(JSON.stringify(["anywhere-product-tools", "A", []])).toString("base64url")}`));
});
