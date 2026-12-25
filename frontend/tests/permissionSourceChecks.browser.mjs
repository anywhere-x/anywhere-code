// Exercise real HomeView / ChatView sends; intercept all API calls, never invoke a model.
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { closeFixturePage } from './fixtures/browserPage.mjs';
import { installObservationFixture, observationOpening } from './fixtures/sessionObservation.mjs';
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from "node:assert/strict";

export const expectedAiReview = {
  preset: "workspace_default", name: "ai_review", attitude: "ai_review",
  description: "Workspace default permissions remain in effect; AI approval is not unrestricted access. Run ordinary operations inside the permitted scope normally. If a user-requested Bash command needs to run outside the sandbox, first request approval by supplying a non-empty sandbox_escape_reason explaining why. If sandbox restrictions block a required command, submit a new request with that reason instead of repeating it unchanged or bypassing restrictions. An AI reviewer approves or rejects the request; no user click is needed, and approval is not guaranteed. Device-declared sandbox limits still apply; Windows command sandboxes do not isolate reads or credentials. File permissions and red lines still apply. Sandbox escape does not grant sudo or administrator privileges.",
};

const model = {
  id: "permission-model", model: "fixture-model", provider_id: "fixture-provider",
  provider_type: "openai", provider_enabled: 1, enabled: 1, api_format: "chat",
  thinking_options: [{ value: "off", label: "不思考" }], input_types: ["text"],
  capabilities: { tool_calling: true, structured_output: false, reasoning: false },
};
export async function exerciseCustomPermissionSummary(browser, origin) {
  for (const summary of ["custom", "legacy-ai"]) {
    const permissionSummary = { preset: null, name: summary === "legacy-ai" ? "ai_review" : "产品自组模式", presence: "attended", attitude: summary === "legacy-ai" ? "ai_review" : "cautious" };
    const page = await browser.newPage({locale: "zh-CN"});
    page.setDefaultTimeout(10000);
    const calls = [], errors = [], unexpected = [];
    let submittedRequestId;
    const sid = `permission-summary-${summary}`;
    const agentId = "agent_default@fixture-current-user";
    page.on("pageerror", error => errors.push(error.message));
    const agent = {
      rev: 1, status: "idle", run_id: null, last_title: null, last_outcome: null,
      suspended: false, step: 0, stage: null, tool_sources: [], config_request_id: null,
      model: { id: model.id, name: model.model, provider: "openai-chat", thinking_level: "off" },
      permission: permissionSummary,
      workspace: { id: "local", cwd: "/fixture", list: [{ id: "local", cwd: "/fixture", device: "local" }] }, context_usage: null, last_call: null, todos: [],
    };
    await page.addInitScript(model => {
      localStorage.setItem("anywhere.selection.modelId", model.id);
      localStorage.setItem("anywhere.selection.thinking", "off");
      localStorage.setItem("anywhere.selection.permission", "workspace_default");
    }, model);
    await installObservationFixture(page, [sid, "permission-second"].map(id => observationOpening(id, agentId, { agent })));
    await page.route("**/api/**", async route => {
      const request = route.request(), url = new URL(request.url());
      if (!url.pathname.startsWith("/api/")) return route.continue();
      const body = request.method() === "GET" ? null : request.postDataJSON();
      calls.push({ path: url.pathname, body });
      const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
      if (url.pathname === "/api/auth/me") return json({ authEnabled: false, user: { userId: "fixture-current-user", username: "fixture-current-user", displayName: "fixture-current-user" } });
      if (url.pathname === "/api/engine-connections") return json({ connections: [{ connection_id: "permission-fixture", owner_user_id: "fixture-current-user", name: "Permission fixture", kind: "builtin_local", endpoint: "http://127.0.0.1:65530", deployment_id: "permission-deployment", product_id: "permission-product", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: true, created_at: "", updated_at: "" }] });
      if (url.pathname === "/api/sessions/create") return json({ id: sid });
      if (url.pathname === "/api/sessions/chat") {
        if (body.recover) {
          assert.equal(body.session_id, sid);
          assert.equal(body.recover.request_id, submittedRequestId);
          return json({ status: "delivered", request_id: submittedRequestId, recovered: true });
        }
        assert.equal(submittedRequestId, undefined, "a lost receipt must not resend the input");
        submittedRequestId = body.request_id;
        assert.ok(submittedRequestId);
        return json({ error: "fixture send failed", code: "ENGINE_UNAVAILABLE", retryable: true }, 503);
      }
      if (isSessionCatalogRequest(url.pathname)) return fulfillSessionCatalog(route, [sid, "permission-second"].map(id => ({ id, binding_state: "bound", connection_id: "permission-fixture", deployment_id: "permission-deployment", product_id: "permission-product", engine_session_id: id, agent_id: agentId, title: id, model_id: model.id, group_name: null, project_path: "/fixture", project_id: null, pinned: 0, archived: 0, created_at: "", updated_at: "" })));
      if (url.pathname === "/api/sessions/status") return json({ items: [idleSessionStatus({ id: sid, agent_id: agentId })], server_time: new Date().toISOString() });
      if (url.pathname === "/api/sessions/mark-read") return json({ success: true });
      if (url.pathname === "/api/models/available" || url.pathname === "/api/models") return json({ items: [model] });
      if (url.pathname === "/api/models/model-policy") return json([]);
      if (url.pathname === "/api/permission/presets") return json({ presets: [] });
      if (url.pathname === "/api/devices") return json({ items: [{ device_id: "local", name: "本机", type: "local", enabled: true, config: { root_path: "/fixture" } }], default_device_id: "local" });
      if (url.pathname === "/api/devices/status") return json(createDeviceStatusFixture([{ device_id: "local", type: "local", root_path: "/fixture", capabilities: {} }]));
      if (request.method() === 'POST' && url.pathname === '/api/sessions/processes') {
        assert.ok([sid, 'permission-second'].includes(body.session_id));
        return json({ session_id: body.session_id, processes: [] });
      }
      if (request.method() === 'GET' && url.pathname === '/api/terminals/list') {
        assert.ok([sid, 'permission-second'].includes(url.searchParams.get('session_id')));
        return json({ terminals: [] });
      }
      if (request.method() === 'POST' && url.pathname === '/api/files/list') {
        assert.equal(body.deviceId, 'local'); assert.equal(body.path, '/fixture');
        return json({ deviceId: 'local', path: '/fixture', entries: [] });
      }
      if (request.method() === 'GET' && url.pathname === '/api/git/status') {
        assert.equal(url.searchParams.get('device_id'), 'local'); assert.equal(url.searchParams.get('path'), '/fixture');
        return json({ state: 'not_repo', device_id: 'local', path: '/fixture', reason: '' });
      }
      if (url.pathname === "/api/settings") return json({});
      if (["/api/projects", "/api/providers", "/api/tools", "/api/skills"].includes(url.pathname)) return json({ items: [] });
      unexpected.push({ method: request.method(), pathname: url.pathname });
      return route.fulfill({ status: 501, json: { code: 'UNEXPECTED_FIXTURE_API' } });
    });
    try {
    await page.goto(`${origin}/#/chat/${sid}`);
    await page.getByText("正在载入会话…", { exact: true }).waitFor({ state: "hidden" });
    await page.getByText("fixture-model", { exact: true }).waitFor();
    const editor = page.locator(".chat-view-root .cm-content[contenteditable=true]");
    const trigger = page.locator(".chat-view-root .permission-trigger");
    await trigger.getByText("未选择权限", { exact: true }).waitFor();
    for (const action of ["initial", "reload", "switch"]) {
      if (action === "reload") await page.reload();
      if (action === "switch") {
        await page.evaluate(() => { location.hash = "#/chat/permission-second"; });
        await trigger.getByText("未选择权限", { exact: true }).waitFor();
        await page.evaluate((sid) => { location.hash = `#/chat/${sid}`; }, sid);
      }
      await page.getByText("正在载入会话…", { exact: true }).waitFor({ state: "hidden" });
      await trigger.getByText("未选择权限", { exact: true }).waitFor();
      await editor.fill(`无源阻发-${action}`);
      await page.getByRole("button", { name: "发送 (Enter)", exact: true }).click();
      await page.getByText("当前权限缺少完整声明，请明确选择权限模式后发送", { exact: true }).first().waitFor();
      assert.equal(calls.filter(call => call.path === "/api/sessions/chat").length, 0, `${action}: 无完整source不得静默补默认权限`);
    }
    await trigger.click();
    await page.getByRole("option", { name: /AI审批/ }).click();
    await trigger.getByText("AI审批", { exact: true }).waitFor();
    await page.waitForFunction(({ sid, agentId }) => {
      const fixture = window.__observationFixture;
      const latest = fixture.allSubscriptions.at(-1);
      return latest?.id === sid && latest.agentId === agentId && fixture.activeSubscriptions() === 1;
    }, { sid, agentId });
    await page.evaluate(({ sid, permission }) => window.__observationFixture.agent(sid, { permission }), { sid, permission: permissionSummary });
    await trigger.getByText("AI审批", { exact: true }).waitFor();
    await editor.fill("明确选择后的稳定重试");
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/sessions/chat")),
      page.getByRole("button", { name: "发送 (Enter)", exact: true }).click(),
    ]);
    await page.getByText("fixture send failed", { exact: true }).waitFor();
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/sessions/chat")),
      page.getByRole("button", { name: "发送 (Enter)", exact: true }).click(),
    ]);
    const sent = calls.filter(call => call.path === "/api/sessions/chat");
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0].body.permission, expectedAiReview, "明确重选AI才生成新默认preset声明，不从旧摘要反建路径或规则");
    assert.deepEqual(sent[1].body, { session_id: sid, recover: { request_id: sent[0].body.request_id } });
    assert.deepEqual(errors, []);
    } finally { await closeFixturePage(page); }
    assert.deepEqual(unexpected, [], 'all page-level API requests must match the fixture contract');
    console.log("PASS custom permission summary blocks implicit defaults across reload/switch; explicit preset and receipt recovery preserve identity; page API ledger=0");
  }

}
