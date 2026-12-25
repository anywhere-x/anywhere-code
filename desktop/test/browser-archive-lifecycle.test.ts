import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { BrowserWindow, WebContents } from "electron";
import type { BrowserBindingScope } from "../../contracts/browser-service";
import type { CredentialVault } from "../src/browser/credentials";
import { BrowserGuestManager, type BrowserGuestIntent } from "../src/browser/guest-manager";
import { handleBrowserMcpRequest } from "../src/browser/mcp-server";
import type { BrowserOps } from "../src/browser/ops";
import { fixtureBinding, fixtureOwnerToken } from "./browser-owner-fixture";

const secret = "archive-lifecycle-fixture-secret";
const bootstrap = "const { setupBrowserRuntime } = await import('anywhere:browser'); await setupBrowserRuntime({ globals: globalThis }); const browser = await agent.browsers.get('iab');\n";
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
interface ScriptResult { isError?: boolean; content: Array<{ type: string; text?: string }> }

async function fixture(t: TestContext) {
  const renderer = { id: 321 } as WebContents;
  const guests = new Map<number, ReturnType<typeof makeGuest>>();
  const navigations: Array<{ guestId: string; generation: number; url: string }> = [];
  const disposed: string[] = [];
  let nextNativeId = 1000;
  let snapshotGate: { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred>; finished: ReturnType<typeof deferred> } | undefined;
  function makeGuest(intent: BrowserGuestIntent) {
    const emitter = new EventEmitter();
    let destroyed = false;
    let url = "about:blank";
    const wc = {
      id: ++nextNativeId, hostWebContents: renderer,
      isDestroyed: () => destroyed, getType: () => "webview", getURL: () => url, getTitle: () => "Archive fixture",
      isLoading: () => false, isDevToolsOpened: () => false,
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
      async loadURL(next: string) {
        assert.equal(destroyed, false, "a retired physical guest must not navigate");
        url = next; navigations.push({ guestId: intent.guestId, generation: intent.generation, url });
        emitter.emit("did-finish-load");
      },
      close() { if (!destroyed) { destroyed = true; emitter.emit("destroyed"); } },
      on: emitter.on.bind(emitter), once: emitter.once.bind(emitter),
    } as unknown as WebContents;
    return { intent, wc, emitter, isDestroyed: () => destroyed };
  }
  const manager = new BrowserGuestManager(() => ({ webContents: renderer, isDestroyed: () => false }) as BrowserWindow, {
    emit() {}, makePartition: (id, generation) => `archive-fixture-${id}-${generation}`,
    webContentsFromId: id => guests.get(id)?.wc ?? null,
    partitionMatches: (wc, partition) => guests.get(wc.id)?.intent.partition === partition,
    installSecurity() {},
    createOps: wc => ({
      evaluate: async () => undefined,
      snapshot: async () => {
        const gate = snapshotGate;
        if (gate) { gate.entered.resolve(); await gate.release.promise; gate.finished.resolve(); }
        return { url: wc.getURL(), title: wc.getTitle(), elements: [], viewport: { width: 800, height: 600 } };
      },
      dispose: () => { disposed.push(guests.get(wc.id)!.intent.guestId); },
    }) as unknown as BrowserOps,
  });
  await manager.setUserScope(renderer, "fixture-user");
  async function attach(guestId: string) {
    const intent = manager.createIntent(renderer, guestId);
    const found = [...guests.values()].find(guest => guest.intent.guestId === guestId && guest.intent.generation === intent.generation);
    if (found) return found;
    const guest = makeGuest(intent); guests.set(guest.wc.id, guest);
    assert.equal(manager.claimWillAttach(intent), true);
    manager.observeAttachedGuest(renderer, guest.wc);
    await manager.attachReady(renderer, { ...intent, webContentsId: guest.wc.id });
    return guest;
  }
  // Only native attachment is driven by this fixture. HTTP, Worker, facade, queues,
  // generation checks and lifecycle transitions all use the production implementation.
  const host = new Proxy(manager, {
    get(target, key) {
      if (key === "ensure") return async (guestId: string) => { await attach(guestId); return target.ensure(guestId); };
      if (key === "withOps") return async <T>(guestId: string, command: (ops: BrowserOps) => Promise<T>) => {
        await attach(guestId); return target.withOps(guestId, command);
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const server = http.createServer((req, res) => {
    void handleBrowserMcpRequest(req, res, { host, vault: {} as CredentialVault, token: secret })
      .then(handled => { if (!handled) { res.writeHead(404); res.end(); } })
      .catch((error: unknown) => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    snapshotGate?.release.resolve();
    await manager.destroyAll();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const binding = fixtureBinding();
  const headers = async (identity = binding) => ({
    Authorization: `Bearer ${await fixtureOwnerToken(secret, identity.owner_user_id, identity)}`,
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
  });
  const body = (id: string, code: string, identity = binding) => ({ jsonrpc: "2.0", id, method: "tools/call", params: {
    name: "use", arguments: { code: bootstrap + code, title: "验证会话归档与浏览器恢复" }, _meta: { session_id: identity.engine_session_id },
  } });
  async function run(id: string, code: string, identity = binding): Promise<ScriptResult> {
    const response = await fetch(url + "/mcp", { method: "POST", headers: await headers(identity), body: JSON.stringify(body(id, code, identity)) });
    assert.equal(response.status, 200);
    return (await response.json() as { result: ScriptResult }).result;
  }
  const lifecycle = (action: "suspend" | "restore" | "delete", sessionId = binding.product_session_id, authorization = `Bearer ${secret}`) =>
    fetch(`${url}/internal/session/${sessionId}/browser${action === "delete" ? "" : `/${action}`}`, {
      method: action === "delete" ? "DELETE" : "POST", headers: { Authorization: authorization },
    });
  function holdSnapshot() {
    snapshotGate = { entered: deferred(), release: deferred(), finished: deferred() };
    return snapshotGate;
  }
  return { manager, renderer, guests, navigations, disposed, attach, server, url, binding, headers, body, run, lifecycle, holdSnapshot };
}

async function confirmed(response: Response, key: "suspended" | "restored" | "destroyed") {
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { [key]: true });
}
function succeeds(result: ScriptResult): string {
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return result.content[0]?.text ?? "";
}
function fails(result: ScriptResult, pattern: RegExp): void {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.match(JSON.stringify(result.content), pattern);
}

test("archive closes all physical tabs, cancels active/queued Workers, and explicit restore opens only fresh pages", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const first = f.manager.createTab("product-s1"), second = f.manager.createTab("product-s1");
  const a = await f.attach(first.guestId), b = await f.attach(second.guestId);
  const otherBinding = fixtureBinding("fixture-user", "other-product", "other-engine", "other-connection");
  const other = f.manager.createTab(otherBinding.product_session_id);
  const unaffected = await f.attach(other.guestId);
  const gate = f.holdSnapshot();
  const running = f.run("old-worker", `const tab = await browser.tabs.get(${JSON.stringify(first.tabId)}); await tab.playwright.domSnapshot(); await tab.goto('https://stale-worker.example/');`);
  await gate.entered.promise;
  const queuedSeen = once(f.server, "request");
  const queued = f.run("queued-worker", "await browser.tabs.new();");
  await queuedSeen;
  await confirmed(await f.lifecycle("suspend"), "suspended");
  fails(await running, /cancel|取消/i); fails(await queued, /cancel|取消|归档/i);
  assert.deepEqual(f.manager.listTabs("product-s1"), []);
  assert.deepEqual(f.manager.snapshot().intents.map(intent => intent.guestId), [other.guestId]);
  assert.equal(a.isDestroyed(), true); assert.equal(b.isDestroyed(), true); assert.equal(unaffected.isDestroyed(), false);
  assert.deepEqual(new Set(f.disposed), new Set([first.guestId, second.guestId]));
  fails(await f.run("archived-call", "await browser.tabs.new();"), /归档/);
  succeeds(await f.run("other-session", "nodeRepl.write(await browser.tabs.list());", otherBinding));
  const ownerHeaders = await f.headers();
  const denied = await f.lifecycle("restore", "product-s1", ownerHeaders.Authorization);
  assert.equal(denied.status, 401); await denied.text();
  fails(await f.run("still-archived", "await browser.tabs.new();"), /归档/);
  await confirmed(await f.lifecycle("restore"), "restored");
  assert.deepEqual(f.manager.listTabs("product-s1"), [], "restore never restores old tab state");
  const newTabId = succeeds(await f.run("new-worker", "const tab = await browser.tabs.new(); await tab.goto('https://fresh.example/'); nodeRepl.write(tab.id);"));
  const fresh = f.manager.listTabs("product-s1")[0]!;
  assert.equal(fresh.tabId, newTabId);
  assert.equal(fresh.url, "https://fresh.example/");
  assert.notEqual(fresh.guestId, first.guestId); assert.notEqual(fresh.guestId, second.guestId);
  for (const old of [a, b]) {
    fails(await f.run(`old-tab-${old.intent.tabId}`, `await browser.tabs.get(${JSON.stringify(old.intent.tabId)});`), /Unknown browser tab|已关闭|不属于/);
    assert.throws(() => f.manager.createIntent(f.renderer, old.intent.guestId), /generation|失效/);
    assert.equal(f.manager.claimWillAttach(old.intent), false);
    await assert.rejects(f.manager.attachReady(f.renderer, { ...old.intent, webContentsId: old.wc.id }), /generation/);
    await assert.rejects(f.manager.navigateFromRenderer(f.renderer, old.intent.guestId, old.intent.generation, "https://old-generation.example/"), /generation/);
    await assert.rejects(f.manager.runWithOps(old.intent.guestId, old.intent.generation, async () => "stale"), /generation/);
    old.emitter.emit("destroyed"); old.emitter.emit("render-process-gone");
  }
  gate.release.resolve(); await gate.finished.promise; await nextTurn();
  assert.deepEqual(f.navigations.map(item => item.url), ["https://fresh.example/"]);
  assert.deepEqual(f.manager.listTabs("product-s1").map(tab => tab.tabId), [newTabId]);
});

test("a signed HTTP request that began before archive cannot enter after restore when its body arrives late", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const payload = JSON.stringify(f.body("late-http", "await browser.tabs.new();"));
  const received = once(f.server, "request");
  const request = http.request(f.url + "/mcp", { method: "POST", headers: { ...await f.headers(), "Content-Length": Buffer.byteLength(payload) } });
  t.after(() => request.destroy());
  const result = new Promise<{ status?: number; body: { result: ScriptResult } }>((resolve, reject) => {
    request.once("error", reject);
    request.once("response", response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => { chunks.push(chunk); });
      response.once("end", () => { resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }); });
    });
  });
  request.write(payload.slice(0, -1)); await received;
  await confirmed(await f.lifecycle("suspend"), "suspended");
  await confirmed(await f.lifecycle("restore"), "restored");
  request.end(payload.slice(-1));
  const late = await result;
  assert.equal(late.status, 200); fails(late.body.result, /cancel|取消/i);
  assert.deepEqual(f.manager.listTabs("product-s1"), []);
  succeeds(await f.run("fresh-http", "nodeRepl.write((await browser.tabs.new()).id);"));
  assert.equal(f.manager.listTabs("product-s1").length, 1);
});

