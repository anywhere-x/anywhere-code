/**
 * auth store 状态机：ensureLoaded 双形态（me 200 认证关闭/开启、401 未登录、幂等）、
 * 401 清态（内存身份、用户域与私人缓存）。产品暂无登录：不再有 token / 密码 / 登出链路。
 */
import { installEngineContextFixture } from './fixtures/engineContext';
import assert from "node:assert/strict";
import test from "node:test";
import { createPinia, setActivePinia } from "pinia";

// node 环境补齐 api 客户端与 appStorage 的浏览器依赖。
(globalThis as Record<string, unknown>).window = {
  location: { origin: "http://localhost:9001" },
};
const storage = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, v),
  removeItem: (k: string) => void storage.delete(k),
};

const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
const routes = new Map<string, () => { status: number; body: unknown }>();
(globalThis as Record<string, unknown>).fetch = async (url: unknown, init?: RequestInit) => {
  const path = String(url).replace("http://localhost:9001", "");
  fetchCalls.push({ url: path, init });
  const route = routes.get(path);
  if (!route) return new Response(JSON.stringify({ error: "not stubbed" }), { status: 404 });
  const { status, body } = route();
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
};

const { useAuthStore } = await import("../src/stores/auth");

function reset(routesSpec: Record<string, { status: number; body: unknown }>): void {
  storage.clear();
  fetchCalls.length = 0;
  routes.clear();
  for (const [path, spec] of Object.entries(routesSpec)) {
    routes.set(path, () => ({ status: spec.status, body: spec.body }));
  }
  setActivePinia(createPinia());
}

test("认证关闭：使用服务器当前账户，enabled=false 已登录态", async () => {
  reset({
    "/api/auth/me": { status: 200, body: { authEnabled: false, user: { userId: "fixture-os-account", username: "fixture-os-account", displayName: "本地用户" } } },
  });
  const auth = useAuthStore();
  await auth.ensureLoaded();
  assert.equal(auth.authEnabled, false);
  assert.equal(auth.user?.userId, "fixture-os-account");
  assert.equal(auth.isLoggedIn, true);
});

test("认证开启已登录：me 200 置真实用户", async () => {
  reset({
    "/api/auth/me": { status: 200, body: { authEnabled: true, user: { userId: "USERA", username: "USERA", displayName: "用户A" } } },
  });
  const auth = useAuthStore();
  await auth.ensureLoaded();
  assert.equal(auth.authEnabled, true);
  assert.equal(auth.user?.userId, "USERA");
});

test("认证开启未登录：me 401 置未登录态", async () => {
  reset({
    "/api/auth/me": { status: 401, body: { error: "未登录或登录态已过期", code: "UNAUTHORIZED", retryable: false } },
  });
  const auth = useAuthStore();
  await auth.ensureLoaded();
  assert.equal(auth.authEnabled, true);
  assert.equal(auth.user, null);
  assert.equal(auth.isLoggedIn, false);
});

test("ensureLoaded 幂等：me 只打一次", async () => {
  reset({
    "/api/auth/me": { status: 200, body: { authEnabled: false, user: { userId: "fixture-os-account", username: "fixture-os-account", displayName: "本地用户" } } },
  });
  const auth = useAuthStore();
  await Promise.all([auth.ensureLoaded(), auth.ensureLoaded()]);
  await auth.ensureLoaded();
  assert.equal(fetchCalls.filter((c) => c.url === "/api/auth/me").length, 1);
});

test("onUnauthorized：清空用户、用户域和私人缓存，不发请求", async () => {
  reset({});
  const { adoptUserScope, userScopeOwner, userScopeVersion } = await import("../src/utils/userScope");
  const caches = await import("../src/caches/resources");
  const auth = useAuthStore();
  auth.user = { userId: "A", username: "A", displayName: "A" };
  adoptUserScope("A");
  const version = userScopeVersion();
  caches.sessionsCache.set([{ id: "private-a" }] as never);
  caches.modelsCache.set([{ id: "private-model" }] as never);
  auth.onUnauthorized();
  assert.equal(auth.user, null);
  assert.equal(auth.isLoggedIn, false);
  assert.equal(auth.loaded, true);
  assert.equal(userScopeOwner(), null);
  assert.ok(userScopeVersion() > version);
  assert.deepEqual(caches.sessionsCache.items.value, []);
  assert.deepEqual(caches.modelsCache.items.value, []);
  assert.equal(fetchCalls.length, 0);
});

