// Real timeline assembly and SDK; all writes go to contract fixtures.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { closeFixturePage } from "./fixtures/browserPage.mjs";
import { observationOpening } from "./fixtures/sessionObservation.mjs";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
assert.ok(process.env.CHAT_TEST_URL, "CHAT_TEST_URL must explicitly select an isolated source-test port");
const origin = process.env.CHAT_TEST_URL;
const resultDir = fileURLToPath(new URL("../test-results/inbox-withdrawal/", import.meta.url));
await mkdir(resultDir, { recursive: true });
const recorded = JSON.parse(await readFile(new URL("./fixtures/timeline-sse-mix.json", import.meta.url), "utf8"));
const base = { ...recorded.initial.agent, model: { id: "old", name: "旧模型", provider: "fixture" },
  permission: { preset: "old-permission", name: "旧权限", presence: "attended", attitude: "cautious" } };
const pending = { request_id: "queued", model: { id: "new", name: "新模型", provider: "fixture" },
  permission: { preset: "new-permission", name: "新权限", presence: "unattended", attitude: "proceed" }, workspace: null, context: {} };
const row = { arrival: 1, kind: "user_message", title: "", content: "尚未消费的引导消息", request_id: "queued", attachments: [] };
const sessionId = "fixture", mainAgentId = "main";
const openings = Object.fromEntries([mainAgentId, "child"].map(agentId => {
  const opening = observationOpening(sessionId, agentId, {
    mainAgentId, agent: { ...base, rev: 2, pending_config: pending },
  });
  opening.snapshot.queued_inputs = [row];
  return [agentId, opening];
}));
let mode = "failure";
const withdrawalRequests = new EventEmitter();
const calls = [], errors = [], consoleErrors = [];
let timelineReads = 0, page;
const browser = await chromium.launch({ headless: true });
try {
  page = await browser.newPage({ locale: "zh-CN" });
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  await page.route(`${origin}/inbox-withdrawal`, route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith("/api/")) return route.continue();
    const body = route.request().postDataJSON();
    if (path === "/api/sessions/timeline/read" && body.session_id === sessionId
      && Object.hasOwn(openings, body.agent_id) && body.before === undefined && body.run_id === undefined) {
      timelineReads++;
      return route.fulfill({ json: openings[body.agent_id] });
    }
    if (path.endsWith("/sessions/withdraw")) {
      calls.push(body);
      await new Promise(resolve => { withdrawalRequests.emit("received", resolve); });
      if (mode === "failure") return route.fulfill({ status: 503, json: { error: { code: "ENGINE_UNAVAILABLE", message: "暂时无法撤回" } } });
      return route.fulfill({ json: { status: mode } });
    }
    return route.fulfill({ status: 501, json: { error: "unexpected request" } });
  });
  await page.addInitScript(({ sessionId, openings }) => {
    const original = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const streams = new Map();
    const states = new Map(Object.entries(openings).map(([id, opening]) => [id, {
      snapshot: opening.snapshot, cursor: opening.observation_cursor,
    }]));
    window.__docsSent = 0;
    window.__connections = { opened: 0, aborted: 0 };
    window.__resumeCursors = [];
    const send = (controller, { snapshot, cursor }) => {
      controller.enqueue(encoder.encode(`id: ${cursor}\nevent: update\ndata: ${JSON.stringify({ snapshot })}\n\n`));
      window.__docsSent++;
    };
    window.__publishInbox = (id, rev, items, config = null) => {
      const { snapshot } = states.get(id);
      const state = { cursor: `${rev}-${id}`, snapshot: {
        ...snapshot,
        queued_inputs: items,
        agents: [{ ...snapshot.agents[0], rev, pending_config: config }],
      } };
      states.set(id, state);
      for (const controller of streams.get(id) ?? []) send(controller, state);
    };
    window.__disconnect = id => {
      const subscribers = streams.get(id);
      for (const controller of subscribers) controller.close();
      subscribers.clear();
      acknowledged.set(id, states.get(id).cursor);
    };
    const acknowledged = new Map();
    window.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (path !== "/api/sessions/updates/subscribe") return original(input, init);
      const body = JSON.parse(init.body);
      const id = body.agent_id;
      const opening = openings[id];
      if (init.method !== "POST" || body.session_id !== sessionId || !opening) return original(input, init);
      const cursor = body.observation_cursor;
      const expected = acknowledged.get(id) ?? opening.observation_cursor;
      if (cursor !== expected) throw new Error(`Unexpected observation cursor for ${id}: ${cursor}`);
      if (acknowledged.has(id)) window.__resumeCursors.push({ id, cursor });
      const subscribers = streams.get(id) ?? new Set();
      streams.set(id, subscribers);
      const stream = new ReadableStream({ start(controller) {
        subscribers.add(controller);
        window.__connections.opened++;
        init.signal?.addEventListener("abort", () => {
          window.__connections.aborted++;
          if (subscribers.delete(controller)) controller.close();
        }, { once: true });
        controller.enqueue(encoder.encode('event: live_snapshot\ndata: {"items":[]}\n\n'));
        const current = states.get(id);
        if (cursor !== current.cursor) send(controller, current);
      } });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    };
  }, { sessionId, openings });
  await page.goto(`${origin}/inbox-withdrawal`);
  await page.evaluate(async () => {
    await import("/src/styles/common.css");
    await import("/src/styles/theme/light.css");
    await import("/src/styles/theme/dark.css");
    await import("/src/styles/appearance.css");
    const timelineUrl = "/src/components/chat/ChatSkeletonTimeline.vue";
    const timelineModule = await (await fetch(timelineUrl)).text();
    // Vite adds HMR timestamps to transitive imports. Import the identical render-module URL:
    // its registered AppContext must be the one used by the timeline's standalone entry roots.
    const dependency = (path) => {
      const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = timelineModule.match(new RegExp(`["'](${escaped}(?:\\?[^"']*)?)["']`));
      if (!match) throw new Error(`Timeline fixture dependency not found: ${path}`);
      return match[1];
    };
    const vueUrl = timelineModule.match(/from ["']([^"']*\/deps\/vue\.js(?:\?[^"']*)?)["']/)?.[1];
    if (!vueUrl) throw new Error("Timeline fixture Vue dependency URL not found");
    const { createApp, h, ref, shallowRef, nextTick } = await import(vueUrl);
    const { createPinia } = await import("/node_modules/.vite/deps/pinia.js");
    const { default: ElementPlus } = await import("/node_modules/.vite/deps/element-plus.js");
    const { default: Timeline } = await import(timelineUrl);
    const { setRenderPinia, setAppContext } = await import(dependency("/src/view/vueRender.ts"));
    await import("/node_modules/element-plus/dist/index.css");
    const allowed = ref(false);
    const timeline = shallowRef(null);
    window.__timelineMounts = 0;
    window.__recoveries = 0;
    window.__setWithdrawAllowed = async value => { allowed.value = value; await nextTick(); };
    const captureTimeline = instance => {
      timeline.value = instance;
      if (instance && instance !== window.__timeline) { window.__timeline = instance; window.__timelineMounts++; }
    };
    const app = createApp({ setup() {
      return () => h("main", [
        h("output", { "data-testid": "config" }, `${timeline.value?.agent?.model?.name}|${timeline.value?.agent?.permission?.name}`),
        h("section", { "data-testid": "main", style: "height:400px" }, [h(Timeline, {
          sessionId: "fixture", agentId: "main", allowInboxWithdraw: allowed.value, ref: captureTimeline,
          prepareInboxRecovery: () => () => { window.__recoveries++; },
        })]),
        h("section", { "data-testid": "child", style: "height:300px" }, [h(Timeline, { sessionId: "fixture", agentId: "child" })]),
      ]);
    } });
    const pinia = createPinia(); app.use(pinia); app.use(ElementPlus);
    app.use((await import("/src/i18n/index.ts")).i18n);
    setRenderPinia(pinia); setAppContext(app._context);
    app.mount("#root"); window.__app = app;
  });
  const main = page.getByTestId("main"), child = page.getByTestId("child");
  const withdrawLabel = "撤回到输入框";
  const unread = main.getByRole("group", { name: "未读用户消息", exact: true });
  const status = unread.getByText("消息未读", { exact: true });
  const withdraw = unread.getByRole("button", { name: withdrawLabel, exact: true });
  await unread.waitFor().catch(error => {
    console.error("Timeline fixture page errors:", errors);
    throw error;
  });
  await status.waitFor();
  await child.getByRole("group", { name: "未读用户消息", exact: true }).getByText("消息未读", { exact: true }).waitFor();
  assert.equal(await child.getByRole("button", { name: withdrawLabel, exact: true }).count(), 0);
  await page.getByTestId("config").filter({ hasText: "新模型|新权限" }).waitFor();
  await page.waitForFunction(() => window.__timeline.loaded === true && window.__timeline.loading === false);
  await page.waitForFunction(() => window.__connections.opened === 2);
  assert.equal(timelineReads, 2, "the main and child observations each read one opening");
  const beforeAuthorization = await page.evaluate(() => {
    window.__authorizationRow = document.querySelector('[data-testid="main"] [aria-label="未读用户消息"]');
    window.__authorizationTimeline = window.__timeline;
    return { docsSent: window.__docsSent, mounts: window.__timelineMounts, nodes: window.__timeline.store.state.nodes.map(node => [node.key, node.rev]) };
  });
  const readsBeforeAuthorization = timelineReads;
  const authorizationSnapshot = () => page.evaluate(() => ({
    docsSent: window.__docsSent, mounts: window.__timelineMounts, nodes: window.__timeline.store.state.nodes.map(node => [node.key, node.rev]),
  }));
  assert.equal(await main.getByRole("button", { name: withdrawLabel, exact: true }).count(), 0, "initial false authorization hides withdrawal");
  await page.evaluate(() => window.__setWithdrawAllowed(true));
  const palettes = await status.evaluate(label => {
    const root = document.documentElement;
    const bubble = label.closest('[role="group"]').querySelector('.user-bubble');
    const variants = [false, true].map(dark => {
      root.classList.toggle('dark', dark);
      return ['blue', 'purple'].map(accent => {
        root.dataset.accent = accent;
        const tail = getComputedStyle(bubble, '::before');
        const dot = getComputedStyle(label, '::before');
        return {
          background: getComputedStyle(bubble).backgroundColor,
          tail: tail.backgroundColor,
          border: getComputedStyle(bubble).borderRightColor,
          tailBorder: tail.borderRightColor,
          dot: dot.backgroundColor,
          dotWidth: parseFloat(dot.width),
        };
      });
    });
    root.classList.remove('dark');
    delete root.dataset.accent;
    return variants;
  });
  for (const [basePalette, accentPalette] of palettes) {
    assert.deepEqual(accentPalette, basePalette, "unread colors are independent of the theme accent");
    assert.equal(basePalette.tail, basePalette.background);
    assert.equal(basePalette.tailBorder, basePalette.border);
    const channels = basePalette.background.match(/\d+/g).map(Number);
    assert.ok(Math.max(...channels) - Math.min(...channels) <= 3, "unread bubble uses a neutral surface");
    assert.ok(basePalette.dotWidth > 0 && basePalette.dot !== "rgba(0, 0, 0, 0)", "unread label has a visible dot");
  }

  const waitForActionOpacity = opacity => page.waitForFunction(({ withdrawLabel, opacity }) => {
    let element = document.querySelector(`[data-testid="main"] button[aria-label="${withdrawLabel}"]`);
    if (!element) return false;
    let actual = 1;
    for (; element && element.getAttribute('role') !== 'group'; element = element.parentElement) {
      actual *= Number(getComputedStyle(element).opacity);
    }
    return actual === opacity;
  }, { withdrawLabel, opacity });
  const assertFixedStatus = async (width, extraLarge) => {
    await main.evaluate((el, { width, extraLarge }) => {
      el.style.maxWidth = `${width}px`;
      if (extraLarge) document.documentElement.dataset.textSize = 'extraLarge';
    }, { width, extraLarge });
    await page.mouse.move(0, 0);
    await status.scrollIntoViewIfNeeded();
    await waitForActionOpacity(0);
    const atRest = await status.boundingBox();
    const bubble = await unread.locator('.user-bubble').boundingBox();
    assert.ok(atRest && bubble && atRest.y >= bubble.y + bubble.height, "status is below the bubble at rest");
    assert.ok(await status.evaluate(el => el.checkVisibility({ opacityProperty: true })), "status is visible when actions are hidden");
    await unread.hover();
    await waitForActionOpacity(1);
    assert.deepEqual(await status.boundingBox(), atRest, "hovering does not move the unread label");
    const button = await withdraw.boundingBox();
    assert.ok(button && (button.x + button.width <= atRest.x || atRest.y + atRest.height <= button.y),
      "the unread label and actions do not overlap");
    await page.mouse.move(0, 0);
    await waitForActionOpacity(0);
    assert.deepEqual(await status.boundingBox(), atRest, "leaving the message does not move the unread label");
    await unread.getByRole('button', { name: '复制消息全文', exact: true }).focus();
    await page.keyboard.press('Tab');
    assert.ok(await withdraw.evaluate(el => el === document.activeElement), "withdraw remains keyboard focusable");
    await waitForActionOpacity(1);
    assert.deepEqual(await status.boundingBox(), atRest, "focusing an action does not move the unread label");
    await withdraw.evaluate(el => el.blur());
  };
  await assertFixedStatus(360, false);
  await assertFixedStatus(192, true);
  await main.evaluate(el => {
    el.style.maxWidth = '';
    delete document.documentElement.dataset.textSize;
  });
  const setLocale = locale => page.evaluate(async locale => {
    const { setI18nLocale } = await import('/src/i18n/index.ts');
    setI18nLocale(locale);
  }, locale);
  await setLocale('en');
  await main.getByRole('group', { name: 'Unread user message', exact: true }).getByText('Unread', { exact: true }).waitFor();
  await setLocale('zh-CN');
  await status.waitFor();
  await unread.hover();
  await withdraw.waitFor({ state: "visible" });
  assert.deepEqual(await authorizationSnapshot(), beforeAuthorization, "granting capability must not need new docs, rev or a Timeline remount");
  assert.equal(timelineReads, readsBeforeAuthorization);
  assert.equal(await page.evaluate(() => window.__authorizationRow === document.querySelector('[data-testid="main"] [aria-label="未读用户消息"]') && window.__authorizationTimeline === window.__timeline), true);
  await page.screenshot({ path: `${resultDir}/inbox-withdrawal-enabled.png` });
  await page.evaluate(async () => {
    window.__staleWithdrawButton = document.querySelector('[data-testid="main"] button[aria-label="撤回到输入框"]');
    await window.__setWithdrawAllowed(false);
  });
  await main.getByRole("button", { name: withdrawLabel, exact: true }).waitFor({ state: "detached" });
  await page.evaluate(() => window.__staleWithdrawButton.click());
  assert.deepEqual(calls, [], "revoked authorization must not issue a withdrawal from a queued old action");
  assert.deepEqual(await authorizationSnapshot(), beforeAuthorization);
  assert.equal(timelineReads, readsBeforeAuthorization);
  assert.equal(await page.evaluate(() => window.__authorizationRow === document.querySelector('[data-testid="main"] [aria-label="未读用户消息"]') && window.__authorizationTimeline === window.__timeline), true);
  await page.screenshot({ path: `${resultDir}/inbox-withdrawal-disabled.png` });
  await page.evaluate(() => window.__setWithdrawAllowed(true));
  await main.getByRole("button", { name: withdrawLabel, exact: true }).waitFor({ state: "visible" });
  // An unread message has no execution/run container.
  assert.equal(await page.evaluate(() => window.__timeline.store.state.nodes.filter(node => node.kind === "run").length), 0);
  assert.equal(await main.getByRole("button", { name: "编辑并重发", exact: true }).count(), 0);
  const connectionCounts = () => page.evaluate(() => window.__connections);
  const initialConnections = await connectionCounts();
  assert.deepEqual(initialConnections, { opened: 2, aborted: 0 });
  const withdrawing = main.getByRole("button", { name: "正在撤回消息", exact: true });
  const clickWithdraw = async () => {
    await unread.hover();
    const [[release]] = await Promise.all([
      once(withdrawalRequests, "received", { signal: AbortSignal.timeout(10000) }),
      withdraw.click(),
    ]);
    await withdrawing.waitFor();
    assert.equal(await withdrawing.isDisabled(), true);
    release();
  };
  await clickWithdraw();
  assert.equal(calls.length, 1);
  await withdraw.waitFor();
  assert.equal(await unread.count(), 1, "failed withdrawal retains server inbox message");
  const afterFailure = await connectionCounts();
  mode = "withdrawn";
  await clickWithdraw();
  // Deliver the HTTP receipt first. The timeline stays authoritative while the docs push is pending.
  await page.waitForFunction(() => window.__recoveries === 1);
  assert.equal(await withdrawing.isDisabled(), true, "the stale row cannot send a second withdrawal");
  assert.deepEqual(await connectionCounts(), afterFailure, "withdrawn receipt must leave the active SSE connection open");
  assert.deepEqual(afterFailure, initialConnections, "a failed withdrawal must also leave SSE connected");
  await page.evaluate(() => window.__publishInbox("main", 3, []));
  await unread.waitFor({ state: "detached" });
  await page.getByTestId("config").filter({ hasText: "旧模型|旧权限" }).waitFor();
  await page.evaluate(({ next, preview }) => window.__publishInbox("main", 4, [next], preview), {
    next: { ...row, arrival: 2, request_id: "next", content: "撤回之后的新消息" },
    preview: { ...pending, request_id: "next" },
  });
  await unread.filter({ hasText: "撤回之后的新消息" }).waitFor();
  await page.getByTestId("config").filter({ hasText: "新模型|新权限" }).waitFor();
  assert.deepEqual(await connectionCounts(), initialConnections, "the same SSE connection must deliver later messages");

  await clickWithdraw();
  await page.waitForFunction(() => window.__recoveries === 2);
  await page.evaluate(() => {
    window.__disconnect("main");
    window.__publishInbox("main", 5, []);
  });
  await unread.waitFor({ state: "detached" });
  await page.getByTestId("config").filter({ hasText: "旧模型|旧权限" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__resumeCursors), [{ id: "main", cursor: "4-main" }]);
  assert.equal((await connectionCounts()).opened, initialConnections.opened + 1, "only the simulated network interruption reopens SSE");
  assert.equal(await page.evaluate(() => window.__recoveries), 2);
  assert.equal(timelineReads, readsBeforeAuthorization);
  assert.deepEqual(calls, [
    { session_id: "fixture", request_id: "queued", expected_arrival: row.arrival },
    { session_id: "fixture", request_id: "queued", expected_arrival: row.arrival },
    { session_id: "fixture", request_id: "next", expected_arrival: 2 },
  ]);
  assert.equal(await child.getByRole("group", { name: "未读用户消息", exact: true }).count(), 1);
  assert.deepEqual(errors, []);
  await page.evaluate(() => window.__app.unmount());
  console.log(JSON.stringify({ pass: true, origin, authorization: "false→true→false", unchanged: beforeAuthorization, timelineReadsBeforeAuthorization: readsBeforeAuthorization,
    withdrawals: calls.length, screenshots: [`${resultDir}/inbox-withdrawal-enabled.png`, `${resultDir}/inbox-withdrawal-disabled.png`] }, null, 2));
  console.log("PASS inbox withdrawal: main-only action, disabled in flight, failure preserves message, and the original SSE delivers withdrawal, pending configuration and later messages");
} catch (error) {
  console.error(JSON.stringify({ error: error.stack || String(error), errors, consoleErrors, timelineReads, calls,
    document: page && !page.isClosed() ? await page.evaluate(() => ({ text: document.body?.innerText, docsSent: window.__docsSent,
      mounts: window.__timelineMounts, nodes: window.__timeline?.store.state.nodes.map(node => [node.key, node.rev]) })) : null }, null, 2));
  if (page && !page.isClosed()) await page.screenshot({ path: `${resultDir}/inbox-withdrawal-failure.png` });
  throw error;
} finally {
  try { if (page && !page.isClosed()) await closeFixturePage(page); }
  finally { await browser.close(); }
}