test("archive before the first script survives account changes, and neither owner nor foreign signed tokens can restore", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const originalHeaders = await f.headers();
  await confirmed(await f.lifecycle("suspend"), "suspended");
  await f.manager.setUserScope(f.renderer, "other-user");
  const foreign = fixtureBinding("other-user", "foreign-product", "foreign-engine", "foreign-connection");
  succeeds(await f.run("foreign-live", "nodeRepl.write((await browser.tabs.new()).id);", foreign));
  for (const authorization of [originalHeaders.Authorization, (await f.headers(foreign)).Authorization, "Bearer wrong-admin", ""]) {
    for (const action of ["suspend", "restore", "delete"] as const) {
      const denied = await f.lifecycle(action, "product-s1", authorization);
      assert.equal(denied.status, 401); await denied.text();
    }
  }
  const staleOwner = await fetch(f.url + "/mcp", { method: "POST", headers: originalHeaders, body: JSON.stringify(f.body("old-owner", "await browser.tabs.new();")) });
  assert.equal(staleOwner.status, 400); assert.match(await staleOwner.text(), /账号|scope/);
  await f.manager.setUserScope(f.renderer, "fixture-user");
  fails(await f.run("A-still-archived", "await browser.tabs.new();"), /归档/);
  await confirmed(await f.lifecycle("restore"), "restored");
  const restored = await fetch(f.url + "/mcp", { method: "POST", headers: originalHeaders, body: JSON.stringify(f.body("A-restored", "nodeRepl.write((await browser.tabs.new()).id);")) });
  assert.equal(restored.status, 200);
  succeeds((await restored.json() as { result: ScriptResult }).result);
  assert.equal(f.manager.listTabs("product-s1").length, 1);
  const forbiddenBinding: BrowserBindingScope = { ...f.binding, owner_user_id: "other-user" };
  const forbidden = await fetch(f.url + "/mcp", { method: "POST", headers: await f.headers(forbiddenBinding), body: JSON.stringify(f.body("wrong-account-same-session", "await browser.tabs.new();", forbiddenBinding)) });
  assert.equal(forbidden.status, 400); assert.match(await forbidden.text(), /账号|scope/);
  assert.equal(f.manager.listTabs("product-s1").length, 1);
});

