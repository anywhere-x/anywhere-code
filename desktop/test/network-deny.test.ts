import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { WebContents } from "electron";
import { installNavigationDenyGuard } from "../src/browser/network-deny";
import { pageMayNavigateTo } from "../src/browser/navigableUrl";

function fixture(currentUrl = "https://example.com/") {
  const events = new EventEmitter();
  let open!: (details: { url: string }) => { action: string };
  const wc = Object.assign(events, {
    setWindowOpenHandler(handler: typeof open) { open = handler; },
  }) as unknown as WebContents;
  const blocked: Array<{ url: string; pattern: string; cause: "document" }> = [];
  const opened: string[] = [];
  installNavigationDenyGuard(wc, {
    onBlocked: (info) => blocked.push(info),
    getCurrentUrl: () => currentUrl,
    mayNavigate: pageMayNavigateTo,
    openInPage: (url) => opened.push(url),
  });
  return { events, blocked, opened, open: (url: string) => open({ url }) };
}

function navEvent() {
  return { prevented: false, preventDefault() { this.prevented = true; } };
}

describe("会话浏览器文档导航安全", () => {
  it("所有页内文档导航先过协议白名单，危险 scheme 一律拒绝", () => {
    const f = fixture();
    for (const url of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "ftp://example.com/file", "file:///tmp/local.html"]) {
      const event = navEvent();
      f.events.emit("will-navigate", event, url);
      assert.equal(event.prevented, true, url);
    }
    assert.equal(f.blocked.length, 4);
    assert.ok(f.blocked.every((item) => item.cause === "document"));
  });

  it("重定向到本地文件或危险 scheme 被取消并反馈", () => {
    const f = fixture();
    for (const url of ["file:///tmp/local.html", "javascript:alert(1)"]) {
      const event = { ...navEvent(), url };
      f.events.emit("will-redirect", event);
      assert.equal(event.prevented, true);
    }
    assert.equal(f.blocked.length, 2);
  });

  it("子 frame 的危险文档被拒绝，主 frame 由顶层导航钩子负责", () => {
    const f = fixture();
    const child = { ...navEvent(), url: "file:///tmp/local.html", isMainFrame: false };
    f.events.emit("will-frame-navigate", child);
    assert.equal(child.prevented, true);
    const main = { ...navEvent(), url: "file:///tmp/local.html", isMainFrame: true };
    f.events.emit("will-frame-navigate", main);
    assert.equal(main.prevented, false);
    assert.equal(f.blocked.length, 1);
  });

  it("危险 popup 不创建窗口也不转当前页", () => {
    const f = fixture();
    for (const url of ["javascript:alert(1)", "data:text/html,unsafe", "file:///tmp/local.html"]) {
      assert.deepEqual(f.open(url), { action: "deny" });
    }
    assert.deepEqual(f.opened, []);
    assert.equal(f.blocked.length, 3);
  });

  it("http(s) 顶层与重定向正常通过，popup 转当前页", () => {
    const f = fixture();
    const event = navEvent();
    f.events.emit("will-navigate", event, "https://other.example/");
    assert.equal(event.prevented, false);
    const redirect = { ...navEvent(), url: "http://other.example/" };
    f.events.emit("will-redirect", redirect);
    assert.equal(redirect.prevented, false);
    assert.deepEqual(f.open("https://other.example/"), { action: "deny" });
    assert.deepEqual(f.opened, ["https://other.example/"]);
    assert.deepEqual(f.blocked, []);
  });

  it("本地 HTML 可导航 HTML 或网页，其他本地文件仍被拒绝", () => {
    const f = fixture("file:///tmp/start.html");
    for (const url of ["file:///tmp/next.htm", "https://example.com/"]) {
      const event = navEvent();
      f.events.emit("will-navigate", event, url);
      assert.equal(event.prevented, false);
    }
    const event = navEvent();
    f.events.emit("will-navigate", event, "file:///tmp/private.txt");
    assert.equal(event.prevented, true);
    assert.deepEqual(f.blocked, [{ url: "file:///tmp/private.txt", pattern: "document", cause: "document" }]);
  });
});
