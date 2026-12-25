/**
 * SVG 预览 blob URL 工具测试：img 上下文渲染（不执行脚本）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createSvgObjectUrl } from "../src/utils/svgPreview";

test("createSvgObjectUrl 返回 blob: URL，可 revoke", () => {
  const raw = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>`;
  const url = createSvgObjectUrl(raw);
  assert.ok(url.startsWith("blob:"));
  // 脚本保留在原始数据中（由 img 上下文保证不执行），revoke 不抛错。
  assert.doesNotThrow(() => URL.revokeObjectURL(url));
});
