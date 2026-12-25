import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryHistory, createRouter, isNavigationFailure } from "vue-router";
import { sessionOpenFailureDestination } from "../src/router/sessionOpenFailure";
import { currentEngineNavigationAttemptVersion, installEngineNavigationGuards } from "../src/router/engineNavigation";
import * as engineRuntime from "../src/services/engineSelection";
import { userScopeVersion } from "../src/utils/userScope";
import * as api from "../src/api";
import { sessionsCache } from "../src/caches/resources";
import { createEngineConnectionFixture } from "./fixtures/engineContext";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import { loadEngineDirectory, resolveEngineSession, openResolvedEngineSession, routeEngineSession } from "../src/services/engineSelection";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("the per-router attempt version changes before delayed auth, lazy loading and session metadata commit", async () => {
  for (const phase of ["auth", "lazy", "metadata"] as const) {
    const entered = deferred<void>(), gate = deferred<void>();
    const router = createRouter({ history: createMemoryHistory(), routes: [
      { path: "/chat/C", name: "current", component: { render: () => null } },
      { path: "/chat/B", name: "chat", component: phase === "lazy" ? async () => {
        entered.resolve(); await gate.promise; return { render: () => null };
      } : { render: () => null } },
    ] });
    const otherRouter = createRouter({ history: createMemoryHistory(), routes: [] });
    let notices = 0;
    installEngineNavigationGuards(router, {
      loadRuntime: async () => ({ ...engineRuntime,
        ensureEngineDirectory: () => ({ status: { value: "ready" } }) as never,
        resolveEngineSession: async () => {
          if (phase === "metadata") { entered.resolve(); await gate.promise; }
          return {} as never;
        },
        openResolvedEngineSession: () => {},
      }),
      scopeVersion: () => 1,
      notifySessionOpenFailed: () => { notices++; },
    });
    router.beforeEach(async to => {
      if (phase === "auth" && to.path === "/chat/B") { entered.resolve(); await gate.promise; }
      return true;
    });
    await router.push("/chat/C");
    const captured = currentEngineNavigationAttemptVersion(router);
    const navigation = router.push("/chat/B");
    await entered.promise;
    assert.equal(router.currentRoute.value.path, "/chat/C", `${phase}: origin still committed while the newer intent waits`);
    assert.notEqual(currentEngineNavigationAttemptVersion(router), captured, `${phase}: old source lookups are already stale`);
    assert.equal(currentEngineNavigationAttemptVersion(otherRouter), 0, "another router never shares this router's attempt identity");
    gate.resolve(); await navigation;
    assert.equal(router.currentRoute.value.path, "/chat/B");
    assert.equal(notices, 0);
  }
});

test("unavailable authenticated identity terminates engine-settings navigation without a self redirect", async () => {
  let ensures = 0, notices = 0;
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/", name: "home", component: { render: () => null } },
    { path: "/settings/engines", name: "settings-engines", component: { render: () => null } },
    { path: "/settings/models", name: "settings-models", component: { render: () => null } },
  ] });
  installEngineNavigationGuards(router, {
    loadRuntime: async () => ({ ...engineRuntime, ensureEngineDirectory: () => { ensures++; throw new Error("UNAUTHORIZED"); } }),
    scopeVersion: userScopeVersion,
    notifySessionOpenFailed: () => { notices++; },
  });
  assert.ok(isNavigationFailure(await router.push("/settings/engines")));
  assert.equal(ensures, 1, "engine settings must terminate rather than redirect to itself");
  assert.ok(isNavigationFailure(await router.push("/settings/models")));
  assert.equal(ensures, 2, "other settings failures do not redirect to an unrelated page");
  assert.ok(isNavigationFailure(await router.push("/")));
  assert.equal(ensures, 3, "unknown auth is not treated as a logged-in home session");
  assert.equal(notices, 0);
});

