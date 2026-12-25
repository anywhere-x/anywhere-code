// Real ChatView + SideChatPanel + SideChatSourceLink browser regression.
// Every API response below is fixture-owned; the source Vite server rejects any unhandled /api request.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { startBrowserSourceServer } from "./browserSourceServer.mjs";
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import { closeFixturePage } from "./fixtures/browserPage.mjs";
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from "./fixtures/sessionCatalog.mjs";
import { composerStatusPlacementChecks } from "./composerEntryAlignmentChecks.browser.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const frontendRoot = fileURLToPath(new URL("../", import.meta.url));
const resultDir = path.join(frontendRoot, "test-results", "side-chat");
await mkdir(resultDir, { recursive: true });

assert.ok(process.env.CHAT_TEST_URL, "CHAT_TEST_URL must explicitly select an isolated source-test port");
const configured = new URL(process.env.CHAT_TEST_URL);
assert.equal(configured.protocol, "http:", "CHAT_TEST_URL must use HTTP");
assert.ok(["127.0.0.1", "localhost"].includes(configured.hostname), "CHAT_TEST_URL must use loopback");
assert.ok(configured.port, "CHAT_TEST_URL must include an explicit port");

const fixture = await startBrowserSourceServer({ port: Number(configured.port) });
const origin = fixture.origin;
const connection = createEngineConnectionFixture("fixture");
const layoutWorkspace = { id: "layout-workspace", device_id: "layout-fixture-device",
  name: "a-very-long-project-directory-for-layout-regression",
  path: "/fixture/side-chat/a-very-long-project-directory-for-layout-regression" };
const layoutBranch = "feature/a-very-long-branch-name-for-composer-layout-regression";
const sourceAnchor = {
  session_id: "source",
  agent_id: "source-main",
  context_entry_id: "source-context",
  context_rev: 1,
  seq: 52,
  idx: 1,
  entry_key: "source-tool-2",
  run_id: "source-run",
};
const sourceInput = {
  entry_key: "source-input", kind: "input.received", seq: 51, idx: 0, last_seq: 53,
  run_id: "source-run", step: 0, rev: 1,
  payload: { request_id: "source-request", messages: [{ role: "user", content: "来源问题", timestamp: 1, attachments: [] }] },
  replaces: [],
};
const sourceTool = (key, index) => ({
  entry_key: key, kind: "tool.ended", seq: 52, idx: index, last_seq: 53,
  run_id: "source-run", step: 1, rev: 1,
  payload: {
    call_id: key, name: "Bash", arguments: { command: `fixture-${index}` }, outcome: "completed",
    message: { role: "tool", content: `工具结果 ${index}`, outcome: "completed", execution_time_ms: 1 },
  }, replaces: [],
});
const sourceToolOne = sourceTool("source-tool-1", 0);
const sourceToolTwo = sourceTool("source-tool-2", 1);
const sourceAnswer = {
  entry_key: "source-answer", kind: "model.call.content", seq: 53, idx: 0,
  last_seq: 53, run_id: "source-run", step: 2, rev: 1,
  payload: { content: "来源定位答案" }, replaces: [],
};
const sourceRun = {
  entry_key: sourceAnchor.run_id, kind: "run", seq: 50, idx: 0, last_seq: 53,
  run_id: sourceAnchor.run_id, step: null, rev: 1,
  payload: { title: "来源执行", trigger_entry_key: sourceInput.entry_key, trigger: { kind: "user_message", request_id: sourceInput.payload.request_id }, outcome: "completed", started_at: 50, ended_at: 51, fork_to_seq: 53, fork_checkpoint_id: "fixture-checkpoint/source" }, replaces: [],
};
const makeTailRun = index => {
  const runId = `tail-run-${index}`;
  const runSeq = 10 + index * 4;
  return {
    run: {
      entry_key: runId, kind: "run", seq: runSeq, idx: 0, last_seq: runSeq + 2,
      run_id: runId, step: null, rev: 1,
      payload: { title: `后续执行 ${index}`, outcome: "completed", started_at: runSeq, ended_at: runSeq + 1, fork_to_seq: runSeq + 2, fork_checkpoint_id: `fixture-checkpoint/${runId}` }, replaces: [],
    },
    items: [{
      entry_key: `${runId}-answer`, kind: "model.call.content", seq: runSeq + 2, idx: 0,
      last_seq: runSeq + 2, run_id: runId, step: 1, rev: 1,
      payload: { content: `后续答案 ${index}` }, replaces: [],
    }],
  };
};
const sourceRuns = (mode, detail = false) => {
  if (mode === "empty") return [];
  const anchorItems = mode === "removed" ? [] : [{
    ...sourceToolTwo,
    payload: { ...sourceToolTwo.payload, name: mode === "settled-wait" ? "WaitMailbox" : sourceToolTwo.payload.name },
  }];
  return [
    ...Array.from({ length: 7 }, (_, index) => makeTailRun(index)),
    // Summary input/answer cards cannot prove the nearest process entry; only the run detail contains tools.
    { run: sourceRun, items: detail ? [sourceInput, sourceToolOne, ...anchorItems, sourceAnswer] : [sourceInput, sourceAnswer] },
  ];
};
const sideRuns = Array.from({ length: 5 }, (_, index) => makeTailRun(index + 20));
const lastSideRun = sideRuns.at(-1);
Object.assign(lastSideRun.run.payload, {
  trigger_entry_key: "side-history-input",
  trigger: { kind: "user_message", request_id: "side-history-request" },
  rewind_to_seq: lastSideRun.run.seq - 1,
  rewind_checkpoint_id: "fixture-checkpoint/side-history",
});
lastSideRun.items.unshift({
  entry_key: 'side-history-input', kind: 'input.received', seq: lastSideRun.run.seq + 1, idx: 0,
  last_seq: lastSideRun.run.last_seq, run_id: lastSideRun.run.run_id, step: 0, rev: 1,
  payload: { request_id: 'side-history-request', messages: [{ role: 'user', content: '侧聊历史问题', timestamp: 1, attachments: [] }] },
  replaces: [],
});

const sideMetadata = {
  kind: "side_chat",
  source_session_id: sourceAnchor.session_id,
  source_agent_id: sourceAnchor.agent_id,
  source_anchor: sourceAnchor,
};
const timestamp = "2026-11-15T00:00:00.000Z";
const baseSession = (id, agentId, title) => ({
  id, binding_state: "bound", connection_id: connection.connection_id,
  deployment_id: connection.deployment_id, product_id: connection.product_id,
  engine_session_id: id, agent_id: agentId, title, group_name: null, project_path: layoutWorkspace.path, project_id: "layout-project",
  pinned: 0, archived: 0, created_at: timestamp, updated_at: timestamp,
  workspaces: [layoutWorkspace], active_workspace_id: layoutWorkspace.id,
});
const sourceSession = baseSession("source", "source-main", "来源会话");
let sideSession = null;
const requests = [];
const timelineReads = [];
const sourceChecks = [];
const unexpected = [];
let prepareCount = 0;
let sideCreateCount = 0;
let createCount = 0;
let chatCount = 0;
const firstSideCreate = Promise.withResolvers();
const firstSideChatReceipt = Promise.withResolvers();
let archiveCount = 0;
let deleteCount = 0;
let withdrawCount = 0;
let sideRequestBodies = [];

