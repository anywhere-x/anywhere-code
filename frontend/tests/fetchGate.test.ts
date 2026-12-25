/**裸 fetch 门禁：src/ 内对 fetch( 的直接调用只允许出现在白名单。
 *
 * 统一请求建立原语是 api/index.ts 的 authedFetch（Authorization 头注入 +
 * 401 统一触发未认证回调）。转发式认证开启时，任何绕开它的裸 fetch 都会
 * 产生「凭据过期即静默失败、401 不可见」的盲区（文件预览空白、下载失败
 * 无提示等真机症状）。白名单：
 * - api/index.ts：authedFetch 实现本体（唯一直连全局 fetch 的位置）。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const srcRoot = fileURLToPath(new URL("../src/", import.meta.url));

const ALLOWED_FILES = new Set(["api/index.ts"]);

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (/\.(ts|vue)$/.test(entry.name)) yield full;
  }
}

test("src/ 内不允许白名单外的裸 fetch 调用（统一走 authedFetch）", async () => {
  const offenders: string[] = [];
  for await (const file of walk(srcRoot)) {
    const rel = relative(srcRoot, file).split("\\").join("/");
    const source = await readFile(file, "utf8");
    // 去掉 authedFetch 标识后再找裸 fetch( 调用。
    const stripped = source.replace(/authedFetch/g, "X");
    const lineMatches = [...stripped.matchAll(/\bfetch\s*\(/g)];
    if (lineMatches.length && !ALLOWED_FILES.has(rel)) {
      offenders.push(`${rel} × ${lineMatches.length}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "以下文件绕开了 authedFetch 直接裸 fetch——凭据与 401 语义会缺失，" +
      "请改经 api/index.ts 的 authedFetch（流式/SSE/上传形态同样支持）：" +
      offenders.join("; "),
  );
});
