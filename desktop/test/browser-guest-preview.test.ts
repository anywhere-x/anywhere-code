import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EventEmitter } from "node:events";
import type { BrowserWindow, WebContents } from "electron";
import { BrowserGuestManager, type BrowserGuestEvent, type BrowserGuestSurfaceLease } from "../src/browser/guest-manager";
import type { BrowserOps } from "../src/browser/ops";

type Shot = { dataBase64: string; width: number; height: number };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function tick() {
  await new Promise<void>(resolve => setImmediate(resolve));
}

async function fixture(attach = true) {
  const host = { id: 10 } as WebContents;
  const mainWindow = { webContents: host, isDestroyed: () => false } as BrowserWindow;
  const events: BrowserGuestEvent[] = [];
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let nextTimerId = 0;
  let nextGuestId = 20;
  const guests = new Map<number, WebContents>();
  const captures: Array<{ sessionId: string; opts: unknown; shot: ReturnType<typeof deferred<Shot>> }> = [];
  const disposed: string[] = [];
  const opsByGuest = new Map<number, BrowserOps>();
  const manager = new BrowserGuestManager(() => mainWindow, {
    webContentsFromId: id => guests.get(id) ?? null,
    createOps: guest => opsByGuest.get(guest.id)!,
    installSecurity: () => {},
    makePartition: (sid, gen) => `partition-${sid}-${gen}`,
    partitionMatches: () => true,
    emit: event => events.push(event),
    setTimer: (callback, delay) => {
      const id = ++nextTimerId;
      timers.set(id, { callback, delay });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: timer => { timers.delete(timer as unknown as number); },
  });
  await manager.setUserScope(host, "fixture-user");
  async function add(sessionId: string, ready = true) {
    const intent = manager.createIntent(host, sessionId);
    const nativeEvents = new EventEmitter();
    let destroyed = false;
    const destroy = () => { if (!destroyed) { destroyed = true; nativeEvents.emit("destroyed"); } };
    const guest = {
      id: ++nextGuestId, hostWebContents: host, session: {},
      getType: () => "webview", isDestroyed: () => destroyed, close: destroy,
      on: nativeEvents.on.bind(nativeEvents), once: nativeEvents.once.bind(nativeEvents),
      loadURL: async () => {},
    } as unknown as WebContents;
    guests.set(guest.id, guest);
    const ops = {
      evaluate: async () => undefined,
      captureJpeg: async (opts: unknown) => {
        const shot = deferred<Shot>();
        captures.push({ sessionId, opts, shot });
        return shot.promise;
      },
      dispose: () => { disposed.push(sessionId); },
    } as unknown as BrowserOps;
    opsByGuest.set(guest.id, ops);
    const attachGuest = async () => {
      assert.equal(manager.claimWillAttach(intent), true);
      manager.observeAttachedGuest(host, guest);
      await manager.attachReady(host, { ...intent, webContentsId: guest.id });
    };
    if (ready) await attachGuest();
    return { intent, guest, ops, attachGuest, destroy, nativeEvents, emitter: nativeEvents, destroyPhysical: destroy };
  }
  const a = await add("s1", attach);
  function runTimer(delay?: number, occurrence = 0) {
    const item = [...timers].filter(([, timer]) => delay === undefined || timer.delay === delay)[occurrence];
    assert.ok(item, `expected timer delay=${delay} occurrence=${occurrence}`);
    timers.delete(item[0]);
    item[1].callback();
  }
  const latestLease = () => {
    const event = [...events].reverse().find(event => event.type === "guest-surface-request");
    assert.ok(event?.type === "guest-surface-request");
    return event.request;
  };
  const accept = async (lease = latestLease()) => {
    assert.equal(manager.surfaceStable(host, lease), true);
    await tick();
  };
  const panel = (takeover = false, viewport = { width: 900, height: 700 }) => manager.surfaceStable(host, {
    sessionId: "s1", generation: a.intent.generation, requestId: 99,
    leaseId: null, kind: "panel", viewport,
    ...(takeover ? { takeover: true } : {}),
  });
  return { host, manager, events, timers, captures, disposed, add, a, runTimer, latestLease, accept, panel };
}

function resolveShot(f: Awaited<ReturnType<typeof fixture>>, index: number, data = "shot") {
  f.captures[index]!.shot.resolve({ dataBase64: data, width: 321, height: 123 });
}

describe("trusted renderer guestCapture", () => {
  it("returns the image and frozen logical viewport without changing persistent ownership", async () => {
    const f = await fixture();
    assert.equal(f.panel(), true);
    const capture = f.manager.captureForRenderer(f.host, "s1", f.a.intent.generation);
    await tick();
    assert.deepEqual(f.captures[0]?.opts, { maxEdge: 1568, quality: 90 });
    resolveShot(f, 0, "renderer-shot");
    const result = await capture;
    assert.deepEqual(result, {
      sessionId: "s1", generation: f.a.intent.generation, dataBase64: "renderer-shot",
      mimeType: "image/jpeg", width: 321, height: 123, viewport: { width: 900, height: 700 },
    });
    assert.equal(f.events.some(event => event.type === "guest-surface-request"), false);
  });

  it("freezes the viewport only when the inner native command starts after a gated queue", async () => {
    const f = await fixture();
    f.panel();
    const gate = deferred<void>();
    const blocked = f.manager.runWithOps("s1", 1, async () => gate.promise);
    const capture = f.manager.captureForRenderer(f.host, "s1", 1);
    await tick();
    assert.equal(f.captures.length, 0);
    assert.equal(f.panel(false, { width: 1200, height: 800 }), true);
    gate.resolve();
    await tick();
    assert.equal(f.captures.length, 1);
    resolveShot(f, 0, "new-viewport");
    await blocked;
    const result = await capture;
    assert.deepEqual(result.viewport, { width: 1200, height: 800 });
  });

  it("rejects an in-flight capture when stable viewport identity changes before native reply", async () => {
    const f = await fixture();
    f.panel();
    const capture = f.manager.captureForRenderer(f.host, "s1", 1);
    await tick();
    assert.equal(f.captures.length, 1);
    assert.equal(f.panel(false, { width: 1200, height: 800 }), true);
    resolveShot(f, 0, "wrong-viewport");
    await assert.rejects(capture, /viewport|截图|重试/);
  });

  it("rejects foreign sender/generation and physical loss cancels queued captures", async () => {
    const f = await fixture();
    f.panel();
    await assert.rejects(f.manager.captureForRenderer({ id: 99 } as WebContents, "s1", 1), /主窗口/);
    await assert.rejects(f.manager.captureForRenderer(f.host, "s1", 99), /generation/);
    const first = f.manager.captureForRenderer(f.host, "s1", 1);
    await tick();
    const second = f.manager.captureForRenderer(f.host, "s1", 1);
    f.a.destroyPhysical();
    await assert.rejects(first, /generation|retiring|失效/);
    await assert.rejects(second, /generation|retiring|失效/);
    if (f.captures[0]) resolveShot(f, 0, "late");
    await f.manager.setUserScope(f.host, "other-user");
    await assert.rejects(f.manager.captureForRenderer(f.host, "s1", 1), /scope|generation|guest/);
  });

  it("uses a bounded internal deadline and cleans the capture waiter", async () => {
    const f = await fixture();
    f.panel();
    const capture = f.manager.captureForRenderer(f.host, "s1", 1);
    await tick();
    f.runTimer(10_000);
    await assert.rejects(capture, /超时|取消|aborted/i);
    assert.equal(f.events.filter(event => event.type === "guest-surface-request").length, 0);
    if (f.captures[0]) resolveShot(f, 0, "late");
  });

  it("queued renderer capture timeout rejects before a gated native command and never dispatches it", async () => {
    const f = await fixture();
    f.panel();
    const gate = deferred<void>();
    const blocked = f.manager.runWithOps("s1", 1, async () => gate.promise);
    const capture = f.manager.captureForRenderer(f.host, "s1", 1);
    await tick();
    f.runTimer(10_000);
    await assert.rejects(capture, /超时|取消|aborted/i);
    gate.resolve();
    await blocked;
    await tick();
    assert.equal(f.captures.length, 0, "expired queued capture must not call native capture");
  });

  it("aborting a capture job waiting behind another capture removes only that job", async () => {
    const f = await fixture();
    f.panel();
    const first = f.manager.captureForRenderer(f.host, "s1", 1);
    await tick();
    const second = f.manager.captureForRenderer(f.host, "s1", 1);
    await tick();
    assert.equal(f.captures.length, 1);
    f.runTimer(10_000, 1);
    await assert.rejects(second, /超时|取消|aborted/i);
    assert.equal(f.captures.length, 1);
    resolveShot(f, 0, "first");
    await first;
    await tick();
    assert.equal(f.captures.length, 1, "aborted waiting job must not dispatch after first completes");
  });
});

describe("会话 preview service 与 Agent surface 队列", () => {
  it("guest ready 默认不启动预览，显式 previewStart 后才按原租约生产帧", async () => {
    const f = await fixture();
    await tick();
    assert.equal(f.events.some(event => event.type === "guest-surface-request" || event.type === "frame"), false);
    assert.equal(f.timers.size, 0, "无消费者的 ready guest 不创建预览定时器");
    assert.equal(f.captures.length, 0, "ready 不触发截图");
    const preview = await f.manager.previewStart(f.host, "s1", f.a.intent.generation);
    assert.ok(preview);
    assert.equal(f.events.some(event => event.type === "guest-surface-request"), false);
    assert.equal(f.timers.size, 1);
    f.runTimer(0);
    await tick();
    assert.equal(f.captures.length, 1);
    assert.equal((f.captures[0]!.opts as { viewport?: unknown }).viewport, undefined);
    resolveShot(f, 0);
    await tick();
    const frame = f.events.find(event => event.type === "frame");
    assert.ok(frame?.type === "frame");
    assert.equal(frame.sessionId, preview.sessionId);
    assert.equal(frame.generation, preview.generation);
    assert.equal(frame.leaseId, preview.leaseId);
    assert.equal(frame.frame.width, 321);
    assert.equal(frame.frame.height, 123);
    assert.equal([...f.timers.values()][0]!.delay, 15_000);
  });

  it("panel 手动交互与切 session 不替换会话 preview producer", async () => {
    const f = await fixture();
    const first = await f.manager.previewStart(f.host, "s1", f.a.intent.generation);
    assert.ok(first);
    const timers = [...f.timers.keys()];
    f.manager.setPanelActive(f.host, "s1", f.a.intent.generation, true);
    f.panel();
    await f.manager.navigateFromRenderer(f.host, "s1", f.a.intent.generation, "https://example.com");
    await f.manager.runWithOps("s1", f.a.intent.generation, async ops => { assert.equal(ops, f.a.ops); });
    f.manager.setPanelActive(f.host, "s1", f.a.intent.generation, false);
    const b = await f.add("s2");
    await f.manager.previewStart(f.host, "s2", b.intent.generation);
    assert.deepEqual([...f.timers.keys()].slice(0, 1), timers);
    assert.equal((await f.manager.previewStart(f.host, "s1", f.a.intent.generation))?.leaseId, first.leaseId);
    assert.equal(f.manager.state("s1")?.generation, f.a.intent.generation);
    assert.deepEqual(f.disposed, []);
    assert.equal(f.events.some(event => event.type === "guest-surface-request"), false);
    f.runTimer(0);
    f.runTimer(0);
    await tick();
    assert.deepEqual(f.captures.map(c => c.sessionId), ["s1", "s2"]);
    resolveShot(f, 0, "a"); resolveShot(f, 1, "b");
    await tick();
    assert.deepEqual(f.events.filter(e => e.type === "frame").map(e => e.sessionId), ["s1", "s2"]);
  });

  it("重复 ensure 是幂等的，pending ready ensure 也不会互相取消", async () => {
    const f = await fixture(false);
    const first = f.manager.previewStart(f.host, "s1", f.a.intent.generation);
    const second = f.manager.previewStart(f.host, "s1", f.a.intent.generation);
    assert.equal(f.timers.size, 1);
    await f.a.attachGuest();
    assert.equal((await first)?.leaseId, (await second)?.leaseId);
    assert.equal(f.timers.size, 1);
    const lease = await first;
    await f.manager.previewStop(f.host, "s1", f.a.intent.generation, "stale-lease");
    assert.equal((await f.manager.previewStart(f.host, "s1", f.a.intent.generation))?.leaseId, lease?.leaseId);
  });

  it("preview 在途 capture 与 Agent 串行，Agent 不被 preview surface 卡住", async () => {
    const f = await fixture();
    assert.ok(await f.manager.previewStart(f.host, "s1", f.a.intent.generation));
    f.runTimer(0);
    await tick();
    const agent = f.manager.captureJpeg("s1", f.a.intent.generation);
    await tick();
    assert.equal(f.captures.length, 1);
    resolveShot(f, 0, "preview");
    await tick();
    assert.equal(f.captures.length, 2);
    resolveShot(f, 1, "agent");
    assert.equal((await agent).dataBase64, "agent");
    assert.equal(f.events.some(e => e.type === "guest-surface-request"), false);
  });

  it("Agent resize 持久尺寸不被 panel stable/展开/隐藏/切 session 覆盖", async () => {
    const f = await fixture();
    const resizing = f.manager.resize("s1", 1280, 800);
    await tick();
    const lease = f.latestLease();
    assert.equal(lease.persistent, true);
    await f.accept(); await resizing;
    f.panel();
    f.manager.setPanelActive(f.host, "s1", f.a.intent.generation, true);
    f.manager.setPanelActive(f.host, "s1", f.a.intent.generation, false);
    await f.add("s2");
    assert.equal(f.manager.snapshot().surfaceRequests[0]?.leaseId, lease.leaseId);
    assert.equal(f.panel(true), true);
    assert.equal(f.manager.snapshot().surfaceRequests.length, 0);
  });

  it("显式 UI takeover 在 Agent waiter 存在时返回 false，可在 stable 后重试", async () => {
    const f = await fixture();
    const resizing = f.manager.resize("s1", 1280, 800);
    await tick();
    assert.equal(f.panel(true), false);
    await f.accept(); await resizing;
    assert.equal(f.panel(true), true);
    assert.equal(f.manager.snapshot().surfaceRequests.length, 0);
  });

  it("临时截图恢复此前真实 viewport 并等待恢复 stable，下一 resize 不取代 waiter", async () => {
    const f = await fixture();
    f.panel();
    const capture = f.manager.captureJpeg("s1", f.a.intent.generation, { viewport: { width: 1200, height: 800 } });
    const resize = f.manager.resize("s1", 1400, 900);
    await tick();
    const temp = f.latestLease();
    assert.deepEqual(temp.viewport, { width: 1200, height: 800 });
    await f.accept();
    resolveShot(f, 0, "agent");
    await tick();
    const restore = f.latestLease();
    assert.notEqual(restore.requestId, temp.requestId);
    assert.deepEqual(restore.viewport, { width: 900, height: 700 });
    assert.equal(restore.persistent, undefined);
    let done = false;
    void capture.then(() => { done = true; });
    await tick(); assert.equal(done, false);
    await f.accept();
    assert.equal((await capture).dataBase64, "agent");
    assert.deepEqual(f.latestLease().viewport, { width: 1400, height: 900 });
    await f.accept(); await resize;
  });

  it("临时 capture 恢复持久 Agent viewport，普通无 viewport capture 不发新 surface", async () => {
    const f = await fixture();
    const resize = f.manager.resize("s1", 1234, 777);
    await tick(); await f.accept(); await resize;
    const capture = f.manager.captureJpeg("s1", f.a.intent.generation, { viewport: { width: 800, height: 600 } });
    await tick(); await f.accept();
    resolveShot(f, 0);
    await tick();
    assert.deepEqual(f.latestLease().viewport, { width: 1234, height: 777 });
    assert.equal(f.latestLease().persistent, true);
    await f.accept(); await capture;
    const count = f.events.length;
    const ordinary = f.manager.captureJpeg("s1", f.a.intent.generation);
    await tick(); resolveShot(f, 1); await ordinary;
    assert.equal(f.events.length, count);
    assert.equal((f.captures[1]!.opts as { viewport?: unknown }).viewport, undefined);
  });

  it("取消 resize 立即清除 surface waiter 和 timer，精确释放旧 lease 并让队列继续", async t => {
    const f = await fixture();
    t.after(() => f.manager.destroyAll());
    const controller = new AbortController();
    const resizing = f.manager.resize("s1", 1200, 800, undefined, controller.signal);
    let outcome = "pending";
    const rejected = assert.rejects(resizing, /取消/).then(() => { outcome = "rejected"; });
    await tick();
    const cancelledLease = f.latestLease();
    const oldTimeout = [...f.timers.values()].find(timer => timer.delay === 3000)!;
    assert.ok(oldTimeout);
    assert.equal(f.manager.snapshot().surfaceRequests.length, 1);
    controller.abort(new Error("fixture resize 已取消"));
    assert.deepEqual(f.manager.snapshot().surfaceRequests, [], "abort handler synchronously removes the pending request");
    assert.equal(f.timers.size, 0, "cancellation clears the 3000ms timer without firing it");
    const release = f.events.filter(event => event.type === "guest-surface-release");
    assert.deepEqual(release.map(event => ({ sessionId: event.sessionId, generation: event.generation, leaseId: event.leaseId, requestId: event.requestId })), [{
      sessionId: cancelledLease.sessionId, generation: cancelledLease.generation, leaseId: cancelledLease.leaseId, requestId: cancelledLease.requestId,
    }]);
    const next = f.manager.resize("s1", 1400, 900);
    await tick();
    assert.equal(outcome, "rejected", "resize rejects on the next turn without waiting for the old timeout");
    await rejected;
    const current = f.latestLease();
    assert.notEqual(current.leaseId, cancelledLease.leaseId);
    assert.deepEqual(current.viewport, { width: 1400, height: 900 });
    oldTimeout.callback();
    assert.equal(f.manager.snapshot().surfaceRequests[0]?.leaseId, current.leaseId, "a late old timeout cannot remove the new waiter");
    assert.equal(f.timers.size, 1);
    await f.accept(current); await next;
    assert.equal(f.manager.snapshot().surfaceRequests[0]?.leaseId, current.leaseId);
    assert.equal(f.manager.surfaceStable(f.host, cancelledLease), false, "late stable acknowledgement cannot revive a cancelled lease");
  });

  it("取消临时 viewport capture 立即释放精确 lease，不等待恢复 stable，后续 resize 可完成", async t => {
    const f = await fixture();
    t.after(async () => { for (const capture of f.captures) capture.shot.resolve({ dataBase64: "cleanup", width: 1, height: 1 }); await f.manager.destroyAll(); });
    f.panel();
    const controller = new AbortController();
    const capture = f.manager.captureJpeg("s1", f.a.intent.generation, { viewport: { width: 1200, height: 800 } }, undefined, controller.signal);
    let outcome = "pending";
    const rejected = assert.rejects(capture, /取消/).then(() => { outcome = "rejected"; });
    await tick();
    const cancelledLease = f.latestLease();
    const next = f.manager.resize("s1", 1500, 950);
    controller.abort(new Error("fixture capture 已取消"));
    assert.deepEqual(f.manager.snapshot().surfaceRequests, []);
    assert.equal(f.timers.size, 0);
    await tick();
    assert.equal(outcome, "rejected", "cancelled capture must not wait for a restore-surface acknowledgement");
    await rejected;
    assert.equal(f.captures.length, 0, "an aborted stable handshake never starts screenshot capture");
    const releases = f.events.filter(event => event.type === "guest-surface-release");
    assert.deepEqual(releases.map(event => ({ sessionId: event.sessionId, generation: event.generation, leaseId: event.leaseId, requestId: event.requestId })), [{
      sessionId: cancelledLease.sessionId, generation: cancelledLease.generation, leaseId: cancelledLease.leaseId, requestId: cancelledLease.requestId,
    }]);
    const current = f.latestLease();
    assert.notEqual(current.leaseId, cancelledLease.leaseId);
    assert.deepEqual(current.viewport, { width: 1500, height: 950 });
    assert.equal(f.manager.surfaceStable(f.host, cancelledLease), false);
    assert.equal(f.manager.snapshot().surfaceRequests[0]?.leaseId, current.leaseId);
    await f.accept(current); await next;
    assert.equal(f.manager.snapshot().surfaceRequests[0]?.leaseId, current.leaseId);
  });

  it("已 stable 的旧调用后来 abort 不释放当前 lease，也不清除新 waiter", async t => {
    const f = await fixture();
    t.after(() => f.manager.destroyAll());
    const controller = new AbortController();
    const first = f.manager.resize("s1", 1200, 800, undefined, controller.signal);
    await tick();
    const previous = f.latestLease();
    await f.accept(previous); await first;
    const next = f.manager.resize("s1", 1600, 1000);
    await tick();
    const current = f.latestLease();
    const eventCount = f.events.length;
    controller.abort(new Error("旧调用已取消"));
    assert.equal(f.events.length, eventCount, "settled request must remove its abort listener");
    assert.equal(f.manager.snapshot().surfaceRequests[0]?.leaseId, current.leaseId);
    assert.equal(f.timers.size, 1);
    await f.accept(current); await next;
    const releases = f.events.filter(event => event.type === "guest-surface-release");
    assert.deepEqual(releases.map(event => ({ leaseId: event.leaseId, requestId: event.requestId })), [{ leaseId: previous.leaseId, requestId: previous.requestId }]);
    assert.equal(f.manager.snapshot().surfaceRequests[0]?.leaseId, current.leaseId);
  });

  it("pre-abort 的 resize 和 viewport capture 不发布任何 surface 请求或释放事件", async t => {
    const f = await fixture();
    t.after(() => f.manager.destroyAll());
    const controller = new AbortController();
    controller.abort(new Error("fixture 预先取消"));
    const before = f.events.length;
    await assert.rejects(f.manager.resize("s1", 1200, 800, undefined, controller.signal), /取消/);
    await assert.rejects(f.manager.captureJpeg("s1", f.a.intent.generation, { viewport: { width: 1200, height: 800 } }, undefined, controller.signal), /取消/);
    assert.deepEqual(f.events.slice(before), []);
    assert.deepEqual(f.manager.snapshot().surfaceRequests, []);
    assert.equal(f.timers.size, 0);
    assert.equal(f.captures.length, 0);
  });

  it("Agent stable 真实超时仍拒绝工具，preview 不被停止", async t => {
    const f = await fixture();
    const warnings: unknown[][] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
    const preview = await f.manager.previewStart(f.host, "s1", f.a.intent.generation);
    const resize = f.manager.resize("s1", 1200, 800);
    await tick(); f.runTimer(3000);
    await assert.rejects(resize, /surface stable 超时/);
    assert.deepEqual(warnings, [["[browser-capture] surface stable 超时 session=s1 kind=agent viewport=1200x800"]]);
    assert.equal((await f.manager.previewStart(f.host, "s1", f.a.intent.generation))?.leaseId, preview?.leaseId);
    assert.equal(f.timers.size, 1);
  });

  it("权限/generation 错误和 ready 超时不被转换成正常取消", async () => {
    const f = await fixture(false);
    await assert.rejects(f.manager.previewStart({ id: 99 } as WebContents, "s1", 1), /主窗口/);
    await assert.rejects(f.manager.previewStart(f.host, "s1", 99), /generation/);
    const pending = f.manager.previewStart(f.host, "s1", 1);
    f.runTimer(8000);
    await assert.rejects(pending, /挂载 browser guest 超时/);
  });

  it("显式停止取消 pending ready 的 typed null，不影响其他 ready waiter", async () => {
    const f = await fixture(false);
    const ensured = f.manager.ensure("s1");
    const pending = f.manager.previewStart(f.host, "s1", 1);
    await f.manager.previewStop(f.host, "s1", 1);
    assert.equal(await pending, null);
    assert.equal(f.timers.size, 1);
    await f.a.attachGuest(); await ensured;
    assert.equal(f.timers.size, 0, "取消的 preview 不因 guest ready 自动重启");
    assert.equal(f.captures.length, 0);
    assert.ok(await f.manager.previewStart(f.host, "s1", f.a.intent.generation));
    assert.equal(f.timers.size, 1, "ready 后新的显式请求仍可启动 producer");
  });

  it("destroy 单会话停止生产且丢弃迟到帧，另一会话 timer 不变", async () => {
    const f = await fixture();
    const b = await f.add("s2");
    assert.ok(await f.manager.previewStart(f.host, "s1", f.a.intent.generation));
    assert.ok(await f.manager.previewStart(f.host, "s2", b.intent.generation));
    f.runTimer(0); await tick();
    const destroying = f.manager.destroy("s1");
    resolveShot(f, 0, "late"); await destroying; await tick();
    assert.equal(f.events.some(e => e.type === "frame" && e.sessionId === "s1"), false);
    assert.equal(f.timers.size, 1);
    assert.deepEqual(f.disposed, ["s1"]);
    await f.manager.destroyAll();
    assert.equal(f.timers.size, 0);
  });

  it("native destroyed 在账号 IPC 前同步取消旧 preview，迟到拒绝不误报且不重排 timer", async t => {
    const f = await fixture();
    const b = await f.add("s2");
    assert.ok(await f.manager.previewStart(f.host, "s1", f.a.intent.generation));
    assert.ok(await f.manager.previewStart(f.host, "s2", b.intent.generation));
    const warnings: unknown[][] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
    f.runTimer(0); await tick();
    assert.equal(f.captures.length, 1);
    f.a.destroy();
    assert.equal(f.a.guest.isDestroyed(), true);
    f.captures[0]!.shot.reject(new Error("opaque native capture failure"));
    await tick();
    assert.deepEqual(warnings, [], "native destruction declares cancellation independently of the error text");
    assert.equal(f.events.some(e => e.type === "frame" && e.sessionId === "s1"), false);
    assert.equal(f.timers.size, 1, "the other session's producer is preserved without restarting the destroyed guest");
    await f.manager.setUserScope(f.host, null);
    assert.equal(f.timers.size, 0);
  });

  it("native destroyed 丢弃迟到成功帧", async () => {
    const f = await fixture();
    assert.ok(await f.manager.previewStart(f.host, "s1", f.a.intent.generation));
    f.runTimer(0); await tick();
    f.a.destroy();
    resolveShot(f, 0, "private-old-frame"); await tick();
    assert.equal(f.events.some(e => e.type === "frame"), false);
    assert.equal(f.timers.size, 0);
    await f.manager.destroyAll();
  });

  it("旧 guest 首次 native destroyed 迟于新 generation，不取消新代 lease 或 timer", async () => {
    const f = await fixture();
    assert.equal(f.a.nativeEvents.listenerCount("destroyed"), 1);
    await f.manager.destroy("s1");
    assert.equal(f.a.guest.isDestroyed(), false, "retiring the owner does not consume the native destroyed listener");
    const next = await f.add("s1");
    assert.ok(next.intent.generation > f.a.intent.generation);
    const producer = await f.manager.previewStart(f.host, "s1", next.intent.generation);
    const timers = [...f.timers.keys()];
    f.a.destroy();
    assert.equal(f.a.nativeEvents.listenerCount("destroyed"), 0, "the old callback actually ran for the first native event");
    assert.equal((await f.manager.previewStart(f.host, "s1", next.intent.generation))?.leaseId, producer?.leaseId);
    assert.deepEqual([...f.timers.keys()], timers);
    await f.manager.destroyAll();
  });

  it("native guest 仍存在的真实 capture 失败保留诊断并继续重试", async t => {
    const f = await fixture();
    assert.ok(await f.manager.previewStart(f.host, "s1", f.a.intent.generation));
    const warnings: unknown[][] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
    f.runTimer(0); await tick();
    f.captures[0]!.shot.reject(new Error("opaque native capture failure"));
    await tick();
    assert.equal(f.a.guest.isDestroyed(), false);
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0]![0]), /action=guest-preview-failed/);
    assert.equal([...f.timers.values()][0]?.delay, 15_000);
    await f.manager.destroyAll();
  });

  it("物理 guest 丢失取消在途 preview 与排队 Agent，不等待死 native capture，旧结果不产帧", async t => {
    const f = await fixture();
    t.after(() => f.manager.destroyAll());
    const resizing = f.manager.resize("s1", 1200, 800);
    await tick(); await f.accept(); await resizing;
    const persistent = f.latestLease();
    await f.manager.previewStart(f.host, "s1", f.a.intent.generation);
    f.runTimer(0); await tick();
    assert.equal(f.captures.length, 1);
    const queued = f.manager.captureJpeg("s1", f.a.intent.generation);
    const rejected = assert.rejects(queued, /generation|retiring|失效/);
    f.a.destroyPhysical();
    assert.deepEqual(f.manager.snapshot().surfaceRequests, []);
    await rejected; await tick();
    assert.equal(f.timers.size, 0);
    assert.deepEqual(f.disposed, ["s1"]);
    assert.ok(f.events.some(event => event.type === "guest-surface-release" && event.leaseId === persistent.leaseId));
    const fresh = await f.add("s1");
    assert.equal(fresh.intent.tabId, f.a.intent.tabId);
    assert.equal(fresh.intent.generation, f.a.intent.generation + 1);
    resolveShot(f, 0, "late destroyed guest"); await tick();
    assert.equal(f.events.some(event => event.type === "frame"), false);
    assert.equal(f.timers.size, 0);
    assert.equal(f.manager.state("s1")?.generation, fresh.intent.generation);
    const capture = f.manager.captureJpeg("s1", fresh.intent.generation);
    await tick(); resolveShot(f, 1, "fresh");
    assert.equal((await capture).dataBase64, "fresh");
  });

  it("物理销毁释放 surface waiter、timer 和 queued capture，迟到 stable 与 timeout 不破新 generation", async t => {
    const f = await fixture();
    t.after(() => f.manager.destroyAll());
    const resizing = f.manager.resize("s1", 1200, 800);
    const rejected = assert.rejects(resizing, /generation|retiring|失效/);
    await tick();
    const oldLease = f.latestLease();
    const oldTimeout = [...f.timers.values()][0]!;
    f.a.destroyPhysical();
    await rejected; await tick();
    assert.equal(f.timers.size, 0);
    assert.deepEqual(f.manager.snapshot().surfaceRequests, []);
    const fresh = await f.add("s1");
    const next = f.manager.resize("s1", 1400, 900);
    await tick();
    const newLease = f.latestLease();
    assert.throws(() => f.manager.surfaceStable(f.host, oldLease), /generation/);
    oldTimeout.callback();
    f.a.emitter.emit("destroyed");
    assert.equal(f.manager.snapshot().surfaceRequests[0]?.leaseId, newLease.leaseId);
    assert.equal(f.manager.state("s1")?.generation, fresh.intent.generation);
    await f.accept(newLease); await next;
  });

  it("账户退出取消 pending ensure，并清理显式启动的 ready producer timers", async () => {
    const f = await fixture(false);
    const b = await f.add("s2");
    assert.ok(await f.manager.previewStart(f.host, "s2", b.intent.generation));
    assert.equal(f.timers.size, 1);
    const pending = f.manager.previewStart(f.host, "s1", 1);
    await f.manager.setUserScope(f.host, null);
    assert.equal(await pending, null);
    assert.equal(f.timers.size, 0);
    assert.equal(f.manager.snapshot().intents.length, 0);
  });

  it("工具活动仅续期目标会话闲置计时，不发布 renderer 事件或创建 guest", async t => {
    let now = 1000;
    t.mock.method(Date, "now", () => now);
    const f = await fixture();
    const b = await f.add("s2");
    assert.ok(await f.manager.previewStart(f.host, "s1", f.a.intent.generation));
    assert.ok(await f.manager.previewStart(f.host, "s2", b.intent.generation));
    f.manager.startIdleSweep();
    now += 4 * 60 * 60 * 1000;
    const eventCount = f.events.length;
    f.manager.recordToolActivity("s1");
    f.manager.recordToolActivity("missing");
    assert.equal(f.events.length, eventCount, "工具调用不通知 renderer 切换浏览器面板");
    assert.equal(f.manager.state("missing"), null);
    now += 60 * 60 * 1000;
    f.runTimer(60_000); await tick();
    assert.ok(f.manager.state("s1"), "工具使用刷新目标会话活动时间");
    assert.equal(f.manager.state("s2"), null, "其他会话仍按原活动时间回收");
    now += 4 * 60 * 60 * 1000;
    f.runTimer(60_000); await tick();
    assert.equal(f.manager.state("s1"), null, "状态读取和 preview 不延长闲置计时");
    f.manager.stopIdleSweep();
    assert.equal(f.timers.size, 0);
    await f.manager.setUserScope(f.host, null);
    assert.throws(() => f.manager.recordToolActivity("s1"), /账号scope/);
  });

  it("虚拟时钟：preview 不续命，真实后台 ops pending 与完成活动保护 idle 回收", async t => {
    let now = 1000;
    t.mock.method(Date, "now", () => now);
    const f = await fixture();
    assert.ok(await f.manager.previewStart(f.host, "s1", f.a.intent.generation));
    f.manager.startIdleSweep();
    const work = deferred<void>();
    const pending = f.manager.withOps("s1", async () => work.promise);
    await tick();
    now += 6 * 60 * 60 * 1000;
    f.runTimer(60_000); await tick();
    assert.ok(f.manager.state("s1"));
    work.resolve(); await pending;
    f.runTimer(60_000); await tick();
    assert.ok(f.manager.state("s1"), "完成工作刷新真实活动时间");
    // Preview can still produce without refreshing activity.
    f.runTimer(0); await tick(); resolveShot(f, 0); await tick();
    now += 6 * 60 * 60 * 1000;
    f.runTimer(60_000); await tick();
    assert.equal(f.manager.state("s1"), null);
    assert.equal(f.timers.size, 1, "仅 idle sweep 自身保留");
    f.manager.stopIdleSweep();
    assert.equal(f.timers.size, 0);
  });
});
