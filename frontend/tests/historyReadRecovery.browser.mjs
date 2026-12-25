import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { installObservationFixture, observationItem, observationOpening } from "./fixtures/sessionObservation.mjs";
import assert from "node:assert/strict";

// Real ChatView; failed history reads must not become an empty successful conversation.
export async function exerciseHistoryReadRecovery(browser, origin) {
  const connection = createEngineConnectionFixture("history-reader");
  const page = await browser.newPage({locale: "zh-CN", viewport: { width: 1100, height: 850 } });
  page.setDefaultTimeout(15000);
  let unavailable = true;
  const errors = [], reads = [];
  const agent = { rev: 1, status: "idle", run_id: null, last_title: null, last_outcome: "completed", suspended: false, step: 0, stage: null, tool_sources: [], config_request_id: null, model: null, permission: null, workspace: null, context_usage: null, last_call: null, todos: [] };
  const item = (key, kind, payload, seq) => ({ entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, run_id: "history-run", step: null, rev: 1 });
  const run = item("history-run", "run", { outcome: "completed", started_at: 2, ended_at: 9, rewind_to_seq: 0, fork_to_seq: 9 }, 2);
  const answer = item("history-answer", "model.call.content", { content: "读取重试后恢复的完整回复" }, 8);
  page.on("pageerror", error => errors.push(error.message));
  await installObservationFixture(page);
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/")) return route.continue();
    const body = request.method() === "GET" ? {} : request.postDataJSON();
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (path === "/api/auth/me") return json({ authEnabled: false, user: { userId: "history-reader", username: "fixture", displayName: "Fixture" } });
    if (path === "/api/engine-connections") return json({ connections: [connection] });
    if (isSessionCatalogRequest(path)) return fulfillSessionCatalog(route, [{ id: "history-source", binding_state: "bound", connection_id: connection.connection_id, deployment_id: connection.deployment_id, product_id: connection.product_id, engine_session_id: "history-source", agent_id: "main", title: "历史读取恢复", group_name: null, project_path: null, project_id: null, pinned: 0, archived: 0, created_at: "", updated_at: "" }]);
    if (path === "/api/sessions/timeline/read") {
      reads.push(body);
      if (unavailable) return json({ error: { code: "ENGINE_UNAVAILABLE", message: "历史读取暂时失败，请重试", retryable: true } }, 503);
      if (body.run_id) {
        assert.deepEqual(body, { session_id: "history-source", agent_id: "main", run_id: "history-run" });
        return json({ run: observationItem(run, "main"), items: [observationItem(answer, "main")] });
      }
      if (body.before) return json({ before: null, items: [] });
      return json(observationOpening(body.session_id, "main", {
        before: "older-history-page", agent, items: [run, answer].map(entry => observationItem(entry, "main")),
      }));
    }
    if (path === "/api/sessions/status") return json({ items: [idleSessionStatus({ id: "history-source", agent_id: "main" })], server_time: new Date().toISOString() });
    if (path === "/api/sessions/mark-read") return json({ success: true });
    if (path === "/api/sessions/accepted-rules") return json({ rules: [] });
    if (path === "/api/terminals/list") return json({ terminals: [] });
    if (path === "/api/sessions/processes") return json({ items: [] });
    if (path === "/api/permission/presets") return json({ presets: [] });
    if (path === "/api/devices") return json({ items: [], default_device_id: null });
    if (path === "/api/devices/status") return json({ devices: [], engine_reachable: true });
    if (path === "/api/settings") return json({});
    if (path === "/api/models/model-policy") return json([]);
    if (["/api/projects", "/api/providers", "/api/models", "/api/models/available", "/api/tools", "/api/skills"].includes(path)) return json({ items: [], total: 0 });
    throw new Error(`unexpected history recovery fixture request: ${path}`);
  });
  try {
    await page.goto(`${origin}/#/chat/history-source?seq=9`);
    const failure = page.getByRole("alert").filter({ hasText: "历史读取暂时失败，请重试", has: page.getByRole("button", { name: "重试读取时间线", exact: true }) });
    const retry = page.getByRole("button", { name: "重试读取时间线", exact: true });
    await page.getByText("暂时无法打开会话，请稍后重试", { exact: true }).waitFor();
    assert.match(page.url(), /#\/chat\/history-source\?seq=9$/);
    assert.equal(await failure.count(), 0, "a failed first screen only reports the short opening toast");
    assert.equal(await retry.count(), 0, "opening failures do not add retry UI");
    assert.equal(await page.getByText("来源位置不存在，原会话可能已经回退", { exact: true }).count(), 0);
    assert.equal(await page.getByText("读取重试后恢复的完整回复", { exact: true }).count(), 0);
    unavailable = false;
    await page.reload();
    await page.getByText("读取重试后恢复的完整回复", { exact: true }).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-hv") === "run-block-foot");
    // A loaded-history pagination failure keeps its recovery surface and the already visible reply.
    // refresh() reopens the first screen, so it cannot stand in for backward paging here.
    unavailable = true;
    const readCheckpoint = reads.length;
    await page.evaluate(() => document.querySelector(".chat-view-root").__vueParentComponent.setupState.timelineRef.loadOlder());
    await failure.waitFor();
    assert.equal(await retry.isEnabled(), true);
    assert.ok(reads.slice(readCheckpoint).some(read => read.before === "older-history-page"), "the failure must come from real backward pagination");
    await page.getByText("读取重试后恢复的完整回复", { exact: true }).waitFor();
    assert.equal(await page.getByText("来源位置不存在，原会话可能已经回退", { exact: true }).count(), 0);
    unavailable = false;
    await retry.click();
    await failure.waitFor({ state: "hidden" });
    await page.getByText("读取重试后恢复的完整回复", { exact: true }).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-hv") === "run-block-foot");
    assert.ok(reads.length >= 4);
    assert.deepEqual(errors, []);
    console.log("PASS real ChatView opening failure only toasts; loaded-history pagination failure preserves content and retry recovery restores the focused source");
  } finally { await page.close(); }
}