test("permanent deletion cannot be undone by suspend/restore or account round trips, while other sessions remain usable", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  succeeds(await f.run("before-delete", "nodeRepl.write((await browser.tabs.new()).id);"));
  await confirmed(await f.lifecycle("suspend"), "suspended");
  await confirmed(await f.lifecycle("delete"), "destroyed");
  for (const action of ["restore", "suspend", "restore"] as const) {
    const denied = await f.lifecycle(action);
    assert.equal(denied.status, 409); assert.match(await denied.text(), /永久删除/);
  }
  await confirmed(await f.lifecycle("delete"), "destroyed");
  for (const owner of [null, "other-user", null, "fixture-user"] as const) await f.manager.setUserScope(f.renderer, owner);
  fails(await f.run("after-delete", "await browser.tabs.new();"), /会话已删除/);
  assert.throws(() => f.manager.createTab("product-s1"), /会话已删除/);
  assert.deepEqual(f.manager.listTabs("product-s1"), []);
  const other = fixtureBinding("fixture-user", "surviving-product", "surviving-engine");
  succeeds(await f.run("surviving", "nodeRepl.write((await browser.tabs.new()).id);", other));
  assert.equal(f.manager.listTabs(other.product_session_id).length, 1);
});

test("a restore waiting on cleanup cannot undo a later permanent deletion", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product-s1"); await f.attach(tab.guestId);
  const gate = deferred(), entered = deferred();
  const originalDestroy = f.manager.destroy.bind(f.manager);
  t.mock.method(f.manager, "destroy", async (...args: Parameters<BrowserGuestManager["destroy"]>) => {
    entered.resolve(); await gate.promise; await originalDestroy(...args);
  });
  t.after(() => gate.resolve());
  const suspending = f.lifecycle("suspend"); await entered.promise;
  const restoreSeen = once(f.server, "request");
  const restoring = f.lifecycle("restore"); await restoreSeen;
  const deleteSeen = once(f.server, "request");
  const deleting = f.lifecycle("delete"); await deleteSeen;
  gate.resolve();
  await confirmed(await suspending, "suspended"); await confirmed(await deleting, "destroyed");
  const restored = await restoring;
  assert.equal(restored.status, 409); await restored.text();
  fails(await f.run("still-deleted", "await browser.tabs.new();"), /会话已删除/);
  assert.deepEqual(f.manager.listTabs("product-s1"), []);
});

