import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import type { BrowserWindow, WebContents } from "electron";
import { BrowserGuestManager, type BrowserGuestEvent, type BrowserGuestIntent } from "../src/browser/guest-manager";
import type { GuestSecurityCallbacks } from "../src/browser/webview-guest-security";
import type { BrowserOps } from "../src/browser/ops";

async function fixture(t: TestContext) {
  const host = { id: 1 } as WebContents;
  const events: BrowserGuestEvent[] = [];
  const guests = new Map<number, ReturnType<typeof makeGuest>>();
  const hooks = new Map<string, GuestSecurityCallbacks>();
  const disposed: string[] = [];
  const rejectedUrls = new Set<string>();
  const loadBarriers = new Map<string, Promise<void>>();
  const attachBarriers = new Map<number, Promise<void>>();
  let nextId = 10;
  function makeGuest(intent: BrowserGuestIntent) {
    const emitter = new EventEmitter();
    let url = "about:blank";
    let destroyed = false;
    let readsAfterDestroyed = 0;
    const native = <T>(read: () => T): T => {
      if (destroyed) { readsAfterDestroyed += 1; throw new TypeError("Object has been destroyed"); }
      return read();
    };
    const id = ++nextId;
    const wc = {
      id, hostWebContents: host, getType: () => native(() => "webview"),
      isDestroyed: () => destroyed,
      getURL: () => native(() => url), getTitle: () => native(() => `title-${intent.tabId}`), isLoading: () => native(() => false),
      loadURL: async (next: string) => {
        native(() => undefined);
        const barrier = loadBarriers.get(next);
        if (barrier) await barrier;
        if (rejectedUrls.has(next)) throw new Error("ERR_NAME_NOT_RESOLVED");
        url = next; emitter.emit("did-finish-load");
      },
      navigationHistory: {
        canGoBack: () => native(() => false), canGoForward: () => native(() => false),
      },
      isDevToolsOpened: () => native(() => false), close() {},
      on: emitter.on.bind(emitter), once: emitter.once.bind(emitter),
    } as unknown as WebContents;
    return {
      wc, emitter, partition: intent.partition, intent,
      destroyPhysical(notify = true) { destroyed = true; if (notify) emitter.emit("destroyed"); },
      readsAfterDestroyed: () => readsAfterDestroyed,
    };
  }
  const manager = new BrowserGuestManager(() => ({ webContents: host, isDestroyed: () => false }) as BrowserWindow, {
    emit: (event) => {
      events.push(event);
      if (event.type === "guest-surface-request") queueMicrotask(() => {
        manager.surfaceStable(host, { ...event.request, leaseId: event.request.leaseId });
      });
    },
    webContentsFromId: (id) => guests.get(id)?.wc ?? null,
    makePartition: (sid, generation) => `partition-${sid}-${generation}`,
    partitionMatches: (wc, partition) => guests.get(wc.id)?.partition === partition,
    installSecurity: (_wc, intent, callbacks) => { hooks.set(intent.sessionId, callbacks); },
    createOps: (wc) => ({
      evaluate: async () => { await attachBarriers.get(wc.id); },
      snapshot: async () => ({ url: wc.getURL(), title: wc.getTitle() }),
      captureJpeg: async () => ({ dataBase64: Buffer.from(wc.getURL()).toString("base64"), width: 900, height: 600 }),
      dispose: () => { disposed.push(guests.get(wc.id)!.intent.tabId); },
    }) as unknown as BrowserOps,
  });
  await manager.setUserScope(host, "fixture-user");
  t.after(() => manager.destroyAll());
  const observe = (guestId: string) => {
    const intent = manager.createIntent(host, guestId);
    const guest = makeGuest(intent); guests.set(guest.wc.id, guest);
    assert.equal(manager.claimWillAttach(intent), true);
    manager.observeAttachedGuest(host, guest.wc);
    return guest;
  };
  const attach = async (guestId: string) => {
    const guest = observe(guestId);
    const receipt = await manager.attachReady(host, { ...guest.intent, webContentsId: guest.wc.id });
    return { ...guest, receipt };
  };
  return { host, manager, events, hooks, disposed, observe, attach, rejectedUrls, loadBarriers, attachBarriers };
}

