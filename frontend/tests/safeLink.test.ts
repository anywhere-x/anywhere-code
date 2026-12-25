/**
 * renderSafeLink 安全行为测试：转义 + scheme 白名单。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { renderSafeLink, isSafeHref, escapeHtml } from "../src/utils/safeLink";

test("escapeHtml 转义属性注入字符", () => {
  assert.equal(escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
});

test("安全 scheme 原样保留并新标签打开", () => {
  assert.equal(
    renderSafeLink("https://example.com/a?b=1", "example"),
    `<a href="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer">example</a>`,
  );
  assert.equal(
    renderSafeLink("mailto:a@b.c", "mail"),
    `<a href="mailto:a@b.c" target="_blank" rel="noopener noreferrer">mail</a>`,
  );
});

test("javascript: 等危险 scheme 替换为惰性占位（不产生导航）", () => {
  const out = renderSafeLink("javascript:alert(1)", "click");
  assert.match(out, /^<a href="javascript:void 0"/);
  // 占位不得以 # 开头：hash 路由下 '#' 会被当成首页路由导航，把整个应用踢回首页。
  assert.ok(!out.includes('href="#'));
  assert.ok(isSafeHref("https://x") && !isSafeHref("javascript:alert(1)"));
  assert.ok(!isSafeHref("data:text/html,<b>"));
  assert.ok(!isSafeHref("vbscript:x"));
});

test("href 与 text 均被转义，无法逃逸属性/注入标签", () => {
  const out = renderSafeLink(`https://x/" onmouseover="alert(1)`, `<img src=x onerror=alert(1)>`);
  assert.ok(!out.includes('" onmouseover="alert(1)"'));
  assert.ok(!out.includes("<img"));
  assert.ok(out.includes("&lt;img"));
});
