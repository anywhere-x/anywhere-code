import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as panelState from "../src/composables/browserPanelState";
import * as placement from "../src/composables/browserGuestPlacement";
import * as locale from "../src/composables/useLocale";
import { i18n, setI18nLocale } from "../src/i18n/index";
import type { BrowserGuestSurfaceState } from "../src/types/embeddedBrowser";
import {
  browserAddressDisplay,
  buildBrowserElementDescriptor,
  currentBrowserGuestState,
  nextBrowserLayoutSize,
  parseBrowserViewportPrefs,
  shouldShowBrowserPreparing,
} from "../src/composables/browserPanelState.ts";
import {
  appendElementDescriptorSource,
  elementChipLabel,
  parseElementDescriptor,
  splitElementDescriptorSource,
} from "../src/utils/elementDescriptor.ts";

test("viewport 偏好恢复并过滤损坏值", () => {
  assert.deepEqual(parseBrowserViewportPrefs(JSON.stringify({
    sizeSel: "custom",
    lastFixedSize: "1440x900",
    customW: 1536,
    customH: 864,
    zoomSel: "75",
  })), {
    sizeSel: "custom",
    lastFixedSize: "1440x900",
    customW: 1536,
    customH: 864,
    zoomSel: "75",
  });
  assert.deepEqual(parseBrowserViewportPrefs("{bad"), {
    sizeSel: "adaptive",
    lastFixedSize: "1280x800",
    customW: 1280,
    customH: 800,
    zoomSel: "fit",
  });
});

test("固定与自适应往返保留最近固定尺寸", () => {
  const hidden = nextBrowserLayoutSize("custom", "1280x800");
  assert.deepEqual(hidden, { sizeSel: "adaptive", lastFixedSize: "custom" });
  assert.deepEqual(nextBrowserLayoutSize(hidden.sizeSel, hidden.lastFixedSize), {
    sizeSel: "custom",
    lastFixedSize: "custom",
  });
});

test("元素描述保留 id、class、文本与 iframe", () => {
  const descriptor = buildBrowserElementDescriptor({
    tag: "BUTTON",
    id: "submit",
    classes: "primary large",
    role: "button",
    text: "确认提交",
    frame: "https://pay.example",
    rect: { x: 1, y: 2, width: 80, height: 30 },
    styles: {
      display: "block",
      position: "static",
      fontSize: "14px",
      color: "rgb(0, 0, 0)",
      backgroundColor: "transparent",
      margin: "0px",
      padding: "4px",
    },
  });
  assert.equal(
    descriptor,
    'button #submit .primary .large "确认提交" @iframe https://pay.example',
  );
});

test("元素描述携带 tab source，主体解析和 chip label 保持兼容", () => {
  const descriptor = appendElementDescriptorSource(
    'button #submit .primary "A ] | [ hostile"',
    { tabId: "tab A/1", generation: 3, url: "https://example.test/a?x=] [|" },
  );
  const parsed = parseElementDescriptor(descriptor);
  assert.deepEqual(parsed.source, {
    tabId: "tab A/1",
    generation: 3,
    url: "https://example.test/a?x=] [|",
  });
  assert.equal(parsed.tag, "button");
  assert.equal(parsed.id, "submit");
  assert.deepEqual(splitElementDescriptorSource(descriptor).base, 'button #submit .primary "A ] | [ hostile"');
  assert.equal(elementChipLabel(descriptor), "button#submit");
});

test("旧 generation 状态不显示错误，preparing 只覆盖准备态", () => {
  const intent = {
    sessionId: "s1",
    generation: 2,
    partition: "p2",
    src: "about:blank" as const,
  };
  const oldState = {
    sessionId: "s1",
    generation: 1,
    phase: "ready" as const,
    requestId: 1,
    url: "https://old.example",
    title: "old",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    devtools: false,
    loadError: "旧会话错误",
  };
  assert.equal(currentBrowserGuestState(intent, oldState), null);
  assert.equal(shouldShowBrowserPreparing(true, true, null), true);
  assert.equal(shouldShowBrowserPreparing(true, true, { ...oldState, generation: 2, phase: "crashed" }), false);
  assert.equal(shouldShowBrowserPreparing(true, false, null), false);
});