test("real manager owns independent guest generations, navigation, state and screenshot leases per tab", async (t) => {
  const f = await fixture(t);
  const first = f.manager.createTab("product-one", "https://one.example/");
  const second = f.manager.createTab("product-one", "https://two.example/");
  assert.equal(first.guestId, "product-one", "first page preserves primary thumbnail compatibility");
  assert.notEqual(first.tabId, second.tabId);
  const a = await f.attach(first.guestId), b = await f.attach(second.guestId);
  assert.equal(a.intent.productSessionId, "product-one");
  assert.equal(b.intent.productSessionId, "product-one");
  assert.notEqual(a.intent.partition, b.intent.partition);
  assert.equal(f.manager.state(first.guestId)?.url, "https://one.example/");
  assert.equal(f.manager.state(second.guestId)?.url, "https://two.example/");
  await Promise.all([
    f.manager.navigate(first.guestId, "https://one.example/changed"),
    f.manager.navigate(second.guestId, "https://two.example/changed"),
  ]);
  const results = await Promise.all([
    f.manager.withOps(first.guestId, (ops) => ops.snapshot()),
    f.manager.withOps(second.guestId, (ops) => ops.snapshot()),
  ]);
  assert.equal(results[0]!.url, "https://one.example/changed");
  assert.equal(results[1]!.url, "https://two.example/changed");
  const shots = await Promise.all([
    f.manager.captureJpeg(first.guestId, a.intent.generation, { viewport: { width: 900, height: 600 } }),
    f.manager.captureJpeg(second.guestId, b.intent.generation, { viewport: { width: 800, height: 500 } }),
  ]);
  assert.equal(Buffer.from(shots[0]!.dataBase64, "base64").toString(), "https://one.example/changed");
  assert.equal(Buffer.from(shots[1]!.dataBase64, "base64").toString(), "https://two.example/changed");
  const requests = f.events.filter((event) => event.type === "guest-surface-request");
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0]!.request.leaseId, requests[1]!.request.leaseId);
  assert.deepEqual(new Set(requests.map((event) => event.sessionId)), new Set([first.guestId, second.guestId]));
  assert.equal(f.events.some((event) => /focus|select/.test(event.type)), false);
});

test("explicit owner validation rejects foreign/forged keys; select changes only the tool default", async (t) => {
  const f = await fixture(t);
  const one = f.manager.createTab("owner-one"), two = f.manager.createTab("owner-one"), foreign = f.manager.createTab("owner-two");
  assert.equal(f.manager.resolveTab("owner-one"), one.guestId);
  f.manager.selectTab("owner-one", two.tabId);
  assert.equal(f.manager.resolveTab("owner-one"), two.guestId);
  assert.equal(f.manager.resolveTab("owner-one", one.tabId), one.guestId);
  assert.throws(() => f.manager.resolveTab("owner-one", foreign.tabId), /不属于/);
  assert.throws(() => f.manager.resolveTab(two.guestId), /不属于/);
  await assert.rejects(f.manager.closeTab("owner-two", two.tabId), /不属于/);
  assert.throws(() => f.manager.selectTab("owner-two", two.tabId), /不属于/);
  await f.manager.closeTab("owner-one", two.tabId);
  assert.equal(f.manager.resolveTab("owner-one"), one.guestId);
  assert.throws(() => f.manager.resolveTab("owner-one", two.tabId), /已关闭/);
  await f.manager.destroySession("owner-one");
  assert.deepEqual(f.manager.listTabs("owner-one"), []);
  assert.deepEqual(f.manager.listTabs("owner-two").map((tab) => tab.tabId), [foreign.tabId]);
});

