import assert from "node:assert/strict";
import runTest, { type TestContext } from "node:test";
import * as api from "../src/api";
import { createMemoryHistory, createRouter } from "vue-router";
import { installEngineNavigationGuards } from "../src/router/engineNavigation";
import { adoptUserScope, clearUserScope, userScopeVersion } from "../src/utils/userScope";
import { appStorage } from "../src/utils/appStorage";
import * as engineSelection from "../src/services/engineSelection";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";
import type { SessionMetadataDTO } from "../../contracts/session-catalog";
const { engineDirectory, currentEngine, homeEngine, loadEngineDirectory, resolveEngineSession, openResolvedEngineSession, leaveEngineSession, activeEngineSession, captureEngineView, chooseEngineForHome } = engineSelection;
const connection = (id: string): EngineConnectionDTO => ({ connection_id: id, owner_user_id: "route-user", name: id, kind: id === "local" ? "builtin_local" : "manual_remote", endpoint: "https://example.test", product_id: "p", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: id === "local", created_at: "", updated_at: "" });
const session = (id: string, engine: string): SessionMetadataDTO => ({ id, binding_state: "bound", connection_id: engine, product_id: "p", engine_session_id: "same-engine-local-id", agent_id: "same-agent-local-id", title: id, group_name: null, project_path: null, project_id: null, pinned: 0, archived: 0, created_at: "", updated_at: "", forked_from_session_id: null, forked_from_reply_id: null, last_read_completed_run_id: null, last_read_completed_rev: 0 });

function test(name: string, run: (t: TestContext) => Promise<void>) {
  runTest(name, t => {
    // Clearing the user scope leaves the persisted account preference intact.
    const preferences = new Map<string, string>();
    t.mock.method(appStorage, "getItem", (key: string) => preferences.get(key) ?? null);
    t.mock.method(appStorage, "setItem", (key: string, value: string) => { preferences.set(key, value); });
    return run(t);
  });
}

test("concurrent directory startup awaits one authenticated connection list, never a temporary local guess", async () => {
  adoptUserScope("route-user"); const list = api.engineConnections.list; let release!: (result: { connections: EngineConnectionDTO[] }) => void; let calls = 0;
  api.engineConnections.list = () => { calls++; return new Promise(yes => { release = yes; }); };
  try {
    const one = loadEngineDirectory(); const two = loadEngineDirectory(); assert.equal(calls, 1); assert.equal(currentEngine.value, null);
    release({ connections: [connection("a"), connection("local")] }); await Promise.all([one, two]); assert.equal(currentEngine.value?.connection_id, "local");
  } finally { api.engineConnections.list = list; }
});
test("history resolution uses one targeted metadata request, never waits for or traverses the session directory", async () => {
  adoptUserScope("route-user-next"); adoptUserScope("route-user");
  const list = api.engineConnections.list; const metadata = api.sessions.metadata; const full = api.sessions.list; const paged = api.sessions.listCursor;
  const calls: string[] = [];
  api.engineConnections.list = async () => ({ connections: [connection("a"), connection("b")] });
  api.sessions.metadata = async id => { calls.push(id); return { item: session(id, "a") }; };
  api.sessions.list = async () => { throw new Error("route must not read a directory"); };
  api.sessions.listCursor = async () => { throw new Error("route must not read cursor history"); };
  try {
    const directory = await loadEngineDirectory();
    directory.select("b");
    leaveEngineSession(true);
    const draft = directory.capture();
    const resolved = await resolveEngineSession("product-a");
    assert.equal(currentEngine.value?.connection_id, "b");
    assert.equal(activeEngineSession.value, null);
    assert.deepEqual(calls, ["product-a"]);

    openResolvedEngineSession(resolved);
    assert.equal(currentEngine.value?.connection_id, "a");
    assert.equal(activeEngineSession.value?.id, "product-a");
    assert.equal(homeEngine.value?.connection_id, "b");
    assert.deepEqual(directory.capture(), draft);
    assert.deepEqual(captureEngineView(), directory.capture(resolved.identity));
    assert.equal(captureEngineView()?.engine_session_id, "same-engine-local-id");

    leaveEngineSession(true);
    assert.equal(activeEngineSession.value, null);
    assert.deepEqual(captureEngineView(), draft);
  } finally { api.engineConnections.list = list; api.sessions.metadata = metadata; api.sessions.list = full; api.sessions.listCursor = paged; }
});
test("archived metadata rejects direct opens and cannot activate cached chat bindings", async () => {
  adoptUserScope("archived-routing-reset"); adoptUserScope("route-user");
  const list = api.engineConnections.list, metadata = api.sessions.metadata;
  api.engineConnections.list = async () => ({ connections: [connection("a")] });
  api.sessions.metadata = async () => ({ item: { ...session("archived", "a"), archived: 1 } });
  try {
    await assert.rejects(resolveEngineSession("archived"), /SESSION_ARCHIVED/);
    assert.equal(activeEngineSession.value, null);
    api.sessions.metadata = async () => ({ item: session("current", "a") });
    const resolved = await resolveEngineSession("current");
    resolved.item.archived = 1;
    assert.throws(() => openResolvedEngineSession(resolved), /SESSION_ARCHIVED/);
    assert.equal(activeEngineSession.value, null);
  } finally { api.engineConnections.list = list; api.sessions.metadata = metadata; }
});