test("restore is idempotent and does not cancel a fresh Worker after a successful unarchive", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await confirmed(await f.lifecycle("suspend"), "suspended");
  await confirmed(await f.lifecycle("restore"), "restored");
  const tabId = succeeds(await f.run("create-fresh", "nodeRepl.write((await browser.tabs.new()).id);"));
  const gate = f.holdSnapshot();
  const running = f.run("fresh-running", `const tab = await browser.tabs.get(${JSON.stringify(tabId)}); await tab.playwright.domSnapshot(); await tab.goto('https://still-live.example/');`);
  await gate.entered.promise;
  await confirmed(await f.lifecycle("restore"), "restored");
  gate.release.resolve(); succeeds(await running);
  assert.deepEqual(f.navigations.map(item => item.url), ["https://still-live.example/"]);
});

test("cleanup failures keep the session suspended and cannot be swallowed by a subsequent restore", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product-s1"); await f.attach(tab.guestId);
  t.mock.method(f.manager, "destroy", async () => { throw new Error("Fixture native cleanup failed"); });
  const suspended = await f.lifecycle("suspend");
  assert.equal(suspended.status, 500); assert.match(await suspended.text(), /cleanup failed/);
  const restored = await f.lifecycle("restore");
  assert.equal(restored.status, 500); assert.match(await restored.text(), /cleanup failed/);
  fails(await f.run("failed-cleanup-admission", "await browser.tabs.new();"), /归档/);
});

