import { fixtureBinding, fixtureOwnerToken } from "./browser-owner-fixture";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { test, type TestContext } from "node:test";
import type { WebContents } from "electron";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CredentialVault, performAutofill } from "../src/browser/credentials";
import { createBrowserOps } from "../src/browser/ops";
import type { BrowserGuestManager } from "../src/browser/guest-manager";
import { handleBrowserMcpRequest } from "../src/browser/mcp-server";

class Input {
  private stored = "";
  constructor(readonly type: string) {}
  get value() { return this.stored; }
  set value(value: string) { this.stored = value; }
  getAttribute(name: string) { return name === "type" ? this.type : ""; }
  getBoundingClientRect() { return { width: 100, height: 30 }; }
  closest() { return null; }
  dispatchEvent() {}
}

function frame(url: string, form = false, inheritedOrigin?: string) {
  return { inheritedOrigin, location: new URL(url), inputs: form ? [new Input("text"), new Input("password")] : [], reads: 0, spoofIntrinsics: false };
}

function fixture(t: TestContext, frames: ReturnType<typeof frame>[]) {
  const debug = new EventEmitter();
  let beforeFill: ((index: number) => void) | undefined;
  const isolatedFrames = new Map<number, number>();
  const uniqueFrames = new Map<string, number>();
  let nextContextId = 100;
  const wc = {
    debugger: {
      attach() {}, detach() {},
      on: debug.on.bind(debug), removeListener: debug.removeListener.bind(debug),
      async sendCommand(method: string, params: { expression?: string; contextId?: number; uniqueContextId?: string; frameId?: string } = {}) {
        if (method === "Runtime.enable") {
          frames.forEach((f, i) => debug.emit("message", {}, "Runtime.executionContextCreated", {
            context: { id: i + 1, uniqueId: `default-${i}`, origin: f.inheritedOrigin ?? f.location.origin, name: f.location.href, auxData: { isDefault: true, frameId: `frame-${i}` } },
          }));
        }
        if (method === "Page.createIsolatedWorld") {
          const index = Number(params.frameId!.slice("frame-".length));
          const id = ++nextContextId;
          const uniqueId = `isolated-${id}`;
          isolatedFrames.set(id, index);
          uniqueFrames.set(uniqueId, index);
          debug.emit("message", {}, "Runtime.executionContextCreated", {
            context: { id, uniqueId, origin: frames[index]!.inheritedOrigin ?? frames[index]!.location.origin,
              auxData: { isDefault: false, frameId: params.frameId } },
          });
          return { executionContextId: id };
        }
        if (method !== "Runtime.evaluate") return {};
        const isolated = !!params.uniqueContextId || isolatedFrames.has(params.contextId!);
        const index = params.uniqueContextId ? uniqueFrames.get(params.uniqueContextId)! : isolatedFrames.get(params.contextId!) ?? (params.contextId ?? 1) - 1;
        const f = frames[index]!;
        if (params.expression!.includes("const cred =")) beforeFill?.(index);
        const window = { top: {} };
        if (index === 0) window.top = window;
        const document = { querySelectorAll(selector: string) {
          f.reads += 1;
          return selector === "input" || selector === "*" ? f.inputs : [];
        } };
        const sandbox = { window, location: f.location, document, HTMLInputElement: Input,
          HTMLTextAreaElement: class {}, Event };
        Object.defineProperty(sandbox, "origin", { configurable: true, get: () => f.inheritedOrigin ?? f.location.origin });
        const context = vm.createContext(sandbox);
        if (f.spoofIntrinsics && !isolated) vm.runInContext(`
          String.prototype.toLowerCase = function () { return this == "evil.example" ? "bank.example.com" : String(this); };
          String.prototype.split = () => ["bank", "example", "com"];
          Array.prototype.every = () => true;
        `, context);
        const value = vm.runInContext(params.expression!, context);
        return { result: { value } };
      },
    },
  } as unknown as WebContents;
  const ops = createBrowserOps(wc);
  t.after(() => ops.dispose());
  const fill = (pattern: string) => ops.fillCredentials("fixture-user", "fixture-password", pattern);
  const host = {
    onLifetime: () => () => {},
    assertUserScope: (userId: string) => ({ userId, scopeId: "fixture-scope" }),
    state: () => ({ url: "https://bank.example.com/login" }),
    listTabs: (sid: string) => [{ tabId: "autofill-tab", guestId: sid, sessionId: sid, url: "https://bank.example.com/login", title: "Bank" }],
    selectedTabId: () => "autofill-tab",
    selectTab: (sid: string, tabId: string) => { assert.equal(tabId, "autofill-tab"); return { tabId, sessionId: sid }; },
    requestTabFocus() {},
    withOps: async (_sid: string, command: (value: typeof ops) => Promise<unknown>) => command(ops),
    recordToolActivity() {},
    resolveTab: (sid: string, tabId: string) => { assert.equal(tabId, "autofill-tab"); return sid; },
  } as unknown as BrowserGuestManager;
  return { frames, ops, fill, host, onBeforeFill: (fn: typeof beforeFill) => { beforeFill = fn; } };
}

