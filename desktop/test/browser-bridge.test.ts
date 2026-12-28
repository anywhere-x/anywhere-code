import { fixtureBinding, fixtureOwnerToken } from "./browser-owner-fixture";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startBrowserBridge } from "../src/browser/bridge";
import { BrowserGuestManager } from "../src/browser/guest-manager";
import type { BrowserWindow, WebContents } from "electron";
import type { CredentialVault } from "../src/browser/credentials";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

function fixtureHeaders(token?: string) {
  return { Connection: "close", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}
function profile(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "browser-bridge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const navigation = (sid = "engine-s1") => ({ name: "use", arguments: {
  code: "const { setupBrowserRuntime } = await import('anywhere:browser'); await setupBrowserRuntime({ globals: globalThis }); const browser = await agent.browsers.get('iab'); const tab = await browser.tabs.selected() ?? await browser.tabs.new(); await tab.goto('https://fixture.example/');",
  title: "验证浏览器桥接导航",
}, _meta: { session_id: sid } });

async function makeHost(t: TestContext, onNavigate: (sid: string, url: string) => void) {
  const renderer = { id: 12 } as WebContents;
  const registry = new BrowserGuestManager(() => ({ webContents: renderer, isDestroyed: () => false }) as BrowserWindow, { emit() {} });
  await registry.setUserScope(renderer, "fixture-user");
  t.after(() => registry.destroyAll());
  const host = {
    onLifetime: registry.onLifetime.bind(registry),
    assertUserScope: registry.assertUserScope.bind(registry),
    resolveTab: registry.resolveTab.bind(registry),
    createTab: registry.createTab.bind(registry),
    selectTab: registry.selectTab.bind(registry),
    selectedTabId: registry.selectedTabId.bind(registry),
    requestTabFocus: registry.requestTabFocus.bind(registry),
    listTabs: registry.listTabs.bind(registry),
    recordToolActivity() {},
    async ensure() { return { generation: 1 }; },
    async navigateFromScript(sessionId: string, generation: number, url: string, assertActive: () => void) {
      assert.equal(generation, 1); assertActive(); onNavigate(sessionId, url);
    },
  } as unknown as BrowserGuestManager;
  return { host, selectOwner: (owner: string) => registry.setUserScope(renderer, owner) };
}

async function fixture(t: TestContext) {
  const navigations: Array<{ sessionId: string; url: string }> = [];
  const { host, selectOwner } = await makeHost(t, (sessionId, url) => navigations.push({ sessionId, url }));
  const bridge = await startBrowserBridge(host, {} as CredentialVault, { userDataDir: profile(t) });
  t.after(async () => { bridge.close(); await bridge.closed; });
  return { bridge, navigations, selectOwner, url: `http://127.0.0.1:${bridge.port}` };
}

test("production browser bridge finishes unknown paths with an empty 404 response", async (t) => {
  const f = await fixture(t);
  const response = await fetch(f.url + "/removed-route", { headers: fixtureHeaders(), signal: AbortSignal.timeout(500) });
  assert.equal(response.status, 404); assert.equal(await response.text(), ""); assert.deepEqual(f.navigations, []);
});

test("production browser bridge finishes unsupported internal methods with 404", async (t) => {
  const f = await fixture(t);
  const response = await fetch(f.url + "/internal/session/s1/browser", { method: "POST", headers: fixtureHeaders(f.bridge.token), signal: AbortSignal.timeout(500) });
  assert.equal(response.status, 404); assert.equal(await response.text(), ""); assert.deepEqual(f.navigations, []);
});

test("production bridge accepts authenticated unified browser requests", async (t) => {
  const f = await fixture(t);
  const client = new Client({ name: "bridge-contract", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url + "/mcp"), {
    requestInit: { headers: fixtureHeaders(await fixtureOwnerToken(f.bridge.token, "fixture-user", fixtureBinding())) },
  }));
  t.after(() => client.close());
  const result = await client.callTool(navigation());
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual(f.navigations, [{ sessionId: "product-s1", url: "https://fixture.example/" }]);
});

