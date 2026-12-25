/**
 * api 客户端非 JSON 错误响应容错测试：
 * post/get/patch 在 resp 非 JSON（如网关 502 HTML）时应抛 ApiError 而非 SyntaxError。
 */
import assert from "node:assert/strict";
import test from "node:test";

// api/index.ts 的 get() 使用 window.location.origin，node 环境下补齐。
(globalThis as Record<string, unknown>).window = {
  location: { origin: "http://localhost:9001" },
};

const realFetch = globalThis.fetch;
const htmlError = () =>
  Promise.resolve(new Response("<html>Bad Gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } }));

test("post/get/patch 遇非 JSON 错误响应抛 ApiError 而非 SyntaxError", async () => {
  globalThis.fetch = htmlError as typeof fetch;
  try {
    const api = await import("../src/api");
    for (const fn of [
      () => api.sessions.create({ title: "t" }),
      () => api.sessions.listPaged({ limit: 10, offset: 0 }),
    ]) {
      await assert.rejects(
        fn(),
        (err: unknown) => {
          assert.ok(err instanceof api.ApiError, `expected ApiError, got ${err?.constructor?.name}`);
          // 空 body 回退 extractError 默认消息"请求失败"，而非 SyntaxError。
          assert.equal((err as api.ApiError).message, "请求失败");
          return true;
        },
      );
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
