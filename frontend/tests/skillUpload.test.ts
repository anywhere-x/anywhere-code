/**
 * 技能上传的边界：超限由后端以 413 FILE_TOO_LARGE 的 JSON 拒绝，前端原样转成 ApiError；
 * 中间层（网关）自行拒绝时返回的不是 JSON，这时给一条点名状态码的可读错误，而不是泛泛的
 * "请求失败"，也不把一页 HTML 当成技能返回。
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

const { skillsApi, ApiError, SKILL_UPLOAD_LIMIT_BYTES } = await import("../src/api/index.ts");

const file = () => new File(["# skill"], "big.zip", { type: "application/zip" });

test("前后端的上限是同一个数：100 MiB", () => {
  assert.equal(SKILL_UPLOAD_LIMIT_BYTES, 100 * 1024 * 1024);
});

test("后端 413 JSON 错误：保留后端文案与 code，不吞成泛泛的请求失败", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(
    JSON.stringify({ error: "文件超出上传大小限制（100MB）", code: "FILE_TOO_LARGE", retryable: false }),
    { status: 413, headers: { "Content-Type": "application/json" } },
  ));
  await assert.rejects(skillsApi.upload("big", file()), (err: unknown) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 413);
    assert.equal(err.code, "FILE_TOO_LARGE");
    assert.equal(err.message, "文件超出上传大小限制（100MB）");
    return true;
  });
});

test("网关返回非 JSON 的错误页：给一条点名状态码的可读错误，不带 HTML", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(
    "<html><body><h1>413 Request Entity Too Large</h1></body></html>",
    { status: 413, headers: { "Content-Type": "text/html" } },
  ));
  await assert.rejects(skillsApi.upload("big", file()), (err: unknown) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 413);
    assert.equal(err.message, "上传失败: 服务端返回 413，且不是 JSON 响应");
    assert.equal(err.retryable, false);
    assert.equal(err.code, "", "服务端没有给出信封，就没有它命名的 code");
    assert.equal(err.message.includes("html"), false);
    return true;
  });
});

test("网关 5xx 非 JSON：同一条可读错误，且标为可重试", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("Bad Gateway", { status: 502 }));
  await assert.rejects(skillsApi.upload("big", file()), (err: unknown) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 502);
    assert.equal(err.message, "上传失败: 服务端返回 502，且不是 JSON 响应");
    assert.equal(err.retryable, true);
    assert.equal(err.code, "");
    return true;
  });
});

test("成功状态但不是 JSON：明确报协议错误，不把响应体当成技能返回", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("<html>ok?</html>", { status: 200 }));
  await assert.rejects(skillsApi.upload("big", file()), (err: unknown) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.code, "INVALID_RESPONSE");
    assert.equal(err.retryable, false);
    return true;
  });
});

test("正常的 JSON 错误与成功响应不受影响", async (t) => {
  const skill = { name: "demo", state_key: "product/demo", description: "", version: null, source: "local", discovered_from: null, location: { deviceId: "product-host", path: "/skills/demo" }, editable: true, enabled: true };
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(skill), { status: 200, headers: { "Content-Type": "application/json" } }));
  assert.deepEqual(await skillsApi.upload("demo", file()), skill);
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ error: "invalid skill", code: "INVALID_SKILL" }), { status: 400 }));
  await assert.rejects(skillsApi.upload("demo", file()), { message: "invalid skill", status: 400, code: "INVALID_SKILL" } as never);
});
