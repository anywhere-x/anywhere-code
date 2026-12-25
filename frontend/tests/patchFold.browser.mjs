// Real ChatView and timeline. An ended run whose only tool call is one patch naming several files.
// The files are presented as the separate calls they read as, so the ordinary fold takes them with
// no other tool in the run — the case a mixed run cannot show, because there the fold forms anyway.
// An in-progress run is not covered here: the existing fold regressions own that nothing folds while it runs.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startBrowserSourceServer } from "./browserSourceServer.mjs";
import { closeFixturePage } from "./fixtures/browserPage.mjs";
import { installObservationFixture, observationItem, observationOpening, waitForObservationSubscription } from "./fixtures/sessionObservation.mjs";
import { createDeviceStatusFixture } from "./fixtures/deviceStatus.mjs";
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from "./fixtures/sessionCatalog.mjs";

assert.ok(process.env.CHAT_TEST_URL, "CHAT_TEST_URL must explicitly select an isolated source-test port");
const testUrl = new URL(process.env.CHAT_TEST_URL);
assert.ok(testUrl.protocol === "http:" && ["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.port,
  "CHAT_TEST_URL must name an explicit loopback HTTP test port");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = `${testUrl.protocol}//${testUrl.host}`;

const sessionId = "patch-fold-ended";
const root = "/fixture";
const files = ["commit.rs", "lease.rs", "write.rs", "observe.rs"];
const patchInput = "*** Begin Patch\n" + files.map(file => `*** Update File: ${root}/${file}\n@@\n-old\n+new`).join("\n") + "\n*** End Patch";
const receipts = files.map(file => ({
  path: `${root}/${file}`, change: "modified", outcome: "completed", added: 1, removed: 1,
  patch: "@@ -1 +1 @@\n-old\n+new", patch_truncated: false,
}));

/** One ended run whose single tool call is a patch naming several files. */
const connection = createEngineConnectionFixture("patch-fold-owner");
const model = { id: "fixture-model-id", model: "fixture-model", provider_id: "fixture-provider", provider_type: "openai", provider_enabled: 1, enabled: 1,
  api_format: "chat", thinking_options: [{ value: "off", label: "不思考" }], input_types: ["text"],
  capabilities: { tool_calling: true, structured_output: false, reasoning: false } };
const space = { id: "workspace-patch", cwd: root, device: "local", name: "本机空间" };
const agent = { rev: 1, status: "idle", run_id: null, last_title: null, last_outcome: null, suspended: false, step: 0, stage: null,
  tool_sources: [], config_request_id: null, model: { id: model.id, name: "fixture-model", provider: "openai-chat", thinking_level: "off" },
  permission: { preset: "workspace_default", presence: "attended", attitude: "cautious" },
  workspace: { id: space.id, cwd: root, list: [space] }, context_usage: null, last_call: null, todos: [] };
const entry = (key, kind, payload, seq) => ({ entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, run_id: "patch-run", step: null, rev: 1 });
const input = entry("input", "input.received", { request_id: "patch-input", messages: [{ role: "user", content: "补丁折叠测试" }] }, 1);
const run = entry("patch-run", "run", { outcome: "completed", started_at: 2, ended_at: 9 }, 2);
const patch = entry("patch", "tool.ended", { name: "apply_patch", title: "Apply Patch", call_id: "patch", outcome: "completed",
  arguments: { input: patchInput }, message: { content: receipts.map(file => `completed: update ${file.path}`).join("\n") },
  file_changes: receipts }, 3);
const answer = entry("answer", "model.call.content", { content: "四个文件都改好了。" }, 8);
const items = [input, patch, answer];
const runItem = observationItem(run, "main");
const runItems = items.map(item => observationItem(item, "main"));
const session = {
  id: sessionId, binding_state: "bound", connection_id: connection.connection_id, product_id: connection.product_id,
  engine_session_id: sessionId, agent_id: "main", title: "补丁折叠测试", model_id: model.id, project_id: "patch-project",
  project_path: root, group_name: null, pinned: 0, archived: 0, created_at: "", updated_at: "",
};

const source = await startBrowserSourceServer({ port: Number(testUrl.port) });
const browser = await chromium.launch({ headless: true });
let page;
try {
  page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1200, height: 900 } });
  page.setDefaultTimeout(15000);
  const errors = [], unexpected = [];
  page.on("pageerror", error => errors.push(error.message));

  const opening = observationOpening(sessionId, "main", { agent, items: [runItem, ...runItems] });
  opening.complete_run_ids = [runItem.run_id];
  await installObservationFixture(page, [opening]);
  await page.addInitScript(modelId => { localStorage.setItem("anywhere.selection.modelId", modelId); }, model.id);
  await page.route("**/api/**", async route => {
    const request = route.request(), url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const body = request.method() === "GET" ? {} : request.postDataJSON();
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (url.pathname === "/api/auth/me") return json({ authEnabled: false, user: { userId: "patch-fold-owner", username: "fixture", displayName: "Fixture" } });
    if (url.pathname === "/api/engine-connections") return json({ connections: [connection] });
    if (isSessionCatalogRequest(url.pathname)) return fulfillSessionCatalog(route, [session]);
    if (url.pathname === "/api/sessions/timeline/read") return json({ run: runItem, items: runItems });
    if (url.pathname === "/api/projects") return json({ items: [{ id: "patch-project", title: "补丁项目", owner_user_id: "patch-fold-owner", sort_order: 0,
      created_at: "", updated_at: "", workspaces: [{ id: space.id, name: space.name, device_id: space.device, path: root, project_id: "patch-project" }] }] });
    if (url.pathname === "/api/devices") return json({ items: [{ device_id: "local", name: "本机", type: "local", enabled: true, config: { root_path: root } }], default_device_id: "local" });
    if (url.pathname === "/api/devices/status") return json(createDeviceStatusFixture([{ device_id: "local", type: "local", online: true, root_path: root, capabilities: {} }]));
    if (url.pathname === "/api/models" || url.pathname === "/api/models/available") return json({ items: [model] });
    if (url.pathname === "/api/models/model-policy") return json([]);
    if (url.pathname === "/api/sessions/status") return json({ items: [idleSessionStatus({ id: sessionId, agent_id: "main" })], server_time: new Date().toISOString() });
    if (url.pathname === "/api/sessions/accepted-rules") return json({ rules: [] });
    if (url.pathname === "/api/permission/presets") return json({ presets: [] });
    if (url.pathname === "/api/settings") return json({});
    if (["/api/providers", "/api/tools", "/api/skills"].includes(url.pathname)) return json({ items: [] });
    if (url.pathname === "/api/terminals/list") return json({ terminals: [] });
    if (url.pathname === "/api/sessions/processes") return json({ session_id: body.session_id, processes: [], records: [] });
    if (url.pathname === "/api/sessions/mark-read") return json({ success: true });
    unexpected.push(url.pathname);
    return json({ error: "unexpected patch fold fixture request" }, 501);
  });

  await page.goto(`${origin}/#/chat/${sessionId}`);
  await page.getByText("补丁折叠测试", { exact: true }).first().waitFor();
  await waitForObservationSubscription(page, sessionId, 1, "main");

  // The conversation root the skeleton mounts; ChatView gives it no id of its own.
  const timeline = page.locator('[data-hv="conversation"]');
  const rows = () => timeline.locator(".file-action-card");
  const rowFiles = () => rows().evaluateAll(cards => cards.map(card => card.querySelector(".file-path")?.textContent.trim()));
  const foldHead = () => timeline.locator(".exploration-header").filter({ hasText: "工作过程" });

  // The run is collapsed, so open it; the patch's files are then folded as ordinary work.
  await page.locator('[data-hv="run-block-head"]').last().click();
  const head = foldHead();
  await head.waitFor();
  assert.equal((await head.textContent()).trim(), "工作过程：文件编辑 × 4", "one patch, four files, one category");
  assert.equal(await rows().count(), 0, "the files start folded");
  assert.equal(await head.getAttribute("aria-expanded"), "false");

  await head.click();
  await rows().nth(files.length - 1).waitFor();
  assert.deepEqual(await rowFiles(), files, "opening the fold lists each file once, in patch order");
  assert.equal(await timeline.getByText("Apply Patch", { exact: true }).count(), 0, "the call itself adds no row of its own");

  await head.click();
  await rows().nth(0).waitFor({ state: "detached" });
  assert.equal(await head.getAttribute("aria-expanded"), "false", "the fold closes again");
  console.log("PASS a lone patch folds as 文件编辑 × 4, opens to its four files in order and closes again");

  await page.waitForLoadState("networkidle");
  assert.deepEqual(unexpected, [], "no request may leave the fixture");
  assert.deepEqual(errors, [], "no page error");
} catch (error) {
  if (page && !page.isClosed()) {
    const state = await page.evaluate(() => ({
      heads: [...document.querySelectorAll(".exploration-header")].map(head => head.textContent.trim()),
      rows: [...document.querySelectorAll(".file-action-card")].map(card => card.querySelector(".file-path")?.textContent.trim()),
    })).catch(() => null);
    console.error("PATCH FOLD STATE", JSON.stringify(state));
  }
  throw error;
} finally {
  // Both are ours to reclaim, and a failure closing one must not hide the other's.
  try { if (page && !page.isClosed()) await closeFixturePage(page); } catch { /* the page is already gone */ }
  try { await browser?.close(); } finally { await source.close(); }
}
