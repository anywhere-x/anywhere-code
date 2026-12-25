import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { EventEmitter } from "node:events";
import type { BrowserWindow, WebContents } from "electron";
import { BrowserGuestManager, normalizeBrowserFavicon } from "../src/browser/guest-manager";
import type { BrowserOps } from "../src/browser/ops";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const fixtureManagers = new Set<BrowserGuestManager>();
afterEach(async () => {
  for (const manager of fixtureManagers) {
    manager.stopIdleSweep();
    await manager.destroyAll();
  }
  fixtureManagers.clear();
});

function fixture(guestType = "webview", partition = "partition-s1-1") {
  const host = { id: 10 } as WebContents;
  const otherHost = { id: 11 } as WebContents;
  const mainWindow = {
    webContents: host,
    isDestroyed: () => false,
  } as BrowserWindow;
  const order: string[] = [];
  const events: unknown[] = [];
  let securityInstalls = 0;
  const ops = {
    evaluate: async () => {
      order.push("cdp-attach");
      return undefined;
    },
    dispose: () => {
      order.push("cdp-detach");
    },
  } as unknown as BrowserOps;
  const guestEvents = new EventEmitter();
  const guest = {
    id: 20,
    hostWebContents: host,
    session: {},
    getType: () => guestType,
    getURL: () => "about:blank",
    loadURL: async (url: string) => {
      order.push(`navigate:${url}`);
    },
    navigationHistory: {
      canGoBack: () => true,
      canGoForward: () => true,
      goBack: () => order.push("back"),
      goForward: () => order.push("forward"),
    },
    reload: () => order.push("reload"),
    isDevToolsOpened: () => false,
    openDevTools: () => order.push("devtools"),
    closeDevTools: () => order.push("close-devtools"),
    close: () => {
      order.push("close");
    },
    on: guestEvents.on.bind(guestEvents),
    once: guestEvents.once.bind(guestEvents),
  } as unknown as WebContents;
  const byId = new Map<number, WebContents>([[guest.id, guest]]);
  const manager = new BrowserGuestManager(() => mainWindow, {
    webContentsFromId: (id) => byId.get(id) ?? null,
    createOps: () => ops,
    installSecurity: () => {
      securityInstalls += 1;
    },
    makePartition: () => partition,
    partitionMatches: (_wc, expected) => expected === partition,
    emit: (event) => events.push(event),
  });
  fixtureManagers.add(manager);
  void manager.setUserScope(host, "fixture-user");
  return {
    host,
    otherHost,
    guest,
    guestEvents,
    manager,
    order,
    events,
    securityInstalls: () => securityInstalls,
  };
}

async function attachCurrent(f: ReturnType<typeof fixture>) {
  const intent = f.manager.createIntent(f.host, "s1");
  const found = f.manager.findWillAttachIntent(f.host, intent.partition);
  assert.ok(found);
  assert.equal(f.manager.claimWillAttach(found), true);
  f.manager.observeAttachedGuest(f.host, f.guest);
  const ready = await f.manager.attachReady(f.host, {
    ...intent,
    webContentsId: f.guest.id,
  });
  return { intent, ready };
}