test("trusted renderer selecting A updates the script default and a late inactive B cannot overwrite it", async t => {
  const f = await fixture(t);
  const a = f.manager.createTab("product"), b = f.manager.createTab("product");
  const attachedA = await f.attach(a.guestId), attachedB = await f.attach(b.guestId);
  f.manager.selectTab("product", b.tabId);
  assert.equal(f.manager.selectedTabId("product"), b.tabId);
  f.manager.setPanelActive(f.host, a.guestId, attachedA.intent.generation, true);
  assert.equal(f.manager.selectedTabId("product"), a.tabId, "manual visible-tab activation is authoritative for JS selected/list");
  assert.equal(f.manager.resolveTab("product"), a.guestId);
  f.manager.setPanelActive(f.host, b.guestId, attachedB.intent.generation, false);
  assert.equal(f.manager.selectedTabId("product"), a.tabId, "late deactivation of the previous tab does not select it again");
  f.manager.setPanelActive(f.host, a.guestId, attachedA.intent.generation, false);
  assert.equal(f.manager.selectedTabId("product"), a.tabId, "deactivation does not clear or replace the last verified selection");
  assert.throws(() => f.manager.setPanelActive({ id: 999 } as WebContents, b.guestId, attachedB.intent.generation, true), /主窗口/);
  assert.equal(f.manager.selectedTabId("product"), a.tabId, "an untrusted renderer cannot change the default");
});

test("a stale panel report is ignored without replacing the current tab selection", async t => {
  const f = await fixture(t);
  const old = f.manager.createTab("product");
  const retired = await f.attach(old.guestId);
  await f.manager.closeTab("product", old.tabId);
  const a = f.manager.createTab("product");
  const current = await f.attach(a.guestId);
  assert.equal(a.guestId, old.guestId);
  assert.ok(current.intent.generation > retired.intent.generation);
  const b = f.manager.createTab("product");
  const attachedB = await f.attach(b.guestId);
  f.manager.selectTab("product", b.tabId);
  // A renderer can report panel visibility for the generation it was showing just before Main
  // replaced it (physically recovered page, or the generation retired mid-flight). That is a
  // harmless observation, not an error: it must resolve quietly and change nothing.
  for (const active of [true, false]) {
    assert.doesNotThrow(() => f.manager.setPanelActive(f.host, old.guestId, retired.intent.generation, active));
    assert.equal(f.manager.selectedTabId("product"), b.tabId);
    assert.equal(f.manager.snapshot().intents.find(intent => intent.sessionId === a.guestId)?.generation, current.intent.generation, "an old report never triggers a new generation");
  }
  f.manager.setPanelActive(f.host, a.guestId, current.intent.generation, true);
  f.manager.setPanelActive(f.host, b.guestId, attachedB.intent.generation, false);
  assert.equal(f.manager.selectedTabId("product"), a.tabId);
  assert.doesNotThrow(() => f.manager.setPanelActive(f.host, old.guestId, retired.intent.generation, true));
  assert.equal(f.manager.selectedTabId("product"), a.tabId);
});

test("popup creates an owned background tab and preserves the source document/default", async (t) => {
  const f = await fixture(t);
  const source = f.manager.createTab("product", "https://source.example/");
  await f.attach(source.guestId);
  f.hooks.get(source.guestId)!.openInPage("https://popup.example/");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const tabs = f.manager.listTabs("product");
  assert.equal(tabs.length, 2);
  assert.equal(f.manager.state(source.guestId)?.url, "https://source.example/");
  assert.equal(f.manager.resolveTab("product"), source.guestId);
  const popup = tabs.find((tab) => tab.tabId !== source.tabId)!;
  await f.attach(popup.guestId);
  assert.equal(f.manager.state(popup.guestId)?.url, "https://popup.example/");
});

test("closing one tab fences its pending results while another tab keeps operating", async (t) => {
  const f = await fixture(t);
  const one = f.manager.createTab("product"), two = f.manager.createTab("product");
  const a = await f.attach(one.guestId); await f.attach(two.guestId);
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  const running = f.manager.runWithOps(one.guestId, a.intent.generation, async () => { await blocked; return "old result"; });
  await Promise.resolve();
  const closing = f.manager.closeTab("product", one.tabId);
  assert.throws(() => f.manager.resolveTab("product", one.tabId), /已关闭/);
  await f.manager.navigate(two.guestId, "https://survives.example/");
  finish();
  await assert.rejects(running, /旧 generation/); await closing;
  assert.equal(f.manager.state(two.guestId)?.url, "https://survives.example/");
  assert.deepEqual(f.disposed, [one.tabId]);
});

