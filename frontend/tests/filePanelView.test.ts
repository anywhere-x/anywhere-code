/**
 * 文件面板呈现判定：切换按钮归属、编辑器与 html 预览的互斥关系。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  hasPreviewToggle,
  opensInBrowser,
  panelShowsEditor,
  panelShowsHtmlPreview,
} from "../src/utils/filePanelView.ts";

test("编辑/预览切换只给 markdown 与 svg", () => {
  assert.equal(hasPreviewToggle("markdown"), true);
  assert.equal(hasPreviewToggle("svg"), true);
  // html 不做切换：面板里恒为编辑态
  assert.equal(hasPreviewToggle("html"), false);
  assert.equal(hasPreviewToggle("editable"), false);
  assert.equal(hasPreviewToggle("image"), false);
  assert.equal(hasPreviewToggle("binary"), false);
});

test("「在浏览器里打开」只对 html 文档给出", () => {
  assert.equal(opensInBrowser("html"), true);
  assert.equal(opensInBrowser("markdown"), false);
  assert.equal(opensInBrowser("svg"), false);
  assert.equal(opensInBrowser("editable"), false);
});

test("编辑器：html 恒编辑器（预览态对它无效）", () => {
  // 历史遗留 previewing=true 也不会把 html 变成预览
  assert.equal(panelShowsEditor("html", true, false), true);
  assert.equal(panelShowsEditor("html", false, false), true);
  assert.equal(panelShowsEditor("editable", true, false), true);
  assert.equal(panelShowsEditor("markdown", false, false), true);
  assert.equal(panelShowsEditor("markdown", true, false), false);
  assert.equal(panelShowsEditor("svg", false, false), true);
  assert.equal(panelShowsEditor("svg", true, false), false);
});

test("只读：不渲染编辑器，html 退化为沙箱 iframe 预览", () => {
  assert.equal(panelShowsEditor("html", false, true), false);
  assert.equal(panelShowsEditor("editable", false, true), false);
  assert.equal(panelShowsHtmlPreview("html", true), true);
  // 非只读的 html 走编辑器，不走 iframe
  assert.equal(panelShowsHtmlPreview("html", false), false);
  assert.equal(panelShowsHtmlPreview("markdown", true), false);
});
