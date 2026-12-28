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

test("会话失效后再次进入：ensureLoaded 必须重新请求 /me，而不是沿用失效前的结论", async () => {
  // 认证开启、已登录 → 会话失效（任意 API 401）→ 用户在网关重新登录后点"返回应用"再次经过路由守卫。
  reset({
    "/api/auth/me": { status: 200, body: { authEnabled: true, user: { userId: "USERA", username: "USERA", displayName: "用户A" } } },
  });
  const auth = useAuthStore();
  await auth.ensureLoaded();
  assert.equal(auth.isLoggedIn, true);
  assert.equal(fetchCalls.filter((c) => c.url === "/api/auth/me").length, 1);

  auth.onUnauthorized();
  assert.equal(auth.isLoggedIn, false);
  // 失效后 ensureLoaded 不得再次打 /me（否则 401 → onUnauthorized → /me 的无限重试环）。
  await auth.ensureLoaded();
  assert.equal(fetchCalls.filter((c) => c.url === "/api/auth/me").length, 1, "失效后没有用户动作不得自动重试 /me");

  // 网关重新登录后：用户动作触发重新校验，/me 200 → 回到已登录。
  auth.retryAfterUnauthorized();
  await auth.ensureLoaded();
  assert.equal(fetchCalls.filter((c) => c.url === "/api/auth/me").length, 2, "用户动作后必须重新请求 /me");
  assert.equal(auth.isLoggedIn, true);
  assert.equal(auth.user?.userId, "USERA");
  // 已恢复后再次进入仍然幂等。
  await auth.ensureLoaded();
  assert.equal(fetchCalls.filter((c) => c.url === "/api/auth/me").length, 2);
});

test("失效后重校验仍是 401：停在未登录态，且不自行循环重试", async () => {
  reset({
    "/api/auth/me": { status: 401, body: { error: "未登录或登录态已过期", code: "UNAUTHORIZED", retryable: false } },
  });
  const auth = useAuthStore();
  await auth.ensureLoaded();
  assert.equal(auth.authEnabled, true);
  assert.equal(auth.isLoggedIn, false);
  auth.retryAfterUnauthorized();
  await auth.ensureLoaded();
  await auth.ensureLoaded();
  await Promise.resolve();
  assert.equal(auth.isLoggedIn, false);
  assert.equal(auth.authEnabled, true);
  assert.equal(fetchCalls.filter((c) => c.url === "/api/auth/me").length, 2, "一次用户动作只重校验一次");
});

test("真实路由守卫：登录页点『返回应用』会重新校验会话，网关已登录则回到应用而不是弹回登录页", async () => {
  // 完整用户路径：已登录 → 任意 API 401 → 守卫送到登录页 → 网关重新登录 → 离开登录页（用户动作）→ 守卫重新请求 /me。
  let signedIn = true;
  reset({
    "/api/auth/me": { status: 0, body: null },
  });
  routes.set("/api/auth/me", () => signedIn
    ? { status: 200, body: { authEnabled: true, user: { userId: "USERA", username: "USERA", displayName: "用户A" } } }
    : { status: 401, body: { error: "未登录或登录态已过期", code: "UNAUTHORIZED", retryable: false } });
  const { createRouter, createMemoryHistory } = await import("vue-router");
  const { createLoginGateGuard } = await import("../src/router/authGuard");
  const auth = useAuthStore();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: { render: () => null } },
      { path: "/login", name: "login", component: { render: () => null } },
    ],
  });
  router.beforeEach(createLoginGateGuard(() => auth));

  await router.push({ name: "home" });
  assert.equal(router.currentRoute.value.name, "home");
  assert.equal(auth.isLoggedIn, true);
  const meCalls = () => fetchCalls.filter((c) => c.url === "/api/auth/me").length;
  assert.equal(meCalls(), 1);

  // 会话失效（生产由 main.ts 的 401 处理器完成这一步并跳转到登录页）。
  signedIn = false;
  auth.onUnauthorized();
  await router.push({ name: "login" });
  assert.equal(router.currentRoute.value.name, "login");
  assert.equal(meCalls(), 1, "失效本身不触发 /me");

  // 用户在网关重新登录后点"返回应用"。
  signedIn = true;
  await router.push({ name: "home" });
  assert.equal(router.currentRoute.value.name, "home", "已重新登录的用户必须能回到应用");
  assert.equal(meCalls(), 2, "离开登录页时守卫重新请求了 /me");
  assert.equal(auth.isLoggedIn, true);
  assert.equal(auth.user?.userId, "USERA");
});