test("initial load failure remains page state and does not reject attachment or strand ready waiters", async (t) => {
  const f = await fixture(t);
  f.rejectedUrls.add("https://missing.example/");
  const tab = f.manager.createTab("product", "https://missing.example/");
  const ensuring = f.manager.ensure(tab.guestId);
  const attached = await f.attach(tab.guestId);
  assert.equal(attached.receipt.ready, true);
  await ensuring;
  await f.manager.withOps(tab.guestId, (ops) => ops.snapshot());
  assert.match(f.manager.state(tab.guestId)?.loadError ?? "", /ERR_NAME_NOT_RESOLVED/);
  assert.equal(f.manager.state(tab.guestId)?.loading, false);
  await f.manager.navigate(tab.guestId, "https://recovered.example/");
  assert.equal(f.manager.state(tab.guestId)?.url, "https://recovered.example/");
  assert.equal(f.manager.state(tab.guestId)?.loadError, null);
});

test("slow first document does not delay attach receipts or readiness", { timeout: 1000 }, async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  f.loadBarriers.set("https://slow.example/", new Promise<void>((resolve) => { release = resolve; }));
  const tab = f.manager.createTab("product", "https://slow.example/");
  const ensuring = f.manager.ensure(tab.guestId);
  const attached = await f.attach(tab.guestId);
  assert.equal(attached.receipt.ready, true);
  await ensuring;
  release();
  await f.manager.withOps(tab.guestId, (ops) => ops.snapshot());
  assert.equal(f.manager.state(tab.guestId)?.url, "https://slow.example/");
});

test("closing the last page never reuses its logical tabId, even when primary guestId is reused", async (t) => {
  const f = await fixture(t);
  const old = f.manager.createTab("product");
  const oldGuest = await f.attach(old.guestId);
  await f.manager.closeTab("product", old.tabId);
  const replacement = f.manager.createTab("product");
  assert.notEqual(replacement.tabId, old.tabId);
  assert.equal(replacement.guestId, old.guestId, "only the compatibility guest key may be reused");
  const current = await f.attach(replacement.guestId);
  assert.ok(current.intent.generation > oldGuest.intent.generation);
  assert.throws(() => f.manager.resolveTab("product", old.tabId), /已关闭/);
  assert.throws(() => f.manager.resolveTab("product", old.guestId), /已关闭/, "opaque guest key is not a logical tab ID");
  await assert.rejects(f.manager.closeTab("product", old.tabId), /已关闭/);
  await assert.rejects(f.manager.navigateFromRenderer(f.host, old.guestId, oldGuest.intent.generation, "https://old.example/"), /generation/);
  await assert.rejects(f.manager.runWithOps(old.guestId, oldGuest.intent.generation, async () => "old"), /generation/);
  assert.equal(f.manager.resolveTab("product", replacement.tabId), replacement.guestId);
  assert.deepEqual(f.manager.listTabs("product").map((tab) => tab.tabId), [replacement.tabId]);
});

test("account changes discard all tab ownership and reject old generation identities", async (t) => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const first = await f.attach(tab.guestId);
  await f.manager.setUserScope(f.host, "replacement-user");
  assert.deepEqual(f.manager.listTabs("product"), []);
  assert.throws(() => f.manager.resolveTab("product", tab.tabId), /已关闭/);
  await assert.rejects(f.manager.navigateFromRenderer(f.host, tab.guestId, first.intent.generation, "https://old.example/"), /generation/);
  const next = f.manager.createTab("product");
  const intent = f.manager.createIntent(f.host, next.guestId);
  assert.ok(intent.generation > first.intent.generation);
  assert.notEqual(intent.scopeId, first.intent.scopeId);
});

