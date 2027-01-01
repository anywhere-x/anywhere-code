import { fixtureBinding, fixtureOwnerToken } from "./browser-owner-fixture";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BrowserGuestManager } from "../src/browser/guest-manager";
import type { BrowserWindow, WebContents } from "electron";
import type { BrowserOps } from "../src/browser/ops";
import type { CredentialVault } from "../src/browser/credentials";
import type { BrowserBindingScope } from "../../contracts/browser-service";
import { handleBrowserMcpRequest } from "../src/browser/mcp-server";
import { browserScriptManifest } from "../src/browser/script-documentation";

const bootstrap = "const { setupBrowserRuntime } = await import('anywhere:browser'); await setupBrowserRuntime({ globals: globalThis }); const browser = await agent.browsers.get('iab');\n";
const meta = (sessionId = "engine-s1", agentId = "main") => ({ session_id: sessionId, agent_id: agentId, call_id: "call-1" });
const call = (client: Client, code: string, metadata = meta()) =>
  client.callTool({ name: "use", arguments: { code: bootstrap + code, title: "检查浏览器契约" }, _meta: metadata });
const resultJson = (result: Awaited<ReturnType<Client["callTool"]>>) => {
  assert.equal(result.isError, undefined, JSON.stringify(result));
  const text = (result.content as Array<{ text: string }>)[0]!.text;
  // Strings are plain text; fixtures explicitly JSON.stringify structured values they need to parse.
  return text.startsWith("[") || text.startsWith("{") ? JSON.parse(text) : text;
};
const selected = "const tab = await browser.tabs.selected(); if (!tab) throw new Error('No selected tab');\n";
const navigate = (client: Client, metadata = meta(), url = "https://one.example/") => call(client,
  `const tab = await browser.tabs.selected() ?? await browser.tabs.new(); await tab.goto(${JSON.stringify(url)});`, metadata);