test("地址栏显示值：空白页留空、百分号转义还原、损坏转义原样", () => {
  // guest 刚创建还没导航时 url 是 about:blank——地址栏里写它等于没取到网址
  assert.equal(browserAddressDisplay("about:blank"), "");
  assert.equal(browserAddressDisplay(""), "");
  assert.equal(browserAddressDisplay(null), "");
  assert.equal(browserAddressDisplay(undefined), "");
  // 本地文件路径里的中文与空格还原成可读形式，片段保留
  assert.equal(
    browserAddressDisplay("file:///Users/x/my%20pages/%E8%AE%BE%E8%AE%A1/index.html#/act2/2"),
    "file:///Users/x/my pages/设计/index.html#/act2/2",
  );
  assert.equal(browserAddressDisplay("https://example.com/a?b=1"), "https://example.com/a?b=1");
  // 非法百分号序列不抛错，原样返回
  assert.equal(browserAddressDisplay("file:///tmp/100%.html"), "file:///tmp/100%.html");
});

test("BrowserPanel renders manual DNS failures and retries the attempted URL", async () => {
  const guestId = "dns-panel-guest";
  const url = "https://user:password@missing.invalid:9443/private?token=secret#fragment";
  const failure = { code: "ERR_NAME_NOT_RESOLVED" as const, url };
  const ready: BrowserGuestSurfaceState = {
    sessionId: guestId, generation: 1, phase: "ready", requestId: 1,
    url: "https://previous.example/", title: "Previous", loading: false,
    canGoBack: false, canGoForward: false, devtools: false, loadError: null,
  };
  const failed = { ...ready, loadError: "raw guest error", manualDnsFailure: failure };
  const states = Vue.reactive(new Map([[guestId, failed as BrowserGuestSurfaceState]]));
  const intents = new Map([[guestId, { sessionId: guestId, generation: 1 }]]);
  const navigations: string[] = [];
  let reloads = 0;
  let finishRetry: () => void = () => {};
  const retryFlight = new Promise<void>(resolve => { finishRetry = resolve; });
  const modules: Record<string, unknown> = {
    vue: Vue,
    "../../utils/appStorage": { appStorage: { getItem: () => null, setItem() {} } },
    "../../icons/element": { ArrowLeft: "i", ArrowRight: "i", Compass: "i", RefreshRight: "i", Warning: "i" },
    "element-plus/es/components/index.mjs": {},
    "../../stores/app": { useAppStore: () => ({}) },
    "../../composables/useSessionBus": { useSessionBus: () => null },
    "../../composables/browserPanelState": panelState,
    "../../composables/browserGuestPlacement": placement,
    "../../composables/useEmbeddedBrowser": {
      browserTabsForSession: () => [{ tabId: "tab", guestId }],
      reportGuestPanelActive() {},
      normalizeBrowserUrl: (input: string) => input,
      useEmbeddedBrowser: () => ({
        guestIntents: intents, guestStates: states,
        navigate: async (_id: string, target: string) => {
          navigations.push(target);
          return target === url ? retryFlight : undefined;
        },
        reload: () => { reloads += 1; },
      }),
    },
    "../../composables/useLocale": locale,
    "../../utils/elementDescriptor": {},
    "../../utils/browserAnnotationImage": {},
  };
  const require = createRequire(import.meta.url);
  const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
  const { transformSync } = require("esbuild") as typeof import("esbuild");
  const { descriptor } = parse(readFileSync(new URL("../src/components/workspace/BrowserPanel.vue", import.meta.url), "utf8"));
  const { code } = transformSync(compileScript(descriptor, { id: "browser-dns", inlineTemplate: true }).content, {
    loader: "ts", format: "cjs", define: { "import.meta.env.DEV": "false" },
  });
  const module = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", code)((name: string) => {
    assert.ok(name in modules, `Unexpected module: ${name}`);
    return modules[name];
  }, module, module.exports);

  type Host = ReturnType<typeof host>;
  const host = (tag = "", text = "") => ({
    tag, text, props: {} as Record<string, unknown>, children: [] as Host[], parent: null as Host | null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 320, bottom: 240, width: 320, height: 240 }),
    value: "", addEventListener() {}, getRootNode: () => null,
    blur() { (this.props.onBlur as (() => void) | undefined)?.(); },
  });
  const detach = (node: Host) => {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = null;
  };
  const renderer = Vue.createRenderer<Host, Host>({
    createElement: tag => host(tag), createText: text => host("", text), createComment: () => host(),
    setText: (node, text) => { node.text = text; },
    setElementText: (node, text) => { node.text = text; node.children = []; },
    patchProp: (node, key, _old, value) => { node.props[key] = value; },
    insert(node, parent, anchor) {
      detach(node);
      node.parent = parent;
      parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node);
    },
    remove: detach,
    parentNode: node => node.parent,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  });
  const find = (node: Host, predicate: (node: Host) => boolean): Host | undefined =>
    predicate(node) ? node : node.children.map(child => find(child, predicate)).find(Boolean);
  const text = (node: Host): string => node.text + node.children.map(text).join("");
  const root = host();
  const app = renderer.createApp(module.exports.default, { sessionId: "product-session", tabId: "tab" });
  for (const name of ["el-icon", "el-dropdown", "el-dropdown-menu", "el-dropdown-item"]) {
    app.component(name, { setup: (_props, { slots }) => () => Vue.h("span", slots.default?.()) });
  }
  const savedGlobals = { window: globalThis.window, Document: globalThis.Document, ShadowRoot: globalThis.ShadowRoot };
  const savedLocale = i18n.global.locale.value;
  Object.assign(globalThis, { window: new EventTarget(), Document: class {}, ShadowRoot: class {} });
  try {
    setI18nLocale("en");
    app.mount(root);
    const address = find(root, node => node.tag === "input")!;
    const reload = find(root, node => node.props["aria-label"] === locale.t("workspace.browser.reloadPage"))!;
    const button = () => find(root, node => node.tag === "button" && text(node).trim() === "重新加载")!;
    const click = (node: Host) => (node.props.onClick as () => void)();
    const viewport = find(root, node => typeof node.props.onScroll === "function")!;
    (viewport.props.onScroll as () => void)();
    const status = find(root, node => node.props.role === "status")!;
    assert.match(text(status), /Site unreachable/);
    assert.match(text(status), /Couldn't find the server for missing\.invalid\./);
    assert.match(text(status), /ERR_NAME_NOT_RESOLVED/);
    assert.doesNotMatch(text(status), /user|password|9443|private|token|secret|fragment/);
    assert.doesNotMatch(text(root), /raw guest error/);
    assert.equal(address.value, url);
    assert.equal(placement.browserGuestPlacements.get(guestId)?.active, false);
    setI18nLocale("zh-CN");
    await Vue.nextTick();
    assert.match(text(status), /无法访问此站点/);
    assert.match(text(status), /找不到 missing\.invalid 的服务器/);

    click(reload);
    click(button());
    states.set(guestId, { ...ready, loading: true });
    await Vue.nextTick();
    assert.deepEqual(navigations, [url]);
    assert.equal(reloads, 0);
    assert.equal(reload.props.disabled, true);
    assert.match(text(root), /ERR_NAME_NOT_RESOLVED/);
    assert.equal(address.props.title, url);
    assert.equal(placement.browserGuestPlacements.get(guestId)?.active, false);

    const form = find(root, node => node.tag === "form")!;
    (address.props["onUpdate:modelValue"] as (value: string) => void)("https://new.example/");
    (form.props.onSubmit as (event: Event) => void)(new Event("submit"));
    states.set(guestId, { ...ready, url: "https://new.example/", loadError: "non-DNS guest error" });
    finishRetry();
    await Vue.nextTick();
    await Vue.nextTick();
    assert.deepEqual(navigations, [url, "https://new.example/"]);
    assert.doesNotMatch(text(root), /ERR_NAME_NOT_RESOLVED/);
    assert.match(text(root), /non-DNS guest error/);
    assert.equal(address.props.title, "https://new.example/");
    assert.equal(placement.browserGuestPlacements.get(guestId)?.active, true);
    click(reload);
    assert.equal(reloads, 1);

    states.set(guestId, failed);
    await Vue.nextTick();
    click(button());
    assert.deepEqual(navigations, [url, "https://new.example/", url]);
  } finally {
    app.unmount();
    placement.browserGuestPlacements.delete(guestId);
    Object.assign(globalThis, savedGlobals);
    setI18nLocale(savedLocale);
  }
});
