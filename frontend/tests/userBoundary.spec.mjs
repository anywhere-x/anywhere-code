import { test } from "@playwright/test";
// Real auth/runtime stores and app assembly; all accounts, APIs and SSE are isolated fixtures.
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from "node:assert/strict";
import { exercisePrivateDraftBoundary } from "./privateDraftBoundary.helper.mjs";
import { observationOpening } from "./fixtures/sessionObservation.mjs";
import { readFile } from "node:fs/promises";
const { initial } = JSON.parse(await readFile(new URL("./fixtures/timeline-sse-mix.json", import.meta.url), "utf8"));
let account = "A", holdOld = false, releaseList, release401;
const oldListGate = new Promise(resolve => { releaseList = resolve; });
const old401Gate = new Promise(resolve => { release401 = resolve; });
const unexpected = [];
const session = id => { const connection = createEngineConnectionFixture(id); return { id: `${id}-session`, binding_state: "bound", connection_id: connection.connection_id, deployment_id: connection.deployment_id, product_id: connection.product_id, engine_session_id: `${id}-session`, agent_id: "main", title: `${id}私人会话`, group_name: null, project_path: null, project_id: null, pinned: 0, archived: 0, created_at: "", updated_at: "" }; };
test.use({"locale":"zh-CN"});
test("userBoundary", async ({ page, browser }) => {
  const origin = test.info().project.use.baseURL;
  try {
  page.setDefaultTimeout(15000);
  const errors = []; page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window); window.__scopeStreams = [];
    window.fetch = async (input, init) => {
      if (new URL(String(input), location.href).pathname !== "/api/sessions/updates/subscribe") return fetch(input, init);
      const body = JSON.parse(init.body);
      if (body.agent_id !== "main" || body.observation_cursor !== `fixture-${body.session_id}-1`) {
        throw new Error("Unexpected observation target or cursor");
      }
      return new Response(new ReadableStream({ start(controller) {
        const stream = { id: body.session_id, aborted: false }; window.__scopeStreams.push(stream);
        controller.enqueue(new TextEncoder().encode('event: live_snapshot\ndata: {"items":[]}\n\n'));
        init.signal?.addEventListener("abort", () => { stream.aborted = true; try { controller.close(); } catch {} }, { once: true });
      } }), { headers: { "Content-Type": "text/event-stream" } });
    };
  });
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/")) return route.continue();
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (path === "/api/auth/me") return json({ authEnabled: true, user: { userId: account, username: account, displayName: account } });
    if (path === "/api/__fixture/account") { account = JSON.parse(request.postData() || "{}").account; return json({ account }); }
    if (path === "/api/engine-connections") return json({ connections: [createEngineConnectionFixture(account)] });
    if (isSessionCatalogRequest(path)) {
      if (holdOld && account === "A") { await oldListGate; return fulfillSessionCatalog(route, [session("A")]); }
      return fulfillSessionCatalog(route, [session(account)]);
    }
    if (path === "/api/sessions/status") {
      if (holdOld && account === "A") { await old401Gate; return json({ error: "old identity expired" }, 401); }
      return json({ items: [{ id: `${account}-session`, run_state: "idle", unread: 0 }], server_time: new Date().toISOString() });
    }
    if (path === "/api/sessions/timeline/read") {
      const { session_id, agent_id } = request.postDataJSON();
      assert.equal(session_id, session(account).id);
      assert.equal(agent_id, "main");
      return json(observationOpening(session_id, agent_id, { agent: initial.agent }));
    }
    if (path === "/api/sessions/mark-read") return json({ success: true });
    if (path === "/api/sessions/accepted-rules") return json({ rules: [] });
    if (path === "/api/terminals/list") return json({ terminals: [] });
    if (path === "/api/sessions/processes") return json({ items: [] });
    if (request.method() === "GET" && path === "/api/permission/ai-review-model") return json({ model_id: null, available: [] });
    if (request.method() === "GET" && path === "/api/models/session-title-model") return json({ model_id: null, available: [] });
    if (path === "/api/permission/presets") return json({ presets: [] });
    if (path === "/api/devices") return json({ items: [], default_device_id: null });
    if (path === "/api/devices/status") return json({ devices: [], engine_reachable: true });
    if (path === "/api/settings") return json({});
    if (path === "/api/models/model-policy") return json([]);
    if (["/api/projects", "/api/providers", "/api/models", "/api/models/available", "/api/tools", "/api/skills"].includes(path)) return json({ items: [], total: 0 });
    unexpected.push(path); console.error("boundary unexpected request", { account, path, body: request.postData(), user: request.headers()["x-user-id"] }); return json({ error: "unexpected fixture request" }, 501);
  });
  await page.goto(`${origin}/#/chat/A-session`);
  await page.getByText("A私人会话", { exact: true }).first().waitFor();
  await page.waitForFunction(() => window.__scopeStreams.filter(stream => stream.id === "A-session" && !stream.aborted).length === 1);
  await page.waitForFunction(async () => (await import('/src/caches/resources.ts')).sessionsCache.items.value.some(item => item.id === 'A-session'));
  holdOld = true;
  const oldRequestsStarted = Promise.all([
    page.waitForRequest(request => new URL(request.url()).pathname === '/api/sessions/catalog-version'),
    page.waitForRequest(request => new URL(request.url()).pathname === '/api/sessions/status'),
  ]);
  await page.evaluate(async () => {
    const resources = await import("/src/caches/resources.ts");
    window.__resources = resources;
    const store = document.querySelector("#app").__vue_app__.config.globalProperties.$pinia._s.get("app");
    store.currentProjectId = "private-a-project"; store.currentWorkspace = "/private-a"; store.confirmAppliedModel(store.currentSessionId, "private-a-model");
    resources.sessionStatusCache.invalidate();
    window.__oldList = resources.sessionsCache.get(true).catch(error => error.name);
    window.__old401 = resources.sessionStatusCache.get(true).catch(error => error.name);
  });
  await oldRequestsStarted;
  await page.evaluate(async () => {
    const globals = document.querySelector('#app').__vue_app__.config.globalProperties;
    globals.$pinia._s.get('auth').onUnauthorized();
    await globals.$router.push({ name: 'login' });
  });
  await page.waitForURL('**/#/login');
  await page.evaluate(async () => {
    const globals = document.querySelector("#app").__vue_app__.config.globalProperties;
    const pinia = globals.$pinia;
    const auth = pinia._s.get("auth"), store = pinia._s.get("app");
    const resources = await import("/src/caches/resources.ts");
    if (resources.sessionsCache.items.value.length || store.currentSessionId || store.currentProjectId || store.currentWorkspace || store.appliedModelId) throw new Error(`private runtime/cache survived logout: ${JSON.stringify({ sessions: resources.sessionsCache.items.value.map(item => item.id), session: store.currentSessionId, project: store.currentProjectId, workspace: store.currentWorkspace, model: store.appliedModelId })}`);
    // No login flow exists: switch the fixture account and the store identity directly.
    await fetch("/api/__fixture/account", { method: "POST", body: JSON.stringify({ account: "B" }) });
    const { adoptUserScope } = await import("/src/utils/userScope.ts");
    adoptUserScope("B");
    auth.user = { userId: "B", username: "B", displayName: "B" };
    await globals.$router.push({ name: "home" });
  });
  await page.waitForFunction(() => window.__scopeStreams.filter(stream => stream.id === "A-session").every(stream => stream.aborted));
  await page.waitForFunction(() => window.__resources.sessionsCache.items.value.some(item => item.id === "B-session"));
  releaseList(); release401();
  const result = await page.evaluate(async () => {
    const old = await Promise.all([window.__oldList, window.__old401]);
    const resources = await import("/src/caches/resources.ts");
    const auth = document.querySelector("#app").__vue_app__.config.globalProperties.$pinia._s.get("auth");
    return { old, user: auth.user?.userId, sessions: resources.sessionsCache.items.value.map(item => item.id) };
  });
  assert.deepEqual(result, { old: ["AbortError", "AbortError"], user: "B", sessions: ["B-session"] });
  await page.getByText("未分组", { exact: true }).click();
  await page.getByText("B私人会话", { exact: true }).first().waitFor().catch(async error => { console.error({ errors, unexpected, url: page.url(), body: await page.locator("body").innerText() }); throw error; });
  await page.getByText("B私人会话", { exact: true }).first().click();
  await page.waitForURL("**/#/chat/B-session");
  await page.waitForFunction(() => window.__scopeStreams.filter(stream => stream.id === "B-session" && !stream.aborted).length === 1);
  assert.equal(await page.getByText("A私人会话", { exact: true }).count(), 0);
  assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
  console.log("PASS user boundary: initial account and B login automatically load catalogs; B selection opens its timeline; logout clears private runtime/old streams and A late list/401 cannot pollute or log out B");
  await exercisePrivateDraftBoundary(browser, origin, { initial });
  } finally {
    releaseList(); release401();
  }
});
