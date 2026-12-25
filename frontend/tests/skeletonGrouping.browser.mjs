// Real product cards, scroll container and SDK event stream; keep production animation timing.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { observationItem, observationOpening } from "./fixtures/sessionObservation.mjs";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9002";
const entry = (key, kind, payload, seq, replaces = [], rev = 1) => ({
  entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, rev, run_id: "r", step: 1, replaces,
});
const sessionId = "motion-fixture", agentId = "main";
const observed = entry => observationItem(entry, agentId);
const running = entry("r", "run", { title: "检查离场", started_at: Date.now() / 1000 }, 1);
const tool = (key, seq) => entry(key, "tool.ended", {
  call_id: key, name: "Read", arguments: { path: "sample.txt" }, outcome: "completed", message: { content: "sample" },
}, seq);
const group = [tool("a", 2), tool("b", 3)];
const command = { call_id: "command", name: "Bash", arguments: { command: "ls -la", description: "执行命令" } };
const browser = await chromium.launch({ headless: true });
try {
  for (const scenario of ["thinking then tool", "Bash replacement", "thinking replacement", "Bash completion"]) {
    const page = await browser.newPage({locale: "zh-CN", viewport: { width: 1000, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const standaloneThinking = scenario === "thinking then tool";
    const thinking = standaloneThinking || scenario === "thinking replacement";
    const replacement = scenario !== "Bash completion";
    // Engine live keys (run_live.rs): model fragments are `live:{run}:{step}:{suffix}`, tool calls `live:tool_call:{call_id}`.
    // A persisted card declares in `replaces` exactly the live keys it shadows.
    const liveKey = thinking ? "live:r:2:thinking" : "live:tool_call:command";
    const key = replacement ? liveKey : "command";
    // Live thinking carries its attempt coordinate; the product derives the row identity from
    // (run, step, attempt), so the same attempt's drafting and streaming share one skeleton entry.
    const thinkingRowKey = "model-thinking:r:2:1";
    const liveItem = thinking
      ? { key, kind: "thinking", text: "检查工作目录", started_at: Date.now() / 1000, ended_at: standaloneThinking ? Date.now() / 1000 : null, run_id: "r", step: 2, attempt: 1, stats: null }
      : { key, kind: "tool_call", ...command, arguments: JSON.stringify(command.arguments), started_at: Date.now() / 1000, run_id: "r", step: 2, index: 0 };
    const items = standaloneThinking ? [] : [...group, ...(!replacement ? [entry(key, "tool.dispatched", command, 4)] : [])];
    const opening = observationOpening(sessionId, agentId, { runId: "r", items: [running, ...items].map(observed) });
    const { key: itemId, ...previewFields } = liveItem;
    const initialPreview = replacement ? [{ ...previewFields, item_id: itemId, agent_id: agentId }] : [];
    const settled = thinking
      ? entry("persisted", "model.call.reasoning", { reasoning: liveItem.text }, 4, [key], 2)
      : entry(replacement ? "persisted" : key, "tool.ended", {
        ...command, outcome: "completed", message: { content: "file-a.txt\nfile-b.txt", execution_time_ms: 200 },
      }, 4, replacement ? [key] : [], 2);
    await page.route(`${origin}/grouping-contract`, (route) => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (!path.startsWith("/api/")) return route.continue();
      const body = route.request().postDataJSON();
      if (path === "/api/sessions/timeline/read" && body.session_id === sessionId && body.agent_id === agentId) {
        return route.fulfill({ json: opening });
      }
      return route.fulfill({ status: 501, body: "unexpected fixture request" });
    });
    await page.addInitScript(({ sessionId, agentId, initialPreview, opening }) => {
      window.__entrances = [];
      document.addEventListener("animationstart", (event) => {
        if (event.animationName === "hv-enter") window.__entrances.push(event.target.closest('[data-hv-key]')?.dataset.hvKey ?? event.target.closest('[data-hv="entry-row"]')?.dataset.hvKey);
      }, true);
      let cursor = opening.observation_cursor;
      let preview = initialPreview;
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        if (new URL(String(input), location.href).pathname !== "/api/sessions/updates/subscribe") return original(input, init);
        const body = JSON.parse(init.body);
        if (body.session_id !== sessionId || body.agent_id !== agentId || body.observation_cursor !== cursor) {
          throw new Error("Unexpected observation target or cursor");
        }
        const encoder = new TextEncoder();
        const stream = new ReadableStream({ start(controller) {
          const emit = (event, data, id) => controller.enqueue(encoder.encode(
            `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
          ));
          window.__emit = data => {
            cursor = crypto.randomUUID();
            emit("update", data, cursor);
          };
          let liveRev = 0;
          window.__emitLive = item => emit("live", {
            agent_id: agentId, rev: ++liveRev, op: { put: { item: { ...item, agent_id: agentId } } },
          });
          window.__removeLive = ids => emit("live_remove", { item_ids: ids });
          window.__restoreLive = items => {
            preview = items.map(item => ({ ...item, agent_id: agentId }));
            controller.close();
          };
          init.signal?.addEventListener("abort", () => { try { controller.close(); } catch {} }, { once: true });
          emit("live_snapshot", { items: preview });
        } });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      };
    }, { sessionId, agentId, initialPreview, opening });
    await page.goto(`${origin}/grouping-contract`);
    await page.evaluate(async () => {
      const { createApp, h } = await import("/node_modules/.vite/deps/vue.js");
      const { createPinia } = await import("/node_modules/.vite/deps/pinia.js");
      const { default: Timeline } = await import("/src/components/chat/ChatSkeletonTimeline.vue");
      const timelineSource = await (await fetch('/src/components/chat/ChatSkeletonTimeline.vue')).text();
      const renderModuleUrl = timelineSource.match(/from "([^\"]*\/view\/vueRender\.ts[^\"]*)"/)[1];
      const { setRenderPinia, setAppContext } = await import(renderModuleUrl);
      const { vScan } = await import("/src/directives/scan.ts");
      await import("/src/styles/common.css");
      await import("/src/styles/theme/light.css");
      await import("/src/components/chat/MessageTimeline.css");
      const app = createApp({ render: () => h("main", { style: "display:flex;flex-direction:column;height:650px" }, [
        h(Timeline, { sessionId: "motion-fixture", agentId: "main" }),
      ]) });
      const pinia = createPinia(); app.use(pinia); app.directive("scan", vScan);
      app.config.globalProperties.$t = (await import('/src/composables/useLocale.ts')).translate;
      setRenderPinia(pinia); setAppContext(app._context);
      app.use((await import("/src/i18n/index.ts")).i18n).mount("#root"); window.__app = app;
    });
    // A live tool call keeps its engine key; live thinking is addressed by its attempt identity.
    const rowSelector = `[data-hv="entry-row"][data-hv-key="${thinking ? thinkingRowKey : key}"]`;
    await page.locator(rowSelector).waitFor();
    await page.waitForFunction((selector) => {
      const row = document.querySelector(selector);
      return row && row.dataset.hvState !== "entering";
    }, rowSelector);
    assert.deepEqual(await page.evaluate(() => window.__entrances), [], `${scenario}: initial history and live snapshot must not animate`);
    if (standaloneThinking) {
      const liveRow = await page.locator(rowSelector).elementHandle();
      const toolKey = "live:tool_call:command";
      await page.evaluate(item_id => window.__emitLive({
        item_id, kind: "tool_call", name: "Bash", call_id: "command",
        arguments: '{"command":"pwd"}', started_at: Date.now() / 1000, run_id: "r", step: 2,
      }), toolKey);
      await page.waitForFunction(key => window.__entrances.includes(key), toolKey);
      const toolEnd = { ...entry("tool:command", "tool.ended", { ...command, outcome: "completed" }, 5, [toolKey]), step: 2 };
      await page.evaluate(upsert_items => window.__emit({ upsert_items }), [
        observed({ ...settled, step: 2 }), observed(toolEnd),
      ]);
      await page.locator('[data-hv="entry-row"][data-hv-key="persisted"]').waitFor();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const previous = await liveRow.evaluate(row => ({ connected: row.isConnected, key: row.dataset.hvKey }));
      assert.deepEqual({ previous, entrances: await page.evaluate(() => window.__entrances) },
        { previous: { connected: true, key: "persisted" }, entrances: [toolKey] },
        "settling a subsequent tool keeps the existing thinking row and does not replay its entrance");
      assert.deepEqual(errors, []);
      await page.evaluate(() => window.__app.unmount());
      await page.close();
      console.log("PASS product presentation: finished thinking keeps its row through tool completion");
      continue;
    }
    // A replaced live item appears exactly once under the identity the product already gives it,
    // and the persisted card is not present before it is committed (the group still holds two).
    if (replacement) {
      assert.equal(await page.locator(rowSelector).count(), 1, `${scenario}: live item appears exactly once before the persisted card`);
      assert.equal(await page.locator('[data-hv="entry"][data-hv-key="persisted"]').count(), 0, `${scenario}: persisted card is absent until committed`);
      assert.equal(await page.locator('[data-hv="fold-head"]').getAttribute("data-hv-count"), "2", `${scenario}: only the two settled tool cards are grouped before the commit`);
    }
    const samples = await page.evaluate(async ({ rowSelector, settled }) => {
      const row = document.querySelector(rowSelector);
      const card = row.querySelector('[data-hv="entry"]');
      const initial = card.getBoundingClientRect();
      const initialRowHeight = row.getBoundingClientRect().height;
      const samples = [];
      window.__emit({ upsert_items: [settled] });
      const deadline = performance.now() + 1500;
      while (performance.now() < deadline) {
        await new Promise(requestAnimationFrame);
        if (!row.isConnected) break;
        const style = getComputedStyle(row);
        samples.push({ opacity: Number(style.opacity), dy: card.getBoundingClientRect().top - initial.top,
          heightRatio: row.getBoundingClientRect().height / initialRowHeight, text: card.textContent });
      }
      return { samples, removed: !row.isConnected };
    }, { rowSelector, settled: observed({ ...settled, last_seq: 5 }) });
    assert.ok(samples.samples.some((sample) => sample.opacity > 0.05 && sample.opacity < 0.9 && sample.dy < -1),
      `${scenario}: real card must visibly move upward while fading; ${JSON.stringify(samples)}`);
    assert.ok(samples.samples.filter((sample) => sample.opacity > 0 && sample.heightRatio > 0.1 && sample.heightRatio < 0.8).length >= 2,
      `${scenario}: actual row height must shrink progressively during exit; ${JSON.stringify(samples)}`);
    assert.ok(samples.samples.every((sample) => sample.dy >= -6.5), `${scenario}: exit travel must remain subtle`);
    assert.ok(samples.removed, `${scenario}: row must be removed after exit`);
    // A replaced live item hands its content over to the committed card, which joins the closed process
    // group. A closed group keeps no inner DOM nodes by design (they are rebuilt from data on expand),
    // so membership is declared by the group head's count — the same signal the completion scenario
    // asserts below. Two tool cards are already grouped, so absorbing the settled card makes three.
    if (replacement) {
      await page.waitForFunction(() => document.querySelector('[data-hv="fold-head"]')?.dataset.hvCount === "3");
      assert.equal(await page.locator('[data-hv="fold-head"]').getAttribute("data-hv-count"), "3",
        `${scenario}: persisted card is absorbed into the process group exactly once`);
      assert.equal(await page.locator(`[data-hv="entry"][data-hv-key="${thinking ? thinkingRowKey : key}"]`).count(), 0,
        `${scenario}: the live identity does not survive beside the persisted card`);
      assert.equal(await page.locator(rowSelector).count(), 0, `${scenario}: live row is gone once the persisted card has taken over`);
    }
    if (scenario === "Bash completion") {
      const second = entry("second-command", "tool.dispatched", { ...command, call_id: "second" }, 5, [], 3);
      await page.evaluate(second => window.__emit({ upsert_items: [second] }), observed({ ...second, seq: 6, last_seq: 6 }));
      const secondSelector = '[data-hv="entry-row"][data-hv-key="second-command"]';
      await page.waitForFunction((selector) => document.querySelector(selector)?.dataset.hvState === "idle", secondSelector);
      const done = observed({ ...second, seq: 6, last_seq: 7, kind: "tool.ended",
        payload: { ...second.payload, outcome: "completed" } });
      await page.evaluate(item => window.__emit({ upsert_items: [item] }), done);
      await page.waitForFunction(() => document.querySelector('[data-hv="fold-head"]')?.dataset.hvCount === "4");
      const title = page.locator('[data-hv="fold-head"]');
      const beforeExit = await title.screenshot();
      await page.evaluate(async (selector) => {
        const row = document.querySelector(selector);
        while (row.dataset.hvState !== "leaving") await new Promise(requestAnimationFrame);
        for (const animation of row.getAnimations()) {
          animation.pause();
          animation.currentTime = Number(animation.effect.getTiming().duration) * 0.55;
        }
      }, secondSelector);
      const duringExit = await title.screenshot();
      assert.ok(await page.locator(secondSelector).count(), "overlap check must run while the leaving card still exists");
      assert.ok(duringExit.equals(beforeExit), "upward-moving card must not paint over the FoldPanel title");

      await page.evaluate(() => window.__emitLive({
        item_id: "realtime-tool", kind: "tool_call", name: "Bash", call_id: "realtime-tool",
        arguments: '{"command":"pwd"}', started_at: Date.now() / 1000, run_id: "r", step: 3,
      }));
      await page.waitForFunction(() => window.__entrances.includes("realtime-tool"));
      const realtimeUser = {
        arrival: 1, kind: "user_message", title: "", request_id: "new-request", content: "A long new user message. ".repeat(80),
      };
      await page.evaluate(snapshot => window.__emit({ snapshot }), { ...opening.snapshot, rev: opening.snapshot.rev + 1, queued_inputs: [realtimeUser] });
      const userRow = page.locator('[data-hv="entry-row"][data-hv-kind="userMessage"]').last();
      await userRow.waitFor();
      const displacement = await userRow.evaluate((row) => {
        const visual = row.querySelector('[data-hv="motion"]');
        for (const animation of visual.getAnimations()) { animation.pause(); animation.currentTime = 0; }
        return new DOMMatrix(getComputedStyle(visual).transform).m42;
      });
      assert.ok(displacement > 0 && displacement <= 6.1, `long real user bubble must move at most 6px, got ${displacement}`);
      await page.waitForFunction((key) => window.__entrances.includes(key), await userRow.getAttribute("data-hv-key"));
      const entranceCount = await page.evaluate(() => window.__entrances.length);
      // Reconnect restores live thinking under its attempt identity and retains the committed queue.
      const recoveredKey = "live:r:4:thinking", recoveredRowKey = "model-thinking:r:4:1";
      await page.evaluate(item_id => window.__restoreLive([{
        item_id, kind: "thinking", text: "恢复中的思考", run_id: "r", step: 4,
        started_at: Date.now() / 1000, attempt: 1, stats: null, ended_at: null,
      }]), recoveredKey);
      await page.locator(`[data-hv="entry-row"][data-hv-key="${recoveredRowKey}"]`).waitFor();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.evaluate(() => window.__entrances.length), entranceCount, "reconnect snapshots must restore live identities without entrances");
      console.log("PASS product presentation: cold load and reconnect restore silently, real live tools animate, long user bubbles move only 6px");
      await page.evaluate(() => {
        for (const name of ["docs", "fs", "web"]) window.__emitLive({
          item_id: `mcp-${name}`, kind: "mcp_prepare", name, started_at: Date.now() / 1000, run_id: "r", step: 0,
        });
      });
      const initialization = page.getByText("MCP 初始化 · 正在连接 3 个服务", { exact: true });
      await initialization.waitFor();
      const summary = await initialization.evaluate((label) => {
        const host = label.closest('[data-hv="entry"]');
        window.__mcpHost = host;
        return { folded: !!host.closest('[data-hv="fold"]'), title: label.parentElement.title };
      });
      assert.equal(summary.folded, false, "MCP initialization must remain outside the closed process group");
      assert.equal(summary.title, "docs\nfs\nweb", "hover details must list pending services");
      await page.evaluate(() => window.__removeLive(["mcp-fs"]));
      await page.getByText("MCP 初始化 · 正在连接 2 个服务", { exact: true }).waitFor();
      assert.ok(await page.evaluate(() => window.__mcpHost.isConnected), "partial completion must patch the existing summary");
      await page.evaluate(() => window.__removeLive(["mcp-docs", "mcp-web"]));
      await page.waitForFunction(() => window.__mcpHost.closest('[data-hv="entry-row"]')?.dataset.hvState === "leaving");
      await page.waitForFunction(() => !window.__mcpHost.isConnected);
      console.log("PASS product MCP initialization: single nonfolded row, pending names on hover, identity retained as count changes, final removal fades out");
    }
    assert.deepEqual(errors, []);
    await page.evaluate(() => window.__app.unmount());
    await page.close();
    console.log(`PASS product grouping exit: ${scenario} moves upward and fades below FoldPanel`);
  }
} finally { await browser.close(); }