test("renderer reload recovers physical guests with stable logical ownership and observed page facts", async t => {
  const f = await fixture(t);
  const first = f.manager.createTab("product"), second = f.manager.createTab("product");
  const a = await f.attach(first.guestId), b = await f.attach(second.guestId);
  await f.manager.navigate(first.guestId, "https://observed.example/a");
  await f.manager.navigate(second.guestId, "https://observed.example/b");
  f.manager.finalizeTabs("product", [{ tabId: first.tabId, status: "handoff" }]);
  f.manager.selectTab("product", second.tabId);
  a.destroyPhysical(); b.destroyPhysical();
  const snapshot = f.manager.snapshot();
  for (const old of [a, b]) {
    const fresh = snapshot.intents.find(intent => intent.tabId === old.intent.tabId)!;
    assert.ok(fresh, "logical tab survives embedder reload");
    assert.equal(fresh.productSessionId, "product");
    assert.equal(fresh.guestId, old.intent.guestId);
    assert.equal(fresh.generation, old.intent.generation + 1);
    assert.notEqual(fresh.partition, old.intent.partition);
    assert.equal(old.readsAfterDestroyed(), 0);
    const state = snapshot.states.find(state => state.sessionId === old.intent.sessionId)!;
    assert.equal(state.url, old === a ? "https://observed.example/a" : "https://observed.example/b");
    assert.equal(state.title, `title-${old.intent.tabId}`);
    assert.ok(f.events.some(event => event.type === "state" && event.state.generation === fresh.generation
      && event.sessionId === fresh.sessionId && event.state.url === state.url && event.state.title === state.title),
    "live replacement events publish cached facts as well as the fresh intent");
  }
  assert.equal(f.manager.selectedTabId("product"), second.tabId);
  assert.equal(f.manager.listTabs("product")[0]!.status, "handoff");
  assert.deepEqual(f.disposed.sort(), [first.tabId, second.tabId].sort());
  const replacement = await f.attach(first.guestId);
  await f.manager.withOps(first.guestId, ops => ops.snapshot());
  assert.equal(replacement.receipt.generation, a.intent.generation + 1);
  assert.equal(f.manager.state(first.guestId)?.url, "https://observed.example/a");
  // Queued native callbacks may arrive after the new physical guest is already ready.
  a.emitter.emit("destroyed");
  a.emitter.emit("render-process-gone");
  a.emitter.emit("did-finish-load");
  a.emitter.emit("page-title-updated", {}, "stale title");
  a.emitter.emit("did-fail-load", {}, -105, "stale error", "https://stale.example/", true);
  assert.equal(f.manager.state(first.guestId)?.generation, replacement.intent.generation);
  assert.equal(f.manager.state(first.guestId)?.title, `title-${first.tabId}`);
  assert.equal(f.manager.state(first.guestId)?.loadError, null);
  assert.equal(a.readsAfterDestroyed(), 0);
  await assert.rejects(f.manager.attachReady(f.host, { ...a.intent, webContentsId: a.wc.id }), /generation/);
  await assert.rejects(f.manager.runWithOps(first.guestId, a.intent.generation, async () => "stale"), /generation/);
});

test("snapshot self-heals before the destroyed callback without invoking dead native methods", async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const old = await f.attach(tab.guestId);
  await f.manager.navigate(tab.guestId, "https://observed.example/");
  old.destroyPhysical(false);
  const snapshot = f.manager.snapshot();
  assert.equal(snapshot.intents[0]!.generation, old.intent.generation + 1);
  assert.equal(snapshot.states[0]!.generation, snapshot.intents[0]!.generation);
  assert.equal(snapshot.states[0]!.url, "https://observed.example/");
  assert.equal(snapshot.surfaceRequests.length, 0);
  assert.equal(old.readsAfterDestroyed(), 0);
  const fresh = await f.attach(tab.guestId);
  old.emitter.emit("destroyed");
  assert.equal(f.manager.snapshot().intents[0]!.generation, fresh.intent.generation);
});

test("createIntent and ensure detect a dead ready guest even without native destruction events", async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const old = await f.attach(tab.guestId);
  old.destroyPhysical(false);
  const next = f.manager.createIntent(f.host, tab.guestId);
  assert.equal(next.generation, old.intent.generation + 1);
  const fresh = await f.attach(tab.guestId);
  fresh.destroyPhysical(false);
  const ensuring = f.manager.ensure(tab.guestId);
  const replacement = await f.attach(tab.guestId);
  assert.equal((await ensuring).generation, replacement.intent.generation);
  assert.equal(replacement.intent.generation, fresh.intent.generation + 1);
  assert.equal(old.readsAfterDestroyed() + fresh.readsAfterDestroyed(), 0);
});

