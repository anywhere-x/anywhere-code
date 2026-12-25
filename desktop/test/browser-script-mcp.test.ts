import assert from "node:assert/strict";
import http from "node:http";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { BrowserWindow, WebContents } from "electron";
import { BrowserGuestManager } from "../src/browser/guest-manager";
import type { BrowserOps } from "../src/browser/ops";
import type { CredentialVault } from "../src/browser/credentials";
import type { BrowserBindingScope } from "../../contracts/browser-service";
import { handleBrowserMcpRequest } from "../src/browser/mcp-server";
import { fixtureBinding, fixtureOwnerToken } from "./browser-owner-fixture";

const bootstrap = "const { setupBrowserRuntime } = await import('anywhere:browser'); await setupBrowserRuntime({ globals: globalThis }); const browser = await agent.browsers.get('iab');\n";
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext) {
  const renderer = { id: 44 } as WebContents;
  const registry = new BrowserGuestManager(() => ({ webContents: renderer, isDestroyed: () => false }) as BrowserWindow, { emit() {} });
  await registry.setUserScope(renderer, "fixture-user");
  const tab = registry.createTab("product-s1");
  const entered = deferred(), release = deferred(), finished = deferred(), disconnected = deferred();
  const navigation: string[] = [];
  const host = {
    onLifetime: registry.onLifetime.bind(registry),
    assertUserScope: registry.assertUserScope.bind(registry),
    listTabs: registry.listTabs.bind(registry),
    createTab: registry.createTab.bind(registry),
    destroySession: registry.destroySession.bind(registry),
    selectedTabId: registry.selectedTabId.bind(registry),
    selectTab: registry.selectTab.bind(registry),
    resolveTab: registry.resolveTab.bind(registry),
    requestTabFocus: registry.requestTabFocus.bind(registry),
    recordToolActivity() {},
    async ensure() { return { generation: 1 }; },
    async navigateFromScript(_guest: string, generation: number, url: string, assertActive: () => void) {
      assert.equal(generation, 1); assertActive(); navigation.push(url);
    },
    async withOps<T>(_guest: string, command: (ops: BrowserOps) => Promise<T>) {
      return command({ snapshot: async () => {
        entered.resolve();
        await release.promise;
        finished.resolve();
        return { url: "https://fixture.example/", title: "Fixture", elements: [], viewport: { width: 800, height: 600 } };
      } } as unknown as BrowserOps);
    },
  } as unknown as BrowserGuestManager;
  const server = http.createServer((req, res) => {
    res.once("close", () => { if (!res.writableEnded) disconnected.resolve(); });
    void handleBrowserMcpRequest(req, res, { host, vault: {} as CredentialVault, token: "script-mcp-token" })
      .then(handled => { if (!handled) { res.writeHead(404); res.end(); } })
      .catch(error => { if (!res.destroyed) { res.writeHead(500); res.end(String(error)); } });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/mcp`;
  t.after(async () => {
    release.resolve(); await registry.destroyAll(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const binding = fixtureBinding();
  const headers = async (identity: BrowserBindingScope = binding) => ({
    Authorization: `Bearer ${await fixtureOwnerToken("script-mcp-token", identity.owner_user_id, identity)}`,
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
  });
  const body = (id: string | number, code: string, engineSession = "engine-s1") => ({ jsonrpc: "2.0", id, method: "tools/call", params: {
    name: "use", arguments: { code: bootstrap + code, title: "验证浏览器脚本取消" }, _meta: { session_id: engineSession },
  } });
  const script = `const tab = await browser.tabs.get(${JSON.stringify(tab.tabId)}); await tab.playwright.domSnapshot(); await tab.goto('https://late.example/'); nodeRepl.write('continued');`;
  async function run(id: string | number, code = script, identity = binding) {
    const response = await fetch(url, { method: "POST", headers: await headers(identity), body: JSON.stringify(body(id, code, identity.engine_session_id)) });
    assert.equal(response.status, 200);
    return (await response.json() as { result: { isError?: boolean; content: unknown[] } }).result;
  }
  async function cancel(id: string | number, identity = binding) {
    const response = await fetch(url, { method: "POST", headers: await headers(identity), body: JSON.stringify({
      jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "fixture cancellation" },
    }) });
    assert.equal(response.status, 202); await response.text();
  }
  return { registry, renderer, navigation, entered, release, finished, disconnected, url, headers, body, script, binding, run, cancel };
}

test("a cancellation POST targets the exact original JSON-RPC id, including its type", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const numeric = f.run(7);
  await f.entered.promise;
  await f.cancel("7");
  f.release.resolve();
  const unaffected = await numeric;
  assert.equal(unaffected.isError, undefined, JSON.stringify(unaffected));
  assert.deepEqual(f.navigation, ["https://late.example/"], "a string requestId cannot cancel a numeric requestId");
});

test("a separate HTTP cancellation terminates its Worker before any subsequent browser RPC", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const running = f.run("cancel-me");
  await f.entered.promise;
  await f.cancel("cancel-me");
  const result = await running;
  assert.equal(result.isError, true); assert.match(JSON.stringify(result.content), /cancel|取消/i);
  f.release.resolve(); await f.finished.promise; await nextTurn();
  assert.deepEqual(f.navigation, []);
  const recovered = await f.run("after-cancel", "nodeRepl.write(await browser.tabs.list());");
  assert.equal(recovered.isError, undefined, JSON.stringify(recovered));
  assert.equal(f.registry.listTabs("product-s1").length, 1, "cancelling a script does not close its tab");
});

test("another signed binding cannot cancel a request even when its JSON-RPC id and owner match", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const running = f.run("shared-request-id");
  await f.entered.promise;
  for (const other of [
    { ...f.binding, connection_id: "different-connection" },
    { ...f.binding, product_id: "different-product" },
    { ...f.binding, product_session_id: "different-product-session" },
    { ...f.binding, engine_session_id: "different-engine-session" },
  ]) await f.cancel("shared-request-id", other);
  const foreignOwner = { ...f.binding, owner_user_id: "another-user" };
  const denied = await fetch(f.url, { method: "POST", headers: await f.headers(foreignOwner), body: JSON.stringify({
    jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "shared-request-id" },
  }) });
  assert.equal(denied.status, 400); assert.match(await denied.text(), /账号|scope/i);
  f.release.resolve();
  const result = await running;
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual(f.navigation, ["https://late.example/"]);
});

test("account switching cancels an in-flight Worker and fences all later RPCs from its old scope", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const running = f.run("account-switch");
  await f.entered.promise;
  await f.registry.setUserScope(f.renderer, "another-user");
  const result = await running;
  assert.equal(result.isError, true); assert.match(JSON.stringify(result.content), /cancel|取消|scope|账号/i);
  f.release.resolve(); await f.finished.promise; await nextTurn();
  assert.deepEqual(f.navigation, []);
  assert.deepEqual(f.registry.listTabs("product-s1"), []);
  const old = await fetch(f.url, { method: "POST", headers: await f.headers(), body: JSON.stringify(f.body("old-scope", "await browser.tabs.new();")) });
  assert.equal(old.status, 400);
  assert.match(await old.text(), /账号|scope/i);
});

test("deleting a product session cancels its in-flight Worker and rejects later signed calls without affecting another session", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const running = f.run("deleted-in-flight");
  await f.entered.promise;
  const cleanup = await fetch(new URL("/internal/session/product-s1/browser", f.url), {
    method: "DELETE", headers: { Authorization: "Bearer script-mcp-token" },
  });
  assert.equal(cleanup.status, 200); assert.deepEqual(await cleanup.json(), { destroyed: true });
  const result = await running;
  assert.equal(result.isError, true); assert.match(JSON.stringify(result.content), /cancel|取消/i);
  f.release.resolve(); await f.finished.promise; await nextTurn();
  assert.deepEqual(f.navigation, []);
  const stale = await f.run("recreate-deleted", "await browser.tabs.new();");
  assert.equal(stale.isError, true); assert.match(JSON.stringify(stale.content), /会话已删除/);
  assert.deepEqual(f.registry.listTabs("product-s1"), []);
  const unaffected = fixtureBinding("fixture-user", "other-product-session", "other-engine-session");
  const other = await f.run("other-live-session", "nodeRepl.write((await browser.tabs.new()).id);", unaffected);
  assert.equal(other.isError, undefined, JSON.stringify(other));
  assert.equal(f.registry.listTabs("other-product-session").length, 1);
});

test("cleanup before the first script leaves a tombstone that old signed credentials cannot revive", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const cleanup = await fetch(new URL("/internal/session/product-s1/browser", f.url), {
    method: "DELETE", headers: { Authorization: "Bearer script-mcp-token" },
  });
  assert.equal(cleanup.status, 200); await cleanup.text();
  const result = await f.run("first-call-after-delete", "await browser.tabs.new();");
  assert.equal(result.isError, true); assert.match(JSON.stringify(result.content), /会话已删除/);
  assert.deepEqual(f.registry.listTabs("product-s1"), []);
  assert.deepEqual(f.navigation, []);
});

for (const viaLogout of [false, true]) {
  test(`a deleted A session stays retired across A → ${viaLogout ? "logout → B → logout" : "B"} → A with the original stable token`, { timeout: 5000 }, async t => {
    const f = await fixture(t);
    const liveA = fixtureBinding("fixture-user", "A-live-session", "A-live-engine");
    const liveB = fixtureBinding("another-user", "B-live-session", "B-live-engine");
    // Capture every credential once. In particular, never re-mint the deleted-session token after returning to A.
    const deletedHeaders = await f.headers(f.binding), liveAHeaders = await f.headers(liveA), liveBHeaders = await f.headers(liveB);
    const deletedToken = deletedHeaders.Authorization.slice("Bearer ".length);
    const claims = JSON.parse(Buffer.from(deletedToken.split(".")[1]!, "base64url").toString("utf8"));
    assert.equal(Object.hasOwn(claims, "exp"), false, "the regression must exercise the stable non-expiring service token");
    async function create(id: string, identity: BrowserBindingScope, headers: typeof deletedHeaders) {
      const response = await fetch(f.url, { method: "POST", headers, body: JSON.stringify(f.body(id,
        "nodeRepl.write((await browser.tabs.new()).id);", identity.engine_session_id)) });
      assert.equal(response.status, 200);
      return (await response.json() as { result: { isError?: boolean; content: unknown[] } }).result;
    }
    const originalScope = f.registry.scope().scopeId;
    const before = await create("A-live-before-delete", liveA, liveAHeaders);
    assert.equal(before.isError, undefined, JSON.stringify(before));
    const cleanup = await fetch(new URL("/internal/session/product-s1/browser", f.url), {
      method: "DELETE", headers: { Authorization: "Bearer script-mcp-token" },
    });
    assert.equal(cleanup.status, 200); await cleanup.text();
    assert.equal(f.registry.listTabs("A-live-session").length, 1, "deleting one A session preserves A's other live session");
    if (viaLogout) await f.registry.setUserScope(f.renderer, null);
    await f.registry.setUserScope(f.renderer, "another-user");
    const firstB = await create("B-live-before-return", liveB, liveBHeaders);
    assert.equal(firstB.isError, undefined, JSON.stringify(firstB));
    assert.equal(f.registry.listTabs("B-live-session").length, 1);
    if (viaLogout) await f.registry.setUserScope(f.renderer, null);
    await f.registry.setUserScope(f.renderer, "fixture-user");
    assert.notEqual(f.registry.scope().scopeId, originalScope);
    const deleted = await create("deleted-A-after-return", f.binding, deletedHeaders);
    assert.equal(deleted.isError, true); assert.match(JSON.stringify(deleted.content), /会话已删除/);
    assert.deepEqual(f.registry.listTabs("product-s1"), []);
    const survivingA = await create("A-live-after-return", liveA, liveAHeaders);
    assert.equal(survivingA.isError, undefined, JSON.stringify(survivingA));
    assert.equal(f.registry.listTabs("A-live-session").length, 1, "A's undeleted stable binding remains usable");
    await f.registry.setUserScope(f.renderer, "another-user");
    const survivingB = await create("B-live-after-return", liveB, liveBHeaders);
    assert.equal(survivingB.isError, undefined, JSON.stringify(survivingB));
    assert.equal(f.registry.listTabs("B-live-session").length, 1, "B's undeleted stable binding remains usable after its own round trip");
    await f.registry.setUserScope(f.renderer, "fixture-user");
    const stillDeleted = await create("deleted-A-after-second-return", f.binding, deletedHeaders);
    assert.equal(stillDeleted.isError, true); assert.match(JSON.stringify(stillDeleted.content), /会话已删除/);
    assert.deepEqual(f.registry.listTabs("product-s1"), []);
    assert.deepEqual(f.navigation, []);
  });
}

test("disconnecting the original HTTP request cancels its Worker without dispatching queued browser work", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const payload = JSON.stringify(f.body("disconnect", f.script));
  const request = http.request(f.url, { method: "POST", headers: await f.headers() });
  const closed = new Promise<void>(resolve => { request.once("error", () => resolve()); request.once("close", () => resolve()); });
  request.end(payload);
  await f.entered.promise;
  request.destroy();
  await closed; await f.disconnected.promise;
  f.release.resolve(); await f.finished.promise; await nextTurn();
  const recovered = await f.run("after-disconnect", "nodeRepl.write(await browser.tabs.list());");
  assert.equal(recovered.isError, undefined, JSON.stringify(recovered));
  assert.deepEqual(f.navigation, []);
  assert.equal(f.registry.listTabs("product-s1").length, 1);
});