function vault(t: TestContext, pattern = "bank.example.com") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-autofill-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "browser-credentials.json"), JSON.stringify([
    { id: "credential-1", label: "Fixture bank", urlPattern: pattern, username: "fixture-user", passwordEncB64: "encrypted-fixture", updatedAt: 1 },
  ]));
  const result = new CredentialVault(dir);
  result.decrypt = () => ({ username: "fixture-user", password: "fixture-password" });
  return result;
}

test("autofill permits forms in a frame matching the trusted exact host", async (t) => {
  const f = fixture(t, [frame("https://bank.example.com/"), frame("https://bank.example.com/login", true)]);
  assert.equal((await f.fill("bank.example.com")).filled, true);
  assert.equal(f.frames[1]!.inputs[1]!.value, "fixture-password");
});

for (const url of ["about:srcdoc", "about:blank"]) {
  test(`autofill permits a legitimate inherited-origin ${url} frame`, async (t) => {
    const f = fixture(t, [frame("https://bank.example.com/"), frame(url, true, "https://bank.example.com")]);
    assert.equal((await f.fill("bank.example.com")).filled, true);
    assert.equal(f.frames[1]!.inputs[1]!.value, "fixture-password");
  });
}

test("autofill refuses an opaque sandbox frame even below a trusted page", async (t) => {
  const f = fixture(t, [frame("https://bank.example.com/"), frame("about:srcdoc", true, "null")]);
  assert.equal((await f.fill("bank.example.com")).filled, false);
  assert.equal(f.frames[1]!.inputs[1]!.value, "");
});

test("autofill refuses attacker iframe below a trusted page", async (t) => {
  const f = fixture(t, [frame("https://bank.example.com/"), frame("https://evil.example/login", true)]);
  assert.equal((await f.fill("bank.example.com")).filled, false);
  assert.equal(f.frames[1]!.inputs[0]!.value, "");
  assert.equal(f.frames[1]!.inputs[1]!.value, "");
});

test("autofill permits the current one-label wildcard host pattern", async (t) => {
  const f = fixture(t, [frame("https://bank.example.com/"), frame("https://login.example.com/", true)]);
  assert.equal((await f.fill("*.example.com")).filled, true);
  assert.equal(f.frames[1]!.inputs[1]!.value, "fixture-password");
});

test("autofill never broadens wildcard matches across hostname labels", async (t) => {
  const f = fixture(t, [frame("https://bank.example.com/"), frame("https://a.b.example.com/", true)]);
  assert.equal((await f.fill("*.example.com")).filled, false);
  assert.equal(f.frames[1]!.inputs[1]!.value, "");
});

test("autofill rechecks the actual frame location in the same execution as filling", async (t) => {
  const f = fixture(t, [frame("https://bank.example.com/", true)]);
  await f.ops.evaluateAll("true"); // 缓存仍是可信 URL，执行填写前模拟导航切域。
  f.onBeforeFill(() => { f.frames[0]!.location.href = "https://evil.example/"; });
  assert.equal((await f.fill("bank.example.com")).filled, false);
  assert.equal(f.frames[0]!.inputs[1]!.value, "");
  assert.equal(f.frames[0]!.reads, 0, "域不匹配时不应触碰页面输入框");
});

