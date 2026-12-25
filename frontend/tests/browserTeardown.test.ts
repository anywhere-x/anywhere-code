import assert from "node:assert/strict";
import test from "node:test";
import {
  browserCallShouldToast,
  isBenignBrowserTeardownError,
} from "../src/composables/browserTeardown.ts";

test("关闭竞态不弹顶部错误", () => {
  assert.equal(browserCallShouldToast(new Error("ERR_ABORTED (-3)")), false);
  assert.equal(browserCallShouldToast(new Error("Object has been destroyed")), false);
  assert.equal(browserCallShouldToast(new Error("webContents is destroyed")), false);
  assert.equal(browserCallShouldToast(new Error("Render frame was disposed")), false);
  assert.equal(
    browserCallShouldToast(new Error("导航失败: Object has been destroyed")),
    false,
  );
  assert.equal(isBenignBrowserTeardownError("ERR_ABORTED"), true);
});

test("打不开的网址和沙箱拒绝仍然提示", () => {
  assert.equal(browserCallShouldToast(new Error("ERR_NAME_NOT_RESOLVED")), true);
  assert.equal(
    browserCallShouldToast(new Error("导航失败: ERR_CONNECTION_REFUSED")),
    true,
  );
  assert.equal(browserCallShouldToast(new Error("仅支持 http/https 地址")), true);
  assert.equal(
    browserCallShouldToast(new Error("访问 evil.test 被沙箱网络策略拦截")),
    true,
  );
});