test("真实路由守卫：网关仍未登录时离开登录页会弹回登录页，且不循环", async () => {
  reset({
    "/api/auth/me": { status: 401, body: { error: "未登录或登录态已过期", code: "UNAUTHORIZED", retryable: false } },
  });
  const { createRouter, createMemoryHistory } = await import("vue-router");
  const { createLoginGateGuard } = await import("../src/router/authGuard");
  const auth = useAuthStore();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: { render: () => null } },
      { path: "/login", name: "login", component: { render: () => null } },
    ],
  });
  router.beforeEach(createLoginGateGuard(() => auth));
  await router.push({ name: "home" });
  assert.equal(router.currentRoute.value.name, "login", "未登录进入应用 → 登录页");
  const meCalls = () => fetchCalls.filter((c) => c.url === "/api/auth/me").length;
  const before = meCalls();
  assert.equal(before, 1);
  await router.push({ name: "home" });
  assert.equal(router.currentRoute.value.name, "login", "仍未登录 → 弹回登录页");
  // Deterministic: drain the microtask queue. No timer — one would let this file's later cases overlap
  // the earlier ones (some of them swap globalThis.fetch), which is not the behaviour under test.
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  assert.equal(meCalls(), before + 1, "一次离开登录页的动作只重校验一次，之后不再自动重试");
  assert.equal(auth.isLoggedIn, false);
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

test("main.ts 的 401 处理器接入后：/me 重校验遇到 401 不会形成 /me → 401 → /me 循环", async () => {
  // 与 main.ts 相同的接线：认证开启时任意 401 → onUnauthorized。/me 自身的 401 也会走这条处理器。
  reset({
    "/api/auth/me": { status: 401, body: { error: "未登录或登录态已过期", code: "UNAUTHORIZED", retryable: false } },
  });
  const { setUnauthorizedHandler } = await import("../src/api");
  const auth = useAuthStore();
  setUnauthorizedHandler(() => { if (auth.authEnabled) auth.onUnauthorized(); });
  try {
    await auth.ensureLoaded();
    assert.equal(auth.authEnabled, true);
    assert.equal(auth.isLoggedIn, false);
    const meCalls = () => fetchCalls.filter((c) => c.url === "/api/auth/me").length;
    assert.equal(meCalls(), 1);
    // 用户动作触发重校验：/me 仍是 401 → 处理器再次 onUnauthorized，但不得再排入新的 /me。
    auth.retryAfterUnauthorized();
    await auth.ensureLoaded();
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    assert.equal(meCalls(), 2, "重校验的 401 不会自我繁殖");
    assert.equal(auth.isLoggedIn, false);
    // 守卫随后每次导航都只读到既有结论，不再发请求。
    await auth.ensureLoaded();
    assert.equal(meCalls(), 2);
  } finally { setUnauthorizedHandler(null); }
});

// ---- /me 得不到回答（5xx / 网络错误）不是"认证关闭"的结论 ----
// 只有服务端的回答才能说明认证开关：200 {authEnabled:false}，或 404（该部署根本没有认证面）。
// 反向代理替一个已宕的后端回 502/503 时，把它当成"关闭"会让用户落进应用页，随后每个请求 401，
// 而这个结论直到手动刷新前都不会被重新审视。所以这类情况保持"未决"：loaded=false、error 说明
// 发生了什么、下次导航再问一次。导航是用户动作，不加定时器。

function meCalls(): number {
  return fetchCalls.filter((c) => c.url === "/api/auth/me").length;
}

test("/me=503：不把认证判成关闭，isLoggedIn 不成为永久的 false 结论，error 暴露原因", async () => {
  reset({
    "/api/auth/me": { status: 503, body: { error: "Service Unavailable", code: "UPSTREAM_UNAVAILABLE", retryable: true } },
  });
  const auth = useAuthStore();
  await auth.ensureLoaded();
  // 决策未完成，而不是"已完成：关闭"。
  assert.equal(auth.loaded, false, "503 不是结论，loaded 不得置为 true");
  assert.equal(auth.isLoggedIn, false);
  // 对照：真正的"认证关闭"会给出一个已登录的本地用户；503 不会伪造这个用户。
  assert.equal(auth.user, null);
  assert.deepEqual(auth.error, { status: 503, code: "UPSTREAM_UNAVAILABLE" });
});