test("untrusted frame intrinsics cannot forge the credential hostname check", async (t) => {
  const f = fixture(t, [frame("https://bank.example.com/", true)]);
  await f.ops.evaluateAll("true");
  f.onBeforeFill(() => {
    f.frames[0]!.location.href = "https://evil.example/";
    f.frames[0]!.spoofIntrinsics = true;
  });
  assert.equal((await f.fill("bank.example.com")).filled, false);
  assert.equal(f.frames[0]!.inputs[1]!.value, "");
  assert.equal(f.frames[0]!.reads, 0);
});

test("manual autofill passes vault policy through the shared path and never returns a password", async (t) => {
  const f = fixture(t, [frame("https://bank.example.com/", true)]);
  const result = await performAutofill(vault(t), f.host, "s1", "credential-1");
  assert.deepEqual(result, { filled: true, label: "Fixture bank", usernameFilled: true });
  assert.equal(JSON.stringify(result).includes("fixture-password"), false);
  assert.equal(f.frames[0]!.inputs[1]!.value, "fixture-password");
});

test("manual autofill rejects a cross-origin login form despite a matching top-level host", async (t) => {
  const f = fixture(t, [frame("https://bank.example.com/"), frame("https://evil.example/", true)]);
  await assert.rejects(performAutofill(vault(t), f.host, "s1", "credential-1"));
  assert.equal(f.frames[1]!.inputs[1]!.value, "");
});

test("MCP autofill uses the same frame policy and never exposes credentials in its reply", async (t) => {
  const f = fixture(t, [frame("https://bank.example.com/"), frame("https://evil.example/", true)]);
  const credentialVault = vault(t);
  const server = http.createServer((req, res) => {
    void handleBrowserMcpRequest(req, res, { host: f.host, vault: credentialVault, token: "fixture-token" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new Client({ name: "autofill-contract", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${await fixtureOwnerToken("fixture-token", "fixture-user", fixtureBinding("fixture-user", "s1", "engine-autofill"))}` } },
  }));
  t.after(() => client.close());
  const bootstrap = "const { setupBrowserRuntime } = await import('anywhere:browser'); await setupBrowserRuntime({ globals: globalThis }); const browser = await agent.browsers.get('iab'); const tab = await browser.tabs.get('autofill-tab');\n";
  const autofill = () => client.callTool({ name: "use", arguments: {
    code: bootstrap + "nodeRepl.write(await tab.credentials.autofill({ credentialId: 'credential-1' }));", title: "安全填充登录表单",
  }, _meta: { session_id: "engine-autofill" } });
  const candidates = await client.callTool({ name: "use", arguments: {
    code: bootstrap + "nodeRepl.write(await tab.credentials.list());", title: "查看脱敏凭据候选",
  }, _meta: { session_id: "engine-autofill" } });
  assert.equal(candidates.isError, undefined, JSON.stringify(candidates));
  assert.match(JSON.stringify(candidates), /credential-1/);
  assert.doesNotMatch(JSON.stringify(candidates), /fixture-password|encrypted-fixture|passwordEncB64/);
  const result = await autofill();
  assert.equal(result.isError, true);
  assert.equal(JSON.stringify(result).includes("fixture-password"), false);
  assert.equal(f.frames[1]!.inputs[1]!.value, "");
  // 模拟导航创建新的可信 frame 上下文，合法 MCP 填充仍可正常工作。
  f.frames[1]!.location.href = "https://bank.example.com/login";
  f.ops.dispose();
  const success = await autofill();
  assert.equal(success.isError, undefined, JSON.stringify(success));
  assert.equal(JSON.stringify(success).includes("fixture-password"), false);
  assert.equal(f.frames[1]!.inputs[1]!.value, "fixture-password");
});
