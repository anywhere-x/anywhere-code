import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isBenignBrowserTeardownError } from "../src/browser/teardown";

describe("isBenignBrowserTeardownError", () => {
  it("中止导航和对象已销毁是良性结束", () => {
    assert.equal(isBenignBrowserTeardownError(new Error("ERR_ABORTED (-3)")), true);
    assert.equal(
      isBenignBrowserTeardownError(new Error("Object has been destroyed")),
      true,
    );
    assert.equal(
      isBenignBrowserTeardownError(new Error("webContents is destroyed")),
      true,
    );
    assert.equal(
      isBenignBrowserTeardownError(new Error("Render frame was disposed")),
      true,
    );
    assert.equal(
      isBenignBrowserTeardownError(new Error("导航失败: Object has been destroyed")),
      true,
    );
  });

  it("真实打开失败不是良性销毁", () => {
    assert.equal(
      isBenignBrowserTeardownError(new Error("ERR_NAME_NOT_RESOLVED")),
      false,
    );
    assert.equal(
      isBenignBrowserTeardownError(new Error("导航失败: ERR_CONNECTION_REFUSED")),
      false,
    );
    assert.equal(
      isBenignBrowserTeardownError(new Error("仅支持 http/https 地址")),
      false,
    );
    assert.equal(
      isBenignBrowserTeardownError(new Error("访问 evil.test 被沙箱网络策略拦截")),
      false,
    );
  });
});