test("a failed authenticated engine directory cannot resolve or activate a session", async () => {
  adoptUserScope("route-directory-failure");
  const list = api.engineConnections.list;
  const metadata = api.sessions.metadata;
  let metadataCalls = 0;
  api.engineConnections.list = async () => { throw new TypeError("fixture connection unavailable"); };
  api.sessions.metadata = async () => { metadataCalls++; return { item: session("not-opened", "a") }; };
  try {
    await assert.rejects(resolveEngineSession("not-opened"), /ENGINE_CONNECTION_FAILED/);
    assert.equal(metadataCalls, 0, "an unverified directory must fail closed before session lookup");
    assert.equal(activeEngineSession.value, null);
    assert.equal(currentEngine.value, null);
  } finally {
    api.engineConnections.list = list;
    api.sessions.metadata = metadata;
  }
});

test("unresolved legacy cannot be rebound and old-account metadata cannot resolve or commit", async () => {
  adoptUserScope("route-user-new"); adoptUserScope("route-user"); const list = api.engineConnections.list; const metadata = api.sessions.metadata;
  api.engineConnections.list = async () => ({ connections: [connection("a")] });
  api.sessions.metadata = async () => ({ item: { ...session("legacy", "a"), binding_state: "legacy_unresolved", connection_id: null, product_id: null, engine_session_id: null } });
  try {
    await assert.rejects(resolveEngineSession("legacy"), /ENGINE_LEGACY_UNRESOLVED/); assert.equal(currentEngine.value, null);
    api.sessions.metadata = async () => ({ item: session("product-a", "a") }); const resolved = await resolveEngineSession("product-a");
    let release!: (value: { item: SessionMetadataDTO }) => void;
    api.sessions.metadata = () => new Promise(yes => { release = yes; });
    const pending = resolveEngineSession("product-a"); await Promise.resolve(); await Promise.resolve();
    adoptUserScope("other-account"); release({ item: session("product-a", "a") });
    await assert.rejects(pending, { name: "AbortError" }); assert.equal(engineDirectory.value, null);
    assert.throws(() => openResolvedEngineSession(resolved), { name: "AbortError" }); assert.equal(activeEngineSession.value, null);
  } finally { api.engineConnections.list = list; api.sessions.metadata = metadata; }
});

function choiceRouter() {
  const component = { render: () => null };
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/", name: "home", component },
    { path: "/settings/engines", name: "settings-engines", component },
    { path: "/chat/:sessionId", name: "chat", component },
  ] });
  installEngineNavigationGuards(router, { loadRuntime: async () => engineSelection, scopeVersion: userScopeVersion,
    notifySessionOpenFailed: () => assert.fail("Unexpected session navigation failure") });
  return router;
}

