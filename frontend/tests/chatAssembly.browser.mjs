// Exercises the real product assembly and SDK against API/SSE contract fixtures.
// Requires the Vite dev server; no real session or approval is written.
import assert from "node:assert/strict";
import { installObservationFixture, observationItem, observationOpening } from "./fixtures/sessionObservation.mjs";
import { checkHistoryCoverage } from "./historyCoverageChecks.browser.mjs";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9002";
const recorded = JSON.parse(await readFile(new URL("./fixtures/timeline-sse-mix.json", import.meta.url), "utf8"));
const agent = recorded.initial.agent;
const entry = (key, kind, payload, seq, runId = "r", rev = 1, replaces = []) => ({
  entry_key: key, kind, payload, seq, idx: 0, last_seq: seq + rev - 1, rev, run_id: runId, step: 1, replaces,
});
const running = entry("r", "run", { title: "test", started_at: 100, trigger_entry_key: "input", trigger: { kind: "user_message", request_id: "request" } }, 12);
const input = entry("input", "input.received", { request_id: "request", messages: [{ role: "user", content: "主代理问题" }] }, 11);
let approval = entry("tool", "approval.started", { name: "Bash", call_id: "c", arguments: { command: "pwd", description: "检查工作区" }, approval_request: { block_id: "b", reason: { reason: "需要授权" } } }, 13);
const persisted = entry("answer", "model.call.content", { content: "主代理正式回答" }, 14, "r", 1, ["live-answer"]);
const ended = { ...running, last_seq: 15, rev: 2, payload: { ...running.payload, outcome: "completed", ended_at: 102 } };
const childRun = entry("child-run", "run", { outcome: "completed", started_at: 100, ended_at: 101 }, 1, "child-run");
const childAnswer = entry("child-answer", "model.call.content", { content: "子代理独立回答" }, 2, "child-run");
const oldRun = entry("old-run", "run", { outcome: "completed", started_at: 1, ended_at: 2 }, 1, "old-run");
const oldAnswer = entry("old-answer", "model.call.content", { content: "上一页历史回答" }, 2, "old-run");
let settled = false;
const confirmations = [];
const requests = [];
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({locale: "zh-CN"});
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => { if (response.status() >= 400) console.error(response.status(), new URL(response.url()).pathname); });
  await page.route(`${origin}/rendering-contract`, (route) => route.fulfill({ contentType: "text/html", body: '<html><body><div id="root"></div></body></html>' }));
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const body = route.request().postDataJSON() || {};
    requests.push({ path: url.pathname, body });
    const json = (value) => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
    if (url.pathname.endsWith("/sessions/timeline/read")) {
      assert.equal(body.session_id, "fixture");
      if (body.agent_id === "child") {
        return json(observationOpening("fixture", "child", { mainAgentId: "main", agent,
          items: [childRun, childAnswer].map(entry => observationItem(entry, "child")) }));
      }
      assert.equal(body.agent_id, "main");
      const observe = entries => entries.map(entry => observationItem(entry, "main"));
      if (body.run_id === "old-run") return json({ run: observationItem(oldRun, "main"), items: observe([oldAnswer]) });
      if (body.run_id === "r" && settled) return json({ run: observationItem(ended, "main"), items: observe([input, approval, persisted]) });
      assert.equal(body.before, "older-page");
      return json({ before: null, items: observe([oldRun, oldAnswer]) });
    }
    if (url.pathname.endsWith("/sessions/confirm")) {
      confirmations.push(body);
      return json({ status: "recorded", block_id: body.block_id });
    }
    // Unexpected API calls are failures, never real network writes.
    return route.fulfill({ status: 501, contentType: "application/json", body: JSON.stringify({ error: "unexpected test request" }) });
  });
  const pending = { block_id: "b", kind: "approval", call_id: "c", run_id: "r", agent_id: "main", deadline: null,
    request: { tool: { name: "Bash", title: "Run Command", arguments: { command: "pwd" } },
      question: { kind: "bash", params: { intent: "检查工作区" } }, basis: { code: "no_decision", params: {} },
      question_text: "Allow running this command: 检查工作区?", why_text: "no source expressed a decision" } };
  const opening = observationOpening("fixture", "main", {
    agent, runId: "r", before: "older-page", pending: [pending],
    items: [running, input, approval].map(entry => observationItem(entry, "main")),
  });
  opening.preview = [{ item_id: "live-answer", agent_id: "main", kind: "assistant_text",
    run_id: "r", step: 1, text: "主代理流式回答", started_at: 100 }];
  await installObservationFixture(page, [opening]);
  await page.goto(`${origin}/rendering-contract`);
  const mountAssembly = () => page.evaluate(async () => {
    await import("/src/styles/tokens.css");
    const { createApp, h, ref } = await import("/node_modules/.vite/deps/vue.js");
    const { createPinia } = await import("/node_modules/.vite/deps/pinia.js");
    const { default: Timeline } = await import("/src/components/chat/ChatSkeletonTimeline.vue");
    const { default: DecisionPanel } = await import("/src/components/chat/DecisionPanel.vue");
    const { sessions } = await import("/src/api/index.ts");
    const timelineModule = await (await fetch("/src/components/chat/ChatSkeletonTimeline.vue")).text();
    const renderModuleUrl = timelineModule.match(/from "([^"]*\/view\/vueRender\.ts[^"]*)"/)?.[1];
    if (!renderModuleUrl) throw new Error("Timeline renderer dependency not found");
    const { setRenderPinia, setAppContext } = await import(renderModuleUrl);
    const main = ref(); const child = ref();
    const app = createApp({ setup() {
      const answer = (blockId, approved) => sessions.confirm({
        session_id: "fixture", block_id: blockId,
        response: { kind: "approval", decision: approved ? "approved" : "rejected" },
      });
      return () => h("main", { style: "display:flex;height:550px" }, [
      h("section", { "data-testid": "main", style: "display:flex;flex-direction:column;width:60%" }, [h(Timeline, { sessionId: "fixture", agentId: "main", ref: main }), h(DecisionPanel, { pending: main.value?.pending ?? [], selfAgentId: "main", onAnswer: answer })]),
      h("section", { "data-testid": "child", style: "display:flex;width:40%" }, [h(Timeline, { sessionId: "fixture", agentId: "child", ref: child })]),
    ]); } });
    const pinia = createPinia();
    app.use(pinia);
    app.use((await import("/src/i18n/index.ts")).i18n);
    setRenderPinia(pinia);
    setAppContext(app._context);
    app.mount("#root");
    window.__assembly = { app, main, child };
  });
  await mountAssembly();
  const main = page.getByTestId("main");
  const child = page.getByTestId("child");
  await main.getByText("主代理流式回答", { exact: true }).waitFor().catch(async cause => {
    console.error("assembly first-screen diagnostics", JSON.stringify({ errors, requests, body: await page.locator("body").innerText(), subscriptions: await page.evaluate(() => window.__observationFixture.allSubscriptions) }));
    throw cause;
  });
  await child.getByText("子代理独立回答", { exact: true }).waitFor();
  assert.equal(await child.getByText("主代理流式回答", { exact: true }).count(), 0);
  const decision = main.getByRole("region", { name: "工具执行确认" });
  const panelHourglass = decision.locator("header .wait-hourglass");
  await panelHourglass.waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelector(".decision-header .hourglass-turn")
    ?.getAnimations().some(animation => animation.playState === "running"));
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await panelHourglass.evaluate(element => element.getAnimations({ subtree: true }).length), 0);
  const label = decision.getByText("需要确认", { exact: true });
  const iconBox = await panelHourglass.boundingBox();
  const labelBox = await label.boundingBox();
  const centerY = box => box.y + box.height / 2;
  assert.ok(Math.abs(centerY(iconBox) - centerY(labelBox)) <= 0.5, "the heading and hourglass are vertically centered");
  assert.ok(Math.abs(labelBox.x - (iconBox.x + iconBox.width) - 4) <= 0.5, "the hourglass sits 4px from the heading");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  assert.equal(await decision.locator("header .chat-icon-warning").count(), 0);
  const approve = decision.getByRole("button", { name: "允许", exact: true });
  assert.equal(await main.getByRole("button", { name: "允许", exact: true }).count(), 1);
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/sessions/confirm")),
    approve.click(),
  ]);
  assert.deepEqual(confirmations[0], { session_id: "fixture", block_id: "b", response: { kind: "approval", decision: "approved" } });
  // The accepted request alone must not erase the pending approval; its acknowledged
  // button changes to Submitted and stays disabled until the authoritative snapshot settles it.
  const acknowledged = main.getByRole("button", { name: "已提交", exact: true });
  await acknowledged.waitFor();
  assert.equal(await acknowledged.isDisabled(), true);
  assert.equal(await main.locator(".decision-panel").count(), 1);
  approval = { ...approval, last_seq: 16, rev: 2, payload: { ...approval.payload, outcome: "ok", approval_result: { outcome: "approved" } } };
  settled = true;
  const { run_id: _, ...mainAgent } = opening.snapshot.agents[0];
  await page.evaluate(update => window.__observationFixture.update("fixture", update), {
    snapshot: { ...opening.snapshot, activity: "idle", pending_blocks: [],
      agents: [{ ...mainAgent, rev: 4, status: "idle" }] },
    upsert_items: [ended, approval, persisted].map(entry => observationItem(entry, "main")),
  });
  await main.getByText("主代理正式回答", { exact: true }).waitFor();
  await main.locator(".decision-panel").waitFor({ state: "detached" });
  // A finished run collapses by default, and a collapsed run keeps no live process rows: they are rebuilt
  // from the current data when the user expands it. Assert the settled state the user actually sees by
  // expanding the run through its real header (the same control historyCoverageChecks uses), instead of
  // inspecting rows a collapsed block has not repainted.
  const runHead = main.locator('[data-hv="run-block"][data-hv-run="r"] [data-hv="run-block-head"]');
  await runHead.click();
  await page.waitForFunction(() => document.querySelector('[data-testid="main"] [data-hv="run-block"][data-hv-run="r"] [data-hv="run-block-head"]')?.getAttribute("aria-expanded") === "true");
  assert.equal(await main.getByText("主代理流式回答", { exact: true }).count(), 0);
  assert.equal(await main.getByRole("button", { name: /批准|允许|同意/ }).count(), 0);
  const before = await main.innerText();
  await page.evaluate(() => window.__assembly.main.value.refresh());
  await main.getByText("主代理正式回答", { exact: true }).waitFor();
  assert.ok(before.includes("主代理正式回答"));
  assert.equal(await main.getByRole("button", { name: "允许", exact: true }).count(), 0);
  await page.evaluate(() => window.__assembly.main.value.loadOlder());
  await main.getByText("上一页历史回答", { exact: true }).waitFor();
  assert.equal(await child.getByText("上一页历史回答", { exact: true }).count(), 0);
  assert.ok(requests.some((request) => request.body.before !== undefined));
  await page.evaluate(() => window.__assembly.app.unmount());
  await page.waitForFunction(() => window.__observationFixture.activeSubscriptions() === 0);
  await page.reload();
  await mountAssembly();
  await main.getByText("主代理正式回答", { exact: true }).waitFor();
  await child.getByText("子代理独立回答", { exact: true }).waitFor();
  assert.equal(await main.getByText("主代理流式回答", { exact: true }).count(), 0);
  assert.equal(await main.getByRole("button", { name: "允许", exact: true }).count(), 0);
  await page.evaluate(() => window.__assembly.app.unmount());
  await page.waitForFunction(() => window.__observationFixture.activeSubscriptions() === 0);
  await checkHistoryCoverage(browser, origin);
  assert.deepEqual(errors, []);
  console.log("PASS product assembly: live → persisted, refresh, paging, independent agents, server-confirmed approval and stream teardown");
} finally { await browser.close(); }