describe("BrowserGuestManager 身份与 attach-ready", () => {
  it("renderer 重载可从 Main 权威快照恢复既有 intent", () => {
    const f = fixture();
    const intent = f.manager.createIntent(f.host, "s1");
    const snapshot = f.manager.snapshot();
    assert.deepEqual(snapshot.intents, [intent]);
    assert.equal(snapshot.states[0]?.generation, intent.generation);
  });

  it("只接受当前主窗口 sender", () => {
    const f = fixture();
    assert.throws(
      () => f.manager.createIntent(f.otherHost, "s1"),
      /当前主窗口/,
    );
  });

  it("合法 guest 校验 owner/type/partition 后才附着 CDP", async () => {
    const f = fixture();
    const { intent, ready } = await attachCurrent(f);
    assert.equal(ready.ready, true);
    assert.equal(ready.generation, intent.generation);
    assert.deepEqual(f.order, ["cdp-attach"]);
    assert.equal(f.securityInstalls(), 1);
    await f.manager.navigateFromRenderer(f.host, "s1", intent.generation, "https://example.com");
    assert.deepEqual(f.order, ["cdp-attach", "navigate:https://example.com"]);
  });

  it("Agent 首次导航先发布 intent，有界等待 attach-ready 后自动导航", async () => {
    const f = fixture();
    const navigation = f.manager.navigate("s1", "https://example.com/first");
    await Promise.resolve();
    const intentEvent = f.events.find(
      (event) => (event as { type?: string }).type === "guest-intent",
    ) as { intent: ReturnType<BrowserGuestManager["createIntent"]> } | undefined;
    assert.ok(intentEvent);
    const intent = intentEvent.intent;
    assert.equal(f.manager.claimWillAttach(intent), true);
    f.manager.observeAttachedGuest(f.host, f.guest);
    await f.manager.attachReady(f.host, { ...intent, webContentsId: f.guest.id });
    await navigation;
    assert.deepEqual(f.order, ["cdp-attach", "navigate:https://example.com/first"]);
  });

  it("工具栏控制只作用于当前 attach-ready guest", async () => {
    const f = fixture();
    const { intent } = await attachCurrent(f);
    await f.manager.control(f.host, "s1", intent.generation, "back");
    await f.manager.control(f.host, "s1", intent.generation, "forward");
    await f.manager.control(f.host, "s1", intent.generation, "reload");
    await f.manager.control(f.host, "s1", intent.generation, "devtools");
    assert.deepEqual(f.order, ["cdp-attach", "back", "forward", "reload", "devtools"]);
  });

  it("非 webview、错误 host owner 均关闭且不附着 debugger", async () => {
    for (const kind of ["type", "owner"] as const) {
      const f = fixture(kind === "type" ? "window" : "webview");
      if (kind === "owner") {
        (f.guest as unknown as { hostWebContents: WebContents }).hostWebContents = f.otherHost;
      }
      const intent = f.manager.createIntent(f.host, "s1");
      assert.equal(f.manager.claimWillAttach(intent), true);
      f.manager.observeAttachedGuest(f.host, f.guest);
      await assert.rejects(
        f.manager.attachReady(f.host, { ...intent, webContentsId: f.guest.id }),
        /身份|owner|partition/,
      );
      assert.deepEqual(f.order, ["close"]);
    }
  });

  it("错误 generation、partition、webContentsId 均 fail-closed，同一 guest 重复 attach 幂等成功", async () => {
    const f = fixture();
    const intent = f.manager.createIntent(f.host, "s1");
    assert.equal(f.manager.claimWillAttach(intent), true);
    f.manager.observeAttachedGuest(f.host, f.guest);
    await assert.rejects(
      f.manager.attachReady(f.host, { ...intent, generation: intent.generation + 1, webContentsId: 20 }),
      /generation/,
    );
    await assert.rejects(
      f.manager.attachReady(f.host, { ...intent, partition: "wrong", webContentsId: 20 }),
      /partition/,
    );
    await assert.rejects(
      f.manager.attachReady(f.host, { ...intent, webContentsId: 999 }),
      /身份/,
    );
    const ready = await f.manager.attachReady(f.host, { ...intent, webContentsId: 20 });
    assert.equal(ready.ready, true);
    const again = await f.manager.attachReady(f.host, { ...intent, webContentsId: 20 });
    assert.equal(again.ready, true);
    assert.equal(f.order.filter((step) => step === "cdp-attach").length, 1);
  });
});