test("old engine links and bound sessions leave the home preference alone; an explicit pick validates without navigating", async (t) => {
  clearUserScope(); adoptUserScope("route-user"); t.after(clearUserScope);
  const legacy = connection("a");
  const ready = { ...legacy, connection_revision: "2", configuration_sharing_allowed: true };
  t.mock.method(api.engineConnections, "list", async () => ({ connections: [connection("local"), legacy, connection("b")] }));
  t.mock.method(api.sessions, "metadata", async (id: string) => ({ item: session(id, "b") }));
  const select = t.mock.method(api.engineConnections, "select", async (id: string, input: { expected_revision: string }) => {
    assert.equal(id, "a");
    assert.deepEqual(input, { expected_revision: "1" });
    return ready;
  });
  const host = t.mock.method(globalThis, "fetch", async () => assert.fail("Ordinary engine navigation has no device authorization request"));
  const router = choiceRouter();
  await router.push({ name: "home", query: { engine: "a", fixture: "kept" }, hash: "#draft" });
  const originalRoute = router.currentRoute.value;
  assert.equal(currentEngine.value?.connection_id, "local");
  assert.equal(homeEngine.value?.connection_id, "local");
  assert.equal(select.mock.callCount(), 0);

  assert.equal(await chooseEngineForHome(router, legacy), true);
  assert.equal(select.mock.callCount(), 1);
  assert.deepEqual(currentEngine.value, ready);
  assert.equal(router.currentRoute.value, originalRoute);

  await router.push({ name: "chat", params: { sessionId: "bound" }, query: { engine: "a" } });
  assert.equal(activeEngineSession.value?.id, "bound");
  assert.equal(currentEngine.value?.connection_id, "b");
  assert.equal(currentEngine.value?.configuration_sharing_allowed, false);
  assert.equal(homeEngine.value?.connection_id, "a");
  await router.push({ name: "settings-engines", query: { engine: "b" } });
  assert.equal(activeEngineSession.value, null);
  assert.equal(currentEngine.value?.connection_id, "local");
  assert.equal(homeEngine.value?.connection_id, "a");
  assert.equal(captureEngineView(), undefined);
  await router.push({ name: "home", query: { engine: "b" } });
  assert.deepEqual(currentEngine.value, ready);
  assert.equal(select.mock.callCount(), 1, "chat, settings and legacy links are read-only");
  assert.equal(host.mock.callCount(), 0);
});

test("a replacement pick keeps the previous view until the target is confirmed and does not restart its status stream", async (t) => {
  clearUserScope(); adoptUserScope("route-user"); t.after(clearUserScope);
  const a = { ...connection("a"), configuration_sharing_allowed: true, local_device_allowed: true };
  const b = { ...connection("b"), local_device_allowed: true };
  t.mock.method(api.engineConnections, "list", async () => ({ connections: [connection("local"), a, b] }));
  let confirmB!: (value: EngineConnectionDTO) => void;
  t.mock.method(api.engineConnections, "select", (id: string) => id === "a" ? Promise.resolve(a) : new Promise(resolve => { confirmB = resolve; }));
  const observations: Array<{ connectionId: string; signal: AbortSignal }> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(input, "/api/engine-connections/device-host/selection");
    const { connection_id } = JSON.parse(String(init?.body));
    const signal = init?.signal;
    assert.ok(signal);
    observations.push({ connectionId: connection_id, signal });
    return new Response(new ReadableStream({ start(controller) {
      signal.addEventListener("abort", () => controller.close(), { once: true });
    } }), { headers: { "Content-Type": "application/x-ndjson" } });
  });
  const router = choiceRouter();
  await router.push({ name: "home" });
  assert.equal(await chooseEngineForHome(router, a), true);
  const pending = chooseEngineForHome(router, b);
  assert.equal(currentEngine.value?.connection_id, "a");
  assert.deepEqual(observations.map(entry => entry.connectionId), ["a"]);
  assert.equal(observations[0].signal.aborted, false);

  confirmB({ ...b, configuration_sharing_allowed: true, connection_revision: "2" });
  assert.equal(await pending, true);
  assert.deepEqual(observations.map(entry => entry.connectionId), ["a", "b"]);
  assert.equal(observations[0].signal.aborted, true);
  assert.equal(observations[1].signal.aborted, false);
  assert.equal(currentEngine.value?.connection_id, "b");
});