test("/me=503 后再次导航会重试一次；恢复后按真实回答落定，并清掉 error", async () => {
  let healthy = false;
  reset({ "/api/auth/me": { status: 0, body: null } });
  routes.set("/api/auth/me", () => healthy
    ? { status: 200, body: { authEnabled: true, user: { userId: "USERA", username: "USERA", displayName: "用户A" } } }
    : { status: 503, body: { error: "Service Unavailable", code: "UPSTREAM_UNAVAILABLE", retryable: true } });
  const { createRouter, createMemoryHistory } = await import("vue-router");
  const { createLoginGateGuard } = await import("../src/router/authGuard");
  const auth = useAuthStore();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: { render: () => null } },
      { path: "/settings", name: "settings", component: { render: () => null } },
    ],
  });
  router.beforeEach(createLoginGateGuard(() => auth));

  await router.push({ name: "home" });
  assert.equal(meCalls(), 1);
  assert.equal(auth.loaded, false);
  assert.equal(auth.isLoggedIn, false);

  // 仍然是 503：每次导航重试一次，结论继续悬着。
  await router.push({ name: "settings" });
  assert.equal(meCalls(), 2, "一次导航重试一次 /me");
  assert.equal(auth.loaded, false);
  assert.equal(auth.isLoggedIn, false);

  // 没有导航就没有请求：没有定时器，不会自己转。
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  assert.equal(meCalls(), 2);

  // 后端恢复：下一次导航得到回答，按回答落定。
  healthy = true;
  await router.push({ name: "home" });
  assert.equal(meCalls(), 3);
  assert.equal(auth.loaded, true);
  assert.equal(auth.authEnabled, true);
  assert.equal(auth.isLoggedIn, true);
  assert.equal(auth.user?.userId, "USERA");
  assert.equal(auth.error, null);
  // 落定之后再次导航不再请求。
  await router.push({ name: "settings" });
  assert.equal(meCalls(), 3);
});

test("对照 /me=200 {authEnabled:false}：判为关闭并落定，error 为空，不再重试", async () => {
  reset({
    "/api/auth/me": { status: 200, body: { authEnabled: false, user: { userId: "fixture-os-account", username: "fixture-os-account", displayName: "本地用户" } } },
  });
  const { createRouter, createMemoryHistory } = await import("vue-router");
  const { createLoginGateGuard } = await import("../src/router/authGuard");
  const auth = useAuthStore();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: { render: () => null } },
      { path: "/settings", name: "settings", component: { render: () => null } },
    ],
  });
  router.beforeEach(createLoginGateGuard(() => auth));
  await router.push({ name: "home" });
  assert.equal(auth.authEnabled, false);
  assert.equal(auth.loaded, true);
  assert.equal(auth.isLoggedIn, true);
  assert.equal(auth.error, null);
  await router.push({ name: "settings" });
  await router.push({ name: "home" });
  assert.equal(meCalls(), 1, "认证关闭是服务端的明确回答，落定后不再重试");
});

test("/me=404：该部署没有认证面，按关闭落定且不再重试", async () => {
  reset({ "/api/auth/me": { status: 404, body: { error: "Cannot GET /api/auth/me", code: "" } } });
  const auth = useAuthStore();
  await auth.ensureLoaded();
  await auth.ensureLoaded();
  assert.equal(auth.authEnabled, false);
  assert.equal(auth.loaded, true, "404 是明确的'没部署认证'，这是一个结论");
  assert.equal(auth.error, null);
  assert.equal(meCalls(), 1);
});

test("网络错误（请求根本没完成）：与 5xx 同样保持未决，error.status=0，下次再问", async () => {
  reset({});
  const previousFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (async () => { attempts++; throw new TypeError("Failed to fetch"); }) as typeof fetch;
  try {
    const auth = useAuthStore();
    await auth.ensureLoaded();
    assert.equal(auth.loaded, false);
    assert.equal(auth.authEnabled, false);
    assert.equal(auth.isLoggedIn, false);
    assert.deepEqual(auth.error, { status: 0, code: "" });
    assert.equal(attempts, 1);
    // 再问一次（导航触发），而不是把这个结论缓存下来。
    await auth.ensureLoaded();
    assert.equal(auth.loaded, false);
    assert.equal(attempts, 2, "下次调用重新发起请求");
  } finally { globalThis.fetch = previousFetch; }
});

test("并发的 ensureLoaded 在 503 下合并为一次请求，且都看到未决状态", async () => {
  reset({
    "/api/auth/me": { status: 503, body: { error: "Service Unavailable", code: "UPSTREAM_UNAVAILABLE", retryable: true } },
  });
  const auth = useAuthStore();
  await Promise.all([auth.ensureLoaded(), auth.ensureLoaded(), auth.ensureLoaded()]);
  assert.equal(meCalls(), 1, "在途请求合并");
  assert.equal(auth.loaded, false);
  // 在途合并结束后，下一次调用会重新发起，而不是沿用那个未完成的 promise。
  await auth.ensureLoaded();
  assert.equal(meCalls(), 2);
});
