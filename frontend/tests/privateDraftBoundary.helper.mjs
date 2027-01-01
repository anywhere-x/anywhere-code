import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from "node:assert/strict";
import { installObservationFixture, observationOpening } from "./fixtures/sessionObservation.mjs";

// Real auth/router/HomeView/ChatView; isolated users and storage, no business network.
export async function exercisePrivateDraftBoundary(browser, origin, { initial }) {
  const page = await browser.newPage({locale: "zh-CN"}); page.setDefaultTimeout(15000);
  const errors = [], unexpected = [];
  let owner = "draft-owner-A", holdIdentity = null;
  const account = () => ({ authEnabled: true, user: { userId: owner, username: "fixture", displayName: "Fixture" } });
  const sessions = () => { const connection = createEngineConnectionFixture(owner); return ["shared-session", "other-session"].map(id => ({ id, binding_state: "bound", connection_id: connection.connection_id, deployment_id: connection.deployment_id, product_id: connection.product_id, engine_session_id: id, agent_id: "main", title: id, project_path: null, project_id: null, group_name: null, pinned: 0, archived: 0, created_at: "", updated_at: "" })); };
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    if (localStorage.getItem("anywhere.draft.home") === null) localStorage.setItem("anywhere.draft.home", "UNOWNED-LEGACY-DRAFT");
    const nativeSetTimeout = window.setTimeout.bind(window);
    window.__draftTimers = [];
    window.setTimeout = (callback, delay, ...args) => {
      const id = nativeSetTimeout(callback, delay, ...args);
      if (delay === 500 && typeof callback === "function") window.__draftTimers.push(() => callback(...args));
      return id;
    };
  });
  await installObservationFixture(page);
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/")) return route.continue();
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (path === "/api/auth/me" || path === "/api/auth/session") {
      const result = account();
      if (holdIdentity) { const held = holdIdentity; holdIdentity = null; held.started(); await held.gate; }
      return json(result);
    }
    if (path === "/api/__fixture/owner") { owner = JSON.parse(request.postData() || "{}").owner; return json({ owner }); }
    if (path === "/api/engine-connections") return json({ connections: [createEngineConnectionFixture(owner)] });
    if (isSessionCatalogRequest(path)) return fulfillSessionCatalog(route, sessions());
    if (path === "/api/sessions/status") return json({ items: sessions().map(idleSessionStatus), server_time: new Date().toISOString() });
    if (path === "/api/sessions/timeline/read") {
      const { session_id, agent_id } = request.postDataJSON();
      assert.ok(sessions().some(session => session.id === session_id));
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
    unexpected.push(path); return json({ error: "unexpected private draft fixture" }, 501);
  });
  const homeEditor = () => page.locator(".home-view .cm-content[contenteditable=true]");
  const chatEditor = () => page.locator(".input-area .cm-content[contenteditable=true]");
  const documentText = editor => editor.evaluate(element => {
    const text = element.cloneNode(true);
    text.querySelectorAll('[aria-hidden="true"]').forEach(node => node.remove());
    return [...text.querySelectorAll(".cm-line")].map(line => line.textContent).join("\n");
  });
  const routeTo = name => page.evaluate(async name => {
    const router = document.querySelector("#app").__vue_app__.config.globalProperties.$router;
    await router.replace(name === "home" ? { name: "home" } : { name: "chat", params: { sessionId: name } });
  }, name);
  const saved = async (key, text) => {
    const storageKey = await page.evaluate(async key => {
      const selection = await import("/src/services/engineSelection.ts");
      window.__draftCache = await import("/src/utils/useDraftCache.ts");
      if (key === "home") {
        // The home draft is keyed by "home" alone; the signed-in account is carried by the draft scope
        // (`captureDraftScope()` → owner + generation), so per-engine keying was retired with the
        // migration in 641e3937. The scope is what keeps A's and B's home drafts isolated.
        return "home";
      }
      const id = key.slice("session:".length);
      const { sessionsCache } = await import("/src/caches/resources.ts");
      const session = selection.activeEngineSession.value?.id === id
        ? selection.activeEngineSession.value : sessionsCache.items.value.find(item => item.id === id);
      const identity = session ? selection.sessionEngineNamespace(session) : null;
      if (!identity) throw new Error("Chat fixture has no confirmed session binding");
      const { engineNamespaceKey } = await import("/src/utils/engineConnections.ts");
      return engineNamespaceKey(identity, "composer");
    }, key);
    // Both the Home and the session composer persist their draft through the composer cache under the
    // current account's private key. Wait for the typed text itself to reach that record (the save is
    // debounced, and a session may already hold an empty record from its restore), then read it back
    // through the product's own loader.
    await page.waitForFunction(({ key, text }) => {
      const record = localStorage.getItem("anywhere.composer.private." + JSON.stringify([window.__draftCache.captureDraftScope().owner, key]));
      return !!record && JSON.parse(record).drafts.some(draft => draft.text === text);
    }, { key: storageKey, text });
    assert.ok((await page.evaluate(async key => (await (await import("/src/utils/composerDraftCache.ts")).loadComposerDraftState(key, window.__draftCache.captureDraftScope()))?.drafts.map(draft => draft.text), storageKey)).includes(text), `the ${key === "home" ? "home" : "session"} draft ${text} is persisted under the current account`);
  };
  try {
    await page.goto(`${origin}/#/`);
    await homeEditor().waitFor();
    assert.equal((await documentText(homeEditor())).trim(), "", "unowned legacy text must never be claimed");
    await homeEditor().fill("A-PRIVATE-HOME-DRAFT");
    await saved("home", "A-PRIVATE-HOME-DRAFT");
    // Cold identity stays unknown until its response arrives; only confirmed A may restore A.
    let started, release;
    const begun = new Promise(resolve => { started = resolve; }), gate = new Promise(resolve => { release = resolve; });
    holdIdentity = { started, gate };
    await page.reload({ waitUntil: "domcontentloaded" });
    await begun;
    assert.equal(await page.evaluate(async () => (await import("/src/utils/userScope.ts")).userScopeKnown()), false);
    assert.equal((await page.locator("body").innerText()).includes("A-PRIVATE-HOME-DRAFT"), false);
    release();
    await homeEditor().waitFor();
    await page.waitForFunction(() => document.querySelector(".home-view .cm-content")?.innerText === "A-PRIVATE-HOME-DRAFT");
    await routeTo("shared-session"); await chatEditor().waitFor();
    await page.getByText("正在载入会话…", { exact: true }).waitFor({ state: "hidden" });
    await chatEditor().fill("A-PRIVATE-SESSION-DRAFT");
    await saved("session:shared-session", "A-PRIVATE-SESSION-DRAFT");
    await routeTo("home"); await homeEditor().waitFor();
    assert.equal(await homeEditor().innerText(), "A-PRIVATE-HOME-DRAFT");
    // Keep the pre-logout callbacks themselves so even a forced late invocation is tested.
    const mark = await page.evaluate(() => window.__draftTimers.length);
    await homeEditor().fill("A-LATE-DEBOUNCE-DRAFT");
    const pendingCallbacks = await page.evaluate(mark => {
      window.__oldDraftTimers = window.__draftTimers.slice(mark);
      return window.__oldDraftTimers.length;
    }, mark);
    assert.ok(pendingCallbacks > 0, "typing schedules an actual draft debounce");
    await page.evaluate(async () => {
      const globals = document.querySelector("#app").__vue_app__.config.globalProperties;
      const auth = globals.$pinia._s.get("auth");
      const router = globals.$router;
      // No login flow exists: switch the fixture owner and the store identity directly.
      await fetch("/api/__fixture/owner", { method: "POST", body: JSON.stringify({ owner: "draft-owner-B" }) });
      auth.onUnauthorized();
      await router.replace({ name: "login" });
      const { adoptUserScope } = await import("/src/utils/userScope.ts");
      adoptUserScope("draft-owner-B");
      auth.user = { userId: "draft-owner-B", username: "draft-owner-B", displayName: "draft-owner-B" };
      await router.replace({ name: "home" });
    });
    await homeEditor().waitFor();
    assert.equal((await documentText(homeEditor())).trim(), "", "B cannot see A's home draft or late unmount text");
    await homeEditor().fill("B-HOME-DRAFT"); await saved("home", "B-HOME-DRAFT");
    await page.evaluate(() => window.__oldDraftTimers.forEach(run => run()));
    await saved("home", "B-HOME-DRAFT");
    assert.equal(await homeEditor().innerText(), "B-HOME-DRAFT");
    await routeTo("shared-session"); await chatEditor().waitFor();
    await page.getByText("正在载入会话…", { exact: true }).waitFor({ state: "hidden" });
    assert.equal((await documentText(chatEditor())).trim(), "", "same session key must still be scoped to B");
    await chatEditor().fill("B-SESSION-ONE");
    await routeTo("other-session");
    await page.getByText("正在载入会话…", { exact: true }).waitFor({ state: "hidden" });
    assert.equal((await documentText(chatEditor())).trim(), "");
    await chatEditor().fill("B-SESSION-TWO"); await routeTo("shared-session");
    await page.waitForFunction(() => document.querySelector(".input-area .cm-content")?.innerText === "B-SESSION-ONE");
    await routeTo("home"); await homeEditor().waitFor();
    assert.equal(await homeEditor().innerText(), "B-HOME-DRAFT");
    assert.equal(await page.evaluate(() => localStorage.getItem("anywhere.draft.home")), "UNOWNED-LEGACY-DRAFT");
    assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
    console.log("PASS private drafts: unknown cold start hides text, confirmed owner restores exactly, A logout/B login isolates home and session drafts, late debounce/unmount cannot write into B, same-owner sessions and legacy data stay intact");
  } finally { await page.close(); }
}