describe("BrowserGuestManager 真实 guest 加载错误", () => {
  it("publishes a structured DNS failure for manual navigation, then clears it on navigation", async () => {
    const f = fixture();
    const { intent } = await attachCurrent(f);
    const url = "https://site-not-found.invalid/";
    const failedUrl = "https://redirected.invalid/private";
    const dnsError = Object.assign(new Error("native load failure"), { errno: -105, url: failedUrl });
    f.guest.loadURL = async () => {
      f.guestEvents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", failedUrl, true);
      throw dnsError;
    };
    await f.manager.navigateFromRenderer(f.host, "s1", intent.generation, url);
    assert.deepEqual(f.manager.state("s1")?.manualDnsFailure, {
      code: "ERR_NAME_NOT_RESOLVED", url, failedHostname: "redirected.invalid",
    });
    assert.equal(f.manager.state("s1")?.loadError, null);
    await assert.rejects(f.manager.navigateFromScript("s1", intent.generation, url, () => {}), dnsError);
    assert.equal(f.manager.state("s1")?.manualDnsFailure, null);
  });

  it("does not publish a DNS failure when a newer manual navigation is queued", async () => {
    const f = fixture();
    const { intent } = await attachCurrent(f);
    const started = deferred<void>();
    const release = deferred<void>();
    const missing = "https://site-not-found.invalid/";
    f.guest.loadURL = async (url) => {
      if (url !== missing) return;
      started.resolve();
      await release.promise;
      f.guestEvents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", missing, true);
      throw Object.assign(new Error("native load failure"), { errno: -105 });
    };
    const first = f.manager.navigateFromRenderer(f.host, "s1", intent.generation, missing);
    await started.promise;
    const second = f.manager.navigateFromRenderer(f.host, "s1", intent.generation, "https://example.com/");
    release.resolve();
    await Promise.all([first, second]);
    assert.equal(f.manager.state("s1")?.manualDnsFailure, null);
    assert.ok(!f.events.some(event => {
      const state = (event as { state?: { manualDnsFailure?: unknown; loadError?: string } }).state;
      return state?.manualDnsFailure || state?.loadError === "ERR_NAME_NOT_RESOLVED";
    }));
  });
  it("主框架失败暴露真实原因，空原因保留错误码", async () => {
    const f = fixture();
    await attachCurrent(f);
    f.guestEvents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://missing.example/", true);
    assert.equal(f.manager.state("s1")?.loadError, "ERR_NAME_NOT_RESOLVED");
    f.guestEvents.emit("did-fail-load", {}, -106, "   ", "https://offline.example/", true);
    assert.equal(f.manager.state("s1")?.loadError, "页面加载失败（-106）");
  });

  it("中止与子框架失败不产生或覆盖主框架错误", async () => {
    const f = fixture();
    await attachCurrent(f);
    f.guestEvents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://example.com/", true);
    f.guestEvents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://iframe.example/", false);
    assert.equal(f.manager.state("s1")?.loadError, null);
    f.guestEvents.emit("did-fail-load", {}, -105, "MAIN_ERROR", "https://missing.example/", true);
    f.guestEvents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://example.com/", true);
    assert.equal(f.manager.state("s1")?.loadError, "MAIN_ERROR");
  });
});

describe("BrowserGuestManager favicon 事实与 generation 围栏", () => {
  it("只接受 bounded http(s)/bitmap data URL，拒绝 active content 与凭据 URL", () => {
    assert.equal(normalizeBrowserFavicon("https://cdn.example/icon.png"), "https://cdn.example/icon.png");
    assert.equal(normalizeBrowserFavicon("data:image/png;base64,AA=="), "data:image/png;base64,AA==");
    assert.equal(normalizeBrowserFavicon("javascript:alert(1)"), null);
    assert.equal(normalizeBrowserFavicon("file:///tmp/icon.png"), null);
    assert.equal(normalizeBrowserFavicon("data:image/svg+xml;base64,PHN2Zy8+"), null);
    assert.equal(normalizeBrowserFavicon("https://user:secret@example.com/icon.png"), null);
    assert.equal(normalizeBrowserFavicon(`https://cdn.example/${"x".repeat(4096)}.png`), null);
  });

  it("requires main-frame commit, drops pending/old events, preserves hash navigation, and fences stale generations", async () => {
    const f = fixture();
    const { intent } = await attachCurrent(f);
    const staleListener = f.guestEvents.listeners("page-favicon-updated")[0] as ((event: unknown, favicons: unknown) => void);
    f.guestEvents.emit("page-favicon-updated", {}, ["https://cdn.example/about-blank.png"]);
    assert.equal(f.manager.state("s1")?.favicon, null, "new about:blank never accepts a favicon");
    f.guestEvents.emit("did-start-navigation", {}, "https://cdn.example/new", false, true);
    f.guestEvents.emit("page-favicon-updated", {}, ["https://cdn.example/old.png"]);
    assert.equal(f.manager.state("s1")?.favicon, null, "pending navigation drops favicon events");
    f.guestEvents.emit("did-navigate", {}, "https://cdn.example/new", 200, "OK", true);
    f.guestEvents.emit("page-favicon-updated", {}, ["https://cdn.example/new.png"]);
    assert.equal(f.manager.state("s1")?.favicon, "https://cdn.example/new.png", "commit accepts before did-finish-load");
    f.guestEvents.emit("did-start-navigation", {}, "https://cdn.example/new#hash", true, true);
    assert.equal(f.manager.state("s1")?.favicon, "https://cdn.example/new.png", "in-place navigation keeps its icon before in-page commit");
    f.guestEvents.emit("did-navigate-in-page", {}, "https://cdn.example/new#hash", true);
    assert.equal(f.manager.state("s1")?.favicon, "https://cdn.example/new.png", "same-document hash keeps its icon");
    f.guestEvents.emit("did-start-navigation", {}, "https://cdn.example/frame", false, false);
    f.guestEvents.emit("did-navigate", {}, "https://cdn.example/frame", 200, "OK", false);
    assert.equal(f.manager.state("s1")?.favicon, "https://cdn.example/new.png", "subframe navigation cannot clear top icon");
    f.guestEvents.emit("did-start-loading");
    assert.equal(f.manager.state("s1")?.favicon, "https://cdn.example/new.png", "frame-ambiguous loading cannot clear top icon");
    f.guestEvents.emit("did-start-navigation", {}, "https://cdn.example/reload", false, true);
    assert.equal(f.manager.state("s1")?.favicon, null, "genuine main navigation clears the icon");
    f.guestEvents.emit("page-favicon-updated", {}, ["https://cdn.example/old-during-reload.png"]);
    assert.equal(f.manager.state("s1")?.favicon, null, "pending main navigation drops old favicon");
    f.guestEvents.emit("did-navigate", {}, "https://cdn.example/reload", 200, "OK", true);
    f.guestEvents.emit("page-favicon-updated", {}, ["https://cdn.example/reload.png"]);
    assert.equal(f.manager.state("s1")?.favicon, "https://cdn.example/reload.png", "committed reload accepts the new favicon");

    await f.manager.detach(f.host, "s1", intent.generation);
    const next = f.manager.createIntent(f.host, "s1");
    assert.equal(f.manager.claimWillAttach(next), true);
    f.manager.observeAttachedGuest(f.host, f.guest);
    await f.manager.attachReady(f.host, { ...next, webContentsId: f.guest.id });
    staleListener({}, ["https://cdn.example/stale.png"]);
    assert.equal(f.manager.state("s1")?.favicon, null);
    f.guestEvents.emit("did-navigate", {}, "https://cdn.example/fresh", 200, "OK", true);
    f.guestEvents.emit("page-favicon-updated", {}, ["https://cdn.example/fresh.png"]);
    assert.equal(f.manager.state("s1")?.favicon, "https://cdn.example/fresh.png");
  });
});

