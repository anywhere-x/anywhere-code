import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
async function flush() {
  for (let i = 0; i < 8; i++) { await Promise.resolve(); await Vue.nextTick(); }
}

test("真实 Surface：fill 跟随 placement，隐藏保留尺寸，fixed/Agent/capture 保留 logical viewport 且释放 observer", async () => {
  const previous = { window: globalThis.window, raf: globalThis.requestAnimationFrame,
    cancel: globalThis.cancelAnimationFrame, observer: globalThis.ResizeObserver };
  let nextId = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, () => void>();
  const observers: Array<{ targets: Set<unknown>; callback: () => void }> = [];
  class Observer {
    targets = new Set<unknown>();
    constructor(public callback: () => void) { observers.push(this); }
    observe(target: unknown) { this.targets.add(target); }
    disconnect() { this.targets.clear(); }
  }
  (globalThis as any).window = { ResizeObserver: Observer,
    setTimeout: (callback: () => void) => { timers.set(++nextId, callback); return nextId; },
    clearTimeout: (id: number) => timers.delete(id) };
  (globalThis as any).ResizeObserver = Observer;
  globalThis.requestAnimationFrame = callback => { frames.set(++nextId, callback); return nextId; };
  globalThis.cancelAnimationFrame = id => { frames.delete(id); };
  const intent = Vue.reactive({ scopeId: "scope", sessionId: "s", generation: 1, partition: "p", src: "about:blank" });
  const requests = Vue.reactive(new Map<string, any>());
  const placements = Vue.reactive(new Map<string, any>());
  const reports: any[] = [];
  let requestId = 0;
  const modules: Record<string, unknown> = {
    vue: Vue,
    "../../composables/browserGuestPlacement": {
      browserGuestPlacements: placements, browserGuestRetryTokens: Vue.reactive(new Map()),
    },
    "../../composables/useEmbeddedBrowser": {
      attachGuest: async () => true,
      browserGuestSurfaceRequests: requests,
      createSurfaceStabilityCoordinator: () => ({ request: (_generation: number, id?: number) => id ?? ++requestId, check: () => true }),
      ensureGuestIntent: async () => intent,
      guestIntentFor: () => intent,
      reportGuestSurfaceStable: async (stable: any) => { reports.push(stable); return true; },
      updateGuestSurfaceState() {},
    },
    "../../composables/useLocale": { useLocale: () => ({ t: (key: string) => key }) },
  };
  const { descriptor } = parse(readFileSync(new URL("../src/components/workspace/BrowserGuestSurface.vue", import.meta.url), "utf8"));
  const compiled = transformSync(compileScript(descriptor, { id: "surface-layout" }).content, { loader: "ts", format: "cjs" });
  const module = { exports: {} as { default: any } };
  new Function("require", "module", "exports", compiled.code)((name: string) => {
    assert.ok(name in modules, `Unexpected module: ${name}`); return modules[name];
  }, module, module.exports);
  const Component = module.exports.default;
  Component.render = function(this: any) {
    const s = this.$.setupState;
    return Vue.h("div", { ref: "rootEl", style: s.surfaceStyle }, [
      Vue.h("webview", { ref: "webviewEl", style: s.webviewStyle }),
    ]);
  };
  const renderer = Vue.createRenderer<any, any>({
    createElement: () => ({ style: {} as Record<string, string>,
      get clientWidth() { return Number.parseFloat(this.style.width); },
      get clientHeight() { return Number.parseFloat(this.style.height); },
      getBoundingClientRect() { return { width: this.clientWidth, height: this.clientHeight }; },
      addEventListener() {}, removeEventListener() {}, getWebContentsId: () => 2,
      canGoBack: () => false, canGoForward: () => false, isDevToolsOpened: () => false,
    }),
    createComment: () => ({}), createText: () => ({}),
    setText() {}, setElementText() {}, patchProp: (el, key, _old, value) => { el[key] = value; },
    insert() {}, remove() {}, parentNode: () => null, nextSibling: () => null,
  });
  const app = renderer.createApp(Component, { sessionId: "s" });
  let unmounted = false;
  try {
    const vm = app.mount({}) as any;
    const s = vm.$.setupState;
    async function settle() {
      await flush();
      for (let i = 0; i < 4 && frames.size; i++) {
        const pending = [...frames.values()]; frames.clear();
        for (const frame of pending) frame(0);
        await flush();
      }
    }
    async function place(width: number, height: number, patch: Record<string, unknown> = {}) {
      const rect = { x: 12, y: 32, width, height };
      placements.set("s", { sessionId: "s", generation: 1, preparing: false,
        viewport: { kind: "adaptive" }, viewportRevision: 0,
        ...placements.get("s"), rect, clip: rect, active: width > 0 && height > 0, ...patch });
      await settle();
    }
    const logical = () => ({ ...s.hiddenViewport });
    await place(640, 420);
    assert.deepEqual(logical(), { width: 640, height: 420 }, "初次 fill 采用实际内容区");
    await place(320, 510);
    assert.deepEqual(logical(), { width: 320, height: 510 }, "仅容器变化即可更新 fill，尺寸无需用户 revision");
    assert.equal(reports.at(-1).takeover, undefined, "被动 fill 不伪造显式 takeover");
    await place(0, 0);
    assert.deepEqual(logical(), { width: 320, height: 510 }, "collapse 0 不污染 last desired viewport");
    await place(700, 460, { active: false, viewportRevision: 1 });
    assert.deepEqual(logical(), { width: 320, height: 510 }, "停用时不消费尺寸变更");
    await place(700, 460);
    assert.deepEqual(logical(), { width: 700, height: 460 }, "outer tab 返回恢复当前 content rect");

    await place(600, 400, { viewportRevision: 2,
      viewport: { kind: "fixed", width: 1280, height: 800, scale: 0.46875 } });
    assert.deepEqual(logical(), { width: 1280, height: 800 });
    await place(240, 300);
    assert.deepEqual(logical(), { width: 1280, height: 800 }, "fixed 分栏缩小只影响展示");
    await place(360, 280, { viewportRevision: 3, viewport: { kind: "adaptive" } });
    assert.deepEqual(logical(), { width: 360, height: 280 }, "切回 fill 更新 logical viewport");

    const persistent = { sessionId: "s", generation: 1, leaseId: "agent", requestId: 40,
      kind: "agent", persistent: true, viewport: { width: 1111, height: 777 } };
    requests.set("s", persistent);
    await settle();
    await place(440, 310);
    assert.deepEqual(logical(), persistent.viewport, "Agent persistent lease 不被 fill 拖拽覆盖");
    requests.set("s", { ...persistent, persistent: false, leaseId: "capture", requestId: 41,
      viewport: { width: 900, height: 650 } });
    await settle();
    await place(510, 330);
    assert.deepEqual(logical(), { width: 900, height: 650 }, "临时 capture 请求保持稳定尺寸");
    requests.set("s", { ...persistent, requestId: 42 });
    await settle();
    assert.deepEqual(logical(), persistent.viewport, "capture 恢复 persistent viewport");
    requests.delete("s");
    await settle();
    assert.deepEqual(logical(), { width: 510, height: 330 }, "释放所有 lease 后回到当前 fill 内容区");
    assert.equal(s.webviewStyle.transform, "scale(1)", "fill 保持一个 guest CSS pixel 对应一个宿主 CSS pixel");
    const reportCount = reports.length;
    await place(510, 330);
    assert.equal(reports.length, reportCount, "相同尺寸重复 placement 不产生新 stable 检查");
    requests.set("s", { ...persistent, generation: 0 });
    await place(520, 340);
    assert.deepEqual(logical(), { width: 520, height: 340 }, "旧 generation lease 不影响当前 fill");
    requests.set("s", { ...persistent, sessionId: "another-guest" });
    await place(530, 350);
    assert.deepEqual(logical(), { width: 530, height: 350 }, "其他 guest lease 不影响当前 fill");
    requests.delete("s");
    placements.set("s", { ...placements.get("s"), generation: 0,
      rect: { x: 0, y: 0, width: 10, height: 10 } });
    await settle();
    assert.deepEqual(logical(), { width: 530, height: 350 }, "旧 generation placement 不改尺寸");
    assert.ok(observers.some(observer => observer.targets.size > 0));
    for (const observer of observers) { observer.callback(); observer.callback(); }
    assert.equal(frames.size, 1, "多个 observer 通知只排队一个布局帧");
    app.unmount(); unmounted = true;
    assert.ok(observers.every(observer => observer.targets.size === 0), "observer 全部释放");
    assert.equal(frames.size, 0, "取消所有待执行 RAF");
    assert.equal(timers.size, 0, "取消所有稳定检查 timer");
  } finally {
    if (!unmounted) app.unmount();
    (globalThis as any).window = previous.window;
    globalThis.requestAnimationFrame = previous.raf;
    globalThis.cancelAnimationFrame = previous.cancel;
    globalThis.ResizeObserver = previous.observer;
  }
});
