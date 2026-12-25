/**
 * markdownLinks 纯函数测试：链接分类、file URL 解析（host 位设备 + 尾斜杠目录 +
 * 行号后缀）、双向编解码、渲染转义与兜底。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { reactive, watch } from "vue";
import type { DeviceStat, FileLocation } from "../src/api";
import { SESSION_BUS_EVENTS } from "../src/composables/useSessionBus";
import {
  parseFileHref,
  extractFileLinks,
  encodeFileLink,
  stripFileLinks,
  renderMarkdownLink,
  markdownWorkspaceDevice,
  isHtmlDocPath,
  fileUrlOf,
} from "../src/utils/markdownLinks";

test("parseFileHref：file URL 的 host 位承载 deviceId，路径可带行号", () => {
  assert.deepEqual(parseFileHref("file://local/Users/x/activity_stream.py:518"), {
    deviceId: "local",
    path: "/Users/x/activity_stream.py",
    line: 518,
    isDir: false,
    suffix: "",
  });
  assert.deepEqual(parseFileHref("file://local/Users/x/report.md"), {
    deviceId: "local",
    path: "/Users/x/report.md",
    line: null,
    isDir: false,
    suffix: "",
  });
  assert.deepEqual(parseFileHref("file:///Users/x/r.md"), {
    deviceId: null,
    path: "/Users/x/r.md",
    line: null,
    isDir: false,
    suffix: "",
  });
  assert.deepEqual(parseFileHref("file://remote%20dev/data/a.md"), {
    deviceId: "remote dev",
    path: "/data/a.md",
    line: null,
    isDir: false,
    suffix: "",
  });
});

test("parseFileHref：查询串与片段不进路径，原样留在 suffix", () => {
  assert.deepEqual(
    parseFileHref("file://local/Users/x/walkthrough/index.html#/act2/2"),
    {
      deviceId: "local",
      path: "/Users/x/walkthrough/index.html",
      line: null,
      isDir: false,
      suffix: "#/act2/2",
    },
  );
  assert.deepEqual(parseFileHref("/a/b.html?x=1#s"), {
    deviceId: null,
    path: "/a/b.html",
    line: null,
    isDir: false,
    suffix: "?x=1#s",
  });
  // 行号后缀在剥掉片段之后才判定
  assert.deepEqual(parseFileHref("file://local/a/b.py:12#L3"), {
    deviceId: "local",
    path: "/a/b.py",
    line: 12,
    isDir: false,
    suffix: "#L3",
  });
});

test("parseFileHref：路径尾斜杠 = 目录（URL 惯例）", () => {
  assert.deepEqual(parseFileHref("file://local/abs/charts/"), {
    deviceId: "local",
    path: "/abs/charts",
    line: null,
    isDir: true,
    suffix: "",
  });
  assert.deepEqual(parseFileHref("/a/b/"), {
    deviceId: null,
    path: "/a/b",
    line: null,
    isDir: true,
    suffix: "",
  });
});

test("parseFileHref：裸绝对路径是宽容形态（设备未声明），百分号转义解码", () => {
  assert.deepEqual(parseFileHref("/a/b/activity_stream.py:12"), {
    deviceId: null,
    path: "/a/b/activity_stream.py",
    line: 12,
    isDir: false,
    suffix: "",
  });
  assert.deepEqual(parseFileHref("/a/b%20c/report.md"), {
    deviceId: null,
    path: "/a/b c/report.md",
    line: null,
    isDir: false,
    suffix: "",
  });
});

test("parseFileHref：非文件目标返回 null", () => {
  assert.equal(parseFileHref("https://example.com/a.py"), null);
  assert.equal(parseFileHref("mailto:a@b.c"), null);
  assert.equal(parseFileHref("src/index.ts"), null);
  assert.equal(parseFileHref(""), null);
  assert.equal(parseFileHref("file://local"), null);
  assert.equal(parseFileHref("file:///"), null);
});

test("extractFileLinks：按位置提取正文中的文件链接", () => {
  const refs = extractFileLinks(
    "看 [a.py](file://local/tmp/a.py) 和 [charts](file://local/tmp/charts/) 目录",
  );
  assert.equal(refs.length, 2);
  assert.deepEqual(
    { ...refs[0], raw: "" },
    { deviceId: "local", filename: "a.py", path: "/tmp/a.py", isDir: false, from: 2, to: 2 + "[a.py](file://local/tmp/a.py)".length, raw: "" },
  );
  assert.equal(refs[1].isDir, true);
  assert.equal(refs[1].path, "/tmp/charts");
  assert.equal(refs[1].raw, "[charts](file://local/tmp/charts/)");
  // 网络链接与裸路径不提取（编辑器/用户消息只认显式 file://）。
  assert.equal(extractFileLinks("去 [官网](https://example.com/x) 和 /a/b.py").length, 0);
});

test("encodeFileLink ↔ extractFileLinks 往返：文件/目录/特殊字符", () => {
  const file = encodeFileLink("local", "/tmp/he llo(1).py");
  assert.equal(file, "[he llo(1).py](file://local/tmp/he%20llo%281%29.py)");
  const [fileRef] = extractFileLinks(`看 ${file} 这个`);
  assert.equal(fileRef.path, "/tmp/he llo(1).py");
  assert.equal(fileRef.isDir, false);
  assert.equal(fileRef.deviceId, "local");

  const dir = encodeFileLink("dev-1", "/tmp/charts", undefined, true);
  assert.equal(dir, "[charts](file://dev-1/tmp/charts/)");
  const [dirRef] = extractFileLinks(dir);
  assert.equal(dirRef.isDir, true);
  assert.equal(dirRef.path, "/tmp/charts");
});

test("stripFileLinks：剔除文件链接，保留其余文本", () => {
  assert.equal(
    stripFileLinks("看 [a.py](file://local/tmp/a.py) 这个"),
    "看   这个",
  );
  assert.equal(stripFileLinks("无链接文本"), "无链接文本");
});

test("文件链接：行内图标 + data 定位属性 + title 带行号", () => {
  const html = renderMarkdownLink(
    "file://local/a/b/activity_stream.py:518",
    "activity_stream.py",
  );
  assert.match(html, /^<a class="md-inline-file-link"/);
  assert.match(html, /data-device-id="local"/);
  assert.match(html, /data-path="\/a\/b\/activity_stream\.py"/);
  assert.match(html, /data-is-dir="0"/);
  assert.match(html, /data-line="518"/);
  assert.match(html, /local：\/a\/b\/activity_stream\.py（第 518 行）/);
  assert.match(html, /<img class="md-inline-link-icon" src="\/assets\/icons\/file-types\/python\.svg"/);
  assert.match(html, /<span class="md-inline-link-text">activity_stream\.py<\/span>/);
});

test("文件链接：带片段的目标按文件本体取图标，片段进 data-suffix", () => {
  const html = renderMarkdownLink(
    "file://local/Users/x/walkthrough/index.html#/act2/2",
    "运转演示",
  );
  // 路径不含片段 → 扩展名判定为 html（不是兜底文本图标）
  assert.match(html, /data-path="\/Users\/x\/walkthrough\/index\.html"/);
  assert.match(html, /data-suffix="#\/act2\/2"/);
  assert.match(html, /src="\/assets\/icons\/file-types\/html\.svg"/);
  // 无片段时不产出空的 data-suffix
  assert.ok(!renderMarkdownLink("file://local/a/b.html", "b").includes("data-suffix"));
});

test("isHtmlDocPath：只有 .html/.htm 当网页打开", () => {
  assert.equal(isHtmlDocPath("/a/b/index.html"), true);
  assert.equal(isHtmlDocPath("/a/b/index.HTM"), true);
  assert.equal(isHtmlDocPath("/a/b/index.xhtml"), false);
  assert.equal(isHtmlDocPath("/a/b/readme.md"), false);
  assert.equal(isHtmlDocPath("/a/b/noext"), false);
});

test("fileUrlOf：绝对路径 → 空 host 的 file URL，片段原样保留", () => {
  assert.equal(fileUrlOf("/a/b/index.html"), "file:///a/b/index.html");
  assert.equal(
    fileUrlOf("/a/演示/index.html", "#/act2/2"),
    "file:///a/%E6%BC%94%E7%A4%BA/index.html#/act2/2",
  );
});

test("文件链接：目录（尾斜杠）用文件夹图标并带 data-is-dir", () => {
  const html = renderMarkdownLink("file://local/a/charts/", "charts");
  assert.match(html, /data-is-dir="1"/);
  assert.match(html, /src="\/assets\/icons\/file-types\/folder\.svg"/);
});

test("文件链接：裸路径设备未声明时用明确上下文设备，无上下文则不可用", () => {
  const withFallback = renderMarkdownLink("/a/r.md", "report.md", { fallbackDeviceId: "dev1" });
  assert.match(withFallback, /data-device-id="dev1"/);
  const withoutFallback = renderMarkdownLink("/a/r.md", "report.md");
  assert.match(withoutFallback, /aria-disabled="true"/);
  assert.match(withoutFallback, /文件设备不可用/);
  assert.doesNotMatch(withoutFallback, /data-device-id=|<a /);
  const declared = renderMarkdownLink("file://dev2/a/r.md", "report.md", { fallbackDeviceId: "dev1" });
  assert.match(declared, /data-device-id="dev2"/);
});

test("网络链接：HTTP 图标 + 新标签页；mailto 与危险 scheme 走 safeLink 兜底", () => {
  const web = renderMarkdownLink("https://example.com/a?b=1", "example");
  assert.match(web, /^<a class="md-inline-web-link" href="https:\/\/example\.com\/a\?b=1"/);
  assert.match(web, /target="_blank" rel="noopener noreferrer"/);
  assert.match(web, /<svg class="md-inline-link-icon"/);
  assert.match(web, /<circle cx="8" cy="8" r="6\.4"\/>/);
  const mail = renderMarkdownLink("mailto:a@b.c", "mail");
  assert.match(mail, /^<a href="mailto:a@b\.c"/);
  assert.ok(!mail.includes("md-inline-web-link"));
  const evil = renderMarkdownLink("javascript:alert(1)", "x");
  assert.match(evil, /^<a href="javascript:void 0"/);
});

test("转义：链接文字与路径无法逃逸属性或注入标签", () => {
  const html = renderMarkdownLink(
    'file://local/a/b" onmouseover="alert(1)',
    `<b>x</b>`,
  );
  assert.ok(!html.includes('" onmouseover="alert(1)"'));
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;"));
});

test("plain 模式：文件链接退化为静态 span（无 data 属性、不可点开）", () => {
  const html = renderMarkdownLink("file://local/a/b.py:5", "b.py", {
    interactiveFileLinks: false,
  });
  assert.match(html, /^<span class="md-inline-file-link is-static"/);
  assert.ok(!html.includes("data-path"));
  assert.ok(!html.includes("href"));
});

test("相对路径链接：提供 basePath 时按当前文件目录解析为文件链接", () => {
  const html = renderMarkdownLink("06-设计心智.md", "06-设计心智", {
    basePath: "/Users/x/docs/skills",
    fallbackDeviceId: "local",
  });
  assert.match(html, /^<a class="md-inline-file-link"/);
  assert.match(html, /data-path="\/Users\/x\/docs\/skills\/06-设计心智\.md"/);
  // 文件面板明确提供当前文件设备。
  assert.match(html, /data-device-id="local"/);
  const withFallback = renderMarkdownLink("06-设计心智.md", "x", {
    basePath: "/a/b",
    fallbackDeviceId: "dev1",
  });
  assert.match(withFallback, /data-device-id="dev1"/);
});

test("相对路径链接：../ 与 ./ 归一化、尾斜杠目录、行号后缀、百分号转义解码", () => {
  const up = renderMarkdownLink("../设计/01-蓝图.md", "蓝图", { fallbackDeviceId: "local", basePath: "/a/b/c" });
  assert.match(up, /data-path="\/a\/b\/设计\/01-蓝图\.md"/);
  const dot = renderMarkdownLink("./img/", "img", { fallbackDeviceId: "local", basePath: "/a/b" });
  assert.match(dot, /data-is-dir="1"/);
  assert.match(dot, /data-path="\/a\/b\/img"/);
  const line = renderMarkdownLink("main.rs:120", "main.rs", { fallbackDeviceId: "local", basePath: "/a/b" });
  assert.match(line, /data-line="120"/);
  assert.match(line, /data-path="\/a\/b\/main\.rs"/);
  const escaped = renderMarkdownLink("my%20file.md", "f", { fallbackDeviceId: "local", basePath: "/a/b" });
  assert.match(escaped, /data-path="\/a\/b\/my file\.md"/);
});

test("相对路径链接：无 basePath、scheme/锚点、根逃逸时不解析", () => {
  // 无 basePath（对话内容区）：相对链接维持 safeLink 兜底（惰性占位，不导航）
  assert.ok(!renderMarkdownLink("06-设计心智.md", "x").includes("md-inline-file-link"));
  assert.match(renderMarkdownLink("06-设计心智.md", "x"), /href="javascript:void 0"/);
  // scheme 与页内锚点不按文件处理
  assert.ok(!renderMarkdownLink("mailto:a@b.c", "m", { basePath: "/a/b" }).includes("md-inline-file-link"));
  assert.ok(!renderMarkdownLink("#section", "s", { basePath: "/a/b" }).includes("md-inline-file-link"));
  // ../../.. 逃逸到根：不产出文件链接
  assert.ok(!renderMarkdownLink("../../..", "x", { basePath: "/a/b" }).includes("md-inline-file-link"));
});

test("未知文件设备不猜本机，但显式设备链接保持可用", () => {
  for (const fallbackDeviceId of [undefined, ""]) {
    const unknown = renderMarkdownLink("file:///fixture/report.md", "report", { fallbackDeviceId });
    assert.match(unknown, /role="link"/); assert.match(unknown, /aria-disabled="true"/);
    assert.doesNotMatch(unknown, /data-device-id=|<a /);
    const explicit = renderMarkdownLink("file://remote/fixture/report.md", "report", { fallbackDeviceId });
    assert.match(explicit, /data-device-id="remote"/); assert.match(explicit, /<a /);
  }
});

test("未声明设备 + 唯一设备回退：链接可点击并落在该设备上", () => {
  // 无上下文设备、但目录里只有一个设备：引用无歧义，保持可点击
  const sole = renderMarkdownLink("file:///fixture/report.md", "report", { soleDeviceId: "the-only-dev" });
  assert.match(sole, /^<a class="md-inline-file-link"/);
  assert.match(sole, /data-device-id="the-only-dev"/);
  assert.match(sole, /role="link" tabindex="0"/);
  // 上下文设备优先于唯一设备回退
  const contextWins = renderMarkdownLink("file:///fixture/report.md", "report", {
    fallbackDeviceId: "ctx-dev", soleDeviceId: "the-only-dev",
  });
  assert.match(contextWins, /data-device-id="ctx-dev"/);
  // 回退只补位未声明设备；显式设备声明不受影响
  const declared = renderMarkdownLink("file://remote/fixture/report.md", "report", { soleDeviceId: "the-only-dev" });
  assert.match(declared, /data-device-id="remote"/);
  // 相对路径（文件面板预览）同样吃到回退
  const rel = renderMarkdownLink("06-设计.md", "x", { basePath: "/docs", soleDeviceId: "the-only-dev" });
  assert.match(rel, /data-device-id="the-only-dev"/);
});

test("文件链接可聚焦且只有应用处理的打开动作", () => {
  const html = renderMarkdownLink("file://local/a/b.py", "b.py");
  assert.match(html, /role="link" tabindex="0"/);
  assert.doesNotMatch(html, /\shref=/);
});

// Execute the production delegated click handlers without copying their routing logic.
const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");
const { parse } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { descriptor } = parse(readFileSync(new URL("../src/components/chat/MarkdownRenderer.vue", import.meta.url), "utf8"));
const markdownAst = ts.createSourceFile("MarkdownRenderer.ts", descriptor.scriptSetup!.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const clickFunctions = markdownAst.statements.filter(statement => ts.isFunctionDeclaration(statement)
  && ["installLinkClickHandler", "installFileLinkClickHandler", "openFileLink"].includes(statement.name?.text ?? ""));
assert.equal(clickFunctions.length, 3);
const clickCode = transformSync(clickFunctions.map(statement => statement.getText(markdownAst)).join("\n"), { loader: "ts" }).code;
const moduleCode = transformSync(descriptor.script?.content ?? "", { loader: "ts" }).code;
// Keep the module state shared across renderers, as in the SFC. Table dialog claiming itself
// uses document and is tested through its production routing callback, openFileLink.
const installClicks = new Function(`${moduleCode}
return function (browserEnabled, isEmbeddedBrowserAvailable, props, sessionBus, SESSION_BUS_EVENTS, Element, isHtmlDocPath, fileUrlOf, cachedStat, watch) {
  let linkClickHandler, fileLinkClickHandler, linkSessionRevision = 0, unmounted = false;
  function installDialogClaimListener() {}
  ${clickCode}
  return { installLinkClickHandler, installFileLinkClickHandler, openFileLink, unmount: () => { unmounted = true; } };
};`)();
type ClickBus = { emit: (event: string, payload: unknown) => void };
function clickFixture(options: {
  desktop?: boolean; enabled?: boolean; sessionId?: string; bus?: false | ClickBus;
  stat?: (location: FileLocation) => Promise<DeviceStat>;
} = {}) {
  const events: Array<{ event: string; payload: unknown }> = [];
  const handlers: Array<(event: any) => void> = [];
  const statCalls: FileLocation[] = [];
  const enabled = { value: options.enabled ?? true };
  const props = reactive({ sessionId: options.sessionId ?? "A" });
  let desktop = options.desktop ?? true;
  class Anchor {
    isConnected = true;
    classList = { contains: (name: string) => name === "is-missing" && this.attrs.missing === "1" };
    constructor(readonly attrs: Record<string, string>) {}
    getAttribute(name: string) { return this.attrs[name] ?? null; }
    closest(selector: string) { return selector === "a[href]" ? (this.attrs.href ? this : null)
      : selector === "a.md-inline-file-link" && this.attrs["data-path"] ? this : null; }
  }
  const bus = options.bus === false ? null : options.bus ?? { emit: (event: string, payload: unknown) => events.push({ event, payload }) };
  const stat = (location: FileLocation) => {
    statCalls.push(location);
    return options.stat ? options.stat(location) : Promise.reject(new Error("Unexpected cachedStat call"));
  };
  const api = installClicks(enabled, () => desktop, props, bus, SESSION_BUS_EVENTS, Anchor, isHtmlDocPath, fileUrlOf, stat, watch);
  const container = { addEventListener: (_name: string, handler: (event: any) => void) => handlers.push(handler) };
  api.installLinkClickHandler(container); api.installFileLinkClickHandler(container);
  const click = (attrs: Record<string, string>, modifiers = {}) => {
    const event = { target: new Anchor(attrs), prevented: false, stopped: false,
      preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...modifiers };
    for (const handler of handlers) handler(event);
    return event;
  };
  return { bus, events, enabled, props, statCalls, unmount: api.unmount, setDesktop: (value: boolean) => { desktop = value; }, click,
    openDialogLink: (attrs: Record<string, string>) => api.openFileLink(new Anchor(attrs)) };
}

const statOf = (path: string, type: DeviceStat["type"]): DeviceStat => ({ path, type, size: 0, modified_at: 0, content_hash: "" });
const localAttrs = (path: string) => ({ "data-device-id": "local", "data-path": path, "data-is-dir": "0" });
const openFileEvents = (deviceId: string, path: string, isDir: boolean) => [
  { event: SESSION_BUS_EVENTS.openFile, payload: { deviceId, path, isDir } },
  { event: SESSION_BUS_EVENTS.focusDockFiles, payload: undefined },
];

test("真实 Markdown 点击：HTTP(S) 与本地 HTML 发送统一打开意图及精确 URL，不提前 focus", async () => {
  const file = Promise.withResolvers<DeviceStat>();
  const f = clickFixture({ stat: () => file.promise });
  for (const href of ["https://example.com/a?q=1#s", "http://localhost:8123/demo"]) {
    const event = f.click({ href });
    assert.equal(event.prevented, true); assert.equal(event.stopped, true);
  }
  assert.deepEqual(f.events.splice(0), [
    { event: SESSION_BUS_EVENTS.openBrowserLink, payload: { sessionId: "A", url: "https://example.com/a?q=1#s" } },
    { event: SESSION_BUS_EVENTS.openBrowserLink, payload: { sessionId: "A", url: "http://localhost:8123/demo" } },
  ]);
  const path = "/a/演示/index.html";
  f.click({ ...localAttrs(path), "data-suffix": "?x=1&escape=%2b#/act2/2" });
  assert.deepEqual(f.events, [], "the URL must wait for the Device file type");
  assert.deepEqual(f.statCalls, [{ deviceId: "local", path }]);
  file.resolve(statOf(path, "file"));
  await file.promise;
  assert.deepEqual(f.events, [
    { event: SESSION_BUS_EVENTS.openBrowserLink, payload: { sessionId: "A", url: "file:///a/%E6%BC%94%E7%A4%BA/index.html?x=1&escape=%2b#/act2/2" } },
  ]);
});

test("真实 Markdown 点击：以 .html 结尾的已确认目录仍交给文件面板定位", () => {
  const attrs = Object.fromEntries(Array.from(renderMarkdownLink("file://local/work/site.html/", "site")
    .matchAll(/(data-[a-z-]+)="([^"]*)"/g), ([, name, value]) => [name, value]));
  for (const target of [attrs, { ...localAttrs("/work/site.html"), "data-is-dir": "1" }]) {
    const f = clickFixture();
    const event = f.click(target);
    assert.equal(event.prevented, true);
    assert.deepEqual(f.events, openFileEvents("local", "/work/site.html", true));
    assert.deepEqual(f.statCalls, []);
  }
});

test("真实 Markdown 点击：无尾斜杠的 .html 目录应在 Device 确认后只定位一次", async () => {
  const stat = Promise.withResolvers<DeviceStat>();
  const f = clickFixture({ stat: () => stat.promise });
  const path = "/work/site.html";
  const event = f.click({ ...localAttrs(path), "data-suffix": "#section" });
  assert.equal(event.prevented, true); assert.equal(event.stopped, true);
  assert.deepEqual(f.events, [], "unresolved type must not be routed to the browser");
  assert.deepEqual(f.statCalls, [{ deviceId: "local", path }]);
  stat.resolve(statOf(path, "directory"));
  await stat.promise;
  assert.deepEqual(f.events, openFileEvents("local", path, true));
});

test("真实 Markdown 点击：Device stat 拒绝时不向宿主或文件面板补发打开意图", async () => {
  const stat = Promise.withResolvers<DeviceStat>();
  const f = clickFixture({ stat: () => stat.promise });
  f.click(localAttrs("/work/private.html"));
  assert.deepEqual(f.statCalls, [{ deviceId: "local", path: "/work/private.html" }]);
  stat.reject(new Error("Device refused stat"));
  await assert.rejects(stat.promise);
  assert.deepEqual(f.events, []);
});

test("真实 Markdown 点击：卸载、链接移除、换会话及切回后丢弃迟到类型", async () => {
  for (const change of ["unmount", "detach", "switch", "switch-back"]) {
    const stat = Promise.withResolvers<DeviceStat>();
    const f = clickFixture({ stat: () => stat.promise });
    const path = "/work/site.html";
    const { target } = f.click(localAttrs(path));
    if (change === "unmount") f.unmount();
    else if (change === "detach") target.isConnected = false;
    else {
      f.props.sessionId = "B";
      if (change === "switch-back") f.props.sessionId = "A";
    }
    stat.resolve(statOf(path, change === "detach" ? "file" : "directory"));
    await stat.promise;
    assert.deepEqual(f.events, [], change);
  }
});

test("真实 Markdown 点击：新网页或文件点击取代正在等待类型的点击", async () => {
  for (const next of ["web", "file", "html"]) {
    const pending = Promise.withResolvers<DeviceStat>();
    const newPath = next === "html" ? "/work/latest.html" : "/work/latest.md";
    const f = clickFixture({ stat: ({ path }) => path === newPath ? Promise.resolve(statOf(path, "directory")) : pending.promise });
    f.click(localAttrs("/work/old.html"));
    if (next === "web") f.click({ href: "https://example.com/latest" });
    else f.click(localAttrs(newPath));
    pending.resolve(statOf("/work/old.html", "file"));
    await pending.promise;
    assert.deepEqual(f.events, next === "web"
      ? [{ event: SESSION_BUS_EVENTS.openBrowserLink, payload: { sessionId: "A", url: "https://example.com/latest" } }]
      : openFileEvents("local", newPath, next === "html"), next);
  }
});

test("真实 Markdown 点击：同会话中另一条消息的点击取代旧意图", async () => {
  const stat = Promise.withResolvers<DeviceStat>();
  const f = clickFixture({ stat: () => stat.promise });
  const sibling = clickFixture({ bus: f.bus! });
  const path = "/work/old.html";
  f.click(localAttrs(path));
  sibling.click({ href: "https://example.com/latest" });
  stat.resolve(statOf(path, "directory"));
  await stat.promise;
  assert.deepEqual(f.events, [{ event: SESSION_BUS_EVENTS.openBrowserLink, payload: { sessionId: "A", url: "https://example.com/latest" } }]);
});

test("真实 Markdown 点击：等待期间桌面浏览器不可用时文件回到文件面板", async () => {
  for (const change of ["disabled", "host unavailable"]) {
    const stat = Promise.withResolvers<DeviceStat>();
    const f = clickFixture({ stat: () => stat.promise });
    const path = "/work/index.html";
    f.click(localAttrs(path));
    if (change === "disabled") f.enabled.value = false;
    else f.setDesktop(false);
    stat.resolve(statOf(path, "file"));
    await stat.promise;
    assert.deepEqual(f.events, openFileEvents("local", path, false), change);
  }
});

test("真实 Markdown 点击：修饰键、缺少桌面/会话/总线和禁用浏览器保留网页原生行为", () => {
  for (const options of [{ desktop: false }, { enabled: false }, { sessionId: "" }, { bus: false }]) {
    const f = clickFixture(options);
    assert.equal(f.click({ href: "https://example.com" }).prevented, false);
    assert.deepEqual(f.events, []);
  }
  const f = clickFixture();
  for (const key of ["metaKey", "ctrlKey", "shiftKey"]) {
    assert.equal(f.click({ href: "https://example.com" }, { [key]: true }).prevented, false);
    assert.equal(f.click({ "data-device-id": "local", "data-path": "/a/index.html" }, { [key]: true }).prevented, false);
  }
  for (const href of ["mailto:a@b.com", "#anchor"]) assert.equal(f.click({ href }).prevented, false);
  f.enabled.value = false;
  assert.equal(f.click({ href: "https://example.com" }).prevented, false);
  f.enabled.value = true; f.setDesktop(false);
  assert.equal(f.click({ href: "https://example.com" }).prevented, false);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.statCalls, []);
});

test("真实 Markdown 点击：浏览器不可用、远端 HTML 与普通文件走文件面板，缺失文件不处理", () => {
  for (const [options, deviceId, path] of [
    [{ enabled: false }, "local", "/a/index.html"], [{ desktop: false }, "local", "/a/index.html"],
    [{ sessionId: "" }, "local", "/a/index.html"], [{}, "remote", "/a/index.html"], [{}, "local", "/a/report.md"],
  ] as const) {
    const f = clickFixture(options);
    assert.equal(f.click({ "data-device-id": deviceId, "data-path": path }).prevented, true);
    assert.deepEqual(f.events, openFileEvents(deviceId, path, false));
    assert.deepEqual(f.statCalls, []);
  }
  const f = clickFixture();
  assert.equal(f.click({ ...localAttrs("/a/gone.html"), missing: "1" }).prevented, false);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.statCalls, []);
  const noBus = clickFixture({ bus: false });
  noBus.click(localAttrs("/a/index.html"));
  assert.deepEqual(noBus.events, []);
  assert.deepEqual(noBus.statCalls, []);
});

test("弹窗内克隆的文件链接复用 Device 类型路由", async () => {
  const stat = Promise.withResolvers<DeviceStat>();
  const f = clickFixture({ stat: () => stat.promise });
  const path = "C:/演示/site.HTM";
  // 弹窗 document 委托认领后直接调用生产 openFileLink。
  const pending = f.openDialogLink({ ...localAttrs(path), "data-suffix": "#a" });
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.statCalls, [{ deviceId: "local", path }]);
  stat.resolve(statOf(path, "file"));
  await pending;
  assert.deepEqual(f.events, [
    { event: SESSION_BUS_EVENTS.openBrowserLink, payload: { sessionId: "A", url: "file:///C:/%E6%BC%94%E7%A4%BA/site.HTM#a" } },
  ]);
});

test("正文设备只由生效空间清单中当前空间的device声明决定", () => {
  const spaces = [{ id: "workspace-a", cwd: "/same", device: "local" }, { id: "workspace-b", cwd: "/same", device: "remote-device" }];
  assert.equal(markdownWorkspaceDevice({ id: "workspace-b", cwd: "/same", spaces }), "remote-device");
  assert.equal(markdownWorkspaceDevice({ id: "workspace-a", cwd: "/same", spaces }), "local");
  assert.equal(markdownWorkspaceDevice({ id: "unknown", cwd: "/same", spaces }), undefined);
  assert.equal(markdownWorkspaceDevice({ id: "", cwd: "/same", spaces }), undefined);
  assert.equal(markdownWorkspaceDevice({ id: "workspace-a", cwd: "/same", spaces: [{ id: "workspace-a", cwd: "/same" }] }), undefined);
  assert.equal(markdownWorkspaceDevice(null), undefined);
  assert.equal(markdownWorkspaceDevice(undefined), undefined);
});
