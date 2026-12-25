// Exercise real HomeView / ChatView sends; intercept all API calls, never invoke a model.
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { closeFixturePage } from './fixtures/browserPage.mjs';
import { installObservationFixture, observationOpening, waitForObservationSubscription } from './fixtures/sessionObservation.mjs';
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { exerciseCustomPermissionSummary, expectedAiReview } from "./permissionSourceChecks.browser.mjs";
import { exerciseModelWorkspace } from "./modelWorkspaceChecks.browser.mjs";
import { exerciseModelPickerViewport } from './modelPickerViewportChecks.browser.mjs';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9002";
const model = {
  id: "permission-model", model: "fixture-model", provider_id: "fixture-provider",
  provider_type: "openai", provider_enabled: 1, enabled: 1, api_format: "chat",
  thinking_options: [{ value: "off", label: "不思考" }], input_types: ["text"],
  capabilities: { tool_calling: true, structured_output: false, reasoning: false },
};
const browser = await chromium.launch({ headless: true });
try {
  for (const preset of ["workspace_default", "readonly_deny", "full_auto", "ai_review"]) {
    const permission = preset === "ai_review" ? expectedAiReview : { preset };
    const page = await browser.newPage({locale: "zh-CN"});
    page.setDefaultTimeout(10000);
    const calls = [], errors = [], unexpected = [];
    const sid = `permission-${preset}`;
    const agentId = "agent_default@fixture-current-user";
    page.on("pageerror", error => errors.push(error.message));
    const agent = {
      rev: 1, status: "idle", run_id: null, last_title: null, last_outcome: null,
      suspended: false, step: 0, stage: null, tool_sources: [], config_request_id: null,
      model: { id: model.id, name: model.model, provider: "openai-chat", thinking_level: "off" },
      permission: { presence: "attended", attitude: "cautious", ...permission },
      workspace: { id: "local", cwd: "/fixture", list: [{ id: "local", cwd: "/fixture", device: "local" }] }, context_usage: null, last_call: null, todos: [],
    };
    await page.addInitScript(({ preset, model }) => {
      localStorage.setItem("anywhere.selection.modelId", model.id);
      localStorage.setItem("anywhere.selection.thinking", "off");
      localStorage.setItem("anywhere.selection.permission", preset);
    }, { preset, model });
    await installObservationFixture(page, [sid].map(id => observationOpening(id, agentId, { agent })));
    await page.route("**/api/**", async route => {
      const request = route.request(), url = new URL(request.url());
      if (!url.pathname.startsWith("/api/")) return route.continue();
      const body = request.method() === "GET" ? null : request.postDataJSON();
      calls.push({ path: url.pathname, body });
      const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
      if (url.pathname === "/api/auth/me") return json({ authEnabled: false, user: { userId: "fixture-current-user", username: "fixture-current-user", displayName: "fixture-current-user" } });
      if (url.pathname === "/api/engine-connections") return json({ connections: [{ connection_id: "permission-fixture", owner_user_id: "fixture-current-user", name: "Permission fixture", kind: "builtin_local", endpoint: "http://127.0.0.1:65530", deployment_id: "permission-deployment", product_id: "permission-product", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: true, created_at: "", updated_at: "" }] });
      if (url.pathname === "/api/sessions/create") return json({ id: sid, binding_state: "bound", connection_id: "permission-fixture", deployment_id: "permission-deployment", product_id: "permission-product", engine_session_id: sid });
      if (url.pathname === "/api/sessions/chat") {
        if (body.permission?.mode !== undefined) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "permission 不支持字段 mode", code: "INVALID_CONFIG" }) });
        return json({ status: "delivered", reply_id: "reply" });
      }
      if (isSessionCatalogRequest(url.pathname)) return fulfillSessionCatalog(route, calls.some(call => call.path === "/api/sessions/create") ? [{ id: sid, binding_state: "bound", connection_id: "permission-fixture", deployment_id: "permission-deployment", product_id: "permission-product", engine_session_id: sid, agent_id: agentId, title: "权限回归", model_id: model.id, group_name: null, project_path: "/fixture", project_id: null, pinned: 0, archived: 0, created_at: "", updated_at: "" }] : []);
      if (url.pathname === "/api/sessions/status") return json({ items: calls.some(call => call.path === "/api/sessions/create") ? [idleSessionStatus({ id: sid, agent_id: agentId })] : [], server_time: new Date().toISOString() });
      if (url.pathname === "/api/sessions/mark-read") return json({ success: true });
      if (url.pathname === "/api/models/available" || url.pathname === "/api/models") return json({ items: [model] });
      if (url.pathname === "/api/models/model-policy") return json([]);
      if (url.pathname === "/api/permission/presets") return json({ presets: [] });
      if (url.pathname === "/api/devices") return json({ items: [{ device_id: "local", name: "本机", type: "local", enabled: true, config: { root_path: "/fixture" } }], default_device_id: "local" });
      if (url.pathname === "/api/devices/status") return json(createDeviceStatusFixture([{ device_id: "local", type: "local", root_path: "/fixture", capabilities: {} }]));
      if (request.method() === 'POST' && url.pathname === '/api/sessions/processes') {
        assert.equal(body.session_id, sid);
        return json({ session_id: sid, processes: [] });
      }
      if (request.method() === 'GET' && url.pathname === '/api/terminals/list') {
        assert.equal(url.searchParams.get('session_id'), sid);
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
    await page.goto(`${origin}/#/`);
    await page.locator(".home-view .cm-content[contenteditable=true]").fill("首页首条消息");
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/sessions/chat")),
      page.getByRole("button", { name: "发送 (Enter)", exact: true }).click(),
    ]).catch(async error => { console.error({ text: await page.locator("body").innerText(), calls, errors }); throw error; });
    const first = calls.find(call => call.path === "/api/sessions/chat");
    assert.deepEqual(first.body.permission, permission, "HomeView must send the current permission choice");
    assert.equal(first.body.content, "首页首条消息");
    await page.waitForURL(`**/#/chat/${sid}`);
    await waitForObservationSubscription(page, sid, 1, agentId);
    await page.getByText("正在载入会话…", { exact: true }).waitFor({ state: "hidden" });
    await page.getByText("fixture-model", { exact: true }).waitFor();
    const editor = page.locator(".chat-view-root .cm-content[contenteditable=true]");
    await editor.fill("会话内后续消息");
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/sessions/chat")),
      page.getByRole("button", { name: "发送 (Enter)", exact: true }).click(),
    ]).catch(async error => { console.error({ text: await page.locator("body").innerText(), calls, errors }); throw error; });
    const sent = calls.filter(call => call.path === "/api/sessions/chat");
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].body.permission, permission, "ChatView must send the same current permission choice");
    assert.equal(sent[1].body.content, "会话内后续消息");
    assert.equal(calls.filter(call => call.path === "/api/sessions/create").length, 1);
    assert.deepEqual(errors, []);
    } finally { await closeFixturePage(page); }
    assert.deepEqual(unexpected, [], 'all page-level API requests must match the fixture contract');
    console.log(`PASS real HomeView first send and ChatView subsequent send preserve permission.preset=${preset}; page API ledger=0`);
  }
  await exerciseCustomPermissionSummary(browser, origin);
  await exerciseModelWorkspace(browser, origin);
  await exerciseModelPickerViewport(browser, origin);
} finally { await browser.close(); }