test("401：不掩盖原 ApiError，且内存身份和 scope 全部清除", async () => {
  reset({ "/api/auth/me": { status: 401, body: { error: "original unauthorized", code: "ORIGINAL_UNAUTHORIZED", retryable: false, upstream: { source: "fixture" } } } });
  const { userAuth, setUnauthorizedHandler, ApiError } = await import("../src/api");
  const { adoptUserScope, userScopeOwner } = await import("../src/utils/userScope");
  try {
    const auth = useAuthStore();
    auth.user = { userId: "A", username: "A", displayName: "A" };
    adoptUserScope("A");
    setUnauthorizedHandler(() => { auth.onUnauthorized(); });
    await assert.rejects(userAuth.me(), error => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 401);
      assert.equal(error.code, "ORIGINAL_UNAUTHORIZED");
      assert.equal(error.message, "original unauthorized");
      assert.deepEqual(error.upstream, { source: "fixture" });
      return true;
    });
    assert.equal(auth.user, null);
    assert.equal(auth.isLoggedIn, false);
    assert.equal(userScopeOwner(), null);
  } finally { setUnauthorizedHandler(null); }
});

test("身份切换后用户域目录清空，不能带入上一个账号的私人会话/项目/模型", async () => {
  reset({});
  const caches = await import("../src/caches/resources");
  const { devicesState, managedDevicesCache } = await import("../src/caches/devices");
  const { adoptUserScope } = await import("../src/utils/userScope");
  const auth = useAuthStore();
  auth.user = { userId: "A", username: "A", displayName: "A" };
  adoptUserScope("A");
  await installEngineContextFixture("A");
  caches.sessionsCache.set([{ id: "private-a", title: "A私有标题" }] as never);
  caches.projectsCache.set([{ id: "private-project" }] as never);
  assert.equal(caches.projectsCache.items.value[0]?.id, "private-project");
  caches.modelsCache.set([{ id: "private-model" }] as never);
  caches.skillCandidatesCache("/private-a").set([{ name: "private-skill", description: "private", scope: "project" }]);
  managedDevicesCache.set([{ device_id: "private-device" }] as never);
  devicesState.defaultDeviceId.value = "private-device";
  auth.onUnauthorized();
  assert.deepEqual(caches.sessionsCache.items.value, []);
  adoptUserScope("B");
  auth.user = { userId: "B", username: "B", displayName: "B" };
  assert.equal(auth.user?.userId, "B");
  for (const cache of [caches.sessionsCache, caches.projectsCache, caches.modelsCache, managedDevicesCache]) assert.deepEqual(cache.items.value, []);
  assert.deepEqual(caches.skillCandidatesCache("/private-a").items.value, []);
  assert.equal(devicesState.defaultDeviceId.value, null);
});

test("A目录晚返回不能污染B，旧401也不能注销B", async () => {
  reset({});
  const { sessionsCache } = await import("../src/caches/resources");
  const { sessions, setUnauthorizedHandler } = await import("../src/api");
  sessionsCache.clear();
  const previousFetch = globalThis.fetch;
  let releaseList!: () => void, release401!: () => void;
  const listGate = new Promise<void>((done) => { releaseList = done; });
  const unauthorizedGate = new Promise<void>((done) => { release401 = done; });
  const auth = useAuthStore(); auth.user = { userId: "A", username: "A", displayName: "A" };
  const restoreEngine = await installEngineContextFixture("A");
  setUnauthorizedHandler(() => auth.onUnauthorized());
  globalThis.fetch = (async (input) => {
    if (String(input).includes("/sessions/status")) { await unauthorizedGate; return new Response('{}', { status: 401 }); }
    await listGate; return new Response(JSON.stringify({ items: [{ id: "private-a", title: "A私有标题" }] }));
  }) as typeof fetch;
  const list = sessionsCache.get(true); const old401 = sessions.status();
  const rejectedList = assert.rejects(list, { name: "AbortError" });
  const rejected401 = assert.rejects(old401, { name: "AbortError" });
  try {
    await Promise.resolve();
    auth.onUnauthorized();
    auth.user = { userId: "B", username: "B", displayName: "B" };
    sessionsCache.set([{ id: "private-b", title: "B标题" }] as never);
    releaseList(); release401();
    await Promise.all([rejectedList, rejected401]);
    assert.equal(auth.user?.userId, "B");
    assert.equal(sessionsCache.items.value[0]?.id, "private-b");
  } finally { releaseList(); release401(); globalThis.fetch = previousFetch; setUnauthorizedHandler(null); restoreEngine(); }
});
