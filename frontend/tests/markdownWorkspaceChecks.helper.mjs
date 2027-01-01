import { installObservationFixture, observationItem, observationOpening, waitForObservationSubscription } from "./fixtures/sessionObservation.mjs";
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from "node:assert/strict";
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";

// Real ChatView + timeline/SSE; every business request is an isolated API fixture.
export async function checkMarkdownWorkspace(browser, origin, unknownToolContext = false) {
  const page = await browser.newPage({locale: "zh-CN", viewport: { width: 1200, height: 850 } });
  page.setDefaultTimeout(15000);
  const errors = [], unexpected = [], stats = [], imageRequests = [], navigations = [];
  const connection = createEngineConnectionFixture("markdown-owner");
  let statusPolls = 0;
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) navigations.push(frame.url()); });
  const model = { id: "fixture-model-id", model: "fixture-model", provider_id: "fixture-provider", provider_type: "openai", provider_enabled: 1, enabled: 1, api_format: "chat", thinking_options: [{ value: "off", label: "不思考" }], input_types: ["text"], capabilities: { tool_calling: true, structured_output: false, reasoning: false } };
  const spaces = [{ id: "workspace-project-a", cwd: "/fixture/a", device: "local", name: "本机空间" }, { id: "workspace-project-b", cwd: "/fixture/b", device: "remote", name: "远端空间" }];
  const agent = { rev: 1, status: "idle", run_id: null, last_title: null, last_outcome: null, suspended: false, step: 0, stage: null, tool_sources: [], config_request_id: null,
    model: { id: model.id, name: "fixture-model", provider: "openai-chat", thinking_level: "off" }, permission: { name: null, preset: "workspace_default", presence: "attended", attitude: "cautious" },
    workspace: { id: "workspace-project-a", cwd: "/fixture/a", list: spaces }, context_usage: null, last_call: null };
  if (unknownToolContext) agent.workspace = null;
  const entry = (key, kind, payload, seq, run = null) => ({ entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, run_id: run, step: null, rev: 1 });
  const input = entry("input", "input.received", { request_id: "markdown-input", messages: [{ role: "user", content: "正文文件设备测试" }] }, 1, "markdown-run");
  const run = entry("markdown-run", "run", { outcome: "completed", started_at: 2, ended_at: 9, rewind_to_seq: 0, fork_to_seq: 9 }, 2, "markdown-run");
  const answer = entry("answer", "model.call.content", { content: "[report](/fixture/report.md) [explicit](file://declared-device/fixture/explicit.md) [folder](file://declared-device/fixture/dir/)" }, 8, "markdown-run");
  const tools = [
    entry("parent-report", "tool.ended", { name: "SendParentMessage", call_id: "parent-report", outcome: "completed", arguments: { title: "父消息上下文", body: "[parent-context](/fixture/parent-report.md) [parent-explicit](file://declared-device/fixture/parent-explicit.md)" }, message: { content: "sent" } }, 4, "markdown-run"),
    // One patch touching three files: the fold counts the three rows it draws, not the single call.
    entry("batch-edit", "tool.ended", { name: "apply_patch", title: "Apply Patch", call_id: "batch-edit", outcome: "completed",
      arguments: { input: "*** Begin Patch\n*** Update File: /fixture/commit.rs\n@@\n-old\n+new\n*** Add File: /fixture/lease.rs\n+new\n*** Delete File: /fixture/gone.rs\n*** End Patch" },
      message: { content: "completed: update /fixture/commit.rs\ncompleted: add /fixture/lease.rs\ncompleted: delete /fixture/gone.rs" },
      file_changes: [
        { path: "/fixture/commit.rs", change: "modified", outcome: "completed", added: 1, removed: 1, patch: "@@ -1 +1 @@\n-old\n+new", patch_truncated: false },
        { path: "/fixture/lease.rs", change: "created", outcome: "completed", added: 1, removed: 0, patch: "@@ -0,0 +1 @@\n+new", patch_truncated: false },
        { path: "/fixture/gone.rs", change: "deleted", outcome: "completed", added: 0, removed: 1, patch: "", patch_truncated: false },
      ] }, 5, "markdown-run"),
    entry("image-report", "tool.ended", { name: "Read", title: "Read File", call_id: "image-report", outcome: "completed", arguments: { path: "/fixture/attachment.png" }, message: { content: "附件设备不跟随上下文", attachments: [{ device_id: "attachment-device", path: "/fixture/attachment.png", mime_type: "image/png" }] } }, 6, "markdown-run"),
    entry("generic-report", "tool.ended", { name: "CustomTool", call_id: "generic-report", outcome: "completed", arguments: { task: "generic fixture" }, message: { content: "[generic-context](/fixture/generic.md)" } }, 7, "markdown-run"),
  ];
  page.on("pageerror", (error) => errors.push(error.message));
  const sessionId = "markdown-source", agentId = "main";
  const runItem = observationItem(run, agentId);
  const runItems = [input, ...tools, answer].map(item => observationItem(item, agentId));
  await installObservationFixture(page, [{
    ...observationOpening(sessionId, agentId, { agent, items: [runItem, ...runItems] }),
    complete_run_ids: [runItem.run_id],
  }]);
  await page.addInitScript(modelId => {
    localStorage.setItem("anywhere.selection.modelId", modelId);
  }, model.id);
  await page.route("**/api/**", async (route) => {
    const request = route.request(), url = new URL(request.url()); if (!url.pathname.startsWith("/api/")) return route.continue();
    const body = request.method() === "GET" ? {} : request.postDataJSON();
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (url.pathname === "/api/auth/me") return json({ authEnabled: false, user: { userId: "markdown-owner", username: "fixture", displayName: "Fixture" } });
    if (url.pathname === "/api/engine-connections") return json({ connections: [connection] });
    if (isSessionCatalogRequest(url.pathname)) return fulfillSessionCatalog(route, [{ id: "markdown-source", binding_state: "bound", connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: "markdown-source", agent_id: "main", title: "正文文件设备", model_id: model.id, project_id: "markdown-project", project_path: "/fixture/a", group_name: null, pinned: 0, archived: 0, created_at: "", updated_at: "" }]);
    if (url.pathname === "/api/sessions/timeline/read" && body.session_id === sessionId
      && body.agent_id === agentId && body.run_id === runItem.run_id) {
      return json({ run: runItem, items: runItems });
    }
    if (url.pathname === "/api/files/get") {
      imageRequests.push(Object.fromEntries(url.searchParams));
      return route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZ8AAAAASUVORK5CYII=", "base64") });
    }
    if (url.pathname === "/api/files/list") return json({ path: body.path, entries: [] });
    if (url.pathname === "/api/files/batch-list") return json({ results: body.paths.map((path) => ({ path, entries: [] })) });
    if (url.pathname === "/api/git/status") return json({ device_id: url.searchParams.get("device_id"), path: url.searchParams.get("path"), state: "not_repo", repo_root: "", branch: "", commit: "", detached: false, upstream: "", ahead: 0, behind: 0, changed: null, reason: "fixture not a repository" });
    if (url.pathname === "/api/files/batch-stat") {
      stats.push(...body.locations);
      return json({ results: body.locations.map((location) => ["local", "remote", "declared-device"].includes(location.deviceId)
        ? { location, stat: { type: location.path.endsWith("/dir") ? "directory" : "file", size: 32 } }
        : { location, error: { code: "RESOURCE_NOT_FOUND", message: "设备不存在", retryable: false } }) });
    }
    if (url.pathname === "/api/projects") return json({ items: [{ id: "markdown-project", title: "正文项目", owner_user_id: "markdown-owner", sort_order: 0, created_at: "", updated_at: "", workspaces: spaces.map((space) => ({ id: space.id, name: space.name, device_id: space.device, path: space.cwd, project_id: "markdown-project" })) }] });
    if (url.pathname === "/api/devices") return json({ items: ["local", "remote"].map((id) => ({ device_id: id, name: id === "local" ? "本机" : "远端", type: "local", enabled: true, config: { root_path: "/fixture" } })), default_device_id: "local" });
    if (url.pathname === "/api/devices/status") return json(createDeviceStatusFixture(["local", "remote"].map((id) => ({ device_id: id, type: id === "local" ? "local" : "http", online: true, root_path: "/fixture", capabilities: {} }))));
    if (url.pathname === "/api/terminals/list") return json({ terminals: [] });
    if (url.pathname === "/api/sessions/processes") return json({ session_id: body.session_id, processes: [], records: [] });
    if (url.pathname === "/api/models" || url.pathname === "/api/models/available") return json({ items: [model] });
    if (url.pathname === "/api/models/model-policy") return json([]);
    if (url.pathname === "/api/sessions/status") { statusPolls++; return json({ items: [idleSessionStatus({ id: "markdown-source", agent_id: "main" })], server_time: new Date().toISOString() }); }
    if (url.pathname === "/api/sessions/accepted-rules") return json({ rules: [] });
    if (url.pathname === "/api/sessions/mark-read") return json({ success: true });
    if (request.method() === "GET" && url.pathname === "/api/permission/ai-review-model") return json({ model_id: null, available: [] });
    if (request.method() === "GET" && url.pathname === "/api/models/session-title-model") return json({ model_id: null, available: [] });
    if (url.pathname === "/api/permission/presets") return json({ presets: [] });
    if (url.pathname === "/api/settings") return json({});
    if (["/api/providers", "/api/tools", "/api/skills"].includes(url.pathname)) return json({ items: [] });
    unexpected.push(url.pathname); return json({ error: "unexpected Markdown fixture request" }, 501);
  });
  try {
    await page.goto(`${origin}/#/chat/markdown-source`); await page.getByText("正文文件设备测试", { exact: true }).waitFor();
    const report = () => page.getByRole("link", { name: "report", exact: true });
    const explicit = () => page.getByRole("link", { name: "explicit", exact: true });
    const folder = () => page.getByRole("link", { name: "folder", exact: true });
    await waitForObservationSubscription(page, sessionId, 1, agentId);
    // Open real tool cards once; later frames update only the agent workspace, not tool/body revs.
    await page.locator('[data-hv="run-block-head"]').first().click();
    await page.getByRole("button", { name: /父消息上下文/ }).click();
    await page.getByText("工作过程：文件编辑 × 3 · 读取文件 × 1 · CustomTool × 1", { exact: true }).click();
    // One call, three rows: the summary number is the number of file rows the timeline draws.
    assert.equal(await page.locator(".file-action-card").count(), 3);
    assert.equal(await page.locator(".file-operation-label").allTextContents().then(texts => texts.map(text => text.trim()).join(",")), "编辑文件,创建文件,删除文件");
    await page.getByRole("button", { name: /attachment\.png/ }).click();
    await page.getByRole("button", { name: "工具执行 CustomTool", exact: true }).click();
    await page.locator(".tool-row-body").filter({ hasText: "generic-context" }).waitFor();
    assert.equal(await page.getByRole("link", { name: "generic-context", exact: true }).count(), 0);
    assert.ok(!stats.some((loc) => loc.path === "/fixture/generic.md"), "通用工具结果是CodeView，不创建Markdown消费者");
    await page.waitForFunction(() => document.querySelector('.tc-image img')?.getAttribute("src")?.startsWith("blob:"));
    assert.ok(imageRequests.some((request) => request.deviceId === "attachment-device" && request.path === "/fixture/attachment.png"));
    const attachmentSrc = await page.locator(".tc-image img").getAttribute("src");
    const parent = () => page.getByRole("link", { name: "parent-context", exact: true });
    if (unknownToolContext) {
      await page.waitForLoadState("networkidle");
      console.log("UNKNOWN TOOL CONTEXT", JSON.stringify({ stats, links: await page.locator(".md-inline-file-link").evaluateAll((items) => items.map((item) => ({ text: item.textContent, device: item.getAttribute("data-device-id"), disabled: item.getAttribute("aria-disabled") }))) }));
      await page.getByRole("link", { name: "parent-context（文件设备不可用）", exact: true }).waitFor();
      assert.ok(!stats.some((loc) => loc.path.endsWith("/parent-report.md")));
      assert.ok(imageRequests.every((request) => request.deviceId === "attachment-device"));
      assert.equal(await page.getByRole("link", { name: "parent-explicit", exact: true }).getAttribute("data-device-id"), "declared-device");
      assert.deepEqual(unexpected, []); assert.deepEqual(errors, []);
      console.log("PASS real ChatView unknown tool reports: disabled context links send no guessed local requests; explicit file URI and image attachment keep declared devices.");
      return;
    }
    await parent().waitFor();
    assert.equal(await parent().getAttribute("data-device-id"), "local");
    await page.waitForFunction(() => document.querySelector('a.md-inline-file-link[data-path="/fixture/report.md"]')?.dataset.resolved === "1");
    await page.waitForLoadState("networkidle"); assert.equal(await report().getAttribute("data-device-id"), "local");
    assert.ok(stats.some((loc) => loc.deviceId === "local" && loc.path === "/fixture/report.md"));
    assert.equal(await report().getAttribute("aria-disabled"), null); assert.doesNotMatch(await report().getAttribute("class"), /is-missing/);
    assert.equal(await explicit().getAttribute("data-device-id"), "declared-device"); assert.equal(await folder().getAttribute("data-is-dir"), "1");
    // Inspecting project directory B in the header cannot change the engine's A space or Markdown device.
    const composer = page.locator('.input-area');
    assert.equal(await composer.getByRole('button', { name: /^切换当前目录：/ }).count(), 0);
    assert.equal(await composer.getByRole('button', { name: /^Git / }).count(), 0);
    const project = page.getByRole('button', { name: '正文项目', exact: true });
    await project.hover();
    const details = page.getByRole('list', { name: '项目目录', exact: true });
    await details.getByText('/fixture/b', { exact: true }).waitFor();
    assert.equal(await report().getAttribute("data-device-id"), "local");
    await page.mouse.move(0, 0);
    await details.waitFor({ state: 'hidden' });
    // Engine tool switch updates the already-mounted body without changing the answer entry rev.
    const remoteStat = page.waitForResponse((response) => response.url().endsWith("/api/files/batch-stat") && response.request().postDataJSON().locations.some((loc) => loc.deviceId === "remote" && loc.path === "/fixture/report.md"));
    await page.evaluate((spaces) => window.__observationFixture.agent("markdown-source", { workspace: { id: "workspace-project-b", cwd: "/fixture/b", list: spaces } }), spaces);
    await page.waitForFunction(() => document.querySelector('a.md-inline-file-link[data-path="/fixture/report.md"]')?.dataset.deviceId === "remote");
    await (await remoteStat).finished(); assert.ok(stats.some((loc) => loc.deviceId === "remote" && loc.path === "/fixture/report.md"));
    assert.equal(await explicit().getAttribute("data-device-id"), "declared-device"); assert.equal(await folder().getAttribute("data-is-dir"), "1");
    console.log("MOUNTED TOOL CONTEXT AFTER ENGINE SWITCH", JSON.stringify({ parent: await parent().getAttribute("data-device-id"), stats }));
    assert.equal(await parent().getAttribute("data-device-id"), "remote");
    assert.equal(await page.locator(".tc-image img").getAttribute("src"), attachmentSrc);
    assert.equal(await page.getByRole("link", { name: "parent-explicit", exact: true }).getAttribute("data-device-id"), "declared-device");
    assert.equal(await page.getByRole("button", { name: /父消息上下文/ }).getAttribute("aria-expanded"), "true");
    assert.ok(stats.some((loc) => loc.deviceId === "remote" && loc.path === "/fixture/parent-report.md"));
    const beforeUnknown = stats.length;
    for (const workspace of [{ id: "unknown-space", cwd: "/fixture", list: spaces }, { id: "workspace-project-a", cwd: "/fixture/a", list: [{ id: "workspace-project-a", cwd: "/fixture/a" }] }, null]) {
      await page.evaluate((workspace) => window.__observationFixture.agent("markdown-source", { workspace }), workspace);
      await page.getByRole("link", { name: "report（文件设备不可用）", exact: true }).waitFor();
      assert.equal(await page.getByRole("link", { name: "report（文件设备不可用）", exact: true }).getAttribute("aria-disabled"), "true");
      assert.equal(await explicit().getAttribute("data-device-id"), "declared-device");
      await page.getByRole("link", { name: "parent-context（文件设备不可用）", exact: true }).waitFor();
      assert.ok(imageRequests.every((request) => request.deviceId === "attachment-device"));
      assert.equal(await page.locator(".tc-image img").getAttribute("src"), attachmentSrc);
    }
    await page.waitForLoadState("networkidle"); assert.equal(stats.length, beforeUnknown, "无法解析的空间不得伪造设备发请求");
    await page.evaluate((spaces) => window.__observationFixture.agent("markdown-source", { workspace: { id: "workspace-project-a", cwd: "/fixture/a", list: spaces } }), spaces);
    await report().waitFor(); assert.equal(await report().getAttribute("data-device-id"), "local");
    assert.ok(stats.every((loc) => ["local", "remote", "declared-device"].includes(loc.deviceId)));
    if (!statusPolls) await page.waitForResponse((response) => response.url().endsWith("/api/sessions/status"));
    await page.getByText("正文文件设备测试", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.querySelector("#app").__vue_app__.config.globalProperties.$pinia._s.get("app").currentSession?.id), "markdown-source");
    assert.deepEqual(unexpected, []); assert.deepEqual(errors, []);
    console.log("PASS real ChatView Markdown: workspace id differs from device id, declared current device stat and enabled file link, multiple workspace matching, project header inspection isolation, live engine workspace switch updates mounted links, unknown/missing/null workspace is accessible and sends no guessed requests, explicit device and directory links remain stable.");
  } catch (error) { console.error({ errors, unexpected, stats, navigations, url: page.url(), session: await page.evaluate(() => { const store = document.querySelector("#app")?.__vue_app__?.config.globalProperties.$pinia?._s.get("app"); return store ? { id: store.currentSessionId, current: store.currentSession, view: store.currentView } : null; }), body: await page.locator("body").innerText(), links: await page.locator(".md-inline-file-link").evaluateAll((items) => items.map((item) => item.outerHTML)) }); throw error; }
  finally { await page.close(); }
}