test("a newer connection revision fences an in-flight home choice", async (t) => {
  clearUserScope(); adoptUserScope("route-user"); t.after(clearUserScope);
  const local = connection("local"), remote = connection("a");
  let stored = remote;
  t.mock.method(api.engineConnections, "list", async () => ({ connections: [local, stored] }));
  let release!: (value: EngineConnectionDTO) => void;
  t.mock.method(api.engineConnections, "select", () => new Promise<EngineConnectionDTO>(resolve => { release = resolve; }));
  const router = choiceRouter();
  await router.push({ name: "home" });
  const route = router.currentRoute.value;
  const state = engineDirectory.value!;
  const pending = chooseEngineForHome(router, remote);
  stored = { ...remote, endpoint: "https://new-target.invalid", connection_revision: "2" };
  state.acceptConnection(stored);
  release({ ...remote, configuration_sharing_allowed: true, connection_revision: "2" });
  await assert.rejects(pending, { code: "ENGINE_CONTEXT_STALE" });
  assert.deepEqual(state.items.value.find(item => item.connection_id === remote.connection_id), stored);
  assert.equal(homeEngine.value?.connection_id, local.connection_id);
  assert.equal(router.currentRoute.value, route);
});

for (const supersededBy of ["new choice", "route change", "account switch"] as const) {
  test(`a receipt superseded by a ${supersededBy} does not update the view`, async (t) => {
    clearUserScope(); adoptUserScope("route-user"); t.after(clearUserScope);
    const legacy = connection("a");
    t.mock.method(api.engineConnections, "list", async () => ({ connections: [connection("local"), legacy] }));
    let release!: (value: EngineConnectionDTO) => void;
    t.mock.method(api.engineConnections, "select", () => new Promise<EngineConnectionDTO>(resolve => { release = resolve; }));
    const router = choiceRouter();
    await router.push({ name: "home" });
    const state = engineDirectory.value!;
    const pending = chooseEngineForHome(router, legacy);
    if (supersededBy === "new choice") assert.equal(await chooseEngineForHome(router, connection("local")), true);
    if (supersededBy === "route change") await router.push({ name: "settings-engines" });
    if (supersededBy === "account switch") adoptUserScope("other-account");
    const route = router.currentRoute.value.fullPath;
    release({ ...legacy, connection_revision: "2", configuration_sharing_allowed: true });
    assert.equal(await pending, false);
    assert.equal(router.currentRoute.value.fullPath, route);
    assert.equal(supersededBy === "account switch" ? currentEngine.value : currentEngine.value?.connection_id,
      supersededBy === "account switch" ? null : "local");
    if (supersededBy !== "account switch") assert.equal(state.items.value.find(c => c.connection_id === "a")?.configuration_sharing_allowed, false);
  });
}

test("side-chat links resolve the authorized host and never activate the side session as a main conversation", async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/chat/:sessionId", name: "chat", component: { render: () => null } },
  ] });
  const opened: string[] = [];
  let failures = 0;
  installEngineNavigationGuards(router, {
    loadRuntime: async () => ({ ...engineSelection,
      ensureEngineDirectory: () => ({ status: { value: "ready" } }) as never,
      resolveEngineSession: async id => ({ item: { ...session(id, "local"), ...(id === "side" ? { side_chat_host_id: "host" } : {}) } }) as never,
      openResolvedEngineSession: ({ item }) => { opened.push(item.id); },
    }), scopeVersion: () => 1, notifySessionOpenFailed: () => { failures++; },
  });
  await router.push("/chat/side");
  assert.deepEqual(opened, ["host"]);
  assert.equal(router.currentRoute.value.query.side_chat, "side");
  assert.equal(router.currentRoute.value.params.sessionId, "host");
  await router.push("/chat/other?side_chat=side");
  assert.equal(failures, 1);
  assert.deepEqual(opened, ["host"]);
});