test("a newer navigation waiting on auth or lazy loading fences the old cold-session failure", async () => {
  const originalConnections = api.engineConnections.list;
  const originalMetadata = api.sessions.metadata;
  const originalPaged = api.sessions.listCursor;
  api.sessions.listCursor = async () => ({ items: [], has_more: false, next_cursor: null, catalog_version: "fixture" });
  try {
    for (const phase of ["auth", "lazy", "account"] as const) {
      const owner = `navigation-race-${phase}`;
      adoptUserScope(owner);
      api.engineConnections.list = async () => ({ connections: [createEngineConnectionFixture(owner)] });
      const metadata = deferred<Awaited<ReturnType<typeof api.sessions.metadata>>>();
      const metadataStarted = deferred<void>();
      api.sessions.metadata = () => { metadataStarted.resolve(); return metadata.promise; };
      const nextGate = deferred<void>(), nextStarted = deferred<void>();
      const router = createRouter({ history: createMemoryHistory(), routes: [
        { path: "/", name: "home", component: { render: () => null } },
        { path: "/chat/:sessionId", name: "chat", component: { render: () => null } },
        { path: "/next", name: "settings-models", component: phase === "lazy" ? async () => {
          nextStarted.resolve(); await nextGate.promise; return { render: () => null };
        } : { render: () => null } },
      ] });
      let notices = 0;
      const destinations: string[] = [];
      installEngineNavigationGuards(router, {
        loadRuntime: async () => engineRuntime,
        scopeVersion: userScopeVersion,
        notifySessionOpenFailed: () => { notices++; },
      });
      // Same order as production: the earliest fence precedes the auth guard's await.
      router.beforeEach(async to => {
        destinations.push(String(to.name));
        if (phase === "auth" && to.path === "/next") { nextStarted.resolve(); await nextGate.promise; }
        return true;
      });
      const oldNavigation = router.push("/chat/old");
      await metadataStarted.promise;
      let nextNavigation: ReturnType<typeof router.push> | undefined;
      if (phase === "account") adoptUserScope("new-navigation-owner");
      else {
        nextNavigation = router.push("/next");
        await nextStarted.promise;
      }
      metadata.reject(new DOMException("old account or request failed", "AbortError"));
      assert.ok(isNavigationFailure(await oldNavigation));
      assert.equal(notices, 0, `${phase}: obsolete session failure cannot notify the active account`);
      assert.ok(!destinations.includes("home"), `${phase}: obsolete cold failure cannot replace the newer navigation with home`);
      if (nextNavigation) {
        nextGate.resolve();
        await nextNavigation;
        assert.equal(router.currentRoute.value.path, "/next");
      }
      clearUserScope();
    }
  } finally {
    clearUserScope();
    api.engineConnections.list = originalConnections;
    api.sessions.metadata = originalMetadata;
    api.sessions.listCursor = originalPaged;
  }
});

test("a failed cold deep link mounts home, while a later failed navigation retains the current route", async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/", name: "home", component: { render: () => null } },
    { path: "/chat/:sessionId", name: "chat", component: { render: () => null } },
  ] });
  let notices = 0;
  let committedSession = "";
  router.beforeResolve((to, from) => {
    if (to.name === "chat" && to.params.sessionId === "missing") {
      notices++;
      return sessionOpenFailureDestination(from);
    }
    return true;
  });
  router.afterEach((to, _from, failure) => {
    if (!failure && to.name === "chat") committedSession = String(to.params.sessionId);
  });
  await router.push("/chat/missing");
  assert.equal(router.currentRoute.value.name, "home");
  assert.ok(router.currentRoute.value.matched.length > 0, "the failed initial URL must resolve to a mountable page");
  assert.equal(notices, 1);
  assert.equal(committedSession, "");
  await router.push("/chat/previous");
  const rejected = await router.push("/chat/missing");
  assert.ok(isNavigationFailure(rejected));
  assert.equal(router.currentRoute.value.fullPath, "/chat/previous");
  assert.equal(committedSession, "previous");
  assert.equal(notices, 2, "one notification per failed open, without a second failure during the home fallback");
});

