import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from "node:assert/strict";
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import { closeFixturePage } from "./fixtures/browserPage.mjs";
import { installObservationFixture, observationItem, observationOpening } from "./fixtures/sessionObservation.mjs";

// Real ChatView and timeline; ordinary pages intentionally contain only trigger + last answer.
export async function checkHistoryCoverage(browser, origin) {
  const page = await browser.newPage({locale: "zh-CN", viewport: { width: 1200, height: 850 } }); page.setDefaultTimeout(20000);
  const calls = [], errors = [], unexpected = [];
  let failLatest = 0, heldDetail = null;
  const model = { id: "history-model", model: "history-model", provider_id: "fixture-provider", provider_type: "openai", provider_enabled: 1, enabled: 1, api_format: "chat", thinking_options: [{ value: "off", label: "不思考" }], input_types: ["text"], capabilities: { tool_calling: true, structured_output: false, reasoning: false } };
  const agent = { rev: 1, status: "idle", run_id: null, last_title: null, last_outcome: null, suspended: false, step: 0, stage: null, tool_sources: [], config_request_id: null, model: { id: model.id, name: model.model, provider: "openai-chat", thinking_level: "off" }, permission: { preset: "workspace_default", presence: "attended", attitude: "cautious" }, workspace: null, context_usage: null, last_call: null, todos: [] };
  const item = (key, kind, payload, seq, runId, rev = 1) => ({ entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, run_id: runId, step: 1, rev, replaces: [] });
  function history(id, title, seq) {
    const run = item(id, "run", { outcome: "completed", started_at: seq, ended_at: seq + 8, rewind_to_seq: seq - 1, fork_to_seq: seq + 8, trigger_entry_key: `${id}-input`, trigger: { kind: "user_message", request_id: `${id}-request` } }, seq, id);
    const input = item(`${id}-input`, "input.received", { request_id: `${id}-request`, messages: [{ role: "user", content: `${title}输入` }] }, seq - 1, id);
    const answer = item(`${id}-answer`, "model.call.content", { content: `## ${title}最终正文\n\n${id === "latest" ? Array.from({ length: 24 }, (_, i) => `摘要段落 ${i + 1}。\n\n`).join("") : "最后正文不代表过程完整。"}` }, seq + 7, id);
    const thinking = item(`${id}-thinking`, "model.call.reasoning", { reasoning: `${title}真实思考过程` }, seq + 1, id);
    const tool = item(`${id}-tool`, "tool.ended", { name: "Bash", call_id: `${id}-call`, arguments: { command: `echo ${id}-process`, description: `${title}过程工具` }, outcome: "completed", message: { content: `${title}真实工具结果` } }, seq + 4, id);
    return { run, summary: [input, answer], full: [input, thinking, tool, answer] };
  }
  const latest = history("latest", "最新执行", 220), older = history("older", "更早执行", 2), other = history("other-latest", "另一会话执行", 400);
  const oldest = history("oldest", "旧展开执行", 20), untouched = history("untouched", "未展开旧执行", 30);
  const firstPage = [oldest, untouched, ...Array.from({ length: 9 }, (_, i) => history(`fill-${i}`, `补位${i}`, 40 + i * 20)), latest];
  const byRun = new Map([...firstPage, older, other].map((entry) => [entry.run.entry_key, entry]));
  const connection = createEngineConnectionFixture("history-owner");
  const sessions = ["history-source", "history-other"].map((id) => ({ id, binding_state: "bound", connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: id, agent_id: "main", title: id === "history-source" ? "历史覆盖测试" : "另一会话", model_id: model.id, project_id: null, project_path: null, group_name: null, pinned: 0, archived: 0, created_at: "", updated_at: "" }));
  page.on("pageerror", (error) => errors.push(error.message));
  const observe = entries => entries.map(entry => observationItem(entry, "main"));
  await page.addInitScript(id => localStorage.setItem("anywhere.selection.modelId", id), model.id);
  await installObservationFixture(page);
  await page.route("**/api/**", async (route) => {
    const request = route.request(), url = new URL(request.url()); if (!url.pathname.startsWith("/api/")) return route.continue();
    const body = request.method() === "GET" ? {} : request.postDataJSON(); calls.push({ path: url.pathname, body });
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (url.pathname === "/api/auth/me") return json({ authEnabled: false, user: { userId: "history-owner", username: "fixture", displayName: "Fixture" } });
    if (url.pathname === "/api/engine-connections") return json({ connections: [connection] });
    if (isSessionCatalogRequest(url.pathname)) return fulfillSessionCatalog(route, sessions);
    if (url.pathname === "/api/sessions/status") return json({ items: sessions.map(idleSessionStatus), server_time: new Date().toISOString() });
    if (url.pathname === "/api/sessions/timeline/read") {
      assert.equal(body.agent_id, "main");
      const current = body.session_id === "history-other" ? other : latest;
      if (body.run_id) {
        const detail = byRun.get(body.run_id);
        if (!detail) return json({ error: { code: "RUN_NOT_FOUND", message: "执行不存在", retryable: false } }, 400);
        const response = { run: observationItem(detail.run, "main"), items: observe(detail.full) };
        if (body.run_id === "latest" && heldDetail) { const held = heldDetail; heldDetail = null; held.started(); await held.gate; try { return await json(response); } finally { held.finished(); } }
        if (body.run_id === "latest" && failLatest) { failLatest--; return json({ error: { code: "ENGINE_UNAVAILABLE", message: "详情暂时不可用", retryable: true } }, 503); }
        return json(response);
      }
      if (body.before) {
        assert.equal(body.before, "older-page");
        return json({ before: null, items: observe([older.run, ...older.summary]) });
      }
      const source = body.session_id === "history-source";
      const items = observe((source ? firstPage : [current]).flatMap(entry => [entry.run, ...entry.summary]));
      return json(observationOpening(body.session_id, "main", { agent, items, before: source ? "older-page" : null }));
    }
    if (url.pathname === "/api/terminals/list") return json({ terminals: [] });
    if (url.pathname === "/api/sessions/processes") return json({ session_id: body.session_id, processes: [], records: [] });
    if (url.pathname === "/api/models" || url.pathname === "/api/models/available") return json({ items: [model] });
    if (url.pathname === "/api/models/model-policy") return json([]);
    if (url.pathname === "/api/devices") return json({ items: [], default_device_id: null });
    if (url.pathname === "/api/devices/status") return json({ devices: [], engine_reachable: true });
    if (url.pathname === "/api/settings") return json({});
    if (url.pathname === "/api/permission/presets") return json({ presets: [] });
    if (url.pathname === "/api/sessions/accepted-rules") return json({ rules: [] });
    if (url.pathname === "/api/sessions/mark-read") return json({ success: true });
    if (["/api/projects", "/api/providers", "/api/tools", "/api/skills"].includes(url.pathname)) return json({ items: [] });
    unexpected.push(url.pathname); return json({ error: "unexpected history fixture" }, 501);
  });
  const details = (id, sessionId = "history-source") => calls.filter((call) => call.path === "/api/sessions/timeline/read" && call.body.session_id === sessionId && call.body.run_id === id).length;
  const block = (id) => page.locator(`[data-hv-run="${id}"]`);
  async function ready(title = "最新执行最终正文", requireDetail = true) {
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
    await page.getByText("正在载入会话…", { exact: true }).waitFor({ state: "hidden" });
    if (requireDetail) await page.waitForFunction((id) => document.querySelector(`[data-hv-run="${id}"]`)?.getAttribute("data-hv-load") === "complete", title.startsWith("另一") ? "other-latest" : "latest");
  }
  async function openProcess(id, title) {
    const run = block(id), head = run.locator('[data-hv="run-block-head"]');
    if (await head.getAttribute("aria-expanded") !== "true") await head.click();
    if (!(await run.getByText(`${title}真实思考过程`, { exact: true }).isVisible())) await run.locator(".think-header").click();
    await run.getByText(`${title}真实思考过程`, { exact: true }).waitFor();
    if (!(await run.getByText(`${title}真实工具结果`, { exact: true }).isVisible())) await run.locator(".shell-header").click();
    await run.getByText(`${title}真实工具结果`, { exact: true }).waitFor();
  }
  try {
    await page.goto(`${origin}/#/chat/history-source`); await ready("最新执行最终正文", false);
    assert.equal(details("latest"), 0, "未声明完整覆盖的摘要不自动请求详情");
    assert.equal(await block("latest").getAttribute("data-hv-load"), "summary");
    assert.equal(await block("latest").locator('[data-hv="run-block-head"]').getAttribute("aria-expanded"), "false", "摘要默认折叠");
    assert.ok(calls.some((call) => call.path === "/api/sessions/timeline/read" && Number.isInteger(call.body.limit) && call.body.limit > 0 && call.body.limit <= 100), "首屏按接口上限请求历史");
    await openProcess("latest", "最新执行");
    assert.equal(details("latest"), 1, "用户展开摘要后只读取一次全过程");
    assert.equal(await block("latest").getAttribute("data-hv-load"), "complete");
    await block("latest").locator('[data-hv="run-block-head"]').click();
    assert.equal(await block("latest").locator('[data-hv="run-block-head"]').getAttribute("aria-expanded"), "false", "详情完整后仍可折叠");
    // Real upward scroll loads the previous summary page; it still needs a user-triggered detail request.
    const olderPage = page.waitForResponse((response) => response.url().endsWith("/api/sessions/timeline/read") && response.request().postDataJSON().before);
    await page.locator(".skeleton-timeline").hover(); await page.mouse.wheel(0, -100000); await (await olderPage).finished();
    await page.getByRole("heading", { name: "更早执行最终正文", exact: true }).waitFor();
    assert.equal(await block("older").getAttribute("data-hv-load"), "summary"); assert.equal(details("older"), 0);
    await openProcess("older", "更早执行"); assert.equal(details("older"), 1);
    const olderHead = block("older").locator('[data-hv="run-block-head"]'); await olderHead.click(); await olderHead.click(); assert.equal(details("older"), 1);
    assert.equal(details("oldest"), 0, "未展开旧摘要默认不预取");
    await openProcess("oldest", "旧展开执行"); assert.equal(details("oldest"), 1);
    await openProcess("latest", "最新执行"); assert.equal(details("latest"), 1);
    // Explicit refresh keeps the existing open state while its new read epoch refills process details.
    const beforeRefresh = details("latest"), beforeOldRefresh = details("oldest"), beforeOlderRefresh = details("older");
    const restoredOlderDetail = page.waitForResponse((response) => response.url().endsWith("/api/sessions/timeline/read") && response.request().postDataJSON().run_id === "older");
    await page.evaluate(() => document.querySelector(".chat-view-root").__vueParentComponent.setupState.timelineRef.refresh());
    await ready(); assert.equal(details("latest"), beforeRefresh + 1);
    assert.equal(details("oldest"), beforeOldRefresh + 1, "最近10轮外已展开旧run刷新后也必须恢复详情");
    assert.equal(await block("oldest").getAttribute("data-hv-load"), "complete");
    assert.equal(await block("oldest").locator('[data-hv="run-block-head"]').getAttribute("aria-expanded"), "true");
    assert.equal(details("untouched"), 0, "未展开旧摘要继续保持按需");
    assert.equal(await block("latest").locator('[data-hv="run-block-head"]').getAttribute("aria-expanded"), "true");
    // A previously open page run is restored when the user scrolls back to that page after refresh.
    await page.locator(".skeleton-timeline").hover(); await page.mouse.wheel(0, -100000);
    await (await restoredOlderDetail).finished();
    await page.waitForFunction(() => document.querySelector('[data-hv-run="older"]')?.getAttribute("data-hv-load") === "complete");
    assert.equal(details("older"), beforeOlderRefresh + 1);
    assert.equal(await block("older").locator('[data-hv="run-block-head"]').getAttribute("aria-expanded"), "true");
    await page.reload(); await ready("最新执行最终正文", false);
    assert.equal(details("latest"), beforeRefresh + 1, "硬刷新不为折叠摘要发起额外详情");
    await openProcess("latest", "最新执行"); await ready();
    assert.equal(details("latest"), beforeRefresh + 2);
    // A failed user-requested detail never completes the summary or enters an automatic loop.
    failLatest = 1; const beforeFailure = details("latest");
    await page.reload(); await ready("最新执行最终正文", false);
    assert.equal(details("latest"), beforeFailure);
    const lastFailedDetail = page.waitForResponse(response => response.url().endsWith("/api/sessions/timeline/read")
      && response.request().postDataJSON().run_id === "latest" && response.status() === 503 && failLatest === 0);
    await block("latest").locator('[data-hv="run-block-head"]').click();
    await (await lastFailedDetail).finished();
    assert.equal(details("latest"), beforeFailure + 1); assert.equal(await block("latest").getAttribute("data-hv-load"), "summary");
    await page.evaluate(() => window.__observationFixture.agent("history-source", { last_title: "History still observed" }));
    assert.equal(details("latest"), beforeFailure + 1);
    await block("latest").locator('[data-hv="run-block-head"]').click();
    await openProcess("latest", "最新执行"); assert.equal(details("latest"), beforeFailure + 2);
    assert.equal(await block("latest").getAttribute("data-hv-load"), "complete");
    // Navigate with a prior session's detail in flight; its late reply cannot enter the new session.
    let start, release, finish;
    const started = new Promise((resolve) => { start = resolve; }), finished = new Promise((resolve) => { finish = resolve; });
    heldDetail = { started: start, finished: finish, gate: new Promise((resolve) => { release = resolve; }) };
    await page.reload(); await ready("最新执行最终正文", false);
    await block("latest").locator('[data-hv="run-block-head"]').click(); await started;
    const otherSession = page.getByRole("button").filter({ has: page.getByText("另一会话", { exact: true }) });
    if (!(await otherSession.isVisible())) await page.getByText("未分组", { exact: true }).click();
    await otherSession.click(); await ready("另一会话执行最终正文", false);
    release(); await finished; await page.waitForLoadState("networkidle");
    assert.equal(await block("latest").count(), 0); await openProcess("other-latest", "另一会话执行");
    await ready("另一会话执行最终正文");
    assert.ok(calls.some((call) => call.path === "/api/sessions/timeline/read" && call.body.before));
    assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
    console.log("PASS real ChatView history coverage: cold summaries stay folded without automatic detail reads, first-screen history is bounded, explicit expansion fetches process once, upward paging reveals thinking/tool process, complete runs dedupe, refresh restores open old and reappearing page runs, hard refresh keeps summaries lazy, failed detail retries without auto loop, and old-session late detail cannot contaminate navigation.");
  } catch (error) { console.error({ timeline: calls.filter((call) => call.path === "/api/sessions/timeline/read").map((call) => call.body), errors, unexpected, body: await page.locator("body").innerText() }); throw error; }
  finally { await closeFixturePage(page); }
}
