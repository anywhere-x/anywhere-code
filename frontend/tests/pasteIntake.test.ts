import assert from "node:assert/strict";
import test from "node:test";

import { planPasteIntake } from "../src/utils/pasteIntake.ts";

const image = (name: string, type: string) => ({ name, type });

test("白名单位图进图片管线，不插文件链接", () => {
  const plan = planPasteIntake([image("shot.png", "image/png")]);
  assert.equal(plan.images.length, 1);
  assert.deepEqual(plan.localFiles, []);
  assert.deepEqual(plan.unplaceable, []);
});

test("SVG 不按 image/* 前缀分流：有本地路径时插成文件链接", () => {
  const plan = planPasteIntake(
    [image("logo.svg", "image/svg+xml")],
    [{ path: "/Users/me/assets/logo.svg", isDir: false }],
  );
  assert.deepEqual(plan.images, []);
  assert.deepEqual(plan.localFiles, [{ path: "/Users/me/assets/logo.svg", isDir: false }]);
  assert.deepEqual(plan.unplaceable, []);
});

test("其它非图片文件同样走文件链接（含目录）", () => {
  const plan = planPasteIntake(
    [image("报告.pdf", "application/pdf"), image("assets", "")],
    [
      { path: "/Users/me/报告.pdf", isDir: false },
      { path: "/Users/me/assets", isDir: true },
    ],
  );
  assert.deepEqual(plan.images, []);
  assert.deepEqual(plan.localFiles, [
    { path: "/Users/me/报告.pdf", isDir: false },
    { path: "/Users/me/assets", isDir: true },
  ]);
});

test("图片与其它文件混合粘贴：图片进管线，其余插链接", () => {
  const plan = planPasteIntake(
    [image("a.png", "image/png"), image("b.svg", "image/svg+xml")],
    [
      { path: "/tmp/a.png", isDir: false },
      { path: "/tmp/b.svg", isDir: false },
    ],
  );
  assert.deepEqual(plan.images.map((f) => f.name), ["a.png"]);
  assert.deepEqual(plan.localFiles.map((f) => f.path), ["/tmp/b.svg"]);
  assert.deepEqual(plan.unplaceable, []);
});

test("纯浏览器环境（无磁盘路径）下 SVG 无法落地，交给调用方提示", () => {
  const plan = planPasteIntake([image("logo.svg", "image/svg+xml")]);
  assert.deepEqual(plan.images, []);
  assert.deepEqual(plan.localFiles, []);
  assert.deepEqual(plan.unplaceable.map((f) => f.name), ["logo.svg"]);
});

test("路径数量与文件数不一致时按文件名对齐", () => {
  const plan = planPasteIntake(
    [image("x.txt", "text/plain"), image("y.svg", "image/svg+xml")],
    [{ path: "/tmp/y.svg", isDir: false }],
  );
  assert.deepEqual(plan.images, []);
  assert.deepEqual(plan.localFiles.map((f) => f.path), ["/tmp/y.svg"]);
  assert.deepEqual(plan.unplaceable.map((f) => f.name), ["x.txt"]);
});

test("空粘贴不产生任何落点", () => {
  assert.deepEqual(planPasteIntake([]), { images: [], localFiles: [], unplaceable: [] });
});
