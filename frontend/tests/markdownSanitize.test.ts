/**
 * Markdown 渲染管线消毒判定测试：on* 事件属性剥离 + URL 型属性 scheme 白名单。
 * （DOM 子树消毒 markdownSanitize 的行为级回归在 tests/browser 的 XSS 门禁用例覆盖。）
 */
import assert from "node:assert/strict";
import test from "node:test";
import { isEventAttributeName, isSafeUrlValue } from "../src/utils/markdownSanitize";

test("isEventAttributeName：on* 内联事件一律命中", () => {
  for (const name of ["onclick", "onerror", "onmouseover", "onbegin", "ONLOAD", " onblur "]) {
    assert.equal(isEventAttributeName(name), true, name);
  }
});

test("isEventAttributeName：非事件属性不命中", () => {
  for (const name of ["class", "href", "data-text", "srcset", "on", "once-named", "on:hover"]) {
    assert.equal(isEventAttributeName(name), false, name);
  }
});

test("isEventAttributeName：纯字母 on* 前缀宁可误剥（如 onlyattr）也不漏剥", () => {
  // 误剥无害（属性本就不执行）、漏剥致命（onerror 执行）——策略取过剥离。
  assert.equal(isEventAttributeName("onlyattr"), true);
  assert.equal(isEventAttributeName("ontrack"), true);
});

test("isSafeUrlValue：href 白名单 http/https/mailto + 相对/锚点", () => {
  for (const value of ["https://a.com/x", "http://a.com", "mailto:a@b.c", "/rel/path", "#anchor", "//cdn.a.com/x", ""]) {
    assert.equal(isSafeUrlValue(value, "href"), true, value);
  }
});

test("isSafeUrlValue：href 拒绝 javascript:/data:/vbscript:/file:", () => {
  for (const value of [
    "javascript:alert(1)",
    " javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,<script>1</script>",
    "vbscript:x",
    "file:///etc/passwd",
  ]) {
    assert.equal(isSafeUrlValue(value, "href"), false, value);
  }
});

test("isSafeUrlValue：src 允许 http(s) 与位图 data:image，拒绝 svg/html data 与脚本 scheme", () => {
  assert.equal(isSafeUrlValue("https://a.com/i.png", "src"), true);
  assert.equal(isSafeUrlValue("data:image/png;base64,AAAA", "src"), true);
  assert.equal(isSafeUrlValue("data:image/webp;base64,AAAA", "src"), true);
  // SVG data URI 可携带脚本，text/html data 可直接执行——均不放行。
  assert.equal(isSafeUrlValue("data:image/svg+xml;base64,PHN2Zz4=", "src"), false);
  assert.equal(isSafeUrlValue("data:text/html,<b>", "src"), false);
  assert.equal(isSafeUrlValue("javascript:alert(1)", "src"), false);
  assert.equal(isSafeUrlValue("mailto:a@b.c", "src"), false);
});

test("isSafeUrlValue：action/formaction 等表单 URL 也按白名单校验", () => {
  assert.equal(isSafeUrlValue("https://a.com/submit", "action"), true);
  assert.equal(isSafeUrlValue("javascript:alert(1)", "formaction"), false);
  assert.equal(isSafeUrlValue("javascript:alert(1)", "poster"), false);
});