test("physical loss interrupts hung ops and capture queues and releases old surface leases", { timeout: 1000 }, async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const old = await f.attach(tab.guestId);
  await f.manager.resize(tab.guestId, 1200, 800);
  const running = f.manager.runWithOps(tab.guestId, old.intent.generation, async () => new Promise(() => {}));
  const queued = f.manager.runWithOps(tab.guestId, old.intent.generation, async () => "must not execute");
  const capture = f.manager.captureJpeg(tab.guestId, old.intent.generation);
  const outcomes = [running, queued, capture].map(promise => assert.rejects(promise, /generation|retiring|失效/));
  await new Promise<void>(resolve => setImmediate(resolve));
  old.destroyPhysical();
  await Promise.all(outcomes);
  assert.deepEqual(f.disposed, [tab.tabId]);
  assert.deepEqual(f.manager.snapshot().surfaceRequests, []);
  assert.ok(f.events.some(event => event.type === "guest-surface-release" && event.generation === old.intent.generation));
  const fresh = await f.attach(tab.guestId);
  assert.equal(await f.manager.runWithOps(tab.guestId, fresh.intent.generation, async () => "fresh"), "fresh");
});

test("destruction before attach-ready rejects old ready waiters and cannot accept a dead guest", async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const old = await f.attach(tab.guestId);
  await f.manager.detach(f.host, tab.guestId, old.intent.generation);
  const intent = f.manager.createIntent(f.host, tab.guestId);
  const waiting = f.manager.ensure(tab.guestId);
  const rejected = assert.rejects(waiting, /generation|retiring|失效/);
  // Observe a correctly partitioned new physical guest without completing attach-ready.
  const observed = f.observe(tab.guestId);
  observed.destroyPhysical();
  await rejected;
  await assert.rejects(f.manager.attachReady(f.host, { ...intent, webContentsId: observed.wc.id }), /generation/);
  assert.equal(f.manager.snapshot().intents[0]!.generation, intent.generation + 1);
});

test("destruction during debugger attachment cancels its receipt and cannot promote the old generation", async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const old = f.observe(tab.guestId);
  let finish!: () => void;
  f.attachBarriers.set(old.wc.id, new Promise<void>(resolve => { finish = resolve; }));
  const attaching = f.manager.attachReady(f.host, { ...old.intent, webContentsId: old.wc.id });
  const rejected = assert.rejects(attaching, /generation|retiring|失效/);
  old.destroyPhysical();
  await rejected;
  assert.deepEqual(f.disposed, [tab.tabId]);
  const fresh = await f.attach(tab.guestId);
  finish(); await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.manager.state(tab.guestId)?.generation, fresh.intent.generation);
  assert.equal(old.readsAfterDestroyed(), 0);
  assert.deepEqual(f.disposed, [tab.tabId], "late attachment cannot dispose the new ops or double-dispose old ops");
});

test("render-process-gone replaces a still-live physical wrapper without losing the logical tab", async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const old = await f.attach(tab.guestId);
  await f.manager.navigate(tab.guestId, "https://observed.example/");
  old.emitter.emit("render-process-gone");
  assert.equal(f.manager.snapshot().intents[0]!.generation, old.intent.generation + 1);
  assert.equal(f.manager.snapshot().states[0]!.url, "https://observed.example/");
  const fresh = await f.attach(tab.guestId);
  assert.equal(f.manager.state(tab.guestId)?.crashed, false);
  old.destroyPhysical();
  assert.equal(f.manager.state(tab.guestId)?.generation, fresh.intent.generation);
});

test("intentional retirement cancels dead calls with or without destroyed callbacks and never revives authority", { timeout: 1000 }, async t => {
  for (const action of ["close", "session", "account", "detach", "idle"] as const) {
    for (const notify of [true, false]) {
      const f = await fixture(t);
      const tab = f.manager.createTab("product");
      const old = await f.attach(tab.guestId);
      const running = f.manager.runWithOps(tab.guestId, old.intent.generation, async () => new Promise(() => {}));
      const rejected = assert.rejects(running, /generation|retiring|失效/);
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!notify) old.destroyPhysical(false);
      const count = f.events.filter(event => event.type === "guest-intent").length;
      const retiring = action === "close" ? f.manager.closeTab("product", tab.tabId)
        : action === "session" ? f.manager.destroySession("product")
        : action === "account" ? f.manager.setUserScope(f.host, "another-user")
        : action === "detach" ? f.manager.detach(f.host, tab.guestId, old.intent.generation)
        : f.manager.destroy(tab.guestId, "auto-idle");
      if (notify) old.destroyPhysical();
      await rejected; await retiring;
      assert.deepEqual(f.manager.snapshot().intents, [], `${action}: notify=${notify}`);
      assert.equal(f.events.filter(event => event.type === "guest-intent").length, count, `${action}: notify=${notify}`);
      assert.deepEqual(f.disposed, [tab.tabId], action);
    }
  }
});