function agentSnapshot() {
  return {
    rev: 1, status: "idle", suspended: false, stage: null, tool_sources: [], inherited_subagents: [],
    model_id: "fixture-model", thinking_level: "off",
    model: { id: "fixture-model", name: "Fixture model", provider: "fixture", thinking_level: "off" },
    permission: { preset: "workspace_default", presence: "attended", attitude: "cautious" },
    workspace: { id: layoutWorkspace.id, cwd: layoutWorkspace.path,
      list: [{ id: layoutWorkspace.id, cwd: layoutWorkspace.path, device: layoutWorkspace.device_id, name: layoutWorkspace.name }] },
    context_usage: { used: 12500, window: 128000, compact_at: 110000, basis: "usage", complete: true, reason: null },
    last_call: { duration_ms: 1000, completion_tokens: 129, prompt_tokens: 100, cached_tokens: 42, tokens_per_s: 128.7 },
  };
}
function observedItem(entry, agentId) {
  const item = {
    item_id: entry.entry_key, kind: entry.kind, rev: entry.last_seq, seq: entry.seq, idx: entry.idx,
    run_id: entry.run_id, agent_id: agentId, ...(entry.step === null ? {} : { step: entry.step }),
  };
  if (entry.kind === "input.received") {
    const { request_id, messages: [message] } = entry.payload;
    return { ...item, kind: "input", request_id, received_at: message.timestamp,
      input: { kind: "message", text: message.content, attachments: message.attachments } };
  }
  if (entry.kind === "model.call.content") return { ...item, kind: "assistant_message", text: entry.payload.content };
  return { ...item, ...entry.payload };
}
function observationOpening(sessionId, mode) {
  const session = sessionId === "source" ? sourceSession : sideSession;
  assert.ok(session?.id === sessionId, `invalid observation session ${sessionId}`);
  const groups = sessionId === "source" ? sourceRuns(mode) : sideRuns;
  return {
    snapshot: {
      session_id: sessionId, main_agent_id: session.agent_id, agent_id: session.agent_id, lifecycle: "active", activity: "idle",
      ...(sessionId === "side-session" ? { metadata: sideMetadata } : {}),
      agents: [{ ...agentSnapshot(), agent_id: session.agent_id }],
      rev: 1, subagents: [], subagents_rev: 0, pending_blocks: [], queued_inputs: [],
    },
    items: groups.flatMap(({ run, items }) => [run, ...items].map(entry => observedItem(entry, session.agent_id))),
    observation_cursor: `opening-${sessionId}`, before: null,
  };
}
function json(value, status = 200) {
  return { status, contentType: "application/json", body: JSON.stringify(value) };
}

