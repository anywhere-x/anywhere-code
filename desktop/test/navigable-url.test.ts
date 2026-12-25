import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import {
  isNavigableUrl,
  localHtmlTarget,
  normalizeNavigableInput,
  pageMayNavigateTo,
} from "../src/browser/navigableUrl";

describe("normalizeNavigableInput", () => {
  it("本机绝对 HTML 路径变成 file URL", () => {
    const fileUrl = normalizeNavigableInput("/tmp/a.html");
    assert.equal(fileUrl.startsWith("file://"), true);
    assert.equal(fileUrl.endsWith("/tmp/a.html"), true);
  });

  it("盘符路径变成 file URL，不相对当前目录", () => {
    assert.equal(normalizeNavigableInput("C:/pages/a.html"), "file:///C:/pages/a.html");
    assert.equal(isNavigableUrl(normalizeNavigableInput("C:/pages/a.html")), true);
  });

  it("无协议 HTML 路径保留查询串和片段", () => {
    assert.equal(
      normalizeNavigableInput("/tmp/a.html?x=1#s"),
      `${pathToFileURL(path.resolve("/tmp/a.html")).href}?x=1#s`,
    );
    assert.equal(normalizeNavigableInput("C:/pages/a.html?x=1#s"), "file:///C:/pages/a.html?x=1#s");
    assert.equal(isNavigableUrl(normalizeNavigableInput("/tmp/a.html?x=1#s")), true);
  });

  it("已有协议的地址原样返回", () => {
    assert.equal(normalizeNavigableInput("https://example.com/a"), "https://example.com/a");
    assert.equal(normalizeNavigableInput("file:///tmp/a.html"), "file:///tmp/a.html");
  });
});

describe("isNavigableUrl", () => {
  it("网页、空白页和 HTML 文件可以通过", () => {
    assert.equal(isNavigableUrl("https://example.com/"), true);
    assert.equal(isNavigableUrl("http://example.com/a"), true);
    assert.equal(isNavigableUrl("about:blank"), true);
    assert.equal(isNavigableUrl("file:///tmp/a.html"), true);
    assert.equal(isNavigableUrl("file:///tmp/a.HTML"), true);
    assert.equal(isNavigableUrl("file:///tmp/a.htm"), true);
    assert.equal(isNavigableUrl("file:///tmp/a.html?x=1#s"), true);
    assert.equal(isNavigableUrl(normalizeNavigableInput("/tmp/a.html")), true);
  });

  it("目录、其他扩展名和其他协议不可以", () => {
    assert.equal(isNavigableUrl("file:///tmp/a.pdf"), false);
    assert.equal(isNavigableUrl("file:///tmp/notes"), false);
    assert.equal(isNavigableUrl("file:///tmp/"), false);
    assert.equal(isNavigableUrl("file:///tmp/a.xhtml"), false);
    assert.equal(isNavigableUrl("chrome://settings"), false);
    assert.equal(isNavigableUrl("/tmp/a.pdf"), false);
  });
});

describe("pageMayNavigateTo", () => {
  it("远程页不能进入本地文件，本地 HTML 可以继续打开 HTML 或网页", () => {
    assert.equal(pageMayNavigateTo("https://example.com/", "file:///tmp/a.html"), false);
    assert.equal(pageMayNavigateTo("http://example.com/", "/tmp/a.html"), false);
    assert.equal(pageMayNavigateTo("file:///tmp/a.html", "file:///tmp/b.html"), true);
    assert.equal(pageMayNavigateTo("file:///tmp/a.html", "https://example.com/"), true);
    assert.equal(pageMayNavigateTo("file:///tmp/a.html", "file:///tmp/a.pdf"), false);
    assert.equal(pageMayNavigateTo("https://example.com/", "https://other.example/"), true);
  });
});

describe("localHtmlTarget", () => {
  it("本机 HTML 文档给出磁盘路径与保留片段的 file URL", () => {
    assert.deepEqual(localHtmlTarget("file:///tmp/a.html"), {
      path: path.normalize("/tmp/a.html"),
      url: pathToFileURL(path.normalize("/tmp/a.html")).href,
    });
    const routed = localHtmlTarget("file:///tmp/walkthrough/index.html#/act2/2");
    assert.equal(routed?.path, path.normalize("/tmp/walkthrough/index.html"));
    assert.equal(routed?.url, `${pathToFileURL(path.normalize("/tmp/walkthrough/index.html")).href}#/act2/2`);
    assert.equal(
      localHtmlTarget("file:///tmp/a.html?x=1")?.url,
      `${pathToFileURL(path.normalize("/tmp/a.html")).href}?x=1`,
    );
    assert.equal(localHtmlTarget("file:///tmp/a%20b.htm")?.path, path.normalize("/tmp/a b.htm"));
  });

  it("文件引用形态的 local host 与 localhost 视作同一台机器", () => {
    assert.equal(
      localHtmlTarget("file://local/tmp/walkthrough/index.html#/act2/2")?.path,
      path.normalize("/tmp/walkthrough/index.html"),
    );
    assert.equal(
      localHtmlTarget("file://localhost/tmp/a.html")?.path,
      path.normalize("/tmp/a.html"),
    );
  });

  it("非本机 host、非 HTML 扩展名、非 file 协议一律不认", () => {
    assert.equal(localHtmlTarget("file://remote-dev/tmp/a.html"), null);
    assert.equal(localHtmlTarget("file:///tmp/a.pdf"), null);
    assert.equal(localHtmlTarget("file:///tmp/notes"), null);
    assert.equal(localHtmlTarget("https://example.com/a.html"), null);
    assert.equal(localHtmlTarget("javascript:alert(1)"), null);
    assert.equal(localHtmlTarget(""), null);
  });
});