async function fixture(t: TestContext) {
  const pages = new Map<string, string>();
  const calls: Array<{ sessionId: string; operation: string }> = [];
  const destroyed: string[] = [];
  const renderer = { id: 10 } as WebContents;
  const registry = new BrowserGuestManager(() => ({ webContents: renderer, isDestroyed: () => false }) as BrowserWindow, {
    emit() {}, makePartition: (sid, generation) => `partition-${sid}-${generation}`,
  });
  await registry.setUserScope(renderer, "fixture-user");
  t.after(() => registry.destroyAll());
  let scopeId = "fixture-scope";
  let rotateAfterCapture = false;
  const host = {
    onLifetime: registry.onLifetime.bind(registry),
    assertUserScope: (userId: string, expectedScope?: string) => {
      if (rotateAfterCapture && expectedScope !== undefined) { scopeId = "replacement-scope"; rotateAfterCapture = false; }
      if (userId !== "fixture-user" || (expectedScope !== undefined && expectedScope !== scopeId)) throw new Error("账号scope不匹配");
      return { userId, scopeId };
    },
    resolveTab: registry.resolveTab.bind(registry),
    createTab: registry.createTab.bind(registry),
    selectTab: registry.selectTab.bind(registry),
    selectedTabId: registry.selectedTabId.bind(registry),
    requestTabFocus: registry.requestTabFocus.bind(registry),
    finalizeTabs: registry.finalizeTabs.bind(registry),
    listTabs: (sid: string) => registry.listTabs(sid).map(tab => ({ ...tab, url: pages.get(tab.guestId) ?? tab.url })),
    async closeTab(sid: string, tabId: string) {
      const guestId = registry.resolveTab(sid, tabId);
      await registry.closeTab(sid, tabId);
      destroyed.push(guestId); pages.delete(guestId);
      return true;
    },
    async destroySession(sid: string) {
      for (const tab of registry.listTabs(sid)) { destroyed.push(tab.guestId); pages.delete(tab.guestId); }
      await registry.destroySession(sid);
    },
    recordToolActivity() {},
    async navigateFromScript(sessionId: string, generation: number, url: string, assertActive: () => void) {
      assert.equal(generation, 1); assertActive();
      calls.push({ sessionId, operation: "navigate" }); pages.set(sessionId, url);
    },
    state(sessionId: string) { return { url: pages.get(sessionId), title: sessionId }; },
    async ensure(sessionId: string) { return { generation: 1, url: pages.get(sessionId) }; },
    async withOps<T>(sessionId: string, command: (ops: BrowserOps) => Promise<T>) {
      calls.push({ sessionId, operation: "snapshot" });
      return command({ snapshot: async () => ({ url: pages.get(sessionId), title: sessionId, elements: [], viewport: { width: 800, height: 600 } }) } as unknown as BrowserOps);
    },
    async captureJpeg(sessionId: string, generation: number) {
      assert.equal(generation, 1);
      calls.push({ sessionId, operation: "capture" });
      return { dataBase64: "anBlZw==", width: 800, height: 600 };
    },
  } as unknown as BrowserGuestManager;
  const server = http.createServer((req, res) => {
    void handleBrowserMcpRequest(req, res, { host, vault: {} as CredentialVault, token: "contract-token" })
      .then(handled => { if (!handled) { res.writeHead(404); res.end(); } })
      .catch((error: unknown) => { res.writeHead(500); res.end(String(error)); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  async function connect(binding: BrowserBindingScope | undefined = fixtureBinding(), secret = "contract-token", owner = "fixture-user") {
    const client = new Client({ name: "engine-contract", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp"), {
      requestInit: { headers: { Authorization: `Bearer ${await fixtureOwnerToken(secret, owner, binding)}` } },
    }));
    t.after(() => client.close());
    return client;
  }
  const client = await connect();
  return { client, connect, pages, calls, destroyed, url, registry, rotateOnNextAuthentication: () => { rotateAfterCapture = true; } };
}

test("signed engine identity maps main and child scripts to the product guest; cleanup deletes all owned tabs", async t => {
  const f = await fixture(t);
  assert.equal((await navigate(f.client)).isError, undefined);
  assert.equal((await navigate(f.client, meta("engine-s1", "child"))).isError, undefined);
  const result = await call(f.client, selected + "nodeRepl.write(await tab.playwright.domSnapshot());");
  assert.match(JSON.stringify(result.content), /one.example/);
  assert.deepEqual([...f.pages], [["product-s1", "https://one.example/"]]);
  assert.deepEqual(f.calls, [
    { sessionId: "product-s1", operation: "navigate" },
    { sessionId: "product-s1", operation: "navigate" },
    { sessionId: "product-s1", operation: "snapshot" },
  ]);
  const tabId = resultJson(await call(f.client, "nodeRepl.write((await browser.tabs.new()).id);"));
  await call(f.client, `const tab = await browser.tabs.get(${JSON.stringify(tabId)}); await tab.goto('https://extra.example/');`);
  const guestId = f.registry.resolveTab("product-s1", tabId);
  assert.equal((await fetch(f.url + "/internal/session/product-s1/browser", { method: "DELETE", headers: { Authorization: "Bearer contract-token" } })).status, 200);
  assert.equal(f.pages.size, 0);
  assert.deepEqual(f.destroyed, ["product-s1", guestId]);
  assert.deepEqual(f.registry.listTabs("product-s1"), []);
  const afterDelete = await call(f.client, "nodeRepl.write(await browser.tabs.list());");
  assert.equal(afterDelete.isError, true);
  assert.match(JSON.stringify(afterDelete.content), /会话已删除/);
});

test("multiple tabs navigate, select defaults, capture, finalize and close without crossing the signed owner", async t => {
  const f = await fixture(t);
  const one = resultJson(await call(f.client, "nodeRepl.write((await browser.tabs.new('https://one.example/')).id);"));
  const two = resultJson(await call(f.client, "nodeRepl.write((await browser.tabs.new()).id);"));
  assert.notEqual(one, two);
  const oneGuest = f.registry.resolveTab("product-s1", one), twoGuest = f.registry.resolveTab("product-s1", two);
  for (const [id, url] of [[one, "https://one.example/"], [two, "https://two.example/"]]) {
    assert.equal((await call(f.client, `const tab = await browser.tabs.get(${JSON.stringify(id)}); await tab.goto(${JSON.stringify(url)});`)).isError, undefined);
  }
  assert.equal(resultJson(await call(f.client, selected + "nodeRepl.write(tab.id);")), two);
  assert.match(JSON.stringify((await call(f.client, selected + "nodeRepl.write(await tab.playwright.domSnapshot());")).content), /two.example/);
  assert.match(JSON.stringify((await call(f.client, `const tab = await browser.tabs.get(${JSON.stringify(one)}); nodeRepl.write(await tab.playwright.domSnapshot());`)).content), /one.example/);
  await call(f.client, `const tab = await browser.tabs.get(${JSON.stringify(one)}); nodeRepl.emitImage(await tab.screenshot());`);
  assert.deepEqual(f.calls.at(-1), { sessionId: oneGuest, operation: "capture" });
  await call(f.client, `await browser.tabs.finalize({ keep: [{ tab: ${JSON.stringify(one)}, status: 'deliverable' }] });`);
  assert.equal(f.registry.listTabs("product-s1").find(tab => tab.tabId === one)?.status, "deliverable");
  assert.equal(f.registry.listTabs("product-s1").length, 2, "finalize does not close omitted tabs");
  const other = await f.connect(fixtureBinding("fixture-user", "product-s2"));
  for (const operation of ["await tab.goto('https://evil.example/');", "await tab.playwright.domSnapshot();", "await tab.screenshot();", "await tab.close();", "await tab.credentials.autofill();", "nodeRepl.write(tab.id);"]) {
    const result = await call(other, `const tab = await browser.tabs.get(${JSON.stringify(two)}); ${operation}`);
    assert.equal(result.isError, true, operation);
    assert.match(JSON.stringify(result.content), /Unknown browser tab|不属于/);
  }
  // Even a signed product ID equal to an opaque guest key cannot adopt its tab.
  const fabricated = await f.connect(fixtureBinding("fixture-user", twoGuest));
  assert.equal((await call(fabricated, `await browser.tabs.get(${JSON.stringify(two)});`)).isError, true);
  assert.equal((await call(f.client, `await (await browser.tabs.get(${JSON.stringify(one)})).close();`)).isError, undefined);
  assert.equal((await call(f.client, `await browser.tabs.get(${JSON.stringify(one)});`)).isError, true);
  assert.equal(f.pages.has(twoGuest), true);
  const remaining = resultJson(await call(f.client, "nodeRepl.write(JSON.stringify(await browser.tabs.list()));"));
  assert.deepEqual(remaining.map((tab: { id: string }) => tab.id), [two]);
  assert.deepEqual(remaining.filter((tab: { active: boolean }) => tab.active).map((tab: { id: string }) => tab.id), [two]);
  assert.equal((await call(f.client, `await (await browser.tabs.get(${JSON.stringify(two)})).close();`)).isError, undefined);
  assert.deepEqual(resultJson(await call(f.client, "nodeRepl.write(await browser.tabs.list());")), []);
  const replacement = resultJson(await call(f.client, "nodeRepl.write((await browser.tabs.new()).id);"));
  assert.notEqual(replacement, one); assert.notEqual(replacement, two);
  for (const stale of [one, two, f.registry.resolveTab("product-s1", replacement)]) {
    assert.equal((await call(f.client, `await browser.tabs.get(${JSON.stringify(stale)});`)).isError, true, "closed IDs and raw guest keys cannot target a replacement");
  }
});

test("same owner/engine id on different connections maps separately and cleanup is isolated", async t => {
  const f = await fixture(t);
  const other = await f.connect(fixtureBinding("fixture-user", "product-s2", "engine-s1", "connection-2", "product-1"));
  await navigate(f.client); await navigate(other, meta(), "https://two.example/");
  assert.deepEqual([...f.pages], [["product-s1", "https://one.example/"], ["product-s2", "https://two.example/"]]);
  await fetch(f.url + "/internal/session/product-s1/browser", { method: "DELETE", headers: { Authorization: "Bearer contract-token" } });
  assert.deepEqual([...f.pages], [["product-s2", "https://two.example/"]]);
  assert.match(JSON.stringify((await call(other, selected + "nodeRepl.write(await tab.playwright.domSnapshot());")).content), /two.example/);
});

test("wrong engine identity and self-reported owner scope cannot select another guest", async t => {
  const f = await fixture(t);
  for (const metadata of [
    meta("engine-s2"), meta("product-s1"),
    { ...meta(), product_session_id: "product-s2" }, { ...meta(), engine_session_id: "engine-s2" },
    { ...meta(), owner_user_id: "other" }, { ...meta(), connection_id: "connection-2" }, { ...meta(), product_id: "product-2" },
    { ...meta(), scope: fixtureBinding("fixture-user", "product-s2") },
    { ...meta(), binding: fixtureBinding("fixture-user", "product-s2") },
  ]) assert.equal((await navigate(f.client, metadata)).isError, true, JSON.stringify(metadata));
  assert.equal(f.pages.size, 0); assert.deepEqual(f.calls, []);
  await assert.rejects(f.connect(fixtureBinding("other"), "contract-token", "other"), /账号/);
  // The credential carries no signature, so a wrong launch secret is not what protects the bridge.
  // What is refused is a header that is not exactly one the product grammar issued.
  for (const authorization of ["Bearer not-a-credential", "Bearer anywhere-browser.", "Bearer anywhere-browser.@@@"]) {
    const response = await fetch(f.url + "/mcp", { method: "POST", signal: AbortSignal.timeout(5000),
      headers: { Authorization: authorization, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    assert.equal(response.status, 401, authorization);
    await response.text();
  }
});

test("account-only and administrator credentials discover but cannot call; only admin cleans up", async t => {
  const f = await fixture(t);
  const legacy = new Client({ name: "catalogue", version: "1" });
  await legacy.connect(new StreamableHTTPClientTransport(new URL(f.url + "/mcp"), { requestInit: { headers: { Authorization: `Bearer ${await fixtureOwnerToken("contract-token")}` } } }));
  t.after(() => legacy.close());
  assert.deepEqual((await legacy.listTools()).tools.map(tool => tool.name), ["use"]);
  await assert.rejects(navigate(legacy), /已绑定会话/);
  const admin = new Client({ name: "probe", version: "1" });
  await admin.connect(new StreamableHTTPClientTransport(new URL(f.url + "/mcp"), { requestInit: { headers: { Authorization: "Bearer contract-token" } } }));
  t.after(() => admin.close());
  assert.deepEqual((await admin.listTools()).tools.map(tool => tool.name), ["use"]);
  await assert.rejects(navigate(admin), /管理凭据/);
  const denied = await fetch(f.url + "/internal/session/product-s1/browser", { method: "DELETE", headers: { Authorization: `Bearer ${await fixtureOwnerToken("contract-token", "fixture-user", fixtureBinding())}` } });
  assert.equal(denied.status, 401);
  assert.equal(f.pages.size, 0);
});

test("scope change between authentication and dispatch rejects in-flight scripts", async t => {
  const f = await fixture(t); f.rotateOnNextAuthentication();
  const result = await navigate(f.client);
  assert.equal(result.isError, true); assert.match(JSON.stringify(result.content), /scope/);
  assert.equal(f.pages.size, 0); assert.deepEqual(f.calls, []);
});

test("missing or obsolete nested metadata is rejected before touching state", async t => {
  const f = await fixture(t);
  for (const metadata of [undefined, { obsolete: { session_id: "engine-s1" } }]) {
    const result = await f.client.callTool({ name: "use", arguments: { code: bootstrap + "await browser.tabs.new();", title: "验证身份围栏" }, ...(metadata ? { _meta: metadata } : {}) });
    assert.equal(result.isError, true); assert.match(JSON.stringify(result.content), /缺少调用方身份/);
  }
  assert.equal(f.pages.size, 0);
});

test("MCP publishes only strict js/code/title/timeout_ms and rejects retired tools and invalid arguments", async t => {
  const f = await fixture(t);
  const { tools } = await f.client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ["use"]);
  const schema = tools[0]!.inputSchema;
  assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), ["code", "timeout_ms", "title"]);
  assert.deepEqual([...schema.required ?? []].sort(), ["code", "title"]);
  assert.equal(schema.additionalProperties, false);
  const timeout = schema.properties?.timeout_ms as { type: string; minimum: number; maximum: number; default: number };
  assert.equal(timeout.type, "integer"); assert.equal(timeout.minimum, 1);
  assert.equal(timeout.maximum, 120000); assert.equal(timeout.default, 60000);
  for (const args of [
    { code: bootstrap, title: "" }, { code: "", title: "检查" }, { code: bootstrap, title: "检查", timeout_ms: 120001 },
    { code: bootstrap, title: "检查", timeout_ms: 0 }, { code: bootstrap, title: "检查", timeout_ms: 1.5 },
    { code: bootstrap, title: "检查", owner: "foreign" }, { code: bootstrap, title: "检查", action: "tabs_new" },
  ]) assert.equal((await f.client.callTool({ name: "use", arguments: args, _meta: meta() })).isError, true, JSON.stringify(args));
  for (const name of ["browser", "browser_navigate"]) {
    assert.equal((await f.client.callTool({ name, arguments: { action: "navigate", params: { url: "https://example.com" } }, _meta: meta() })).isError, true);
  }
  assert.equal(f.pages.size, 0);
});

test("public browser methods reject invalid navigation, viewport and tab-selection arguments", async t => {
  const f = await fixture(t);
  for (const code of [
    "const tab = await browser.tabs.new(); await tab.goto();",
    "const tab = await browser.tabs.new(); await tab.setViewportSize({ width: 1, height: 800 });",
    "await browser.tabs.new({ owner: 'foreign' });",
    "await browser.tabs.get();",
  ]) {
    const result = await call(f.client, code);
    assert.equal(result.isError, true, `${code}: ${JSON.stringify(result)}`);
  }
  assert.equal(f.pages.size, 0);
  assert.deepEqual(f.calls, []);
});

test("shipping skill names the sole browser tool and references the same full runtime API", async t => {
  const f = await fixture(t);
  const { tools } = await f.client.listTools();
  const root = path.resolve(__dirname, "../../../backend/builtin-skills/browser-guide");
  const skill = fs.readFileSync(path.join(root, "SKILL.md"), "utf8");
  assert.deepEqual([...new Set(skill.match(/\b(?:mcp__)?anywhere-browser__[a-z_]+\b/g))], [`anywhere-browser__${tools[0]!.name}`]);
  for (const name of ["api.md", "capabilities.json"]) assert.ok(fs.existsSync(path.join(root, "references", name)));
  const runtime = await call(f.client, "nodeRepl.write(await browser.documentation());");
  assert.equal(runtime.isError, undefined, JSON.stringify(runtime));
  const canonicalText = (value: string) => value.replace(/\r\n/g, "\n").trim();
  assert.equal(canonicalText((runtime.content as Array<{ text: string }>)[0]!.text), canonicalText(fs.readFileSync(path.join(root, "references/api.md"), "utf8")));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "references/capabilities.json"), "utf8")), browserScriptManifest);
  assert.equal(tools[0]!.name, browserScriptManifest.tool.name);
  assert.match(tools[0]!.description!, /pages/);
  assert.doesNotMatch(tools[0]!.description!, /setupBrowserRuntime|timeout_ms|import\(|nodeRepl/);
  const timeout = tools[0]!.inputSchema.properties?.timeout_ms as { default: number; maximum: number };
  assert.equal(timeout.default, browserScriptManifest.tool.defaultTimeoutMs);
  assert.equal(timeout.maximum, browserScriptManifest.tool.maxTimeoutMs);
  assert.match(skill, /产品会话/); assert.match(skill, /不返回密码/);
  assert.doesNotMatch(skill, /一个 Anywhere 会话对应一个浏览器实例/);
});

test("MCP screenshot emits an image captured from the signed product session", async t => {
  const f = await fixture(t);
  const result = await call(f.client, "const tab = await browser.tabs.new(); nodeRepl.emitImage(await tab.screenshot());");
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual(result.content, [{ type: "image", data: "anBlZw==", mimeType: "image/jpeg" }]);
  assert.deepEqual(f.calls, [{ sessionId: "product-s1", operation: "capture" }]);
});
