import assert from "node:assert/strict";
import test from "node:test";
import {
  isUnschemedAbsolutePath,
  normalizeBrowserAddress,
  normalizeFileDeviceUrl,
} from "../src/composables/browserNavigableUrl.ts";

test("本机绝对路径原样留给浏览器判断，不补成 https", () => {
  assert.equal(isUnschemedAbsolutePath("/tmp/a.html"), true);
  assert.equal(normalizeBrowserAddress("/tmp/a.html"), "/tmp/a.html");
  assert.equal(normalizeBrowserAddress("/tmp/a.htm?x=1"), "/tmp/a.htm?x=1");
  assert.equal(normalizeBrowserAddress("C:/pages/a.html"), "C:/pages/a.html");
  assert.equal(normalizeBrowserAddress("/tmp/a.pdf"), "/tmp/a.pdf");
  assert.equal(normalizeBrowserAddress("/tmp/notes"), "/tmp/notes");
});

test("普通网址仍补 https，已有协议的地址原样返回", () => {
  assert.equal(isUnschemedAbsolutePath("example.com"), false);
  assert.equal(normalizeBrowserAddress("example.com"), "https://example.com");
  assert.equal(normalizeBrowserAddress("https://example.com/a.html"), "https://example.com/a.html");
  assert.equal(normalizeBrowserAddress("file:///tmp/a.html"), "file:///tmp/a.html");
});

test("文件引用形态的本机地址去掉设备 host，片段与查询串保留", () => {
  assert.equal(
    normalizeFileDeviceUrl("file://local/Users/x/walkthrough/index.html#/act2/2"),
    "file:///Users/x/walkthrough/index.html#/act2/2",
  );
  assert.equal(
    normalizeBrowserAddress("file://local/tmp/a.html?x=1"),
    "file:///tmp/a.html?x=1",
  );
  assert.equal(normalizeFileDeviceUrl("file://local"), "file:///");
  assert.equal(normalizeFileDeviceUrl("file://local?a.html"), "file:///?a.html");
});

test("远端设备与普通 URL 不做 host 改写", () => {
  assert.equal(
    normalizeFileDeviceUrl("file://remote-dev/tmp/a.html"),
    "file://remote-dev/tmp/a.html",
  );
  assert.equal(normalizeFileDeviceUrl("https://example.com/a"), "https://example.com/a");
  assert.equal(normalizeFileDeviceUrl("/tmp/a.html"), "/tmp/a.html");
  // 本地目录名恰好叫 local 也不误伤：host 位之后的路径不受影响
  assert.equal(normalizeFileDeviceUrl("file:///local/a.html"), "file:///local/a.html");
});