test("manual close, session deletion, account rotation and graceful detach never revive destroyed guests", async t => {
  for (const action of ["close", "session", "account", "detach", "idle"] as const) {
    const f = await fixture(t);
    const tab = f.manager.createTab("product");
    const old = await f.attach(tab.guestId);
    if (action === "close") await f.manager.closeTab("product", tab.tabId);
    else if (action === "session") await f.manager.destroySession("product");
    else if (action === "account") await f.manager.setUserScope(f.host, "another-user");
    else if (action === "detach") await f.manager.detach(f.host, tab.guestId, old.intent.generation);
    else await f.manager.destroy(tab.guestId, "auto-idle");
    const count = f.events.filter(event => event.type === "guest-intent").length;
    old.destroyPhysical(); old.emitter.emit("render-process-gone");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(f.manager.snapshot().intents, [], action);
    assert.equal(f.events.filter(event => event.type === "guest-intent").length, count, action);
    assert.equal(old.readsAfterDestroyed(), 0);
  }
});

test("observed about:blank replaces an earlier URL and a fresh generation never guesses a requested document", async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product", "https://requested.example/");
  assert.equal(f.manager.snapshot().states[0]!.url, "about:blank");
  const observed = f.observe(tab.guestId);
  assert.equal(f.manager.snapshot().states[0]!.url, "about:blank");
  // Snapshotting the observed blank guest must not erase the still-pending initial load.
  await f.manager.attachReady(f.host, { ...observed.intent, webContentsId: observed.wc.id });
  await f.manager.withOps(tab.guestId, ops => ops.snapshot());
  assert.equal(f.manager.state(tab.guestId)?.url, "https://requested.example/");
  await f.manager.navigate(tab.guestId, "about:blank");
  observed.destroyPhysical();
  assert.equal(f.manager.snapshot().states[0]!.url, "about:blank");
  const fresh = await f.attach(tab.guestId);
  assert.equal(f.manager.state(tab.guestId)?.url, "about:blank");
  assert.equal(f.manager.state(tab.guestId)?.generation, fresh.intent.generation);
});

test("physical loss before the first document commits retains the requested initial URL and logical tab", async t => {
  const f = await fixture(t);
  const requested = "https://requested.example/slow-first";
  let release!: () => void;
  f.loadBarriers.set(requested, new Promise<void>(resolve => { release = resolve; }));
  t.after(() => release());
  const tab = f.manager.createTab("product", requested);
  const first = await f.attach(tab.guestId);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(first.wc.getURL(), "about:blank");
  f.manager.snapshot();
  first.emitter.emit("did-stop-loading");
  first.destroyPhysical();
  assert.equal(f.manager.snapshot().intents[0]!.tabId, tab.tabId);
  f.loadBarriers.delete(requested);
  const replacement = await f.attach(tab.guestId);
  await f.manager.withOps(tab.guestId, ops => ops.snapshot());
  assert.equal(replacement.wc.getURL(), requested, "recovery must retry the initial document rather than leave the new page blank");
  assert.equal(f.manager.resolveTab("product", tab.tabId), tab.guestId);
  await f.manager.closeTab("product", tab.tabId);
  assert.deepEqual(f.manager.listTabs("product"), []);
});

test("a second physical loss during gated URL restoration retains the last observed document", async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const first = await f.attach(tab.guestId);
  const observedUrl = "https://observed.example/restoring";
  await f.manager.navigate(tab.guestId, observedUrl);
  first.destroyPhysical();
  let release!: () => void;
  f.loadBarriers.set(observedUrl, new Promise<void>(resolve => { release = resolve; }));
  t.after(() => release());
  const second = await f.attach(tab.guestId);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(second.wc.getURL(), "about:blank", "fresh physical document is still bootstrap blank while loadURL is gated");
  f.manager.snapshot();
  second.emitter.emit("did-stop-loading");
  f.manager.state(tab.guestId);
  second.destroyPhysical();
  const replacement = f.manager.snapshot();
  assert.equal(replacement.states[0]!.url, observedUrl, "bootstrap blank must not replace the previously observed logical document on a second loss");
  assert.equal(replacement.intents[0]!.generation, first.intent.generation + 2);
  f.loadBarriers.delete(observedUrl);
  const third = await f.attach(tab.guestId);
  await f.manager.withOps(tab.guestId, ops => ops.snapshot());
  assert.equal(third.wc.getURL(), observedUrl, "third physical generation must actually restore the original observed URL");
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.manager.state(tab.guestId)?.generation, third.intent.generation);
  assert.equal(f.manager.state(tab.guestId)?.url, observedUrl);
});