test("real navigation guards reject archived deep links and retain an unrelated committed chat", async () => {
  const originalList = api.engineConnections.list, originalMetadata = api.sessions.metadata, originalPaged = api.sessions.listCursor;
  api.sessions.listCursor = async () => ({ items: [], has_more: false, next_cursor: null, catalog_version: "archived-guard" });
  const owner = "archived-guard-owner"; adoptUserScope(owner);
  const connection = createEngineConnectionFixture(owner);
  api.engineConnections.list = async () => ({ connections: [connection] });
  api.sessions.metadata = async id => ({ item: { id, agent_id: "main", title: id, group_name: null, project_path: null,
    pinned: 0, archived: id === "archived" ? 1 : 0, created_at: "", updated_at: "", binding_state: "bound",
    connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: id } } as never);
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/", name: "home", component: { render: () => null } },
    { path: "/chat/:sessionId", name: "chat", component: { render: () => null } },
  ] });
  let failures = 0;
  installEngineNavigationGuards(router, { loadRuntime: async () => engineRuntime, scopeVersion: userScopeVersion, notifySessionOpenFailed: () => { failures++; } });
  try {
    await router.push("/chat/archived"); assert.equal(router.currentRoute.value.name, "home");
    assert.equal(engineRuntime.activeEngineSession.value, null);
    await router.push("/chat/other"); assert.equal(routeEngineSession("other")?.id, "other");
    assert.ok(isNavigationFailure(await router.push("/chat/archived")));
    assert.equal(router.currentRoute.value.params.sessionId, "other"); assert.equal(routeEngineSession("other")?.id, "other");
    assert.equal(failures, 2);
  } finally { clearUserScope(); api.engineConnections.list = originalList; api.sessions.metadata = originalMetadata; api.sessions.listCursor = originalPaged; }
});

test("failed session preparation preserves the committed connection and route ownership", async () => {
  const originalConnections = api.engineConnections.list;
  const originalMetadata = api.sessions.metadata;
  const originalPaged = api.sessions.listCursor;
  api.sessions.listCursor = async () => ({ items: [], has_more: false, next_cursor: null, catalog_version: "fixture" });
  const owner = "route-failure-owner";
  adoptUserScope(owner);
  const a = createEngineConnectionFixture(owner);
  const b = { ...a, kind: "manual_remote" as const, connection_id: "other-connection", product_id: "other-product" };
  api.engineConnections.list = async () => ({ connections: [a, b] });
  const item = (id: string, connection = a) => ({ id, binding_state: "bound" as const,
    connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: `engine-${id}`,
    agent_id: "main", title: id, group_name: null, project_path: null, project_id: null, pinned: 0, archived: 0, created_at: "", updated_at: "",
    forked_from_session_id: null, forked_from_reply_id: null, last_read_completed_run_id: null, last_read_completed_rev: 0 });
  try {
    const directory = await loadEngineDirectory();
    api.sessions.metadata = async () => ({ item: item("session-a") });
    const opened = await resolveEngineSession("session-a");
    openResolvedEngineSession(opened);
    const draft = directory.capture();
    const capture = engineRuntime.captureEngineView();
    assert.equal(capture?.product_session_id, "session-a");
    const unchanged = () => {
      assert.equal(directory.selected.value?.connection_id, a.connection_id);
      assert.equal(engineRuntime.currentEngine.value?.connection_id, a.connection_id);
      assert.equal(routeEngineSession("session-a")?.id, "session-a");
      assert.equal(routeEngineSession("session-b"), null);
      assert.deepEqual(engineRuntime.captureEngineView(), capture);
      assert.equal(directory.isCurrent(draft), true, "failed preparation cannot revise the home draft selection");
    };
    api.sessions.metadata = async () => { throw Object.assign(new Error("private backend detail"), { code: "SESSION_NOT_FOUND" }); };
    await assert.rejects(resolveEngineSession("session-b"), /SESSION_NOT_FOUND/); unchanged();
    api.sessions.metadata = async () => ({ item: { ...item("session-b", b), product_id: "wrong-product" } });
    await assert.rejects(resolveEngineSession("session-b"), /ENGINE_BINDING_MISMATCH/); unchanged();
    directory.acceptConnection({ ...b, state: "removed", connection_revision: "2" });
    api.sessions.metadata = async () => ({ item: item("session-b", b) });
    await assert.rejects(resolveEngineSession("session-b"), /ENGINE_BINDING_MISMATCH/); unchanged();
    directory.acceptConnection({ ...b, credential_configured: false, connection_revision: "3" });
    await assert.rejects(resolveEngineSession("session-b"), /ENGINE_BINDING_MISMATCH/); unchanged();
    directory.acceptConnection({ ...b, connection_revision: "4" });
    const prepared = await resolveEngineSession("session-b");
    unchanged();
    openResolvedEngineSession(prepared);
    assert.equal(directory.selected.value?.connection_id, a.connection_id);
    assert.equal(directory.isCurrent(draft), true);
    assert.equal(engineRuntime.currentEngine.value?.connection_id, b.connection_id);
    assert.equal(engineRuntime.captureEngineView()?.product_session_id, "session-b");
    assert.equal(routeEngineSession("session-b")?.id, "session-b");
    assert.equal(routeEngineSession("session-a"), null);
  } finally {
    clearUserScope();
    api.engineConnections.list = originalConnections;
    api.sessions.metadata = originalMetadata;
    api.sessions.listCursor = originalPaged;
  }
});

