import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function flush() {
  for (let i = 0; i < 8; i++) { await Promise.resolve(); await Vue.nextTick(); }
}

test("真实 Surface：旧 agent ACK 不得清除新用户 revision，并串行处理后续 revision", async () => {
  const previousWindow = globalThis.window;
  const previousRaf = globalThis.requestAnimationFrame;
  const previousCancel = globalThis.cancelAnimationFrame;
  let nextId = 0;
  (globalThis as any).window = { setTimeout: () => ++nextId, clearTimeout() {} };
  globalThis.requestAnimationFrame = () => ++nextId;
  globalThis.cancelAnimationFrame = () => {};
  const intent = { scopeId: "scope", sessionId: "s", generation: 1, partition: "p", src: "about:blank" };
  const requests = Vue.reactive(new Map<string, any>());
  const placements = Vue.reactive(new Map<string, any>());
  const reports: Array<{ stable: any; ack: ReturnType<typeof deferred<boolean>> }> = [];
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
      reportGuestSurfaceStable: (stable: any) => {
        const ack = deferred<boolean>(); reports.push({ stable, ack }); return ack.promise;
      },
      updateGuestSurfaceState() {},
    },
    "../../composables/useLocale": { useLocale: () => ({ t: (key: string) => key }) },
  };
  const { descriptor } = parse(readFileSync(new URL("../src/components/workspace/BrowserGuestSurface.vue", import.meta.url), "utf8"));
  const compiled = transformSync(compileScript(descriptor, { id: "surface-ack" }).content, { loader: "ts", format: "cjs" });
  const module = { exports: {} as { default: any } };
  new Function("require", "module", "exports", compiled.code)((name: string) => {
    assert.ok(name in modules, `Unexpected module: ${name}`); return modules[name];
  }, module, module.exports);
  const Component = module.exports.default;
  Component.render = () => null;
  const renderer = Vue.createRenderer<any, any>({
    createElement: () => ({}), createComment: () => ({}), createText: () => ({}),
    setText() {}, setElementText() {}, patchProp() {}, insert() {}, remove() {},
    parentNode: () => null, nextSibling: () => null,
  });
  const app = renderer.createApp(Component, { sessionId: "s" });
  try {
    const vm = app.mount({}) as any;
    await flush();
    const s = vm.$.setupState;
    const rect = { x: 0, y: 0, width: 600, height: 400 };
    placements.set("s", { sessionId: "s", generation: 1, active: true,
      preparing: false, rect, clip: rect, viewportRevision: 0,
      viewport: { kind: "fixed", width: 1000, height: 600, scale: 0.6 } });
    s.rootEl = { getBoundingClientRect: () => rect };
    s.webviewEl = {
      get clientWidth() { return s.hiddenViewport.width; },
      get clientHeight() { return s.hiddenViewport.height; },
      addEventListener() {}, removeEventListener() {}, getWebContentsId: () => 2,
      canGoBack: () => false, canGoForward: () => false, isDevToolsOpened: () => false,
    };
    s.attachedReady = true;
    requests.set("s", { sessionId: "s", generation: 1, leaseId: "agent", requestId: 5,
      kind: "agent", persistent: true, viewport: { width: 1280, height: 800 } });
    await flush();
    placements.set("s", { ...placements.get("s"), viewportRevision: 1 });
    await flush();
    assert.equal(s.explicitTakeover, false, "pending agent surface 优先稳定");
    s.sampleAndMaybeReveal();
    await flush();
    const agent = reports.find(r => r.stable.kind === "agent");
    assert.ok(agent);
    assert.equal(s.explicitTakeover, true, "agent 尺寸稳定后，pending user revision 开始");
    agent.ack.resolve(true);
    await flush();
    assert.equal(s.explicitTakeover, true, "旧 agent ACK 不得清除新用户意图");
    assert.deepEqual(s.hiddenViewport, { width: 1000, height: 600 });
    s.sampleAndMaybeReveal();
    const first = reports.find(r => r.stable.takeover === true);
    assert.ok(first);
    assert.deepEqual(first.stable.viewport, { width: 1000, height: 600 });
    placements.set("s", { ...placements.get("s"), viewportRevision: 2,
      viewport: { kind: "fixed", width: 1100, height: 650, scale: 0.5 } });
    await flush();
    requests.delete("s");
    first.ack.resolve(true);
    await flush();
    // A further control change arrives after revision 2 starts, before it reports.
    placements.set("s", { ...placements.get("s"), viewportRevision: 3,
      viewport: { kind: "fixed", width: 1200, height: 700, scale: 0.5 } });
    await flush();
    s.sampleAndMaybeReveal();
    const second = reports.at(-1)!;
    assert.equal(second.stable.takeover, true);
    assert.deepEqual(second.stable.viewport, { width: 1100, height: 650 });
    second.ack.resolve(true);
    await flush();
    assert.equal(s.handledViewportRevision, 2, "不能拿旧尺寸 ACK 最新 revision");
    s.sampleAndMaybeReveal();
    const last = reports.at(-1)!;
    assert.equal(last.stable.takeover, true);
    assert.deepEqual(last.stable.viewport, { width: 1200, height: 700 });
    last.ack.resolve(true);
    await flush();
    assert.equal(s.handledViewportRevision, 3);
    assert.deepEqual(s.hiddenViewport, { width: 1200, height: 700 });

    // Reverse interleaving: a Main Agent request arrives during a UI ACK flight.
    placements.set("s", { ...placements.get("s"), viewportRevision: 4,
      viewport: { kind: "fixed", width: 1000, height: 600, scale: 0.6 } });
    await flush();
    s.sampleAndMaybeReveal();
    const heldUser = reports.at(-1)!;
    assert.equal(heldUser.stable.takeover, true);
    requests.set("s", { sessionId: "s", generation: 1, leaseId: "agent-next", requestId: 6,
      kind: "agent", persistent: true, viewport: { width: 1280, height: 800 } });
    await flush();
    assert.deepEqual(s.hiddenViewport, { width: 1280, height: 800 });
    s.sampleAndMaybeReveal();
    const nextAgent = reports.at(-1)!;
    assert.equal(nextAgent.stable.kind, "agent");
    assert.equal(nextAgent.stable.requestId, 6);
    assert.deepEqual(nextAgent.stable.viewport, { width: 1280, height: 800 });
    assert.equal(nextAgent.stable.takeover, undefined, "Agent ACK 不能携 UI takeover");
    nextAgent.ack.resolve(true);
    await flush();
    s.sampleAndMaybeReveal();
    const finalUser = reports.at(-1)!;
    assert.equal(finalUser.stable.kind, "panel");
    assert.equal(finalUser.stable.takeover, true);
    assert.deepEqual(finalUser.stable.viewport, { width: 1000, height: 600 });
    // The old attempt has the same user revision as this retry. Its late ACK
    // must be fenced by attempt identity, not merely the revision number.
    heldUser.ack.resolve(true);
    await flush();
    assert.equal(s.explicitTakeover, true);
    assert.equal(s.handledViewportRevision, 3);
    requests.delete("s");
    finalUser.ack.resolve(true);
    await flush();
    assert.equal(s.handledViewportRevision, 4);
    assert.deepEqual(s.hiddenViewport, { width: 1000, height: 600 });
  } finally {
    app.unmount();
    (globalThis as any).window = previousWindow;
    globalThis.requestAnimationFrame = previousRaf;
    globalThis.cancelAnimationFrame = previousCancel;
  }
});