test("explicit blank navigation releases pending restoration protection after a failed restore", async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const first = await f.attach(tab.guestId);
  const observedUrl = "https://observed.example/failed-restore";
  await f.manager.navigate(tab.guestId, observedUrl);
  first.destroyPhysical();
  f.rejectedUrls.add(observedUrl);
  const second = await f.attach(tab.guestId);
  await f.manager.withOps(tab.guestId, ops => ops.snapshot());
  assert.equal(second.wc.getURL(), "about:blank");
  assert.equal(f.manager.state(tab.guestId)?.url, observedUrl);
  await f.manager.navigate(tab.guestId, "about:blank");
  assert.equal(f.manager.state(tab.guestId)?.url, "about:blank");
  second.destroyPhysical();
  const third = await f.attach(tab.guestId);
  assert.equal(third.wc.getURL(), "about:blank");
  assert.equal(f.manager.state(tab.guestId)?.url, "about:blank");
});

test("an actually observed nonblank document replaces the pending restoration URL", async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const first = await f.attach(tab.guestId);
  const observedUrl = "https://observed.example/before-redirect";
  const redirectedUrl = "https://observed.example/committed-redirect";
  await f.manager.navigate(tab.guestId, observedUrl);
  first.destroyPhysical();
  let release!: () => void;
  f.loadBarriers.set(observedUrl, new Promise<void>(resolve => { release = resolve; }));
  t.after(() => release());
  const second = await f.attach(tab.guestId);
  await new Promise<void>(resolve => setImmediate(resolve));
  // Model a real document/redirect committing while the initial load promise is still pending.
  await second.wc.loadURL(redirectedUrl);
  assert.equal(f.manager.snapshot().states[0]!.url, redirectedUrl);
  second.destroyPhysical();
  assert.equal(f.manager.snapshot().states[0]!.url, redirectedUrl);
  const third = await f.attach(tab.guestId);
  await f.manager.withOps(tab.guestId, ops => ops.snapshot());
  assert.equal(third.wc.getURL(), redirectedUrl);
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.manager.state(tab.guestId)?.url, redirectedUrl);
});

test("closing a freshly recovered intent cannot be undone by old retirement completion", async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const old = await f.attach(tab.guestId);
  old.destroyPhysical();
  const closing = f.manager.closeTab("product", tab.tabId);
  old.emitter.emit("destroyed"); old.emitter.emit("render-process-gone");
  await closing;
  assert.deepEqual(f.manager.snapshot().intents, []);
  assert.deepEqual(f.manager.listTabs("product"), []);
  assert.throws(() => f.manager.resolveTab("product", tab.tabId), /已关闭/);
});

test("recovery restores only observed documents, never an uncompleted navigation target", async t => {
  const f = await fixture(t);
  const tab = f.manager.createTab("product");
  const old = await f.attach(tab.guestId);
  await f.manager.navigate(tab.guestId, "https://observed.example/");
  let release!: () => void;
  f.loadBarriers.set("https://unobserved.example/", new Promise<void>(resolve => { release = resolve; }));
  const pending = f.manager.navigate(tab.guestId, "https://unobserved.example/");
  const rejected = assert.rejects(pending, /generation|retiring|失效/);
  await new Promise<void>(resolve => setImmediate(resolve));
  old.destroyPhysical();
  await rejected;
  assert.equal(f.manager.snapshot().states[0]!.url, "https://observed.example/");
  const fresh = await f.attach(tab.guestId);
  release();
  await f.manager.withOps(tab.guestId, ops => ops.snapshot());
  assert.equal(f.manager.state(tab.guestId)?.url, "https://observed.example/");
  assert.equal(f.manager.state(tab.guestId)?.generation, fresh.intent.generation);
});