test("同profile重启后端口复用；引擎冻结的凭据照常可用，管理密钥仍每次轮换", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const userDataDir = profile(t);
  const requestedPorts: number[] = [];
  const originalListen = http.Server.prototype.listen;
  t.mock.method(http.Server.prototype, "listen", function (this: http.Server, ...args: unknown[]) {
    requestedPorts.push(args[0] as number); assert.equal(args[1], "127.0.0.1");
    if (requestedPorts.length === 1) args[0] = 0;
    return Reflect.apply(originalListen, this, args);
  });
  const navigations: string[] = [];
  const firstHost = await makeHost(t, sessionId => { navigations.push(sessionId); });
  const first = await startBrowserBridge(firstHost.host, {} as CredentialVault, { userDataDir });
  t.after(async () => { first.close(); await first.closed; });
  const frozenConfig = Object.freeze({ url: `http://127.0.0.1:${first.port}/mcp`, headers: Object.freeze(fixtureHeaders(await fixtureOwnerToken(first.token, "fixture-user", fixtureBinding()))) });
  async function callWithFrozenConfig() {
    const client = new Client({ name: "unchanged-engine-config", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(frozenConfig.url), { requestInit: { headers: frozenConfig.headers } }));
      await client.callTool(navigation());
    } finally { await client.close(); }
  }
  await callWithFrozenConfig(); first.close(); await first.closed;
  t.mock.timers.setTime(new Date("2026-01-04T00:00:00Z").getTime());
  const secondHost = await makeHost(t, sessionId => { navigations.push(sessionId); });
  const second = await startBrowserBridge(secondHost.host, {} as CredentialVault, { userDataDir });
  t.after(async () => { second.close(); await second.closed; });
  assert.deepEqual(requestedPorts, [9003, first.port]); assert.equal(second.port, first.port);
  assert.ok(second.token !== first.token);
  // The whole point of the stable credential: an Engine that stored this header with a Run before the
  // restart, and resumes after it, is still accepted. The frozen config is exactly such a stored header.
  await callWithFrozenConfig();
  assert.deepEqual(navigations, ["product-s1", "product-s1"]);
  // The per-launch administrator secret is a different authority and does rotate: an old one is refused.
  const oldAdmin = await fetch(`http://127.0.0.1:${second.port}/internal/session/product-s1/browser/suspend`, {
    method: "POST", headers: { Authorization: `Bearer ${first.token}` }, signal: AbortSignal.timeout(500),
  });
  assert.equal(oldAdmin.status, 401);
  await oldAdmin.text();
});

test("管理Bearer只允许探测；旧账号JWT即使指定未知sid也不能在B创建guest", async (t) => {
  const f = await fixture(t);
  const administrator = new Client({ name: "admin-probe", version: "1" });
  await administrator.connect(new StreamableHTTPClientTransport(new URL(f.url + "/mcp"), { requestInit: { headers: fixtureHeaders(f.bridge.token) } }));
  t.after(() => administrator.close());
  assert.equal((await administrator.listTools()).tools.length, 1);
  await assert.rejects(administrator.callTool(navigation("unknown-A")), /管理凭据/);
  const oldToken = await fixtureOwnerToken(f.bridge.token); await f.selectOwner("B");
  const old = await fetch(f.url + "/mcp", { method: "POST", headers: { ...fixtureHeaders(oldToken), "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: navigation("never-created-A") }) });
  assert.equal(old.ok, false); assert.deepEqual(f.navigations, []);
  const current = new Client({ name: "B", version: "1" });
  await current.connect(new StreamableHTTPClientTransport(new URL(f.url + "/mcp"), { requestInit: { headers: fixtureHeaders(await fixtureOwnerToken(f.bridge.token, "B", fixtureBinding("B", "B-product", "B-engine"))) } }));
  t.after(() => current.close()); await current.callTool(navigation("B-engine"));
  assert.deepEqual(f.navigations, [{ sessionId: "B-product", url: "https://fixture.example/" }]);
});