const browser = await chromium.launch({ headless: true });
const errors = [], consoleErrors = [], failedRequests = [], httpErrors = [];
let page, stage = "bootstrap";
try {
  page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1280, height: 900 } });
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("requestfailed", request => failedRequests.push({ url: request.url(), failure: request.failure()?.errorText }));
  page.on("response", response => { if (response.status() >= 400) httpErrors.push({ url: response.url(), status: response.status() }); });
  await page.addInitScript(({ anchor, layoutAgent }) => {
    let sourceMode = "exact";
    try { sourceMode = sessionStorage.getItem("side-chat-browser-source-mode") || sourceMode; } catch {}
    const state = {
      sourceMode,
      streams: new Map(),
      subscriptions: [],
      revisions: new Map(),
      inboxes: new Map(),
      appendItems(sessionId, agentId, items) {
        const controller = state.streams.get(`${sessionId}:${agentId}`);
        controller.enqueue(encode("update", { upsert_items: items }, crypto.randomUUID()));
      },
      setInbox(sessionId, agentId, items) {
        const key = `${sessionId}:${agentId}`;
        const controller = state.streams.get(key);
        if (!controller) throw new Error(`Fixture stream is not open: ${key}`);
        state.inboxes.set(key, items);
        state.revisions.set(key, (state.revisions.get(key) || 1) + 1);
        controller.enqueue(encode("update", { snapshot: snapshotFor(sessionId, agentId) }, crypto.randomUUID()));
      },
      closeStream(sessionId, agentId) {
        const controller = state.streams.get(`${sessionId}:${agentId}`);
        if (!controller) throw new Error(`Fixture stream is not open: ${sessionId}:${agentId}`);
        controller.enqueue(encode("closed", { reason: "access_revoked" }));
      },
      setSourceMode(mode) {
        state.sourceMode = mode;
        sessionStorage.setItem("side-chat-browser-source-mode", mode);
      },
    };
    window.__sideChatFixture = state;
    const originalFetch = window.fetch.bind(window);
    const anchorMetadata = () => ({
      kind: "side_chat", source_session_id: anchor.session_id, source_agent_id: anchor.agent_id, source_anchor: anchor,
    });
    const encode = (event, data, id) => new TextEncoder().encode(
      `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
    );
    const snapshotFor = (sessionId, agentId) => {
      const key = `${sessionId}:${agentId}`, revision = state.revisions.get(key) || 1;
      return {
        session_id: sessionId, main_agent_id: agentId, agent_id: agentId, lifecycle: "active", activity: "idle",
        ...(sessionId === "side-session" ? { metadata: anchorMetadata() } : {}),
        agents: [{ ...layoutAgent, agent_id: agentId, rev: revision }],
        rev: revision, subagents: [], subagents_rev: 0, pending_blocks: [],
        queued_inputs: state.inboxes.get(key) || [],
      };
    };
    window.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/api/sessions/updates/subscribe")) {
        const body = JSON.parse(init?.body || "{}");
        const agentId = body.session_id === "source" ? anchor.agent_id : "side-main";
        if (body.agent_id !== agentId) throw new Error(`Unexpected observation target for ${body.session_id}`);
        const key = `${body.session_id}:${agentId}`;
        state.subscriptions.push(body);
        let active;
        const release = () => { if (state.streams.get(key) === active) state.streams.delete(key); };
        return new Response(new ReadableStream({ start(controller) {
          if (state.streams.has(key)) throw new Error(`Duplicate fixture stream for ${key}`);
          active = controller;
          state.streams.set(key, controller);
          controller.enqueue(encode("live_snapshot", { items: [] }));
          init?.signal?.addEventListener("abort", () => {
            release();
            try { controller.close(); } catch {}
          }, { once: true });
        }, cancel: release }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } });
      }
      if (new URL(url, location.href).pathname === "/api/sessions/timeline/read") {
        const headers = new Headers(init?.headers);
        headers.set("x-side-chat-source-fixture", state.sourceMode);
        return originalFetch(input, { ...init, headers });
      }
      return originalFetch(input, init);
    };
  }, { anchor: sourceAnchor, layoutAgent: agentSnapshot() });

  await page.route("**/api/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const pathName = url.pathname;
    if (!pathName.startsWith("/api/")) return route.continue();
    let body = {};
    try { body = request.postDataJSON() || {}; } catch {}
    requests.push({ path: pathName, method: request.method(), query: Object.fromEntries(url.searchParams), body });
    const sessions = sideSession ? [sourceSession, sideSession] : [sourceSession];
    if (pathName === "/api/auth/me") return route.fulfill(json({ authEnabled: false, user: { userId: "fixture", username: "fixture", displayName: "Fixture" } }));
    if (pathName === "/api/engine-connections") return route.fulfill(json({ connections: [connection] }));
    if (isSessionCatalogRequest(pathName)) return fulfillSessionCatalog(route, sessions);
    if (pathName === "/api/sessions/timeline/read") {
      const mode = request.headers()["x-side-chat-source-fixture"];
      assert.ok(["exact", "removed", "settled-wait", "empty"].includes(mode), `Unknown source fixture mode: ${mode}`);
      const agentId = body.session_id === "source" ? sourceAnchor.agent_id : "side-main";
      assert.equal(body.agent_id, agentId);
      let response;
      if (!body.run_id) {
        assert.deepEqual(Object.keys(body).sort(), ["agent_id", "expand_recent", "limit", "session_id"]);
        assert.equal(body.expand_recent, 3);
        response = observationOpening(body.session_id, mode);
      } else {
        assert.deepEqual(Object.keys(body).sort(), ["agent_id", "run_id", "session_id"]);
        const groups = body.session_id === "source" ? sourceRuns(mode, true) : sideRuns;
        const group = groups.find(item => item.run.run_id === body.run_id);
        assert.ok(group, `Fixture run not found: ${body.session_id}:${body.run_id}`);
        const owned = entry => observedItem(entry, agentId);
        response = { run: owned(group.run), items: group.items.map(owned) };
      }
      timelineReads.push({ mode, request: body, response });
      return route.fulfill(json(response));
    }
    if (pathName === "/api/sessions/create") {
      createCount++;
      if (typeof body.selection_revision !== "string" || !/^[1-9][0-9]*$/.test(body.selection_revision)) {
        return route.fulfill({ ...json({ error: "Engine session ownership could not be resolved", code: "INVALID_ENGINE_REVISION", retryable: false }), status: 400 });
      }
      if (body.side_chat_source) {
        // The first message is the only Side Chat request: it carries the captured choices, no metadata.
        sideCreateCount++;
        await firstSideCreate.promise;
        assert.equal(body.side_chat_source.session_id, sourceAnchor.session_id);
        assert.ok(body.side_chat_captured?.model_id, "the panel's captured model rides the create");
        assert.equal(body.metadata, undefined, "server-side metadata never crosses this boundary");
      }
      sideSession = baseSession("side-session", "side-main", "侧聊");
      return route.fulfill(json({ ...sideSession, status: "created" }));
    }
    if (pathName === "/api/sessions/chat") {
      chatCount++;
      sideRequestBodies.push(body);
      assert.equal(body.session_id, "side-session");
      if (chatCount === 1) await firstSideChatReceipt.promise;
      return route.fulfill(json({ status: "delivered", reply_id: `side-reply-${chatCount}` }));
    }
    if (pathName === "/api/sessions/withdraw") {
      assert.deepEqual(body, { session_id: "side-session", request_id: "side-unread-request", expected_arrival: 1 });
      withdrawCount++;
      await page.evaluate(() => window.__sideChatFixture.setInbox("side-session", "side-main", []));
      return route.fulfill(json({ status: "withdrawn" }));
    }
    if (pathName === "/api/sessions/status") {
      const ids = body.session_ids || [];
      return route.fulfill(json({ items: sessions.filter(item => ids.includes(item.id)).map(idleSessionStatus), server_time: timestamp }));
    }
    if (pathName === "/api/sessions/mark-read") return route.fulfill(json({ last_read_completed_run_id: null, last_read_completed_rev: 0 }));
    if (pathName === "/api/sessions/accepted-rules") return route.fulfill(json({ session_id: body.session_id, rules: [] }));
    if (pathName === "/api/sessions/processes") return route.fulfill(json({ items: [] }));
    if (pathName === "/api/terminals/list") return route.fulfill(json({ terminals: [] }));
    if (pathName === "/api/permission/presets") return route.fulfill(json({ presets: [] }));
    if (pathName === "/api/devices") return route.fulfill(json({ items: [{ id: "layout-device-row", device_id: layoutWorkspace.device_id, name: "Layout fixture device", type: "local", enabled: true, sandbox_enabled: false }], default_device_id: layoutWorkspace.device_id }));
    if (pathName === "/api/devices/status") return route.fulfill(json({ devices: [{ device_id: layoutWorkspace.device_id, online: true }], engine_reachable: true }));
    if (pathName === "/api/git/status") {
      assert.equal(url.searchParams.get("device_id"), layoutWorkspace.device_id);
      assert.equal(url.searchParams.get("path"), layoutWorkspace.path);
      return route.fulfill(json({ state: "repo", branch: layoutBranch, detached: false, commit: "123abcd",
        upstream: "", ahead: 0, behind: 0, changed: 2, repo_root: layoutWorkspace.path }));
    }
    if (pathName === "/api/projects") return route.fulfill(json({ items: [{ id: "layout-project", owner_user_id: "fixture",
      title: "Layout fixture project", sort_order: 0, created_at: timestamp, updated_at: timestamp, workspaces: [layoutWorkspace] }], total: 1 }));
    if (["/api/models", "/api/models/available"].includes(pathName)) return route.fulfill(json({ items: [{ id: "fixture-model", model: "fixture-model", provider_id: "fixture-provider", provider_type: "openai", enabled: 1, input_types: ["text"], thinking_options: [{ value: "off", label: "不思考" }], capabilities: { tool_calling: true, reasoning: false } }], total: 1 }));
    if (pathName === "/api/models/model-policy") return route.fulfill(json([]));
    if (["/api/projects", "/api/providers", "/api/tools", "/api/skills", "/api/agents"].includes(pathName)) return route.fulfill(json({ items: [], total: 0 }));
    if (pathName === "/api/settings") return route.fulfill(json({}));
    if (pathName === "/api/sessions/update") return route.fulfill(json({ id: body.id, updated: true, archived: Boolean(body.archived), engine_archived: true }));
    if (pathName === "/api/sessions/batch-update") {
      archiveCount++;
      assert.deepEqual(body.ids, ["side-session"]);
      return route.fulfill(json({ updated: body.ids, archived: true, failed: [] }));
    }
    if (pathName === "/api/sessions/batch-delete") {
      deleteCount++;
      assert.deepEqual(body.ids, ["side-session"]);
      return route.fulfill(json({ deleted: body.ids, missing: [], failed: [], engine_archive_failed: [] }));
    }
    unexpected.push({ path: pathName, method: request.method() });
    return route.fulfill(json({ code: "UNEXPECTED_FIXTURE_API", error: pathName }, 501));
  });

  stage = "home-composer-above";
  await page.goto(`${origin}/#/`);
  const homeComposer = page.locator('.home-view .home-composer');
  await homeComposer.locator('.chat-status-bar').waitFor({ state: 'visible' });
  await composerStatusPlacementChecks(homeComposer, 'above', { workspace: false, ring: false });
  assert.equal(await homeComposer.locator('.chat-input-shell .chat-status-bar').count(), 0, 'the real home card has no metadata header or separator');
  assert.equal(await homeComposer.locator(':scope > .chat-status-bar--below').count(), 0, 'the home composer has no below metadata bar');

  stage = "open-workbench";
  await page.goto(`${origin}/#/chat/source`);
  await page.waitForLoadState("domcontentloaded");
  const workspaceToggle = page.locator(".chat-view-root button.workspace-fixed-toggle");
  await workspaceToggle.waitFor({ state: "visible" });
  assert.equal(await workspaceToggle.getAttribute("aria-expanded"), "false", "a fresh session starts with its workbench collapsed");
  assert.equal(await page.getByRole("button", { name: "侧聊", exact: true }).count(), 0, "the launcher is created only after explicit expansion");
  await workspaceToggle.click();
  await page.getByRole("button", { name: "收起侧栏", exact: true }).waitFor({ state: "visible" });
  const launcherSideChat = page.getByRole("button", { name: "侧聊", exact: true });
  await launcherSideChat.waitFor({ state: "visible" });
  await launcherSideChat.click();
  const sideTabs = page.locator('[role="tab"]').filter({ hasText: "侧聊" });
  await sideTabs.waitFor({ state: "visible" });
  assert.equal(await page.locator(".side-chat-panel").count(), 1);
  const panelWidths = await page.locator(".side-chat-panel").evaluate(element => ({
    content: element.getBoundingClientRect().width,
    viewport: element.parentElement.getBoundingClientRect().width,
  }));
  assert.ok(Math.abs(panelWidths.content - panelWidths.viewport) < 1, `side chat must fill its dock panel: ${JSON.stringify(panelWidths)}`);
  assert.equal(await page.getByText("暂时没有找到侧聊的起始位置", { exact: true }).count(), 0);
  assert.equal(prepareCount, 0);
  assert.equal(createCount, 0);
  assert.equal(chatCount, 0);

  // An unmounted unsent panel keeps its draft while a second one is opened and closed.
  const editor = page.locator(".side-chat-panel .cm-content[contenteditable=\"true\"]");
  await editor.fill("定位来源测试消息");
  await page.getByRole("button", { name: /新建标签页/ }).click();
  await page.getByRole("button", { name: "侧聊", exact: true }).click();
  const sideCloseButtons = page.locator(".sd-close").filter({ has: page.locator("svg") });
  assert.ok(await sideCloseButtons.count() >= 2);
  const secondSideClose = page.locator(".sd-tab-item").filter({ hasText: "侧聊" }).last().locator(".sd-close");
  await secondSideClose.click();
  await page.waitForFunction(() => document.querySelectorAll(".el-message-box").length === 0);
  assert.equal(archiveCount, 0);
  assert.equal(deleteCount, 0);

  // Return to the first unsent side panel and verify creation is deferred until the first send.
  stage = "side-chat-first-send";
  const firstSideTab = page.locator('[role="tab"]').filter({ hasText: "侧聊" }).first();
  await firstSideTab.click();
  await editor.getByText("定位来源测试消息", { exact: true }).waitFor();
  const sidePanelId = await firstSideTab.getAttribute("aria-controls");
  const sideTabPanel = page.locator(`[id="${sidePanelId}"]`);
  const sidePreparing = page.locator(".side-chat-panel").getByRole("status").filter({ hasText: "正在准备资源" });
  try {
    const creating = page.waitForRequest(request => request.url().endsWith("/api/sessions/create"));
    const submitted = page.waitForRequest(request => request.url().endsWith("/api/sessions/chat"));
    await editor.press("Enter");
    await creating;
    await sidePreparing.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.matches(".side-chat-panel .cm-content")), false);
    await page.locator(".side-chat-panel .cm-placeholder").waitFor();
    assert.equal(await page.locator(".side-chat-panel .chat-input-shell").getByText("定位来源测试消息", { exact: true }).count(), 0);
    const statusBox = await sidePreparing.boundingBox();
    const inputBox = await page.locator(".side-chat-panel .chat-input-shell").boundingBox();
    assert.ok(statusBox.y + statusBox.height <= inputBox.y, "the preparation status sits above the input");
    assert.ok(statusBox.x >= inputBox.x + inputBox.width / 2, "the status sits on the right");
    assert.ok(statusBox.height < inputBox.height / 2, "the status occupies only one small line");
    await page.getByRole("button", { name: /新建标签页/ }).click();
    await sideTabPanel.waitFor({ state: "detached" });
    // The create is still unanswered: the copy is in flight and no session is published yet.
    assert.equal(sideCreateCount, 1);
    assert.equal(sideSession, null);
    firstSideCreate.resolve();
    await submitted;
    await page.waitForFunction(() => Object.keys(localStorage).some(key => key.startsWith("anywhere.workbench.v1.")
      && JSON.parse(localStorage.getItem(key)).panels.some(panel => panel.kind === "side-chat" && panel.sessionId === "side-session")));
    const launcherTab = page.getByRole("tab", { selected: true });
    assert.match(await launcherTab.innerText(), /新标签页/);
    await page.locator(`[aria-controls="${sidePanelId}"]`).click();
    await page.getByRole("button", { name: "关闭 新标签页", exact: true }).click();
    await page.locator('.side-chat-panel .cm-content[contenteditable="false"]').waitFor();
  } finally {
    firstSideCreate.resolve();
    firstSideChatReceipt.resolve();
  }
  await sidePreparing.waitFor({ state: "hidden" });
  await editor.waitFor();
  await page.locator(".side-chat-panel .skeleton-timeline").waitFor({ state: "visible" });
  await page.waitForFunction(() => window.__sideChatFixture.streams.has("side-session:side-main"));
  assert.deepEqual(await page.evaluate(() => window.__sideChatFixture.subscriptions), [
    { session_id: "source", agent_id: sourceAnchor.agent_id, observation_cursor: "opening-source" },
    { session_id: "side-session", agent_id: "side-main", observation_cursor: "opening-side-session" },
  ]);
  assert.deepEqual(timelineReads.filter(({ request }) => !request.run_id).map(({ request }) => request.session_id), [
    "source", "side-session",
  ], "the two normal page entries read one opening per session");
  assert.equal(prepareCount, 0);
  assert.equal(sideCreateCount, 1);
  assert.equal(createCount, 1);
  assert.equal(chatCount, 1);
  assert.equal(sideRequestBodies[0].session_id, "side-session");
  const forkLabel = "从此回复分叉新会话";
  const mainTimeline = page.locator(".chat-view > .timeline-shell");
  await mainTimeline.getByRole("button", { name: forkLabel, exact: true }).first().waitFor({ state: "visible" });
  const sidePanel = page.locator(".side-chat-panel");
  await sidePanel.getByRole("button", { name: "复制回复", exact: true }).first().waitFor({ state: "visible" });
  assert.equal(await sidePanel.getByRole('button', { name: forkLabel, exact: true }).count(), 0, 'Side Chat keeps Fork hidden even when finished runs declare a fork checkpoint');

  stage = 'side-inline-editor-without-workspace-entries';
  const historyMessage = sidePanel.locator('.user-msg-edit-root').filter({ hasText: '侧聊历史问题' });
  await historyMessage.getByText('侧聊历史问题', { exact: true }).hover();
  await historyMessage.getByRole('button', { name: '编辑并重发', exact: true }).click();
  await historyMessage.locator('.cm-content[contenteditable="true"]').getByText('侧聊历史问题', { exact: true }).waitFor();
  assert.equal(await historyMessage.locator('.device-workspace-bar, .git-chip').count(), 0);
  const cancelSideEdit = historyMessage.getByRole('button', { name: '取消编辑', exact: true });
  const sideEditCard = historyMessage.locator('.chat-input-shell');
  const [cancelBox, editCardBox] = await Promise.all([cancelSideEdit.boundingBox(), sideEditCard.boundingBox()]);
  assert.ok(cancelBox && editCardBox && cancelBox.y >= editCardBox.y + editCardBox.height, 'side chat cancel stays below the edit card');
  assert.equal(await sideEditCard.locator('.chat-status-bar').count(), 0);
  await cancelSideEdit.click();
  await historyMessage.getByText('侧聊历史问题', { exact: true }).waitFor();
  assert.equal(chatCount, 1, 'cancelling an inline edit does not send another message');

  stage = "main-chat-manual-reconnect";
  const readsBeforeReconnect = timelineReads.length;
  await page.evaluate(() => window.__sideChatFixture.closeStream("source", "source-main"));
  const reconnect = page.locator(".stream-disconnected-mask button");
  await reconnect.waitFor({ state: "visible" });
  await reconnect.click();
  await reconnect.waitFor({ state: "hidden" });
  await page.waitForFunction(() => window.__sideChatFixture.streams.has("source:source-main"));
  assert.deepEqual(timelineReads.slice(readsBeforeReconnect).filter(({ request }) => !request.run_id).map(({ request }) => request.session_id), [
    "source",
  ], "manual reconnect reads the opening exactly once");
  assert.deepEqual(await page.evaluate(() => window.__sideChatFixture.subscriptions.slice(2)), [
    { session_id: "source", agent_id: sourceAnchor.agent_id, observation_cursor: "opening-source" },
  ], "manual reconnect keeps the Side Chat subscription");

  stage = "side-composer-without-metadata";
  const composerLayouts = [];
  for (const viewport of [{ width: 1280, height: 900 }, { width: 1000, height: 760 }]) {
    await page.setViewportSize(viewport);
    for (const [entry, selector] of [['main', '.input-area'], ['side', '.side-chat-input']]) {
      const composer = page.locator(`${selector} .chat-input-container`);
      const facts = await composerStatusPlacementChecks(composer, 'none', { workspace: false });
      const bottom = await page.locator(selector).evaluate(el => ({
        padding: parseFloat(getComputedStyle(el).paddingBottom),
        gap: el.getBoundingClientRect().bottom - el.querySelector('.chat-input-shell').getBoundingClientRect().bottom,
      }));
      assert.ok(Math.abs(bottom.gap - bottom.padding) <= 1, `${entry} shell ends at the padded input area bottom`);
      if (entry === 'main') {
        assert.equal(bottom.padding, 6);
      } else {
        assert.equal(await composer.locator('.device-workspace-bar, .git-chip').count(), 0);
      }
      composerLayouts.push({ entry, viewport, width: facts.root.width, shell: facts.card, container: facts.root });
    }
    await page.screenshot({ path: path.join(resultDir, `side-chat-composers-no-metadata-${viewport.width}.png`), fullPage: false });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  assert.equal(await page.getByRole('dialog', { name: '切换当前目录', exact: true }).count(), 0);
  // The captured workspace initialization rides the first chat config, same as before.
  assert.equal(sideRequestBodies[0].active_workspace_id, layoutWorkspace.id);
  assert.deepEqual(sideRequestBodies[0].workspaces, [layoutWorkspace]);

  stage = "side-chat-unread-withdrawal";
  const mainInput = page.locator(".input-area"), mainEditor = mainInput.locator('.cm-content[contenteditable="true"]');
  const sideInput = page.locator(".side-chat-input");
  const mainText = "主会话草稿保持不变", sideDraft = "侧聊原有草稿";
  await mainEditor.fill(mainText);
  const mainTabs = await mainInput.getByRole("tab").evaluateAll(tabs => tabs.map(tab => ({ id: tab.id, selected: tab.getAttribute("aria-selected"), text: tab.textContent })));
  await editor.fill(sideDraft);
  const unread = { arrival: 1, kind: "user_message", title: "", content: "侧聊取回后继续编辑", request_id: "side-unread-request", attachments: [] };
  await page.evaluate(row => window.__sideChatFixture.setInbox("side-session", "side-main", [row]), unread);
  const unreadBubble = page.locator(".side-chat-panel").getByRole("group", { name: "未读用户消息", exact: true });
  await unreadBubble.hover();
  const withdrawButton = unreadBubble.getByRole("button", { name: "撤回到输入框", exact: true });
  await withdrawButton.waitFor({ state: "visible" });
  await withdrawButton.click();
  await unreadBubble.waitFor({ state: "detached" });
  await page.waitForFunction(text => document.querySelector(".side-chat-input .cm-content")?.textContent === text, unread.content);
  assert.equal(withdrawCount, 1);
  assert.equal(await sideInput.getByRole("tab").count(), 2);
  assert.equal(await sideInput.getByRole("tab", { selected: true }).getAttribute("title"), unread.content);
  assert.equal(await mainEditor.innerText(), mainText);
  assert.deepEqual(await mainInput.getByRole("tab").evaluateAll(tabs => tabs.map(tab => ({ id: tab.id, selected: tab.getAttribute("aria-selected"), text: tab.textContent }))), mainTabs);
  await sideInput.getByRole("tab").filter({ hasText: sideDraft }).click();
  assert.equal(await editor.innerText(), sideDraft);
  await sideInput.getByRole("tab").filter({ hasText: unread.content }).click();
  await page.screenshot({ path: path.join(resultDir, "side-chat-unread-withdrawn.png"), fullPage: false });

  // Exercise the actual appearance store used by settings; its setTheme applies the root class and persists the choice.
  stage = "source-icon-themes";
  const sourceButton = page.getByRole("button", { name: "查看从哪里开始", exact: true });
  const sourceIconThemes = [];
  const originalTheme = await page.evaluate(async () => (await import("/src/stores/app.ts")).useAppStore().theme);
  try {
    await page.mouse.move(0, 0);
    for (const theme of ["light", "dark"]) {
      await page.evaluate(async mode => (await import("/src/stores/app.ts")).useAppStore().setTheme(mode), theme);
      await page.waitForFunction(mode => document.documentElement.classList.contains("dark") === (mode === "dark") && localStorage.getItem("anywhere.theme") === mode, theme);
      const icon = sourceButton.locator(".side-chat-source-icon");
      await icon.waitFor({ state: "visible" });
      const facts = await icon.evaluate(async element => {
        const button = element.closest("button"), style = getComputedStyle(element), buttonStyle = getComputedStyle(button);
        const mask = style.maskImage || style.webkitMaskImage;
        const maskUrl = mask.match(/^url\(["']?([^"')]+)["']?\)$/)?.[1];
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const context = canvas.getContext("2d");
        const rgba = color => {
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          return [...context.getImageData(0, 0, 1, 1).data];
        };
        const layers = [];
        for (let parent = button; parent; parent = parent.parentElement) layers.unshift(rgba(getComputedStyle(parent).backgroundColor));
        const buttonBackground = layers.reduce((base, layer) => base.map((value, index) => value * (1 - layer[3] / 255) + layer[index] * layer[3] / 255), [255, 255, 255]);
        let asset = null;
        if (maskUrl) {
          const sourceUrl = new URL("/src/assets/icons/ui/side-chat-source.svg", location.origin).href;
          const response = await fetch(maskUrl), text = await response.text();
          const sourceResponse = await fetch(sourceUrl), sourceText = await sourceResponse.text();
          const shape = svgText => {
            const svg = new DOMParser().parseFromString(svgText, "image/svg+xml").documentElement;
            return { viewBox: svg.getAttribute("viewBox"), paths: [...svg.querySelectorAll("path")].map(path => path.getAttribute("d")) };
          };
          const image = new Image();
          image.src = maskUrl;
          await image.decode();
          asset = {
            status: response.status, contentType: response.headers.get("content-type"), shape: shape(text), width: image.naturalWidth, height: image.naturalHeight,
            sourceUrl, sourceStatus: sourceResponse.status, sourceContentType: sourceResponse.headers.get("content-type"), sourceShape: shape(sourceText),
          };
        }
        const box = element.getBoundingClientRect();
        return {
          mask, maskUrl, asset, background: style.backgroundColor, buttonColor: buttonStyle.color,
          iconRgb: rgba(style.backgroundColor).slice(0, 3), buttonBackground,
          opacity: Number(style.opacity), buttonOpacity: Number(buttonStyle.opacity), width: box.width, height: box.height,
        };
      });
      assert.ok(facts.maskUrl, `${theme}: the source icon must have an actual SVG mask`);
      const maskUrl = new URL(facts.maskUrl);
      // Vite may inline this small CSS SVG. Both transports must retain the original loaded silhouette.
      if (maskUrl.protocol === "data:") assert.match(facts.maskUrl, /^data:image\/svg\+xml[;,]/);
      else {
        assert.equal(maskUrl.origin, origin);
        assert.equal(maskUrl.pathname, "/src/assets/icons/ui/side-chat-source.svg");
      }
      assert.equal(facts.asset.status, 200);
      assert.match(facts.asset.contentType, /image\/svg\+xml/);
      assert.equal(facts.asset.sourceUrl, `${origin}/src/assets/icons/ui/side-chat-source.svg`);
      assert.equal(facts.asset.sourceStatus, 200, "the original source SVG URL must load successfully");
      assert.match(facts.asset.sourceContentType, /image\/svg\+xml/);
      assert.ok(facts.asset.sourceShape.paths.length > 0);
      assert.deepEqual(facts.asset.shape, facts.asset.sourceShape, "the actual rendered mask must use the original SVG silhouette");
      assert.ok(facts.asset.width > 0 && facts.asset.height > 0, `${theme}: the mask image must decode successfully`);
      assert.equal(await icon.getAttribute("aria-hidden"), "true");
      assert.equal(facts.background, facts.buttonColor, `${theme}: source icon paint must inherit the button text color`);
      assert.equal(facts.opacity, 1);
      assert.equal(facts.buttonOpacity, 1);
      assert.ok(facts.width > 0 && facts.height > 0);
      const luminance = rgb => rgb.map(value => { const channel = value / 255; return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4; }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
      const iconLuminance = luminance(facts.iconRgb), backgroundLuminance = luminance(facts.buttonBackground);
      const contrast = (Math.max(iconLuminance, backgroundLuminance) + 0.05) / (Math.min(iconLuminance, backgroundLuminance) + 0.05);
      assert.ok(contrast >= 3, `${theme}: source icon contrast on the rendered button background must be at least 3:1, got ${contrast.toFixed(2)}`);
      sourceIconThemes.push({ theme, ...facts, contrast });
      await page.screenshot({ path: path.join(resultDir, `side-chat-source-icon-${theme}.png`), fullPage: false });
    }
    assert.notEqual(sourceIconThemes[0].background, sourceIconThemes[1].background, "the icon paint must respond to the real light/dark theme change");
    assert.notDeepEqual(sourceIconThemes[0].buttonBackground, sourceIconThemes[1].buttonBackground);
  } finally {
    await page.evaluate(async theme => (await import("/src/stores/app.ts")).useAppStore().setTheme(theme), originalTheme);
  }

  // The real source target is the left timeline row; the link is a small SVG overlay with a cubic path and four dots.
  stage = "source-geometry";
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await sourceButton.click();
  const link = page.locator("svg.side-chat-source-link");
  await link.waitFor({ state: "visible" });
  const firstShownAt = await page.evaluate(() => performance.now());
  const linkFacts = await page.evaluate(() => {
    const svg = document.querySelector("svg.side-chat-source-link");
    const path = svg?.querySelector("path");
    const circles = svg ? [...svg.querySelectorAll("circle")] : [];
    const from = document.querySelector(".side-chat-source");
    const to = document.querySelector('[data-hv-key="source-tool-2"]');
    const rect = element => {
      const value = element?.getBoundingClientRect();
      return value ? { left: value.left, top: value.top, right: value.right, bottom: value.bottom, width: value.width, height: value.height } : null;
    };
    const svgRect = rect(svg);
    return {
      path: path?.getAttribute("d") || "",
      dasharray: path ? getComputedStyle(path).strokeDasharray : "",
      circles: circles.length,
      pointerEvents: svg ? getComputedStyle(svg).pointerEvents : "",
      svg: svgRect,
      from: rect(from),
      to: rect(to),
      circleCenters: circles.map(circle => ({ x: Number(circle.getAttribute("cx")), y: Number(circle.getAttribute("cy")) })),
      viewport: { width: innerWidth, height: innerHeight },
    };
  });
  assert.match(linkFacts.path, /\bC\b/);
  assert.ok(parseFloat(linkFacts.dasharray) > 0, `connector must be dashed: ${linkFacts.dasharray}`);
  assert.equal(linkFacts.circles, 4);
  assert.equal(linkFacts.pointerEvents, "none");
  assert.ok(linkFacts.svg && linkFacts.svg.width > 0 && linkFacts.svg.height > 0);
  assert.ok(linkFacts.svg.width < linkFacts.viewport.width && linkFacts.svg.height < linkFacts.viewport.height);
  assert.ok(linkFacts.from && linkFacts.to, "both real endpoints must remain mounted");
  const fromCenterX = (linkFacts.from.left + linkFacts.from.right) / 2;
  const toCenterX = (linkFacts.to.left + linkFacts.to.right) / 2;
  const expectedFromX = fromCenterX <= toCenterX ? linkFacts.from.right : linkFacts.from.left;
  const expectedToX = fromCenterX <= toCenterX ? linkFacts.to.left : linkFacts.to.right;
  const centers = linkFacts.circleCenters.filter((value, index, all) => index === 0 || value.x !== all[index - 1].x || value.y !== all[index - 1].y);
  assert.equal(centers.length, 2);
  assert.ok(Math.abs(linkFacts.svg.left + centers[0].x - expectedFromX) < 4);
  assert.ok(Math.abs(linkFacts.svg.left + centers[1].x - expectedToX) < 4);
  assert.ok(Math.abs(linkFacts.svg.top + centers[0].y - (linkFacts.from.top + linkFacts.from.height / 2)) < 4);
  assert.ok(Math.abs(linkFacts.svg.top + centers[1].y - (linkFacts.to.top + linkFacts.to.height / 2)) < 4);
  await page.screenshot({ path: path.join(resultDir, "side-chat-curve.png"), fullPage: false });

  // A second explicit locate keeps the connector and renews the full display period.
  stage = "source-lifetime";
  await page.waitForFunction(shownAt => performance.now() >= shownAt + 2200, firstShownAt);
  await sourceButton.click();
  const renewedAt = await page.evaluate(() => performance.now());
  assert.equal(await link.count(), 1, "repeated locate must not toggle the connector off");
  await page.waitForFunction(shownAt => performance.now() >= shownAt + 3500, firstShownAt);
  assert.equal(await link.count(), 1, "the connector must outlive the first click's expiry after renewal");
  assert.ok(await link.evaluate(svg => Number(getComputedStyle(svg).opacity)) > 0.9);
  const fading = await page.waitForFunction(() => {
    const svg = document.querySelector("svg.side-chat-source-link");
    const opacity = svg ? Number(getComputedStyle(svg).opacity) : 0;
    return opacity > 0.05 && opacity < 0.9 ? opacity : null;
  });
  const fadeOpacity = await fading.jsonValue();
  const fadeAfterMs = await page.evaluate(start => performance.now() - start, renewedAt);
  assert.ok(fadeOpacity < 0.9, "normal motion must interpolate opacity before removal");
  assert.ok(fadeAfterMs >= 2800, `the renewed connector must remain before fading: ${fadeAfterMs}ms`);
  await page.screenshot({ path: path.join(resultDir, "side-chat-fading.png"), fullPage: false });
  await link.waitFor({ state: "hidden" });
  const removedAfterMs = await page.evaluate(start => performance.now() - start, renewedAt);
  await sourceButton.click();
  await link.waitFor({ state: "visible" });

  const beforeResize = linkFacts.svg;
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.waitForFunction(previous => {
    const svg = document.querySelector("svg.side-chat-source-link");
    if (!svg) return false;
    const rect = svg.getBoundingClientRect();
    return rect.left !== previous.left || rect.top !== previous.top || rect.width !== previous.width || rect.height !== previous.height;
  }, beforeResize);
  const afterOverlay = await page.evaluate(() => {
    const rect = document.querySelector("svg.side-chat-source-link")?.getBoundingClientRect();
    return rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null;
  });
  assert.ok(afterOverlay);
  assert.notDeepEqual(afterOverlay, beforeResize);
  // Give the existing wheel/clipping check its own explicit display period after resize.
  await sourceButton.click();
  await link.waitFor({ state: "visible" });

  const scrollContainers = page.locator(".skeleton-timeline");
  assert.ok(await scrollContainers.count() >= 2);
  const leftTimeline = scrollContainers.nth(0);
  const leftBox = await leftTimeline.boundingBox();
  assert.ok(leftBox, "left timeline must have a real viewport");
  await page.mouse.move(leftBox.x + leftBox.width / 2, leftBox.y + leftBox.height / 2);
  const wheelDistance = await leftTimeline.evaluate(left => {
    const target = left.querySelector('[data-hv-key="source-tool-2"]');
    if (!target) throw new Error("Exact source target is missing before the clipping check");
    return Math.ceil(left.getBoundingClientRect().bottom - target.getBoundingClientRect().top + 8);
  });
  assert.ok(wheelDistance > 0);
  assert.ok(await leftTimeline.evaluate(left => left.scrollTop) >= wheelDistance, "fixture history must allow the source to move below its timeline clip");
  await page.mouse.wheel(0, -wheelDistance);
  const clipFacts = await page.waitForFunction(() => {
    const target = document.querySelector('[data-hv-key="source-tool-2"]');
    const left = target?.closest(".skeleton-timeline");
    if (!target || !left) return null;
    const targetRect = target.getBoundingClientRect();
    const clipRect = left.getBoundingClientRect();
    const outsideClip = targetRect.bottom <= clipRect.top || targetRect.top >= clipRect.bottom;
    const inViewport = targetRect.bottom > 0 && targetRect.top < innerHeight && targetRect.right > 0 && targetRect.left < innerWidth;
    return outsideClip && inViewport ? { outsideClip, inViewport } : null;
  });
  assert.deepEqual(await clipFacts.jsonValue(), { outsideClip: true, inViewport: true });
  await page.waitForFunction(() => !document.querySelector("svg.side-chat-source-link"));
  await page.mouse.wheel(0, wheelDistance);
  await page.waitForFunction(() => {
    const target = document.querySelector('[data-hv-key="source-tool-2"]');
    const left = target?.closest(".skeleton-timeline");
    if (!target || !left) return false;
    const targetRect = target.getBoundingClientRect();
    const clipRect = left.getBoundingClientRect();
    return targetRect.top >= clipRect.top && targetRect.bottom <= clipRect.bottom && Boolean(document.querySelector("svg.side-chat-source-link"));
  });
  await page.getByRole("button", { name: /新建标签页/ }).click();
  await page.waitForFunction(() => !document.querySelector("svg.side-chat-source-link"));
  await page.screenshot({ path: path.join(resultDir, "side-chat-hidden-tab.png"), fullPage: false });
  const activeSideTab = page.locator('[role="tab"]').filter({ hasText: "侧聊" }).first();
  await activeSideTab.click();
  await page.waitForFunction(() => document.querySelector(".side-chat-panel") !== null);
  assert.equal(await link.count(), 0, "returning to a tab must not revive its previous connector");

  await page.emulateMedia({ reducedMotion: "reduce" });
  await sourceButton.click();
  await link.waitFor({ state: "visible" });
  const reducedMotion = await link.evaluate(svg => ({
    duration: getComputedStyle(svg).transitionDuration,
    animation: getComputedStyle(svg).animationName,
  }));
  assert.equal(reducedMotion.duration, "0s", "reduced motion must disable the opacity transition");
  assert.equal(reducedMotion.animation, "none");
  await link.waitFor({ state: "hidden" });
  await page.emulateMedia({ reducedMotion: "no-preference" });

  // A missing entry and a policy-omitted settled wait both resolve to the nearest committed source card.
  // The summary has answer seq=53; a detail read is required to discover the closer tool seq=52/idx=0.
  for (const [mode, scenario, screenshot] of [
    ["removed", "source-removed-after-reload", "side-chat-source-removed.png"],
    ["settled-wait", "source-settled-wait-after-reload", "side-chat-source-settled-wait.png"],
  ]) {
    stage = scenario;
    await page.evaluate(value => window.__sideChatFixture.setSourceMode(value), mode);
    const reloadReadStart = timelineReads.length;
    await page.reload();
    await page.waitForLoadState("domcontentloaded");
    await page.locator(".side-chat-panel .skeleton-timeline").waitFor({ state: "visible" });
    await page.getByText("来源定位答案", { exact: true }).waitFor({ state: "visible" });
    await sourceButton.waitFor({ state: "visible" });
    assert.equal(await sourceButton.isEnabled(), true);
    assert.equal(await page.evaluate(() => window.__sideChatFixture.sourceMode), mode, "the fixture mode must survive a real reload");
    const sourceSummary = timelineReads.slice(reloadReadStart).find(read => read.request.session_id === "source" && !read.request.run_id);
    assert.ok(sourceSummary, "reload must read a fresh source timeline instead of reusing old DOM");
    assert.equal(sourceSummary.mode, mode);
    assert.deepEqual(sourceSummary.response.items.filter(item => item.run_id === sourceAnchor.run_id && item.kind !== "run").map(item => item.item_id), ["source-input", "source-answer"]);
    assert.equal(timelineReads.slice(reloadReadStart).filter(read => read.request.session_id === "source" && read.request.run_id === sourceAnchor.run_id).length, 0, "source process details stay lazy before explicit locate");
    const locateReadStart = timelineReads.length;
    await sourceButton.click();
    await page.waitForFunction(() => Boolean(document.querySelector("svg.side-chat-source-link")) || document.body.innerText.includes("暂时没有找到侧聊的起始位置"));
    const details = timelineReads.slice(locateReadStart).filter(read => read.request.session_id === "source" && read.request.run_id === sourceAnchor.run_id);
    assert.equal(details.length, 1, "explicit locate must load the source run detail before choosing the nearest committed entry");
    const detail = details[0];
    assert.equal(detail.mode, mode);
    assert.deepEqual(detail.request, {
      session_id: sourceAnchor.session_id, agent_id: sourceAnchor.agent_id, run_id: sourceAnchor.run_id,
    });
    assert.equal(detail.response.run.agent_id, sourceAnchor.agent_id);
    assert.deepEqual(detail.response.items.map(item => item.item_id), mode === "removed"
      ? ["source-input", "source-tool-1", "source-answer"]
      : ["source-input", "source-tool-1", "source-tool-2", "source-answer"]);
    assert.deepEqual(detail.response.items.find(item => item.item_id === "source-tool-1"), observedItem(sourceToolOne, sourceAnchor.agent_id));
    if (mode === "settled-wait") {
      const settledWait = detail.response.items.find(item => item.item_id === sourceAnchor.entry_key);
      assert.deepEqual(settledWait, observedItem({ ...sourceToolTwo, payload: { ...sourceToolTwo.payload, name: "WaitMailbox" } }, sourceAnchor.agent_id), "the real terminal WaitMailbox stays in the fixture journal so production policy.omit must remove its node");
      assert.equal(settledWait.kind, "tool.ended");
      assert.equal(settledWait.outcome, "completed");
    }
    assert.equal(await link.count(), 1, `${mode}: the nearest committed tool must draw a connector`);
    await link.waitFor({ state: "visible" });
    assert.equal(await page.getByText("暂时没有找到侧聊的起始位置", { exact: true }).count(), 0);
    assert.equal(await page.locator('[data-hv-key="source-tool-2"]').count(), 0, "the removed or policy-omitted source must have no rendered node");
    const nearestGeometry = await page.evaluate(() => {
      const svg = document.querySelector("svg.side-chat-source-link");
      const target = document.querySelector('[data-hv-key="source-tool-1"]');
      const from = document.querySelector(".side-chat-source");
      const rect = element => {
        const value = element?.getBoundingClientRect();
        return value ? { left: value.left, top: value.top, right: value.right, width: value.width, height: value.height } : null;
      };
      const endpoints = svg ? [...svg.querySelectorAll("circle")].map(circle => ({ x: Number(circle.getAttribute("cx")), y: Number(circle.getAttribute("cy")) })) : [];
      return {
        svg: rect(svg), from: rect(from), target: rect(target), endpoint: endpoints.at(-1),
        key: target?.getAttribute("data-hv-key"),
        inSourceTimeline: Boolean(target) && target.closest(".skeleton-timeline") === document.querySelector(".skeleton-timeline"),
      };
    });
    assert.equal(nearestGeometry.key, "source-tool-1");
    assert.equal(nearestGeometry.inSourceTimeline, true);
    assert.ok(nearestGeometry.svg && nearestGeometry.from && nearestGeometry.target && nearestGeometry.endpoint);
    const targetCenterX = nearestGeometry.target.left + nearestGeometry.target.width / 2;
    const originCenterX = nearestGeometry.from.left + nearestGeometry.from.width / 2;
    const targetEdgeX = originCenterX <= targetCenterX ? nearestGeometry.target.left : nearestGeometry.target.right;
    assert.ok(Math.abs(nearestGeometry.svg.left + nearestGeometry.endpoint.x - targetEdgeX) < 4, "the connector endpoint must be on tool 1, not the summary answer or run card");
    assert.ok(Math.abs(nearestGeometry.svg.top + nearestGeometry.endpoint.y - (nearestGeometry.target.top + nearestGeometry.target.height / 2)) < 4, "the connector endpoint must meet the actual tool 1 row center");
    const sideSnapshot = timelineReads.slice(reloadReadStart).find(read => read.request.session_id === "side-session" && read.response.snapshot);
    assert.ok(sideSnapshot, "reload must restore the side session metadata from its own timeline response");
    assert.deepEqual(sideSnapshot.response.snapshot.metadata.source_anchor, sourceAnchor, "nearest lookup must preserve the original metadata source_anchor");
    const persistedSource = await page.evaluate(({ owner, connectionId, productId }) => {
      const key = `anywhere.workbench.v1.${JSON.stringify([owner, connectionId, productId, "source"])}`;
      const board = JSON.parse(localStorage.getItem(key) || "null");
      const panel = board?.panels.find(item => item.kind === "side-chat" && item.sessionId === "side-session");
      return panel ? { sourceSessionId: panel.sourceSessionId, sourceAgentId: panel.sourceAgentId, sourceAnchor: panel.sourceAnchor } : null;
    }, { owner: connection.owner_user_id, connectionId: connection.connection_id, productId: connection.product_id });
    assert.deepEqual(persistedSource, { sourceSessionId: sourceAnchor.session_id, sourceAgentId: sourceAnchor.agent_id, sourceAnchor }, "locating a nearby card must not rewrite persisted source identity or anchor");
    assert.equal(await page.locator(".timeline-read-error").count(), 0);
    sourceChecks.push({ mode, detailRequest: detail.request, detailEntries: detail.response.items.map(({ item_id, seq, idx, name, outcome }) => ({ item_id, seq, idx, name, outcome })), target: nearestGeometry.key, endpoint: nearestGeometry.endpoint, sourceAnchor: persistedSource.sourceAnchor });
    await page.screenshot({ path: path.join(resultDir, screenshot), fullPage: false });
  }

  // An empty source identity has no committed fallback candidate, so the fixed button still reports failure.
  stage = "source-empty-after-reload";
  await page.evaluate(() => window.__sideChatFixture.setSourceMode("empty"));
  const emptyReadStart = timelineReads.length;
  await page.reload();
  await page.waitForLoadState("domcontentloaded");
  await page.locator(".side-chat-panel .skeleton-timeline").waitFor({ state: "visible" });
  await sourceButton.waitFor({ state: "visible" });
  assert.equal(await sourceButton.isEnabled(), true);
  await sourceButton.click();
  await page.getByText("暂时没有找到侧聊的起始位置", { exact: true }).waitFor({ state: "visible" });
  const emptySourceRead = timelineReads.slice(emptyReadStart).find(read => read.request.session_id === "source" && !read.request.run_id);
  assert.ok(emptySourceRead);
  assert.equal(emptySourceRead.mode, "empty");
  assert.deepEqual(emptySourceRead.response.items, [], "there must be no committed source candidate, including run cards");
  assert.equal(await link.count(), 0);
  assert.equal(await page.locator(".timeline-read-error").count(), 0, "a missing source is not a timeline read failure");
  await page.screenshot({ path: path.join(resultDir, "side-chat-source-empty.png"), fullPage: false });

  stage = "side-card-confirmation";
  await editor.fill('保留侧聊草稿');
  await mainEditor.fill('保留来源草稿');
  const appendSideItem = item => page.evaluate(row => window.__sideChatFixture.appendItems('side-session', 'side-main', [row]), item);
  await appendSideItem({ item_id: 'side-card', seq: 1001, idx: 0, rev: 1001, agent_id: 'side-main', kind: 'assistant_message',
    text: '```html\n' + `<fieldset><button data-anywhere-confirm>确认选择</button><output></output></fieldset>
      <script>anywhere_card({initial:{id:3},text:v=>'选项 '+v.id,render:v=>document.querySelector('output').textContent=v?.id})</script>` + '\n```' });
  const sideCard = sidePanel.frameLocator('iframe.md-html-frame');
  const [cardRequest] = await Promise.all([
    page.waitForRequest(request => request.url().endsWith('/api/sessions/chat')),
    sideCard.getByRole('button', { name: '确认选择' }).press('Enter'),
  ]);
  const cardBody = cardRequest.postDataJSON();
  assert.equal(cardBody.session_id, 'side-session');
  assert.equal(cardBody.content, '选项 3');
  assert.deepEqual(cardBody.html_action, { answer_id:'side-card', block:0, data:{id:3}, text:'选项 3' });
  await appendSideItem({ item_id:'side-card-reply', seq:1002, idx:0, rev:1002, agent_id:'side-main', kind:'input',
    request_id:cardBody.request_id, received_at:1002, input:{kind:'message',text:cardBody.content}, metadata:{anywhere_html:cardBody.html_action} });
  await sidePanel.getByText('选项 3', {exact:true}).waitFor();
  await sideCard.locator('html[data-anywhere-status=answered]').waitFor();
  assert.equal(await editor.innerText(), '保留侧聊草稿');
  assert.equal(await mainEditor.innerText(), '保留来源草稿');
  assert.equal(chatCount, 2);

  // A detached side session closes only after the real confirmation and archive/delete receipts.
  await page.getByRole("button", { name: /新建标签页/ }).click();
  await page.locator(".side-chat-panel").waitFor({ state: "detached" });
  const closeSide = page.locator(".sd-tab-item").filter({ hasText: "侧聊" }).locator(".sd-close");
  await closeSide.click();
  await page.getByRole("dialog").waitFor({ state: "visible" });
  await page.getByRole("button", { name: /永久删除/ }).click();
  await closeSide.waitFor({ state: "detached" });
  assert.match(await page.getByRole("tab", { selected: true }).innerText(), /新标签页/);
  assert.equal(archiveCount, 1);
  assert.equal(deleteCount, 1);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  fixture.assertNoUnexpectedRequests();
  console.log(JSON.stringify({
    pass: true,
    origin,
    prepareCount,
    createCount,
    chatCount,
    archiveCount,
    deleteCount,
    withdrawCount,
    composerLayouts,
    connector: { dasharray: linkFacts.dasharray, fadeOpacity, fadeAfterMs, removedAfterMs },
    sourceChecks,
    sourceIconThemes,
    screenshots: [
      path.join(resultDir, "side-chat-composers-no-metadata-1280.png"),
      path.join(resultDir, "side-chat-composers-no-metadata-1000.png"),
      path.join(resultDir, "side-chat-unread-withdrawn.png"),
      path.join(resultDir, "side-chat-source-icon-light.png"),
      path.join(resultDir, "side-chat-source-icon-dark.png"),
      path.join(resultDir, "side-chat-curve.png"),
      path.join(resultDir, "side-chat-fading.png"),
      path.join(resultDir, "side-chat-hidden-tab.png"),
      path.join(resultDir, "side-chat-source-removed.png"),
      path.join(resultDir, "side-chat-source-settled-wait.png"),
      path.join(resultDir, "side-chat-source-empty.png"),
    ],
  }, null, 2));
} catch (error) {
  const document = page && !page.isClosed() ? await page.evaluate(() => ({
    title: document.title,
    text: document.body?.innerText.slice(0, 10000),
    html: document.body?.innerHTML.slice(0, 6000),
    readyState: document.readyState,
    composers: [...document.querySelectorAll(".cm-content")].map(editor => ({
      editable: editor.getAttribute("contenteditable"), text: editor.textContent,
      lines: [...editor.querySelectorAll(".cm-line")].map(line => line.textContent),
      html: editor.innerHTML.slice(0, 2500),
    })),
  })) : null;
  console.error(JSON.stringify({ stage, url: page?.url(), error: error.stack || String(error), document, errors, consoleErrors,
    failedRequests, httpErrors, unexpected, recentRequests: requests.slice(-35), recentTimelineReads: timelineReads.slice(-12), sourceChecks, fixtureRequests: fixture.unexpectedRequests }, null, 2));
  if (page && !page.isClosed()) await page.screenshot({ path: path.join(resultDir, `side-chat-failure-${stage}.png`), fullPage: false });
  throw error;
} finally {
  try {
    if (page && !page.isClosed()) await closeFixturePage(page);
  } finally {
    try { await browser.close(); } finally { await fixture.close(); }
  }
}