test("archive retires historical opaque guest keys even after manual close and account switching removed their live tabs", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const first = f.manager.createTab("product-s1"), closed = f.manager.createTab("product-s1");
  const a = await f.attach(first.guestId), b = await f.attach(closed.guestId);
  await f.manager.closeTab("product-s1", closed.tabId);
  await f.manager.setUserScope(f.renderer, "other-user");
  const foreign = fixtureBinding("other-user", "other-product", "other-engine");
  succeeds(await f.run("foreign-before-archive", "nodeRepl.write((await browser.tabs.new()).id);", foreign));
  const foreignTab = f.manager.listTabs(foreign.product_session_id)[0]!;
  await confirmed(await f.lifecycle("suspend"), "suspended");
  assert.deepEqual(f.manager.listTabs(foreign.product_session_id).map(tab => tab.tabId), [foreignTab.tabId]);
  await confirmed(await f.lifecycle("restore"), "restored");
  succeeds(await f.run("foreign-after-restore", "nodeRepl.write(await browser.tabs.list());", foreign));
  await f.manager.setUserScope(f.renderer, "fixture-user");
  for (const old of [a, b]) {
    assert.throws(() => f.manager.createIntent(f.renderer, old.intent.guestId), /generation|失效/);
    assert.equal(f.manager.claimWillAttach(old.intent), false);
    await assert.rejects(f.manager.attachReady(f.renderer, { ...old.intent, webContentsId: old.wc.id }), /generation/);
  }
  succeeds(await f.run("fresh-after-account-return", "nodeRepl.write((await browser.tabs.new()).id);"));
  const fresh = f.manager.listTabs("product-s1")[0]!;
  assert.notEqual(fresh.guestId, first.guestId); assert.notEqual(fresh.guestId, closed.guestId);
});

for (const [action, failure] of [
  ["suspend", "Fixture native close failed"], ["suspend", "ERR_ABORTED: Fixture native close failed"],
  ["delete", "Fixture native close failed"], ["delete", "ERR_ABORTED: Fixture native close failed"],
] as const) {
  test(`${action} retains failed native closes for every retry, including ${failure}`, { timeout: 5000 }, async t => {
    const f = await fixture(t);
    const tab = f.manager.createTab("product-s1"), old = await f.attach(tab.guestId);
    let failures = 2;
    const originalClose = old.wc.close.bind(old.wc);
    t.mock.method(old.wc, "close", () => {
      if (failures-- > 0) throw new Error(failure);
      originalClose();
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const failed = await f.lifecycle(action);
      assert.equal(failed.status, 500); assert.match(await failed.text(), /native close failed/);
      assert.equal(old.isDestroyed(), false);
      assert.deepEqual(f.manager.listTabs("product-s1"), []);
      const restore = await f.lifecycle("restore");
      assert.equal(restore.status, action === "delete" ? 409 : 500); await restore.text();
      fails(await f.run(`blocked-cleanup-${attempt}`, "await browser.tabs.new();"), action === "delete" ? /会话已删除/ : /归档/);
    }
    await confirmed(await f.lifecycle(action), action === "delete" ? "destroyed" : "suspended");
    assert.equal(old.isDestroyed(), true);
    if (action === "suspend") {
      await confirmed(await f.lifecycle("restore"), "restored");
      succeeds(await f.run("after-cleanup-retry", "nodeRepl.write((await browser.tabs.new()).id);"));
    } else {
      const rejected = await f.lifecycle("restore");
      assert.equal(rejected.status, 409); await rejected.text();
      fails(await f.run("permanently-deleted-after-retry", "await browser.tabs.new();"), /会话已删除/);
    }
    assert.deepEqual(f.disposed, [tab.guestId], "cleanup retries cannot dispose a generation twice");
  });
}
