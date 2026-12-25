// Full ChatView + sidebar navigation; every API and SSE request is isolated fixture data.
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { installObservationFixture, observationItem, observationOpening } from "./fixtures/sessionObservation.mjs";
import assert from "node:assert/strict";
import { openUngroupedSessions } from "./sidebarSessionActionsChecks.browser.mjs";
import { exerciseHistoryReadRecovery } from "./historyReadRecovery.browser.mjs";
import { exerciseInheritedSubagents } from "./inheritedSubagents.browser.mjs";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9002";
const { initial } = JSON.parse(await readFile(new URL("./fixtures/timeline-sse-mix.json", import.meta.url), "utf8"));
const item = (key, kind, payload, seq, run = null) => ({ entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, run_id: run, step: null, rev: 1 });
const run = (key, start, end, checkpoint) => item(key, "run", {
  outcome: "completed", started_at: start, ended_at: end, rewind_to_seq: 0, fork_to_seq: end,
  ...(checkpoint ? { fork_checkpoint_id: checkpoint } : {}),
}, start, key);
const copiedCheckpoint = "fixture-checkpoint/first-answer";
const copiedRun = run("first", 2, 9, copiedCheckpoint);
const longAnswer = "点击这一轮的完整回复\n\n" + "🌿 前面的段落。\n\n".repeat(60) + "| 标题 |\n| --- |\n| `table-match` |\n\n```js\nconst marker = 'table-match';\n```\n\n" + "后面的段落。\n\n".repeat(60);
const copiedAnswer = item("first-answer", "model.call.content", { content: longAnswer }, 8, "first");
const sentInput = item("sent", "input.received", { request_id: "via-app", messages: [{ content: "<anywhere_ai_message>\n<product_session_id>fork</product_session_id>\n<agent_id>main</agent_id>\n<message><![CDATA[跨会话消息]]></message>\n</anywhere_ai_message>", timestamp: 10 }] }, 11, "later");
const laterRun = run("later", 12, 19);
laterRun.payload.trigger_entry_key = "sent";
const laterAnswer = item("later-answer", "model.call.content", { content: "原会话之后的回复" }, 18, "later");
const marker = item("fork-marker", "session.forked", { source_session_id: "source", checkpoint_id: copiedCheckpoint, copied_through_seq: 9 }, 10);
const connection = createEngineConnectionFixture("fixture");
const forkTitle = "新分叉会话：汇总构建日志、依赖选择、工作区差异、跨会话回执和所有回归测试结果";
const session = (id) => ({ id, binding_state: "bound", connection_id: connection.connection_id, deployment_id: connection.deployment_id, product_id: connection.product_id, engine_session_id: id, agent_id: "main", title: id === "source" ? "原会话" : forkTitle, group_name: null, project_path: null, project_id: null, pinned: 0, archived: 0, created_at: "", updated_at: "" });
const sideId = "ps_hidden_side";
let sideSource = false;
const toolSessionId = "created-by-app-tool";
const toolSession = { ...session(toolSessionId), title: "工具新会话", updated_at: "2026-12-15T12:00:00Z" };
const toolAction = (name, seq, args, receipt) => item(`tool:${name}`, "tool.ended", {
  name: `anywhere.${name}`, call_id: name, outcome: "completed", arguments: args,
  ...(name === "create_session" ? { title: "chat.appTools.create_session" } : {}),
  message: { content: JSON.stringify(receipt) },
}, seq, "later");
const appTools = [
  toolAction("create_session", 14, { title: toolSession.title, message: "这是新会话的第一条任务。" },
    { session_id: toolSessionId, title: toolSession.title, status: "created", connection_id: connection.connection_id, project_id: null }),
  toolAction("send_message", 15, { product_session_id: toolSessionId, message: "请继续处理下一步。" },
    { session_id: toolSessionId, title: toolSession.title, status: "delivered", request_id: "app-send" }),
];
let appToolCommitted = false;
let forked = false, failFirst = true, focused = false, gone = false, missingSource = false;
let releaseSessions;
let sessionsGate = new Promise((resolve) => { releaseSessions = resolve; });
let failSessions = false;
const forkRequests = [], timelineRequests = [], unexpected = [];
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({locale: "zh-CN", viewport: { width: 1100, height: 850 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await installObservationFixture(page);
  await page.route("**/api/**", async (route) => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (!path.startsWith("/api/")) return route.continue();
    const body = req.method() === "GET" ? {} : req.postDataJSON();
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (path === "/api/auth/me") return json({ authEnabled: false, user: { userId: "fixture", username: "fixture", displayName: "Fixture" } });
    if (path === "/api/engine-connections") return json({ connections: [connection] });
    if (path === "/api/sessions/metadata" && new URL(req.url()).searchParams.get("id") === sideId) {
      return fulfillSessionCatalog(route, [{ ...session(sideId), title: "Private note", side_chat_host_id: "source" }]);
    }
    if (isSessionCatalogRequest(path)) {
      if (sessionsGate) await sessionsGate;
      if (failSessions) return json({ error: "目录暂时离线" }, 503);
      return fulfillSessionCatalog(route, [...(missingSource ? [] : [session("source")]), ...(forked ? [session("fork")] : []), ...(appToolCommitted ? [toolSession] : [])]);
    }
    if (path === "/api/sessions/search") {
      assert.deepEqual(body, { query: "table-match", offset: 0 });
      return json({ items: [{ session_id: "source", title: "原会话", matches: [
        { run_id: "first", item_id: "first-answer", kind: "assistant_message", snippet: "`table-match`", offset: [...longAnswer.split("table-match")[0]].length, snippet_offset: 1, length: 11 },
      ] }], unavailable: 0, next_offset: null });
    }
    if (path === "/api/sessions/fork") {
      forkRequests.push(body);
      assert.deepEqual(body, { session_id: "source", checkpoint_id: copiedCheckpoint, request_id: body.request_id });
      assert.ok(body.request_id);
      if (failFirst) { failFirst = false; return json({ error: "模拟断线", code: "NETWORK_ERROR", retryable: true }, 503); }
      forked = true;
      return json({ ...session("fork"), status: "created" });
    }
    if (path === "/api/sessions/timeline/read") {
      timelineRequests.push(body);
      assert.ok(["source", "fork", toolSessionId, sideId].includes(body.session_id));
      if (body.session_id === sideId) return json(observationOpening(sideId, "main", { agent: initial.agent }));
      if (body.session_id === toolSessionId) return json(observationOpening(toolSessionId, "main"));
      const observed = (...entries) => entries.map(entry => observationItem(entry, "main"));
      if (body.run_id) {
        assert.deepEqual(body, { session_id: body.session_id, agent_id: "main", run_id: body.run_id });
        const later = body.run_id === "later";
        const [run, answer] = observed(later ? laterRun : copiedRun, later ? laterAnswer : copiedAnswer);
        assert.equal(run.run_id, body.run_id);
        return json({ run, items: [...(later && appToolCommitted ? observed(...appTools) : []), answer] });
      }
      if (body.before !== undefined) {
        assert.equal(body.session_id, "source");
        assert.equal(body.before, "older-page");
        return json({ before: null, items: gone ? [] : observed(copiedRun, copiedAnswer) });
      }
      const originInput = sideSource ? { ...sentInput, payload: { ...sentInput.payload,
        messages: [{ content: sentInput.payload.messages[0].content.replace(">fork<", `>${sideId}<`), timestamp: 10 }] } } : sentInput;
      const items = body.session_id === "fork" ? observed(copiedRun, copiedAnswer, marker)
        : focused ? observed(originInput, laterRun, laterAnswer) : observed(copiedRun, copiedAnswer);
      const before = body.session_id === "source" && focused ? "older-page" : null;
      return json(observationOpening(body.session_id, "main", { items, before, agent: initial.agent }));
    }
    if (path === "/api/sessions/accepted-rules") return json({ session_id: body.session_id, rules: [] });
    if (path === "/api/sessions/mark-read") return json({ success: true });
    if (path === "/api/sessions/status") return json({ items: [], server_time: new Date().toISOString() });
    if (path === "/api/terminals/list") return json({ terminals: [] });
    if (path === "/api/sessions/processes") return json({ items: [] });
    if (path === "/api/permission/presets") return json({ presets: [] });
    if (path === "/api/devices") return json({ items: [], default_device_id: null });
    if (path === "/api/devices/status") return json({ devices: [], engine_reachable: true });
    if (path === "/api/settings") return json({});
    if (path === "/api/models/model-policy") return json([]);
    if (["/api/projects", "/api/providers", "/api/models", "/api/models/available", "/api/tools", "/api/skills"].includes(path)) return json({ items: [], total: 0 });
    unexpected.push(path);
    return json({ error: "unexpected fixture request" }, 501);
  });
  const catalogRequested = page.waitForRequest(request => new URL(request.url()).pathname === "/api/sessions/metadata");
  await page.goto(`${origin}/#/chat/source?seq=9`);
  // Route resolution waits only for this session's owner-authorized metadata before mounting ChatView.
  await catalogRequested;
  assert.equal(await page.getByText(/来源会话不可用|缺少代理编号|来源位置不存在/).count(), 0);
  assert.equal(timelineRequests.length, 0);
  releaseSessions(); sessionsGate = null;
  await page.getByText("点击这一轮的完整回复", { exact: true }).waitFor().catch(async (error) => { console.error({ errors, unexpected, timelineRequests, body: await page.locator("body").innerText() }); throw error; });
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-hv") === "run-block-foot");
  const button = page.getByRole("button", { name: "从此回复分叉新会话", exact: true });
  await button.click();
  await page.getByText(/分叉失败，可点击重试/).waitFor();
  await button.click();
  await page.waitForURL("**/#/chat/fork");
  assert.equal(forkRequests.length, 2);
  assert.equal(forkRequests[0].request_id, forkRequests[1].request_id);
  await page.getByText("点击这一轮的完整回复", { exact: true }).waitFor();
  await page.getByText(forkTitle, { exact: true }).first().waitFor();
  assert.equal(await page.getByText("原会话之后的回复", { exact: true }).count(), 0);
  focused = true;
  await page.getByRole("button", { name: "搜索会话", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "搜索会话" });
  await dialog.getByRole("textbox").fill("table-match");
  await dialog.getByText("table-match", { exact: true }).click();
  await page.waitForURL(/#\/chat\/source\?.*item=first-answer/);
  await page.waitForFunction(() => {
    const range = [...(CSS.highlights.get("session-match") ?? [])][0];
    if (!range || range.toString() !== "table-match" || !range.startContainer.parentElement.closest("td")) return false;
    const rect = range.getBoundingClientRect();
    return rect.top > 0 && rect.bottom < innerHeight;
  });
  assert.ok(timelineRequests.some(request => request.before === "older-page"));
  await page.keyboard.press("Control+f");
  const find = page.getByRole("searchbox", { name: "页内查找" });
  await find.fill("table-match");
  await page.getByText("1 / 2", { exact: true }).waitFor();
  await find.press("Enter");
  await page.getByText("2 / 2", { exact: true }).waitFor();
  await find.press("Shift+Enter");
  await page.getByText("1 / 2", { exact: true }).waitFor();
  await find.press("Escape");
  const attribution = page.getByRole("button", { name: `由 Anywhere Code 发送 从 ${forkTitle}`, exact: true });
  await attribution.scrollIntoViewIfNeeded();
  assert.equal(await page.getByText("anywhere_ai_message", { exact: false }).count(), 0);
  const labelBox = await attribution.boundingBox();
  const bubbleBox = await page.locator(".msg-bubble").filter({ hasText: "跨会话消息" }).boundingBox();
  const iconBox = await attribution.locator("svg").boundingBox();
  assert.ok(iconBox && iconBox.width === 13 && iconBox.height === 13, "sender uses the compact menu icon size");
  assert.equal(await attribution.locator("svg").getAttribute("data-icon"), "product_agent_inbox");
  assert.ok(labelBox && bubbleBox && labelBox.y + labelBox.height <= bubbleBox.y, "sender label sits above the message bubble");
  assert.equal(await attribution.getAttribute("title"), forkTitle);
  const titleStyle = await attribution.getByText(forkTitle, { exact: true }).evaluate(el => {
    const probe = document.createElement("span");
    probe.style.color = "var(--color-primary)";
    el.append(probe);
    const primary = getComputedStyle(probe).color;
    probe.remove();
    const style = getComputedStyle(el);
    return {
      width: el.getBoundingClientRect().width,
      clipped: el.scrollWidth > el.clientWidth,
      overflow: style.textOverflow,
      color: style.color,
      primary,
      caption: getComputedStyle(el.previousElementSibling).color,
    };
  });
  assert.ok(titleStyle.width > 0 && titleStyle.width <= 300 && titleStyle.clipped);
  assert.equal(titleStyle.overflow, "ellipsis");
  assert.equal(titleStyle.color, titleStyle.primary);
  assert.notEqual(titleStyle.caption, titleStyle.primary);
  await attribution.hover();
  const underline = await attribution.getByText(forkTitle, { exact: true }).evaluate(el => {
    const caption = el.previousElementSibling.getBoundingClientRect();
    const title = el.getBoundingClientRect();
    const line = getComputedStyle(el.parentElement, "::after");
    return { width: Number.parseFloat(line.width), height: line.height, textWidth: title.right - caption.left };
  });
  assert.equal(underline.height, "1px");
  assert.ok(Math.abs(underline.width - underline.textWidth) < 1, "one underline spans the caption, gap and title");
  await attribution.click();
  await page.waitForURL("**/#/chat/fork");
  await page.getByRole("button", { name: "从此处分叉 · 查看原会话", exact: true }).click();
  await page.waitForURL("**/#/chat/source?seq=9");
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-hv") === "run-block-foot" && document.activeElement.closest("[data-hv-run]")?.getAttribute("data-hv-run") === "first");
  assert.ok(timelineRequests.some((request) => request.before === "older-page"));
  await page.reload();
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-hv") === "run-block-foot" && document.activeElement.closest("[data-hv-run]")?.getAttribute("data-hv-run") === "first");
  await page.getByText("点击这一轮的完整回复", { exact: true }).waitFor();
  gone = true;
  await page.reload();
  await page.getByText("来源位置不存在，原会话可能已经回退", { exact: true }).waitFor();
  await page.goto(`${origin}/#/chat/fork`);
  await page.getByRole("button", { name: "从此处分叉 · 查看原会话", exact: true }).waitFor();
  missingSource = true;
  await page.getByRole("button", { name: "从此处分叉 · 查看原会话", exact: true }).click();
  await page.getByText("暂时无法打开会话，请稍后重试", { exact: true }).waitFor();
  assert.match(page.url(), /#\/chat\/fork$/);
  await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$router.push({ name: 'chat', params: { sessionId: 'source' }, query: { seq: '9' } }));
  await page.getByText("暂时无法打开会话，请稍后重试", { exact: true }).waitFor();
  assert.match(page.url(), /#\/chat\/fork$/);
  assert.equal(await page.locator('.engines-settings, .timeline-read-error').count(), 0);
  failSessions = true;
  await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$router.push({ name: 'chat', params: { sessionId: 'source' }, query: { seq: '9' } }));
  await page.getByText("暂时无法打开会话，请稍后重试", { exact: true }).waitFor();
  assert.match(page.url(), /#\/chat\/fork$/);
  failSessions = false;
  missingSource = false;
  gone = false;
  const initialList = page.waitForResponse(response => new URL(response.url()).pathname === "/api/sessions" && response.ok());
  await page.goto(`${origin}/#/chat/source`);
  await page.reload();
  await initialList;
  await page.getByText("原会话之后的回复", { exact: true }).waitFor();
  await openUngroupedSessions(page);
  const newRow = page.locator(".session-item").filter({ hasText: toolSession.title });
  assert.equal(await newRow.count(), 0);
  const sourceUrl = page.url();
  appToolCommitted = true;
  await newRow.waitFor({ timeout: 10000 });
  assert.equal(page.url(), sourceUrl);
  await page.evaluate(items => window.__observationFixture.update("source", { upsert_items: items }), appTools.map(entry => observationItem(entry, "main")));
  const runBlock = page.locator('[data-hv="run-block"][data-hv-run="later"]');
  const expandRun = runBlock.locator(':scope > [data-hv="run-block-head"]');
  await expandRun.waitFor();
  if ((await expandRun.getAttribute("aria-expanded")) === "false") await expandRun.click();
  const createCard = () => page.getByRole("button", { name: /创建会话.*工具新会话/ });
  const sendCard = () => page.getByRole("button", { name: /发送消息.*工具新会话/ });
  await createCard().click();
  const firstMessage = page.getByText("这是新会话的第一条任务。", { exact: true });
  await firstMessage.waitFor();
  const openButton = () => page.getByRole("button", { name: "打开会话", exact: true });
  assert.equal(await openButton().count(), 1);
  const fontSize = await firstMessage.evaluate(el => Number.parseFloat(getComputedStyle(el).fontSize));
  assert.ok(fontSize <= 13, `expanded text uses compact tool card size, got ${fontSize}px`);
  assert.equal(await createCard().locator("svg").first().getAttribute("data-icon"), "product_send_message");
  await createCard().click();
  await sendCard().click();
  await page.getByText("请继续处理下一步。", { exact: true }).waitFor();
  await page.evaluate(async () => (await import("/src/composables/useLocale.ts")).setLocale("en"));
  await page.getByRole("button", { name: /Send message.*工具新会话/ }).waitFor();
  await page.getByRole("button", { name: "Open session", exact: true }).click();
  await page.waitForURL(`**/#/chat/${toolSessionId}`);
  sideSource = true;
  await page.evaluate(async () => (await import("/src/composables/useLocale.ts")).setLocale("zh-CN"));
  await page.goto(`${origin}/#/chat/source`);
  const sourceLabel = page.getByRole("button", { name: "由 Anywhere Code 发送 从 侧聊", exact: true });
  await sourceLabel.click();
  await page.waitForURL(/#\/chat\/source\?.*side_chat=ps_hidden_side/);
  await page.locator(".side-chat-panel .skeleton-timeline").waitFor({ state: "visible" });
  await page.getByText("原会话之后的回复", { exact: true }).waitFor();
  assert.equal(await page.getByText(sideId, { exact: false }).count(), 0);
  await sourceLabel.click();
  await page.waitForFunction(() => Object.keys(localStorage).filter(key => key.startsWith("anywhere.workbench.v1.")).some(key =>
    JSON.parse(localStorage.getItem(key)).panels.filter(panel => panel.kind === "side-chat" && panel.sessionId === "ps_hidden_side").length === 1));
  assert.match(page.url(), /#\/chat\/source\?/);
  console.log("PASS side attribution: label, bound panel and retained host");
  console.log("PASS APP tools: passive sidebar discovery, compact details, locale changes and opening the product session");
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  console.log("PASS fork ChatView: correct first-run boundary, stable retry, sidebar/new chat, divider/source paging, refresh location and removed location error");
  await exerciseHistoryReadRecovery(browser, origin);
  await exerciseInheritedSubagents(browser, origin, initial.agent);
} finally { await browser.close(); }
