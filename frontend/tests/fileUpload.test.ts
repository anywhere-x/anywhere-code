import assert from "node:assert/strict";
import test from "node:test";
import { files, setUnauthorizedHandler } from "../src/api/index.ts";
import { adoptUserScope } from "../src/utils/userScope.ts";

test("原字节上传保留PNG/ZIP/UTF8特殊字节与文件寻址，文本save保持UTF8语义", async (t) => {
  const requests: FormData[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(init.body as FormData); return new Response("{}");
  });
  const payloads = [new Uint8Array([0x89,0x50,0x4e,0x47,0,0xff]), new Uint8Array([0x50,0x4b,3,4,0,0x80,0xff]), new TextEncoder().encode("中文\u0000é😀\n")];
  for (const [i, bytes] of payloads.entries()) {
    await files.upload({ deviceId: "remote", path: `/work/file-${i}` }, new Blob([bytes]), true);
    const form = requests.at(-1)!; const uploaded = form.get("file") as File;
    assert.deepEqual(new Uint8Array(await uploaded.arrayBuffer()), bytes);
    assert.equal(uploaded.name, `file-${i}`); assert.equal(form.get("path"), `/work/file-${i}`);
    assert.equal(form.get("deviceId"), "remote"); assert.equal(form.get("overwrite"), "true");
  }
  await files.save({ deviceId: "local", path: "/text.txt" }, "中文\u0000😀", false);
  assert.equal(await (requests.at(-1)!.get("file") as File).text(), "中文\u0000😀");
  assert.equal(requests.at(-1)!.get("overwrite"), "false");
});
test("原字节上传沿用401与API错误，不伪造成功", async (t) => {
  let unauthorized = 0; setUnauthorizedHandler(() => { unauthorized++; }); t.after(() => setUnauthorizedHandler(null));
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ error: "upload denied", code: "UNAUTHORIZED" }), { status: 401 }));
  await assert.rejects(files.upload({ deviceId: "local", path: "/a.bin" }, new Blob([new Uint8Array([0xff])])), /upload denied/);
  assert.equal(unauthorized, 1);
});
test("原字节上传JSON响应体仍受发起账号保护", async (t) => {
  adoptUserScope("upload-a"); let release!: () => void, started!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; }); const start = new Promise<void>((resolve) => { started = resolve; });
  t.mock.method(globalThis, "fetch", async () => { const response = new Response("{}"); response.json = async () => { started(); await gate; return {}; }; return response; });
  const upload = files.upload({ deviceId: "local", path: "/a.bin" }, new Blob(["bytes"]));
  const rejected = assert.rejects(upload, { name: "AbortError" }); await start; adoptUserScope("upload-b"); release(); await rejected;
});