describe("BrowserGuestManager generation 与 detach 围栏", () => {
  it("retiring 先拒新命令，等待在途命令收口，再 detach 后允许卸载", async () => {
    const f = fixture();
    const { intent } = await attachCurrent(f);
    const inFlight = deferred<string>();
    const command = f.manager.runWithOps(
      "s1",
      intent.generation,
      async () => {
        f.order.push("command-start");
        const value = await inFlight.promise;
        f.order.push("command-finish");
        return value;
      },
    );
    await Promise.resolve();
    const detach = f.manager.detach(f.host, "s1", intent.generation);
    await assert.rejects(
      f.manager.runWithOps("s1", intent.generation, async () => "late"),
      /retiring/,
    );
    assert.equal(f.order.includes("cdp-detach"), false);
    inFlight.resolve("old-result");
    await assert.rejects(command, /旧 generation/);
    const result = await detach;
    assert.equal(result.unloadAllowed, true);
    assert.deepEqual(f.order, [
      "cdp-attach",
      "command-start",
      "command-finish",
      "cdp-detach",
    ]);
  });

  it("旧代迟到结果不能进入新代，新 intent generation 单调递增", async () => {
    const f = fixture();
    const first = await attachCurrent(f);
    await f.manager.detach(f.host, "s1", first.intent.generation);
    const second = f.manager.createIntent(f.host, "s1");
    assert.equal(second.generation, first.intent.generation + 1);
    await assert.rejects(
      f.manager.runWithOps("s1", first.intent.generation, async () => "stale"),
      /generation/,
    );
  });
});

describe("BrowserGuestManager账号所有权", () => {
  it("退出同步围栏旧guest并关闭真实资源，B不继承A网址/分区/世代", async () => {
    const f = fixture();
    const { intent } = await attachCurrent(f);
    const oldScope = f.manager.scope();
    await f.manager.setUserScope(f.host, null);
    assert.deepEqual(f.manager.snapshot().intents, []);
    assert.ok(f.order.includes("cdp-detach"));
    assert.ok(f.order.includes("close"));
    assert.throws(() => f.manager.createIntent(f.host, "old-unknown"), /账号scope/);
    await f.manager.setUserScope(f.host, "B");
    const next = f.manager.createIntent(f.host, "s1");
    assert.notEqual(next.scopeId, oldScope.scopeId);
    assert.ok(next.generation > intent.generation);
    assert.throws(() => f.manager.assertUserScope("fixture-user"), /账号/);
    assert.throws(() => f.manager.assertScopeId(oldScope.scopeId), /scope/);
    await assert.rejects(f.manager.attachReady(f.host, { ...intent, webContentsId: f.guest.id }), /generation|scope/);
    assert.equal(f.manager.snapshot().states[0]?.url, "about:blank");
  });
});
