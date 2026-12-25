import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startBrowserSourceServer } from "./browserSourceServer.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const testUrl = process.env.CHAT_TEST_URL;
assert.ok(testUrl, "CHAT_TEST_URL must explicitly name the isolated browser fixture port");
const parsedTestUrl = new URL(testUrl);
assert.equal(parsedTestUrl.protocol, "http:");
assert.ok(["127.0.0.1", "localhost"].includes(parsedTestUrl.hostname));
assert.ok(parsedTestUrl.port && Number(parsedTestUrl.port) !== 9001 && Number(parsedTestUrl.port) !== 9002);
const testPort = Number(parsedTestUrl.port);
let fixture;
let browser;
try {
  fixture = await startBrowserSourceServer({ port: testPort });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.route("**/api/auth/me", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ user: null }) }));
  await page.goto(`${fixture.origin}/index.html`);
  if (process.env.ANNOTATION_PANEL_SCREENSHOT) {
    await page.evaluate(() => { window.__takePanelScreenshot = true; });
  }
  const flow = page.evaluate(async () => {
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const Vue = await import("/node_modules/.vite/deps/vue.js");
    const Pinia = await import("/node_modules/.vite/deps/pinia.js");
    const { default: BrowserPanel } = await import("/src/components/workspace/BrowserPanel.vue");
    const { SESSION_BUS_KEY } = await import("/src/composables/useSessionBus.ts");
    const { browserGuestIntents, browserGuestStates } = await import("/src/composables/useEmbeddedBrowser.ts");
    const { browserGuestPlacements } = await import("/src/composables/browserGuestPlacement.ts");
    window.ResizeObserver = class { observe() {} disconnect() {} };
    window.requestAnimationFrame = callback => setTimeout(callback, 0);
    window.cancelAnimationFrame = id => clearTimeout(id);
    const source = document.createElement("canvas");
    source.width = 800; source.height = 400;
    const sourceContext = source.getContext("2d");
    sourceContext.fillStyle = "#adc8e8"; sourceContext.fillRect(0, 0, 800, 400);
    const handlers = new Map();
    const emitted = [];
    const bus = {
      on(event, handler) { const set = handlers.get(event) || new Set(); set.add(handler); handlers.set(event, set); return () => set.delete(handler); },
      emit(event, payload) {
        emitted.push({ event, payload });
        for (const handler of [...(handlers.get(event) || [])]) handler(payload);
        if (event === "browser-annotation-created" && window.__annotationMode === "reject") {
          for (const handler of [...(handlers.get("browser-annotation-result") || [])]) handler({ id: payload.id, accepted: false, error: "fixture rejection" });
        }
        if (event === "browser-annotation-created" && window.__annotationMode === "accept") {
          for (const handler of [...(handlers.get("browser-annotation-result") || [])]) handler({ id: payload.id, accepted: true });
        }
      },
    };
    window.anywhereDesktop = {
      storageGet: () => null, storageSet: () => ({ status: "stored" }), storageRemove: () => ({ status: "stored" }),
      browser: {
        guestUserScope: async () => ({ userId: null, scopeId: "fixture" }), guestSnapshot: async () => ({ scopeId: "fixture", intents: [], states: [], surfaceRequests: [] }),
        onBrowserEvent: () => {}, guestPanelActive: async () => {}, guestSurfaceStable: async () => true,
        guestInspect: async () => ({ tag: "BUTTON", id: "submit", classes: "primary", role: "button", text: "Submit", rect: { x: 100, y: 40, width: 120, height: 60 }, styles: { display: "block", position: "static", fontSize: "14px", color: "#000", backgroundColor: "#fff", margin: "0", padding: "0" } }),
        guestCapture: async (sessionId, generation) => {
          const result = { sessionId, generation, dataBase64: source.toDataURL("image/jpeg"), mimeType: "image/jpeg", width: 800, height: 400, viewport: { width: 400, height: 200 } };
          if (window.__captureDelay) return new Promise(resolve => { window.__resolveCapture = () => resolve(result); });
          return result;
        },
      },
    };
    browserGuestIntents.set("guest-a", { scopeId: "fixture", sessionId: "guest-a", productSessionId: "session-a", tabId: "tab-a", guestId: "guest-a", generation: 3, partition: "fixture", src: "about:blank" });
    browserGuestStates.set("guest-a", { sessionId: "guest-a", generation: 3, phase: "ready", requestId: 1, url: "https://example.test/page", title: "Fixture page", loading: false, canGoBack: false, canGoForward: false, devtools: false, cssSize: { w: 400, h: 200 } });
    document.documentElement.style.height = "100%";
    document.body.style.height = "100%";
    document.body.style.margin = "0";
    const passthrough = Vue.defineComponent({ setup: (_, context) => () => Vue.h("div", context.slots.default?.()) });
    const panelActive = Vue.ref(true);
    const app = Vue.createApp({ setup: () => () => Vue.h(BrowserPanel, { sessionId: "session-a", active: panelActive.value }) });
    app.use(Pinia.createPinia());
    app.provide(SESSION_BUS_KEY, bus);
    for (const name of ["el-icon", "el-dropdown", "el-dropdown-menu", "el-dropdown-item", "el-select", "el-option", "el-input-number"]) app.component(name, passthrough);
    const mountPoint = document.createElement("div");
    mountPoint.style.height = "100vh";
    app.mount(document.body.appendChild(mountPoint));
    window.__setPanelActive = active => { panelActive.value = active; };
    window.__unmountPanel = () => app.unmount();
    const select = () => document.querySelector('button[title*="Element picker"]');
    const pick = async () => {
      select().click(); await Vue.nextTick();
      const layer = document.querySelector(".bp-pick-layer");
      layer.dispatchEvent(new MouseEvent("mousemove", { clientX: 80, clientY: 70, bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 30));
      layer.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      for (let i = 0; i < 20; i++) { await Promise.resolve(); await Vue.nextTick(); }
      await new Promise(resolve => setTimeout(resolve, 120));
    };
    window.__annotationMode = "reject";
    await pick();
    const firstCard = document.querySelector(".bp-annotation-card");
    check(!!firstCard, "selection opens the annotation card");
    const textarea = firstCard.querySelector("textarea");
    textarea.value = "notice submit"; textarea.dispatchEvent(new Event("input", { bubbles: true }));
    const confirm = firstCard.querySelector(".bp-annotation-confirm");
    check(confirm.disabled === false, `capture success enables confirm: ${firstCard.textContent} disabled=${confirm.disabled}`);
    confirm.click();
    await Vue.nextTick();
    const created = emitted.filter(item => item.event === "browser-annotation-created");
    check(created.length === 1, "one create event after first confirm");
    check(created[0].payload.comment === "notice submit", "comment is included in the payload");
    check(document.querySelector(".bp-annotation-card textarea").value === "notice submit", "reject keeps comment");
    check(/fixture rejection/.test(document.querySelector(".bp-annotation-error").textContent), "reject is visible");
    check(document.querySelector(".bp-annotation-confirm").disabled === false, "submit rejection keeps the framed image retryable");
    check(browserGuestPlacements.get("guest-a")?.suspendInput === true, "comment card keeps guest input suspended");
    if (window.__takePanelScreenshot) {
      const card = document.querySelector(".bp-annotation-card");
      window.__panelScreenshotInfo = card ? { rect: card.getBoundingClientRect().toJSON(), text: card.textContent, display: getComputedStyle(card).display, zIndex: getComputedStyle(card).zIndex } : null;
      window.__panelScreenshotReady = true;
      await new Promise(resolve => { window.__releasePanelScreenshot = resolve; });
    }
    window.__annotationMode = "accept";
    const acceptedConfirm = document.querySelector(".bp-annotation-confirm");
    acceptedConfirm.click(); acceptedConfirm.click();
    await Vue.nextTick();
    await new Promise(resolve => setTimeout(resolve, 30));
    check(emitted.filter(item => item.event === "browser-annotation-created").length === 2, "each retry is one create");
    check(document.querySelector(".bp-annotation-card") === null, "accepted result closes the card");
    check(browserGuestPlacements.get("guest-a")?.suspendInput === false, "ack clears input suspension");

    await pick();
    const cancelCard = document.querySelector(".bp-annotation-card");
    check(!!cancelCard, "a second selection opens a card");
    cancelCard.querySelector(".bp-annotation-cancel").click();
    await Vue.nextTick();
    check(document.querySelector(".bp-annotation-card") === null, "cancel closes without creating another event");
    for (const handler of [...(handlers.get("browser-annotation-result") || [])]) handler({ id: "late-id", accepted: true });

    window.__captureDelay = true;
    await pick();
    const oldCaptureResolver = window.__resolveCapture;
    const oldCard = document.querySelector(".bp-annotation-card");
    check(!!oldCard, "old pending capture card is visible");
    oldCard.querySelector(".bp-annotation-cancel").click();
    await Vue.nextTick();
    window.__captureDelay = false;
    await pick();
    const newCard = document.querySelector(".bp-annotation-card");
    check(!!newCard, "new draft opens after cancelling old draft");
    const newTextarea = newCard.querySelector("textarea");
    newTextarea.value = "B comment"; newTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    oldCaptureResolver?.();
    await new Promise(resolve => setTimeout(resolve, 50));
    check(document.querySelector(".bp-annotation-card textarea").value === "B comment", "late A capture cannot clear B draft");
    check(document.querySelector(".bp-annotation-error") === null, "late A capture cannot set B error");
    document.querySelector(".bp-annotation-cancel").click();
    await Vue.nextTick();

    window.__captureDelay = true;
    await pick();
    check(!!document.querySelector(".bp-annotation-card"), "pending capture card is visible");
    const inactiveResolver = window.__resolveCapture;
    window.__setPanelActive(false);
    await Vue.nextTick();
    inactiveResolver?.();
    await new Promise(resolve => setTimeout(resolve, 50));
    check(document.querySelector(".bp-annotation-card") === null, "inactive panel retires late capture");
    window.__setPanelActive(true);
    await Vue.nextTick();

    window.__captureDelay = true;
    await pick();
    check(!!document.querySelector(".bp-annotation-card"), "navigation pending capture card is visible");
    browserGuestStates.set("guest-a", { ...browserGuestStates.get("guest-a"), loading: true });
    await Vue.nextTick();
    window.__resolveCapture?.();
    await new Promise(resolve => setTimeout(resolve, 50));
    check(document.querySelector(".bp-annotation-card") === null, "navigation retires late capture");
    window.__captureDelay = false;

    window.__captureDelay = true;
    await pick();
    const unmountResolver = window.__resolveCapture;
    check(!!document.querySelector(".bp-annotation-card"), "unmount pending capture card is visible");
    window.__unmountPanel();
    unmountResolver?.();
    await new Promise(resolve => setTimeout(resolve, 50));
    check(document.querySelector(".bp-annotation-card") === null, "unmounted panel ignores late capture");
    return { created: emitted.filter(item => item.event === "browser-annotation-created").length, suspendedDuringCard: true };
  });
  if (process.env.ANNOTATION_PANEL_SCREENSHOT) {
    await page.waitForFunction(() => window.__panelScreenshotReady === true);
    console.log("annotation panel screenshot state", await page.evaluate(() => window.__panelScreenshotInfo));
    await page.screenshot({ path: process.env.ANNOTATION_PANEL_SCREENSHOT });
    await page.evaluate(() => window.__releasePanelScreenshot?.());
  }
  const result = await flow;
  assert.deepEqual(result, { created: 2, suspendedDuringCard: true });
  await page.close();
} finally {
  await browser?.close();
  await fixture?.close();
}
console.log("browser panel annotation interaction: passed");
