/**
 * api 客户端的 401 面：任何 401 在抛出 ApiError 前触发全局未认证回调（回调异常不吞原始错误）；
 * 非 401 不触发；401 后响应体读取期间切换用户域，旧响应体失效。
 * 请求不再注入任何凭据（产品暂无登录）。
 */
import assert from "node:assert/strict";
import test from "node:test";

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
let nextResponse: () => Response = () => new Response(JSON.stringify({ ok: true }), { status: 200 });
(globalThis as Record<string, unknown>).fetch = async (url: unknown, init?: RequestInit) => {
  fetchCalls.push({ url: String(url), init });
  return nextResponse();
};

const api = await import("../src/api");

test.beforeEach(() => {
  fetchCalls.length = 0;
  storage.clear();
  api.setUnauthorizedHandler(null);
});

test("请求不携带 Authorization 头", async () => {
  nextResponse = () => new Response(JSON.stringify({ items: [] }), { status: 200 });
  await api.sessions.listPaged({ limit: 1, offset: 0 });
  const headers = fetchCalls[0].init?.headers as Record<string, string>;
  assert.equal(headers.Authorization, undefined);
});

test("401 响应触发全局回调且仍抛 ApiError(401)", async () => {
  let handled = 0;
  api.setUnauthorizedHandler(() => {
    handled += 1;
  });
  nextResponse = () =>
    new Response(
      JSON.stringify({ error: "未登录或登录态已过期", code: "UNAUTHORIZED", retryable: false }),
      { status: 401 },
    );
  await assert.rejects(
    () => api.sessions.listPaged({ limit: 1, offset: 0 }),
    (err: unknown) => {
      const apiErr = err as { status?: number; code?: string };
      assert.equal(apiErr.status, 401);
      assert.equal(apiErr.code, "UNAUTHORIZED");
      return true;
    },
  );
  assert.equal(handled, 1);
});

test("回调抛异常不吞原始 ApiError", async () => {
  api.setUnauthorizedHandler(() => {
    throw new Error("handler boom");
  });
  nextResponse = () =>
    new Response(JSON.stringify({ error: "未登录", code: "UNAUTHORIZED" }), { status: 401 });
  await assert.rejects(
    () => api.sessions.listPaged({ limit: 1, offset: 0 }),
    (err: unknown) => {
      assert.equal((err as { status?: number }).status, 401);
      return true;
    },
  );
});

test("非 401 响应不触发回调", async () => {
  let handled = 0;
  api.setUnauthorizedHandler(() => {
    handled += 1;
  });
  nextResponse = () =>
    new Response(JSON.stringify({ error: "会话不存在" }), { status: 404 });
  await assert.rejects(() => api.sessions.listPaged({ limit: 1, offset: 0 }));
  assert.equal(handled, 0);
});

test("技能上传：FormData 形状保持，401 清态与结构化/网关错误保持 API 语义", async () => {
  let handled = 0;
  api.setUnauthorizedHandler(() => { handled++; });
  const file = new File(["# skill"], "example.md", { type: "text/markdown" });
  nextResponse = () => new Response(JSON.stringify({ name: "example", enabled: true }), { status: 200 });
  assert.deepEqual(await api.skillsApi.upload("example", file), { name: "example", enabled: true });
  const request = fetchCalls[0];
  assert.equal(request.url, "/api/skills/upload");
  assert.equal(request.init?.method, "POST");
  assert.equal(new Headers(request.init?.headers).has("Content-Type"), false);
  const form = request.init?.body as FormData;
  assert.equal(form.get("name"), "example");
  assert.equal((form.get("file") as File).name, "example.md");
  assert.equal(await (form.get("file") as File).text(), "# skill");
  for (const [status, body, message, code] of [
    [401, JSON.stringify({ error: { code: "UNAUTHORIZED", message: "请重新登录" } }), "请重新登录", "UNAUTHORIZED"],
    [400, JSON.stringify({ error: { code: "INVALID_SKILL", message: "无效技能", retryable: false } }), "无效技能", "INVALID_SKILL"],
    // 网关非 JSON → 可读错误：中间层自行拒绝时返回的不是产品的 JSON 信封，这时点名状态码，
    // 而不是把它吞成泛泛的"请求失败"（曾经如此，已修）。
    [502, "<html>gateway unavailable</html>", "上传失败: 服务端返回 502，且不是 JSON 响应", ""],
  ] as const) {
    nextResponse = () => new Response(body, { status });
    await assert.rejects(() => api.skillsApi.upload("example", file), (error: unknown) => {
      assert.ok(error instanceof api.ApiError);
      assert.equal(error.status, status);
      assert.equal(error.message, message);
      assert.equal(error.code, code);
      return true;
    });
  }
  assert.equal(handled, 1);
});

test("401已清理A后读取响应体期间切到B，旧响应体失效而非再交付A错误", async () => {
  const { clearUserScope } = await import("../src/utils/userScope");
  let release!: () => void, reading!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const bodyStarted = new Promise<void>((done) => { reading = done; });
  nextResponse = () => ({ status: 401, ok: false, json: async () => { reading(); await gate; return { error: "A的私人错误" }; } }) as Response;
  api.setUnauthorizedHandler(clearUserScope);
  const request = api.sessions.list();
  const rejected = assert.rejects(request, { name: "AbortError" });
  await bodyStarted;
  clearUserScope(); // B接管时，A的响应头已经处理过，响应体仍在途。
  release(); await rejected;
});