test("route activation requires a committed owner binding across logout and same-ID account changes", async () => {
  const originalConnections = api.engineConnections.list;
  const originalSessions = api.sessions.metadata;
  const originalPaged = api.sessions.listCursor;
  api.sessions.listCursor = async () => ({ items: [], has_more: false, next_cursor: null, catalog_version: "fixture" });
  let owner = "route-owner-A";
  api.engineConnections.list = async () => ({ connections: [createEngineConnectionFixture(owner)] });
  api.sessions.metadata = async () => {
    const connection = createEngineConnectionFixture(owner);
    return { item: { id: "shared-session", binding_state: "bound" as const,
      connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: "engine-session",
      agent_id: "main", title: owner, group_name: null, project_path: null, project_id: null, pinned: 0, archived: 0, created_at: "", updated_at: "",
      forked_from_session_id: null, forked_from_reply_id: null, last_read_completed_run_id: null, last_read_completed_rev: 0 } };
  };
  try {
    adoptUserScope(owner);
    await loadEngineDirectory();
    sessionsCache.clear();
    const oldNavigation = await resolveEngineSession("shared-session");
    assert.equal(routeEngineSession("shared-session"), null, "prepared metadata cannot activate a route before commit");
    openResolvedEngineSession(oldNavigation);
    assert.equal(routeEngineSession("shared-session")?.title, owner);
    assert.equal(routeEngineSession("another-session"), null, "a route cannot borrow a different session binding");

    clearUserScope();
    assert.equal(routeEngineSession("shared-session"), null, "remounting the old route after logout must not reactivate it");
    assert.throws(() => openResolvedEngineSession(oldNavigation), { name: "AbortError" });

    owner = "route-owner-B";
    adoptUserScope(owner);
    await loadEngineDirectory();
    assert.equal(routeEngineSession("shared-session"), null, "a new owner must resolve its own metadata even for the same URL");
    assert.throws(() => openResolvedEngineSession(oldNavigation), { name: "AbortError" });
    const newNavigation = await resolveEngineSession("shared-session");
    openResolvedEngineSession(newNavigation);
    assert.equal(routeEngineSession("shared-session")?.title, owner, "the new owner's committed session must activate normally");
  } finally {
    clearUserScope();
    api.engineConnections.list = originalConnections;
    api.sessions.metadata = originalSessions;
    api.sessions.listCursor = originalPaged;
  }
});
