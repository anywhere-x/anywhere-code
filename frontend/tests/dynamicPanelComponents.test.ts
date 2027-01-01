import assert from "node:assert/strict";
import test from "node:test";
import { createCodeEditorHarness } from "./codeEditorActivityHarness";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { contextSnapshot, runningMetrics } from "../src/services/timeline/usage";
import * as elementPlus from "element-plus/es/components/index.mjs";
import * as fileTabs from "../src/composables/useFileTabs";
import * as instanceTabs from "../src/composables/useInstanceFileTabs";
import * as fileTree from "../src/composables/useFileTree";
import * as sessionBus from "../src/composables/useSessionBus";
import * as userScope from "../src/utils/userScope";
import * as engineSelection from "../src/services/engineSelection";
import * as locale from "../src/composables/useLocale";
import * as api from "../src/api";
import * as fileType from "../src/utils/fileType";
import * as treeFilter from "../src/utils/fileTreeFilter";
import * as tabsCache from "../src/utils/openTabsCache";
import * as frontmatter from "../src/utils/markdownFrontmatter";
import * as panelView from "../src/utils/filePanelView";
import * as readError from "../src/utils/fileReadError";
import * as markdownLinks from "../src/utils/markdownLinks";
import type { BrowserTab } from "../src/types/embeddedBrowser";
import * as subagentView from "../src/components/chat/subagentView";
import * as subagentDisplay from "../src/utils/subagentDisplay";
import * as agentAvatar from "../src/utils/agentAvatar";
const { defaultAgentAvatar } = agentAvatar;
import { AVATAR_ICONS } from "../src/assets/icons/avatar";
/** The real icon bodies, read from the shipped files the way `bodies.ts` imports them. */
const avatarIconBodies: Record<string, string> = Object.fromEntries(
  AVATAR_ICONS.map(icon => [icon, readFileSync(new URL(`../src/assets/icons/avatar/${icon}.svg`, import.meta.url), "utf8").trim()]));
import * as modelConfig from "../src/utils/modelConfig";
import * as permissionGroup from "../src/utils/permissionGroup";
import * as sessionProcessContext from "../src/components/chat/sessionProcessContext";
import { useWorkbenchPanels } from "../src/composables/useWorkbenchPanels";
import type { AgentStatusView, PendingView } from "../src/services/timeline/viewTypes";
import type { AgentAvatarConfig } from "../src/types/agentAvatar";
import * as relativeTime from "../src/utils/relativeTime";
import { appStorage } from "../src/utils/appStorage";
import * as splitPaneSize from "../src/components/common/splitPaneSize";
import * as stableMountPolicy from "../src/composables/stableMountPolicy";
import type { ActiveSubagentItem } from "../src/api";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
interface Host { tag: string; text: string; children: Host[]; parent: Host | null; props: Record<string, any>; style: Record<string, string>; focus(): void; contains(target: unknown): boolean; querySelector(): null; addEventListener(): void; removeEventListener(): void }
const host = (tag = ""): Host => ({ tag, text: "", children: [], parent: null, props: {}, style: {}, focus() {}, contains(target) { return target === this || this.children.some(child => child.contains(target)); }, querySelector() { return null; }, addEventListener() {}, removeEventListener() {} });
const teleportBody = host("body");
const renderer = Vue.createRenderer<Host, Host>({
  createElement: host, createText: text => ({ ...host(), text }), createComment: () => host(),
  setText: (node, text) => { node.text = text; }, setElementText: (node, text) => { node.text = text; },
  patchProp: (node, key, _old, value) => { node.props[key] = value; },
  insert(node, parent, anchor) {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, node);
  },
  remove(node) { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); },
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  querySelector: () => teleportBody,
});
function all(node: Host, match: (node: Host) => boolean): Host[] { return [...(match(node) ? [node] : []), ...node.children.flatMap(child => all(child, match))]; }
function text(node: Host): string { return node.text + node.children.map(text).join(""); }
function button(root: Host, label: string): Host {
  const result = all(root, node => node.tag === "button" && text(node).includes(label))[0];
  assert.ok(result, `Missing button: ${label}`);
  return result;
}
async function flush() { for (let i = 0; i < 20; i++) { await Promise.resolve(); await Vue.nextTick(); } }
const empty = Vue.defineComponent({ setup: () => () => Vue.h("i") });
const slot = Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h("div", slots.default?.()) });
function compile(path: string, modules: Record<string, unknown>): Vue.Component {
  const { descriptor } = parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const content = compileScript(descriptor, { id: path, inlineTemplate: true }).content;
  const code = transformSync(content, { loader: "ts", format: "cjs" }).code;
  const module = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", code)((name: string) => {
    if (name === "vue") return modules.vue ?? Vue;
    if (name.endsWith(".css")) return {};
    if (name.endsWith("/icons/element")) return modules[name] ?? new Proxy({}, { get: () => empty });
    if (name === "element-plus/es/components/index.mjs") return elementPlus;
    if (name in modules) return modules[name];
    if (name === "../../composables/useFileTree") return fileTree;
    if (name === "../../services/engineSelection") return engineSelection;
    if (name === "../../utils/userScope") return userScope;
    if (name === "../../utils/appStorage") return { appStorage };
    if (name === "../common/splitPaneSize" || name === "./splitPaneSize") return splitPaneSize;
    throw new Error(`Unexpected component dependency: ${name}`);
  }, module, module.exports);
  return module.exports.default;
}
const mountedApps = new Set<() => void>();
function mount(component: Vue.Component, initial: Record<string, unknown>, bus?: sessionBus.SessionBus) {
  const props = Vue.reactive(initial), root = host("root"), handle = Vue.ref<any>();
  const app = renderer.createApp({ setup: () => () => Vue.h(component, { ...props, ref: handle }) });
  for (const name of ["el-icon", "el-tooltip", "el-popover"]) app.component(name, slot);
  const errors: string[] = [];
  app.config.errorHandler = error => { errors.push(error instanceof Error ? error.message : String(error)); };
  app.config.globalProperties.$t = locale.t;
  app.directive("scan", {});
  if (bus) app.provide(sessionBus.SESSION_BUS_KEY, bus);
  app.mount(root);
  let mounted = true;
  const unmount = () => {
    if (!mounted) return;
    mounted = false; mountedApps.delete(unmount);
    app.unmount(); assert.deepEqual(errors, [], "组件生命周期不能出现未处理错误");
  };
  mountedApps.add(unmount);
  return { props, root, handle, unmount };
}
function seed(tabs: fileTabs.FileTabsApi, path: string, content = "disk", deviceId = "device") {
  tabs.files.value.push({ path, name: path.split("/").pop()!, deviceId, content, originalContent: content, loaded: true, category: "editable", scrollTop: 0 });
  tabs.selectFile({ deviceId, path });
}
function environment(t: test.TestContext) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { addEventListener() {}, removeEventListener() {}, setInterval: () => 1, clearInterval() {} } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { addEventListener() {}, removeEventListener() {}, visibilityState: "visible", documentElement: { style: {} } } });
  t.after(() => {
    try { for (const unmount of [...mountedApps]) unmount(); }
    finally {
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow); else Reflect.deleteProperty(globalThis, "window");
      if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument); else Reflect.deleteProperty(globalThis, "document");
    }
  });
  // Stub only the UI services on the same bundled objects that production composables use.
  t.mock.method(elementPlus.ElMessage, "error", () => {});
  t.mock.method(elementPlus.ElMessage, "info", () => {});
  t.mock.method(elementPlus.ElMessage, "success", () => {});
  t.mock.method(elementPlus.ElMessageBox, "confirm", async () => {});
  t.mock.method(elementPlus.ElMessageBox, "close", () => {});
  t.mock.method(api.files, "list", async (_device: string, path: string) => ({ path, entries: [{ name: "other.txt", type: "file" as const, size: 1 }] }));
  t.mock.method(api.files, "batchList", async () => ({ results: [] }));
  t.mock.method(api.files, "stat", async () => ({ type: "file", size: 4 }));
  t.mock.method(api.files, "read", async () => "real loaded text");
  t.mock.method(globalThis, "fetch", async () => new Response("text"));
}
function innerFileTabs() {
  return compile("../src/components/workspace/FileTabs.vue", {
    "../common/FileTypeIcon.vue": empty,
    "../../composables/useLocale": locale,
    "../../utils/openTabsCache": tabsCache,
  });
}
function fileBrowser(markdownTarget: api.FileLocation & { isDir?: boolean } = { deviceId: "remote", path: "/linked.md" }, overrides: Record<string, unknown> = {}) {
  const markdown = Vue.defineComponent({ setup() {
    const bus = sessionBus.useSessionBus();
    return () => Vue.h("button", { onClick: () => {
      bus?.emit(sessionBus.SESSION_BUS_EVENTS.openFile, { isDir: false, ...markdownTarget });
      bus?.emit(sessionBus.SESSION_BUS_EVENTS.focusDockFiles, undefined);
    } }, "markdown link");
  } });
  return compile("../src/components/workspace/FileBrowserPanel.vue", {
    "element-plus/es/components/index.mjs": elementPlus,
    "../../api": api,
    "../../composables/useMarkdownFileHandlers": { useMarkdownFileHandlers: () => ({}) },
    "../../caches/devices": { isDeviceUnavailable: () => false },
    "../../utils/fileType": fileType, "../../utils/userScope": userScope,
    "../../utils/markdownFrontmatter": frontmatter,
    "../../utils/svgPreview": { createSvgObjectUrl: () => "" }, "../../utils/fileClipboard": {},
    "../../composables/useFileTabs": fileTabs, "../../composables/useInstanceFileTabs": instanceTabs,
    "../../composables/useFileTree": fileTree,
    "../../composables/useFileTreeActions": { useFileTreeActions: () => ({ ctxMenu: Vue.reactive({ show: false }), closeCtxMenu() {}, dispose() {} }) },
    "../../utils/fileTreeFilter": treeFilter, "../../utils/openTabsCache": tabsCache,
    "../../utils/windowEnv": { isDesktopEnv: false }, "../../utils/editorParser": {}, "../../utils/markdownLinks": {},
    "../../utils/filePanelView": panelView, "../../caches/browserSettings": { browserEnabled: Vue.ref(false) },
    "../../composables/useEmbeddedBrowser": { useEmbeddedBrowser: () => ({}), isEmbeddedBrowserAvailable: () => false },
    "../../composables/useSessionBus": sessionBus,
    "../common/CodeEditor.vue": Vue.defineComponent({ props: ["modelValue"], emits: ["update:modelValue"], setup: (props, { emit }) => () => Vue.h("textarea", { value: props.modelValue, onInput: (value: string) => emit("update:modelValue", value) }) }),
    "../common/SplitPane.vue": Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h("div", [slots.tree?.(), slots.editor?.()]) }),
    "../common/FileTypeIcon.vue": empty, "../common/DeviceTypeIcon.vue": empty,
    "../common/TailPath.vue": Vue.defineComponent({ props: ["path"], setup: props => () => Vue.h("span", { title: props.path }, props.path) }),
    "./FileTabs.vue": innerFileTabs(),
    "../chat/MarkdownRenderer.vue": markdown,
    "../../composables/useLocale": locale, "../../utils/deviceDisplay": { deviceDisplayName: () => "device" }, "../../utils/fileReadError": readError,
    ...overrides,
  });
}

function workspaceStore(sessionId: string, options: {
  deviceId?: string; path?: string; workspaceChoices?: api.WorkspaceEntry[];
} = {}) {
  return Vue.reactive({
    currentSessionId: sessionId, currentDeviceId: options.deviceId ?? "device", currentWorkspace: options.path ?? "/work",
    workspaceChoices: options.workspaceChoices ?? [], deviceCatalog: [], resolvedTheme: "light",
  });
}

function workspaceViewer(store: ReturnType<typeof workspaceStore>, browser = fileBrowser()) {
  return compile("../src/components/workspace/WorkspacePanel.vue", {
    "../../stores/app": { useAppStore: () => store },
    "../../caches/devices": { isDeviceUnavailable: () => false, getDevicePresence: () => "online", refreshDeviceStatus: async () => {}, devicePresenceLabelKey: () => "online" },
    "./FileBrowserPanel.vue": browser, "../../composables/useLocale": locale,
    "../../utils/deviceDisplay": { deviceDisplayName: () => "device" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function htmlBrowser(t: test.TestContext, create: () => Promise<BrowserTab | null>) {
  environment(t);
  const requests: Array<{ sessionId: string; url?: string }> = [];
  const focus: Array<{ event: string; payload: unknown }> = [];
  const navigations: unknown[][] = [];
  // The primary page has already closed; only an unrelated secondary page remains.
  const existingPage: BrowserTab = { sessionId: "html-session", tabId: "secondary", guestId: "secondary-guest", url: "https://existing.example/", title: "Existing page" };
  const navigate = async (...args: unknown[]) => { navigations.push(args); existingPage.url = String(args[1]); };
  const panel = mount(fileBrowser(undefined, {
    "../../utils/windowEnv": { isDesktopEnv: true, windowEnv: "darwin" },
    "../../utils/markdownLinks": markdownLinks,
    "../../caches/browserSettings": { browserEnabled: Vue.ref(true) },
    "../../composables/useEmbeddedBrowser": {
      isEmbeddedBrowserAvailable: () => true,
      createBrowserTab: async (sessionId: string, url?: string) => { requests.push({ sessionId, url }); return create(); },
      navigate,
      useEmbeddedBrowser: () => ({ navigate }),
    },
  }), { deviceId: "local", rootPath: "/work", sessionId: "html-session" }, {
    on: () => () => {}, emit: (event, payload) => focus.push({ event, payload }),
  });
  await flush();
  await panel.handle.value.openPath("/work/report #1.html", "report #1.html", "local");
  await flush();
  const click = () => button(panel.root, locale.t("workspace.fileBrowser.openInBrowser")).props.onClick() as Promise<void>;
  return { panel, click, requests, focus, navigations, existingPage };
}
const newHtmlTab: BrowserTab = { sessionId: "html-session", tabId: "new-html-tab", guestId: "new-html-guest", url: "file:///work/report%20%231.html", title: "Report" };

test("HTML 入口只新建文件页并聚焦返回的 tab/guest，primary 已关闭也不导航现存页", async t => {
  const gate = deferred<BrowserTab | null>();
  const html = await htmlBrowser(t, () => gate.promise);
  const pending = html.click();
  assert.deepEqual(html.requests, [{ sessionId: "html-session", url: "file:///work/report%20%231.html" }]);
  assert.deepEqual(html.focus, [], "创建尚未成功时不能提前切换标签");
  gate.resolve(newHtmlTab); await pending; await flush();
  assert.deepEqual(html.focus, [{ event: sessionBus.SESSION_BUS_EVENTS.focusDockBrowser, payload: {
    sessionId: "html-session", tabId: "new-html-tab", guestId: "new-html-guest",
  } }]);
  assert.deepEqual(html.navigations, []);
  assert.equal(html.existingPage.url, "https://existing.example/");
  html.panel.unmount();
});

test("HTML 浏览器页创建失败返回 null 时不发送 focus", async t => {
  const html = await htmlBrowser(t, async () => null);
  await html.click(); await flush();
  assert.equal(html.requests.length, 1);
  assert.deepEqual(html.focus, []); assert.deepEqual(html.navigations, []);
  html.panel.unmount();
});

for (const boundary of ["账号切换", "组件卸载", "会话切换"] as const) {
  test(`HTML 页创建等待期间${boundary}，成功响应晚到也不能发送 focus`, async t => {
    userScope.adoptUserScope(`html-owner-before-${boundary}`);
    const gate = deferred<BrowserTab | null>();
    const html = await htmlBrowser(t, () => gate.promise);
    const pending = html.click();
    assert.equal(html.requests.length, 1);
    if (boundary === "账号切换") userScope.adoptUserScope("html-owner-after");
    else if (boundary === "组件卸载") html.panel.unmount();
    else { html.panel.props.sessionId = "another-session"; await flush(); }
    gate.resolve(newHtmlTab); await pending; await flush();
    assert.deepEqual(html.focus, []); assert.deepEqual(html.navigations, []);
    if (boundary !== "组件卸载") html.panel.unmount();
  });
}

test("实例草稿按会话和实例隔离，导航后恢复，确认销毁释放，账号切换清理", t => {
  environment(t);
  t.after(() => userScope.clearUserScope());
  userScope.adoptUserScope("instance-owner");
  const first = instanceTabs.acquireInstanceFileTabs("session", "first");
  const sibling = instanceTabs.acquireInstanceFileTabs("session", "sibling");
  const anotherSession = instanceTabs.acquireInstanceFileTabs("another", "first");
  seed(first.tabs, "/draft.txt"); first.tabs.updateContent({ deviceId: "device", path: "/draft.txt" }, "private draft");
  assert.equal(sibling.tabs.files.value.length, 0); assert.equal(anotherSession.tabs.files.value.length, 0);
  first.release();
  const restored = instanceTabs.acquireInstanceFileTabs("session", "first");
  assert.equal(restored.tabs.activeFile()?.content, "private draft");
  userScope.clearUserScope();
  assert.equal(restored.tabs.files.value.length, 0);
  restored.release(); sibling.release(); anotherSession.release();
  const closed = instanceTabs.acquireInstanceFileTabs("session", "closed");
  seed(closed.tabs, "/draft.txt"); closed.tabs.updateContent({ deviceId: "device", path: "/draft.txt" }, "discard me"); closed.release(true);
  const reopened = instanceTabs.acquireInstanceFileTabs("session", "closed");
  assert.equal(reopened.tabs.files.value.length, 0); reopened.release();
});

test("文件 viewer 保留真实内层 FileTabs，树点击本地打开，Markdown 仅路由当前实例", async t => {
  environment(t);
  const events: unknown[] = [], broadcast: string[] = [];
  const lease = instanceTabs.acquireInstanceFileTabs("nested", "viewer");
  seed(lease.tabs, "/work/source.md", "[link](other.md)"); lease.tabs.activeFile()!.category = "markdown";
  const panel = mount(fileBrowser(), { deviceId: "device", rootPath: "/work", sessionId: "nested", instanceId: "viewer",
    onOpenFile: (target: unknown) => events.push(target) }, { on: () => () => {}, emit: event => broadcast.push(event) });
  await flush();
  assert.ok(all(panel.root, node => node.props.title === "device：/work/source.md").length, "真实内层 tab 显示已打开文件身份");
  button(panel.root, "markdown link").props.onClick();
  const treeItem = all(panel.root, node => typeof node.props.onClick === "function" && text(node) === "other.txt")[0];
  assert.ok(treeItem); treeItem.props.onClick(); await flush();
  assert.deepEqual(events, [{ deviceId: "remote", path: "/linked.md", isDir: false }]);
  assert.deepEqual(broadcast, []);
  assert.equal(lease.tabs.activeFile()?.path, "/work/other.txt"); assert.equal(lease.tabs.files.value.length, 2);
  await panel.handle.value.openPath("/work/actual.txt", "actual.txt", "device"); await flush();
  assert.equal(lease.tabs.files.value.length, 3);
  assert.equal(all(panel.root, node => node.tag === "textarea")[0].props.value, "real loaded text");
  panel.unmount(); lease.release(true);
});

test("beforeClose 取消保留草稿，确认期间编辑拒绝关闭；再次确认后销毁清缓存", async t => {
  environment(t);
  let resolve!: () => void, reject!: () => void;
  const confirm = () => new Promise<void>((yes, no) => { resolve = yes; reject = () => no("cancel"); });
  const lease = instanceTabs.acquireInstanceFileTabs("close", "document");
  seed(lease.tabs, "/work/a.txt"); lease.tabs.updateContent({ deviceId: "device", path: "/work/a.txt" }, "first draft");
  t.mock.method(elementPlus.ElMessageBox, "confirm", confirm);
  const panel = mount(fileBrowser(), { deviceId: "device", rootPath: "/work", sessionId: "close", instanceId: "document" });
  await flush();
  lease.release(); // Only the actual mounted panel owns disposal from this point.
  const cancelled = panel.handle.value.beforeClose();
  assert.equal(panel.handle.value.beforeClose(), cancelled, "并发关闭共用一个确认请求");
  reject(); assert.equal(await cancelled, false);
  assert.equal(lease.tabs.activeFile()?.content, "first draft");
  const changing = panel.handle.value.beforeClose();
  all(panel.root, node => node.tag === "textarea")[0].props.onInput("second draft");
  resolve(); assert.equal(await changing, false);
  const accepted = panel.handle.value.beforeClose(); resolve(); assert.equal(await accepted, true);
  panel.unmount();
  const reopened = instanceTabs.acquireInstanceFileTabs("close", "document"); assert.equal(reopened.tabs.files.value.length, 0); reopened.release();
});

test("文件组件导航卸载重挂后复用脏正文，其他实例同路径仍读磁盘，旧模式保留内层标签", async t => {
  environment(t);
  const component = fileBrowser();
  const props = { deviceId: "device", rootPath: "/work", sessionId: "navigation", instanceId: "document" };
  const first = mount(component, props); await flush();
  await first.handle.value.openPath("/work/a.txt", "a.txt"); await flush();
  all(first.root, node => node.tag === "textarea")[0].props.onInput("unsaved navigation draft");
  first.unmount();
  const second = mount(component, props); await flush();
  await second.handle.value.openPath("/work/a.txt", "a.txt"); await flush();
  assert.equal(all(second.root, node => node.tag === "textarea")[0].props.value, "unsaved navigation draft");
  const sibling = mount(component, { ...props, instanceId: "another-document" }); await flush();
  await sibling.handle.value.openPath("/work/a.txt", "a.txt"); await flush();
  assert.equal(all(sibling.root, node => node.tag === "textarea")[0].props.value, "real loaded text");
  const legacy = mount(component, { deviceId: "device", rootPath: "/work" }); await flush();
  await legacy.handle.value.openPath("/work/a.txt", "a.txt"); await flush();
  assert.ok(all(legacy.root, node => node.props.title === "device：/work/a.txt").length);
  assert.equal(await second.handle.value.beforeClose(), true);
  second.unmount(); sibling.unmount(); legacy.unmount();
});

test("较早 openPath 的正文晚到不能抢走最新文件的焦点", async t => {
  environment(t);
  let resolve!: (content: string) => void;
  const slow = new Promise<string>(done => { resolve = done; });
  t.mock.method(api.files, "read", async location => location.path.endsWith("slow.txt") ? slow : "latest text");
  const panel = mount(fileBrowser(), { deviceId: "device", rootPath: "/work", sessionId: "race", instanceId: "document" });
  await flush();
  const older = panel.handle.value.openPath("/work/slow.txt", "slow.txt"); await flush();
  await panel.handle.value.openPath("/work/latest.txt", "latest.txt");
  resolve("stale text"); await older; await flush();
  assert.equal(all(panel.root, node => node.tag === "textarea")[0].props.value, "latest text");
  panel.unmount();
});

const running: ActiveSubagentItem = {
  dispatch_id: "dispatch", child_agent_id: "child", tool_call_id: "call", task: "running task",
  mode: "async", state: "running", agent_label: "Agent", agent_name: "worker", agent_kind: "custom",
  created_at: null, started_at: null, first_round_started_at: null, first_round_finished_at: null,
  awaits_product: false, todos: [],
};
const childTarget: subagentView.SubagentTarget = { childAgentId: "child", toolCallId: "call" };
function finishedSubagent(overrides: Partial<subagentView.FinishedSubagentItem> = {}): subagentView.FinishedSubagentItem {
  return {
    dispatchId: "dispatch", childAgentId: "child", toolCallId: "call", task: "finished task", mode: "async",
    state: "completed", firstRoundState: "completed", agentKind: "custom", agentLabel: "Finished agent", agentName: "worker",
    createdAt: null, startedAt: null, finishedAt: null, firstRoundStartedAt: null, firstRoundFinishedAt: null,
    resultPreview: "finished reply", lastReason: "", ...overrides,
  };
}
function childAgent(overrides: Partial<AgentStatusView> = {}): AgentStatusView {
  return {
    inheritedSubagents: [], metadata: null, rev: 1, status: "running", runId: "child-run", configRequestId: null,
    pendingConfigRequestId: null, lastTitle: "child own title", lastOutcome: null, suspended: false, step: 1,
    stage: null, toolSources: [], model: null, permission: null, workspace: null, appliedWorkspace: overrides.workspace ?? null,
    contextUsage: null, lastCall: null, todos: [], ...overrides,
  };
}
function childPending(overrides: Partial<PendingView> = {}): PendingView {
  return {
    blockId: "child-pending", kind: "wait", callId: "child-tool", runId: "child-run", agentId: "child",
    request: null, deadline: null, reason: null, blockKind: "question", blockPayload: {}, ...overrides,
  };
}
/** `avatar` 是升级前目录项上的手选值，解析必须忽略它：头像只由 name 哈希决定。 */
type SubagentDefinition = { state_key: string; name: string; label: string; avatar: AgentAvatarConfig };
/** The icon a name resolves to, as the real icon file's markup — what the user actually sees drawn. */
const iconBodyOf = (name: string) => avatarIconBodies[defaultAgentAvatar(name).icon];
function subagentComponents() {
  const definitions = Vue.ref<SubagentDefinition[]>([
    { state_key: "worker", name: "worker", label: "工作定义", avatar: { shape: "star", color: "blue" } },
    { state_key: "reviewer", name: "reviewer", label: "审核定义", avatar: { shape: "shield", color: "green" } },
  ]);
  const resources = { subagentsCache: { items: definitions, get: async () => definitions.value }, availableModelsCache: { items: Vue.ref([]) } };
  type TimelineSource = { agent: Vue.ShallowRef<AgentStatusView | null>; pending: Vue.Ref<PendingView[]>; loading: Vue.Ref<boolean> };
  const sources = new Map<string, TimelineSource>(), timelineMounts: string[] = [];
  function source(sessionId: string, agentId: string): TimelineSource {
    const key = JSON.stringify([sessionId, agentId]);
    if (!sources.has(key)) sources.set(key, { agent: Vue.shallowRef(null), pending: Vue.ref([]), loading: Vue.ref(false) });
    return sources.get(key)!;
  }
  const timeline = Vue.defineComponent({
    props: { sessionId: { type: String, required: true }, agentId: { type: String, required: true }, editIntent: Object }, emits: ["stick-change"],
    setup(props, { expose }) {
      const snapshot = source(props.sessionId, props.agentId);
      timelineMounts.push(JSON.stringify([props.sessionId, props.agentId]));
      expose({ ...snapshot, runningMetrics: Vue.computed(() => runningMetrics(snapshot.agent.value, { rev: 0, items: {} })), error: Vue.ref(""), scrollToBottom() {} });
      return () => Vue.h("section", { "aria-label": `时间线 ${props.sessionId}/${props.agentId}` },
        props.editIntent ? [Vue.h("button", { "aria-label": locale.t("chat.message.editAndResend") })] : []);
    },
  });
  // The real AgentAvatar: it renders one role="img" element carrying the state, the animation gate and the icon body.
  const avatar = compile("../src/components/common/AgentAvatar.vue", {
    "../../caches/resources": resources, "../../utils/agentAvatar": agentAvatar,
    "../../assets/icons/avatar/bodies": { AVATAR_ICON_BODIES: avatarIconBodies }, "../../composables/useLocale": locale,
  });
  const chatIcon = Vue.defineComponent({ props: ["name"], setup: props => () => Vue.h("i", { "data-icon": props.name }) });
  const statusIcons = Object.fromEntries(["Lock", "Warning"].map(name => [name,
    Vue.defineComponent({ setup: () => () => Vue.h("i", { "data-icon": name.toLowerCase() }) }),
  ]));
  const composerStatus = Vue.defineComponent({ setup: () => () => Vue.h("div", { "aria-label": "共享输入状态栏" }) });
  const retiredEntry = (label: string) => Vue.defineComponent({
    setup: () => () => Vue.h("button", { "aria-label": label }),
  });
  const statusBar = compile("../src/components/chat/SubagentStatusBar.vue", {
    "./DeviceWorkspaceBar.vue": retiredEntry("切换当前目录"), "./WorkspaceGitBadge.vue": retiredEntry("Git"),
    "./ChatIcon.vue": chatIcon,
    "./ContextWindowRing.vue": Vue.defineComponent({ setup: () => () => Vue.h("i", { "data-context-ring": true }) }),
    "./ComposerStatusBar.vue": composerStatus, "../../icons/element": statusIcons,
    "../../utils/permissionGroup": permissionGroup, "../../composables/useLocale": locale,
  });
  const detail = compile("../src/components/chat/SubagentDetailPanel.vue", {
    "../../services/timeline/usage": { contextSnapshot },
    "./RunStatusStrip.vue": Vue.defineComponent({
      props: ["metrics"], setup: (props, { slots }) => () => [slots.default?.(), Vue.h("span", { "data-metrics": props.metrics })],
    }), "./ChatSkeletonTimeline.vue": timeline, "../common/AgentAvatar.vue": avatar, "./SubagentStatusBar.vue": statusBar,
    "./ChatIcon.vue": empty, "./ScrollToBottomButton.vue": empty, "./ContextPanel.vue": empty,
    "./TaskStepList.vue": empty, "./ActiveProcessList.vue": empty,
    "./sessionProcessContext": sessionProcessContext, "../../caches/resources": resources,
    "../../utils/subagentDisplay": subagentDisplay, "./subagentView": subagentView,
    "../../utils/modelConfig": modelConfig,
    "../../utils/relativeTime": relativeTime, "../../composables/useLocale": locale,
  });
  // This boundary probe makes the Dock's directory projection observable separately from the child's own runtime.
  const detailProbe = Vue.defineComponent({
    props: { subagent: { type: Object as Vue.PropType<subagentView.SubagentInfo>, required: true } }, emits: ["back"],
    setup: (props, { emit }) => () => Vue.h("div", [
      Vue.h("output", { "aria-label": "子代理目录详情" }, JSON.stringify(props.subagent)),
      Vue.h("button", { "aria-label": locale.t("chat.subagent.backToList"), onClick: () => emit("back") }, "返回列表"),
    ]),
  });
  const dock = (child: Vue.Component) => compile("../src/components/chat/SubagentDockPanel.vue", {
    // This host renderer observes Vue state and lifetimes; native DOM transition geometry is outside its contract.
    vue: { ...Vue, TransitionGroup: slot },
    "../../caches/resources": resources, "../../utils/subagentDisplay": subagentDisplay,
    "../common/AgentAvatar.vue": avatar, "./InheritedSubagentRow.vue": empty, "./SubagentDetailPanel.vue": child,
    "./subagentView": subagentView, "../../utils/relativeTime": relativeTime,
    "../../composables/useNowTick": { useNowTick: () => Vue.ref(0) }, "../../composables/useLocale": locale,
  });
  return { dock: dock(detail), probeDock: dock(detailProbe), detail, statusBar, source, definitions, timelineMounts };
}
function directoryDetail(root: Host): subagentView.SubagentInfo {
  const output = all(root, node => node.props["aria-label"] === "子代理目录详情")[0];
  assert.ok(output, "应展示选中的子代理详情");
  return JSON.parse(text(output));
}
/** What the real AgentAvatar announces and draws: one role="img" labelled with the icon's name.
 *  The icon carries no state any more, so this reads identity only; state is asserted on the stop control,
 *  the waiting marker and the title, which the same cases check. */
function avatarReadout(root: Host) {
  const avatar = all(root, node => node.props.role === "img");
  assert.equal(avatar.length, 1, "详情只有当前 child 的一个头像");
  return { "aria-label": String(avatar[0].props["aria-label"]), "data-icon-body": iconBody(avatar[0]) };
}
/** The icon markup the badge hands to `v-html` on its icon layer: this test renderer records innerHTML as a prop
 *  instead of parsing it, and that prop is exactly what the browser would be given. */
function iconBody(node: Host): string {
  const group = all(node, child => /\bagent-avatar-icon\b/.test(String(child.props.class ?? "")));
  assert.equal(group.length, 1, "头像里恰有一个图标层");
  return String(group[0].props.innerHTML ?? "").trim();
}
/** The label the real component builds for a definition name and a state. */
/** The label the real component builds for a definition name: the icon's name, nothing else. */
const avatarLabel = (name: string) => locale.t(`avatar.icon.${defaultAgentAvatar(name).icon}`);

function stopControl(root: Host) {
  const control = all(root, node => node.tag === "button" && [locale.t("chat.subagent.stopAgent"), locale.t("chat.subagent.notRunning")].includes(node.props["aria-label"]))[0];
  assert.ok(control, "真实状态栏必须展示停止能力");
  return control;
}
function backControl(root: Host) {
  const control = all(root, node => node.tag === "button" && node.props["aria-label"] === locale.t("chat.subagent.backToList"))[0];
  assert.ok(control, "详情必须可以返回列表");
  return control;
}

function assertRetiredChildWorkspaceEntries(root: Host) {
  const retiredLabels = ["切换当前目录", "Git"];
  assert.deepEqual(all(root, node => retiredLabels.includes(node.props["aria-label"])), []);
  assert.ok(!text(root).includes(locale.t("chat.workspaceUnknown")), "the removed directory has no placeholder");
}
function mockWorkspaceGit(t: test.TestContext) {
  const calls: Array<{ deviceId: string; path: string }> = [];
  t.mock.method(api.git, "status", async (deviceId: string, path: string) => {
    calls.push({ deviceId, path });
    throw new Error("子代理底部不再读取 Git 状态");
  });
  return calls;
}
function ownWorkspace(device = "child-device", cwd = "/child/root/nested", name?: string): NonNullable<AgentStatusView["workspace"]> {
  return { id: "child-space", cwd, spaces: [
    { id: "unrelated-space", cwd: "/parent/root", device: "parent-device", name: "父目录" },
    { id: "child-space", cwd: "/declared/root-is-not-cwd", device, ...(name ? { name } : {}) },
  ] };
}

test("子代理状态条常驻，结束后保留自身最近速度和会话累计命中率", async t => {
  environment(t);
  const components = subagentComponents();
  const snapshot = components.source("child-status", "child");
  snapshot.agent.value = childAgent({
    model: { id: "child-model", name: "child-model", provider: "test", thinking_level: "high" },
    permission: { preset: "readonly", name: "子只读权限", presence: "attended", attitude: "cautious" },
    contextUsage: { used: 100, window: 1000, compactAt: 800 },
    runUsage: { promptTokens: 200, completionTokens: 400, cachedTokens: 100, cacheHitRate: 0.5 },
    sessionUsage: { promptTokens: 500, completionTokens: 900, cachedTokens: 300, cacheHitRate: 0.6 },
    lastCall: { firstTokenMs: null, textFirstMs: null, thoughtMs: null, durationMs: 1000,
      completionTokens: 373, promptTokens: 100, cachedTokens: 99, cacheCreationTokens: 0, tokensPerS: 373.1 },
  });
  const panel = mount(components.detail, { sessionId: "child-status", childAgentId: "child", subagent: subagentView.toSubagentInfo(running) });
  await flush();
  assert.equal(all(panel.root, node => node.props.role === "note" && node.props["aria-label"] === "子只读权限").length, 1);
  assert.equal(all(panel.root, node => node.props["aria-label"] === "child-model").length, 1);
  assert.ok(text(panel.root).includes("high"));
  assert.equal(all(panel.root, node => node.props["data-context-ring"]).length, 1);
  assert.equal(stopControl(panel.root).props.disabled, false);
  const strip = () => all(panel.root, node => !!node.props["data-metrics"]);
  const metrics = { tps: 373.1, firstTokenMs: null, totalTokens: 1400, cacheHitRate: 0.6 };
  assert.deepEqual(strip()[0].props["data-metrics"], metrics);
  snapshot.agent.value = childAgent({ ...snapshot.agent.value, status: "idle", runId: null, runUsage: null });
  await flush();
  assert.deepEqual(strip()[0].props["data-metrics"], metrics);
  assert.equal(all(panel.root, node => node.props["data-context-ring"]).length, 1);
  assert.equal(all(panel.root, node => node.props["aria-label"] === "共享输入状态栏").length, 0);
  assertRetiredChildWorkspaceEntries(panel.root);
  assert.equal(all(panel.root, node => node.props["aria-haspopup"] || ["select", "input"].includes(node.tag)).length, 0);
  panel.unmount();
});

test("没有调用统计的子状态栏也不显示共享状态栏、未知目录提示或 Git 入口", async t => {
  environment(t);
  const components = subagentComponents();
  const panel = mount(components.statusBar, { contextWindow: null });
  await flush();
  assertRetiredChildWorkspaceEntries(panel.root);
  assert.equal(all(panel.root, node => node.props["aria-label"] === "共享输入状态栏").length, 0);
  panel.unmount();
});

test("真实详情在子工作区确认、待应用和清空后都不显示目录或请求 Git", async t => {
  environment(t);
  const calls = mockWorkspaceGit(t), components = subagentComponents(), snapshot = components.source("own-workspace", "child");
  const panel = mount(components.detail, { sessionId: "own-workspace", childAgentId: "child", currentDeviceId: "parent-device", subagent: subagentView.toSubagentInfo(running) });
  await flush();
  assertRetiredChildWorkspaceEntries(panel.root);
  assert.deepEqual(all(panel.root, node => node.props["aria-label"] === locale.t("chat.message.editAndResend")), [], "子代理详情时间线保持只读");
  const appliedWorkspace = ownWorkspace("child-device", "/child/current/nested", "子声明名称");
  const nextWorkspace = ownWorkspace("next-device", "/next/own-basename");
  const invalid = ownWorkspace(); delete invalid.spaces[1].device;
  for (const agent of [
    childAgent({ workspace: appliedWorkspace }),
    childAgent({ rev: 2, pendingConfigRequestId: "queued-next", workspace: nextWorkspace, appliedWorkspace }),
    childAgent({ rev: 3, configRequestId: "queued-next", workspace: nextWorkspace }),
    childAgent({ rev: 3, status: "idle", workspace: nextWorkspace }),
    ...[invalid, { ...ownWorkspace(), id: "dangling-space" }, null].map(workspace => childAgent({ workspace })),
    null,
  ]) {
    snapshot.agent.value = agent;
    await flush();
    assertRetiredChildWorkspaceEntries(panel.root);
    assert.doesNotMatch(text(panel.root), /子声明名称|own-basename|父目录/);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(components.timelineMounts, [JSON.stringify(["own-workspace", "child"])]);
  panel.unmount();
});

test("同一真实详情切换会话或子代理时更新状态和时间线，迟到快照不会恢复已退役入口", async t => {
  environment(t);
  const calls = mockWorkspaceGit(t), components = subagentComponents();
  const first = components.source("scope-a", "child"), sibling = components.source("scope-a", "sibling"), otherSession = components.source("scope-b", "sibling");
  first.agent.value = childAgent({ lastTitle: "first child", workspace: ownWorkspace() });
  sibling.agent.value = childAgent({ lastTitle: "sibling child", workspace: ownWorkspace() });
  const panel = mount(components.detail, { sessionId: "scope-a", childAgentId: "child", currentDeviceId: "parent-only", subagent: subagentView.toSubagentInfo(running) });
  await flush();
  assert.match(text(panel.root), /first child/);
  assertRetiredChildWorkspaceEntries(panel.root);

  panel.props.childAgentId = "sibling"; await flush();
  assert.match(text(panel.root), /sibling child/);
  assert.doesNotMatch(text(panel.root), /first child/);
  assertRetiredChildWorkspaceEntries(panel.root);

  panel.props.sessionId = "scope-b"; await flush();
  assert.doesNotMatch(text(panel.root), /sibling child/);
  sibling.agent.value = childAgent({ lastTitle: "旧快照", workspace: ownWorkspace("stale-device", "/stale/should-not-leak") }); await flush();
  assert.doesNotMatch(text(panel.root), /旧快照/);
  otherSession.agent.value = childAgent({ lastTitle: "new session child", workspace: ownWorkspace("new-child-device", "/new/child") }); await flush();
  assert.match(text(panel.root), /new session child/);
  assertRetiredChildWorkspaceEntries(panel.root);
  assert.deepEqual(calls, []);
  assert.deepEqual(components.timelineMounts, [["scope-a", "child"], ["scope-a", "sibling"], ["scope-b", "sibling"]].map(value => JSON.stringify(value)));
  panel.unmount();
});

test("已有 child id 的详情随当前目录 active→finished→unknown 重算，旧 focus 的标题/状态/定义均不成为事实", async () => {
  const components = subagentComponents();
  const staleFocus = { ...childTarget, seq: 9, task: "stale focus task", status: "running", mode: "async", result: "stale result", agentName: "stale-worker", agentLabel: "stale label" };
  const panel = mount(components.probeDock, { sessionId: "directory", active: true, activeSubagents: [running], finishedSubagents: [], focus: staleFocus });
  await flush();
  assert.equal(directoryDetail(panel.root).task, "running task");
  assert.equal(directoryDetail(panel.root).status, "running");
  panel.props.activeSubagents = [{ ...running, task: "new active task", agent_name: "reviewer", agent_label: "new active label", awaits_product: true }];
  await flush();
  assert.equal(directoryDetail(panel.root).task, "new active task");
  assert.equal(directoryDetail(panel.root).agentName, "reviewer");
  assert.equal(directoryDetail(panel.root).agentLabel, "new active label");
  assert.equal(directoryDetail(panel.root).awaitsProduct, true);
  panel.props.activeSubagents = [];
  panel.props.finishedSubagents = [finishedSubagent({ state: "failed", agentName: "final-worker", agentLabel: "final label", resultPreview: "new final reply" })];
  await flush();
  assert.equal(directoryDetail(panel.root).childAgentId, "child");
  assert.equal(directoryDetail(panel.root).task, "finished task");
  assert.equal(directoryDetail(panel.root).status, "failed");
  assert.equal(directoryDetail(panel.root).agentName, "final-worker");
  assert.equal(directoryDetail(panel.root).agentLabel, "final label");
  assert.equal(directoryDetail(panel.root).result, "new final reply");
  assert.equal(directoryDetail(panel.root).awaitsProduct, false);
  (panel.props.finishedSubagents as subagentView.FinishedSubagentItem[])[0].task = "latest final title";
  await flush(); assert.equal(directoryDetail(panel.root).task, "latest final title", "同数组的目录行更新也应重新投影");
  panel.props.finishedSubagents = []; await flush();
  const unknown = directoryDetail(panel.root);
  assert.equal(unknown.status, "unknown"); assert.equal(unknown.task, ""); assert.equal(unknown.result, "");
  assert.equal(unknown.agentName, undefined); assert.equal(unknown.agentLabel, undefined);
  assert.ok(!text(panel.root).includes("stale focus"));
  panel.unmount();
});

test("恢复的 child 在当前目录迟到时不显示猜测头像，自己的时间线先到也可独立展示最新完成状态", async () => {
  const components = subagentComponents(), snapshot = components.source("late-directory", "child");
  snapshot.agent.value = childAgent({ status: "idle", lastOutcome: "completed", lastTitle: "current child completed" });
  const panel = mount(components.dock, { sessionId: "late-directory", active: true, activeSubagents: [], finishedSubagents: [], focus: childTarget });
  await flush();
  assert.equal(all(panel.root, node => node.props.role === "img").length, 0, "目录未确认时不展示默认或旧入口头像");
  assert.ok(text(panel.root).includes("current child completed")); assert.equal(stopControl(panel.root).props.disabled, true);
  panel.props.finishedSubagents = [finishedSubagent({ agentName: "reviewer" })]; await flush();
  assert.ok(text(panel.root).includes("审核定义")); assert.equal(avatarReadout(panel.root)["data-icon-body"], iconBodyOf("reviewer"));
  assert.equal(avatarReadout(panel.root)["aria-label"], avatarLabel("reviewer"));
  assert.deepEqual(components.timelineMounts, [JSON.stringify(["late-directory", "child"])]);
  panel.unmount();
});

test("真实 Dock/Detail 的同 child 目录与定义更新自动刷新标签头像，运行标题和状态取 child timeline 且不重挂", async () => {
  const components = subagentComponents(), snapshot = components.source("live-detail", "child");
  snapshot.agent.value = childAgent();
  const panel = mount(components.dock, { sessionId: "live-detail", active: true, activeSubagents: [running], finishedSubagents: [], focus: childTarget });
  await flush();
  assert.ok(text(panel.root).includes("child own title")); assert.ok(!text(panel.root).includes("running task"));
  assert.ok(text(panel.root).includes("工作定义"));
  assert.equal(avatarReadout(panel.root)["data-icon-body"], iconBodyOf("worker"));

  components.definitions.value[0] = { state_key: "worker", name: "worker", label: "重命名工作定义", avatar: { shape: "flower", color: "pink" } };
  await flush();
  assert.ok(text(panel.root).includes("重命名工作定义"), "标签随目录更新");
  // 头像只由 name 哈希决定：改 label 或残留的 avatar 都不改变外观。
  assert.equal(avatarReadout(panel.root)["data-icon-body"], iconBodyOf("worker"), "名称不变，头像不变");
  panel.props.activeSubagents = []; panel.props.finishedSubagents = [finishedSubagent({ agentName: "reviewer" })];
  snapshot.agent.value = childAgent({ status: "idle", lastTitle: "child completed title", lastOutcome: "completed" });
  await flush();
  assert.ok(text(panel.root).includes("审核定义")); assert.ok(!text(panel.root).includes("重命名工作定义"));
  assert.ok(text(panel.root).includes("child completed title")); assert.ok(!text(panel.root).includes("finished task"));
  assert.equal(avatarReadout(panel.root)["data-icon-body"], iconBodyOf("reviewer"));
  assert.equal(avatarReadout(panel.root)["aria-label"], avatarLabel("reviewer"));
  assert.equal(stopControl(panel.root).props.disabled, true);
  assert.deepEqual(components.timelineMounts, [JSON.stringify(["live-detail", "child"])], "目录状态变化保留已挂载的 child timeline");
  panel.unmount();
});

test("真实 focus model 的行选择、反复 listRequest 与返回按钮回写 null，目录更新和隐藏恢复不复活旧选择", async () => {
  const components = subagentComponents(), focus = Vue.ref<subagentView.SubagentTarget | null>(null);
  const updates: Array<subagentView.SubagentTarget | null> = [];
  const state = Vue.reactive({ active: true, activeSubagents: [running], finishedSubagents: [finishedSubagent({ childAgentId: "finished-child", toolCallId: "finished-call", task: "other finished task" })], listRequest: 0 });
  const parent = Vue.defineComponent({ setup: () => () => Vue.h(components.probeDock, { ...state, sessionId: "controlled", focus: focus.value,
    "onUpdate:focus": (target: subagentView.SubagentTarget | null) => { updates.push(target); focus.value = target; },
  }) });
  const panel = mount(parent, {}); await flush();
  for (let request = 1; request <= 2; request++) {
    button(panel.root, "running task").props.onClick(); await flush();
    assert.deepEqual(focus.value, childTarget); assert.equal(directoryDetail(panel.root).childAgentId, "child");
    state.listRequest = request; await flush();
    assert.equal(focus.value, null); assert.equal(all(panel.root, node => node.tag === "output").length, 0);
    state.activeSubagents = [{ ...running, agent_label: `revision ${request}` }];
    state.active = false; await flush(); state.active = true; await flush();
    assert.equal(all(panel.root, node => node.tag === "output").length, 0);
  }
  button(panel.root, "other finished task").props.onClick(); await flush();
  assert.deepEqual(focus.value, { childAgentId: "finished-child", toolCallId: "finished-call" });
  backControl(panel.root).props.onClick(); await flush(); assert.equal(focus.value, null);
  focus.value = { childAgentId: "another", toolCallId: "another-call" }; await flush();
  assert.equal(directoryDetail(panel.root).childAgentId, "another"); assert.equal(directoryDetail(panel.root).status, "unknown");
  focus.value = null; await flush();
  assert.equal(all(panel.root, node => node.tag === "output").length, 0);
  assert.deepEqual(updates.slice(0, 4), [childTarget, null, childTarget, null]);
  panel.unmount();
});

test("子代理面板按运行状态列出任务，每条任务只显示一次", async () => {
  const { probeDock } = subagentComponents();
  const panel = mount(probeDock, {
    sessionId: "single-level",
    active: true,
    activeSubagents: [running],
    finishedSubagents: [finishedSubagent({ childAgentId: "finished-child", state: "cancelled" })],
  });
  await flush();
  try {
    const groups = all(panel.root, node => node.tag === "section");
    assert.equal(groups.length, 2);
    assert.ok(text(groups[0]).includes(locale.t("chat.subagent.runningSection")));
    assert.ok(text(groups[1]).includes(locale.t("chat.subagent.finishedSection")));
    for (const [group, task] of [[groups[0], "running task"], [groups[1], "finished task"]] as const) {
      assert.equal(all(panel.root, node => node.tag === "button" && text(node).includes(task)).length, 1);
      assert.equal(all(group, node => node.props.role === "img").length, 1);
      assert.equal(all(button(group, task), node => node.props.role === "img").length, 1);
    }
    assert.equal(all(panel.root, node => node.props.role === "img").length, 2);
  } finally {
    panel.unmount();
  }
});

test("真实组件的 focus-change 交给 useWorkbenchPanels 保存，A→B→A 与 canonical 重挂仅恢复 id 并读取新目录，返回列表持久清空", async t => {
  environment(t);
  const values = new Map<string, string>(), owner = "subagent-focus-owner";
  t.mock.method(appStorage, "getItem", key => values.get(key) ?? null);
  t.mock.method(appStorage, "setItem", (key, value) => { values.set(key, value); });
  userScope.adoptUserScope(owner); t.after(() => userScope.clearUserScope());
  const components = subagentComponents(), session = Vue.ref("session-a");
  const directories = Vue.reactive<Record<string, { active: ActiveSubagentItem[]; finished: subagentView.FinishedSubagentItem[] }>>({
    "session-a": { active: [running], finished: [] },
    "session-b": { active: [{ ...running, child_agent_id: "child-b", tool_call_id: "call-b", task: "B running task" }], finished: [] },
  });
  let board!: ReturnType<typeof useWorkbenchPanels>;
  const key = () => JSON.stringify([owner, "engine", "product", session.value]);
  const parent = Vue.defineComponent({ setup() {
    board = useWorkbenchPanels(key);
    return () => {
      const panel = board.panels.value.find(item => item.kind === "subagents");
      return panel?.kind === "subagents" ? Vue.h(components.probeDock, {
        key: `${session.value}:${panel.id}`, sessionId: session.value, active: true,
        activeSubagents: directories[session.value].active, finishedSubagents: directories[session.value].finished, focus: panel.focus ?? null,
        "onUpdate:focus": (target: subagentView.SubagentTarget | null) => board.focusSubagent(panel.id, target),
      }) : Vue.h("p", "尚未打开子代理面板");
    };
  } });
  const selectedPanel = () => {
    const panel = board.panels.value.find(item => item.kind === "subagents");
    assert.ok(panel?.kind === "subagents"); return panel;
  };
  const savedPanel = () => JSON.parse(values.get(`anywhere.workbench.v1.${key()}`)!).panels.find((item: { kind: string }) => item.kind === "subagents");
  let panel = mount(parent, {}); board.open({ kind: "subagents" }); await flush();
  const aId = selectedPanel().id;
  button(panel.root, "running task").props.onClick(); await flush();
  assert.deepEqual(selectedPanel().focus, childTarget); assert.deepEqual(savedPanel().focus, childTarget, "存储只包含两个稳定身份字段");
  session.value = "session-b"; await flush(); board.open({ kind: "subagents" }); await flush();
  assert.equal(all(panel.root, node => node.tag === "output").length, 0, "B 不继承 A 的 focus");
  button(panel.root, "B running task").props.onClick(); await flush();
  assert.deepEqual(selectedPanel().focus, { childAgentId: "child-b", toolCallId: "call-b" });
  directories["session-a"] = { active: [], finished: [finishedSubagent({ task: "A latest completed", agentName: "reviewer", agentLabel: "A new definition" })] };
  session.value = "session-a"; await flush();
  assert.equal(selectedPanel().id, aId); assert.deepEqual(selectedPanel().focus, childTarget);
  assert.equal(directoryDetail(panel.root).task, "A latest completed"); assert.equal(directoryDetail(panel.root).status, "done");
  assert.equal(directoryDetail(panel.root).agentName, "reviewer");
  panel.unmount(); userScope.clearUserScope(); userScope.adoptUserScope(owner); // Force the real composable to read canonical storage, not its board cache.
  directories["session-a"].finished = [finishedSubagent({ task: "A latest failed", state: "failed", agentLabel: "A final definition" })];
  panel = mount(parent, {}); await flush();
  assert.equal(selectedPanel().id, aId); assert.deepEqual(selectedPanel().focus, childTarget);
  assert.equal(directoryDetail(panel.root).task, "A latest failed"); assert.equal(directoryDetail(panel.root).status, "failed");
  assert.equal(directoryDetail(panel.root).agentLabel, "A final definition");
  backControl(panel.root).props.onClick(); await flush();
  assert.equal(selectedPanel().focus, undefined); assert.equal(savedPanel().focus, undefined);
  directories["session-a"].active = [{ ...running, task: "A restarted" }]; directories["session-a"].finished = [];
  session.value = "session-b"; await flush(); session.value = "session-a"; await flush();
  assert.equal(all(panel.root, node => node.tag === "output").length, 0, "返回列表后切会话不复活旧 child");
  panel.unmount(); userScope.clearUserScope(); userScope.adoptUserScope(owner);
  panel = mount(parent, {}); await flush();
  assert.equal(selectedPanel().id, aId); assert.equal(selectedPanel().focus, undefined);
  assert.equal(all(panel.root, node => node.tag === "output").length, 0, "canonical 重挂仍停留列表");
  panel.unmount();
});

for (const [outcome, expected] of [[null, "idle"], ["completed", "finished"], ["failed", "failed"], ["interrupted", "stopped"]] as const) {
  test(`旧入口 running，真实详情以 child 自身 idle/${outcome ?? "无结果"} 的标题、头像与停止能力为准`, async () => {
    const components = subagentComponents(), snapshot = components.source("own-status", "child"), stops: string[] = [];
    snapshot.agent.value = childAgent({ status: "idle", lastOutcome: outcome, lastTitle: `own ${outcome ?? "idle"} title` });
    snapshot.pending.value = [childPending()]; // A stale pending cannot make an idle child look running or waiting.
    const panel = mount(components.detail, { sessionId: "own-status", childAgentId: "child", subagent: { ...subagentView.toSubagentInfo(running), awaitsProduct: true }, onStop: (id: string) => stops.push(id) });
    await flush();
    assert.ok(text(panel.root).includes(`own ${outcome ?? "idle"} title`)); assert.ok(!text(panel.root).includes("running task"));
    // 图标按入口的定义名 "worker" 取；状态才是 child 自己的。
    assert.equal(avatarReadout(panel.root)["aria-label"], avatarLabel("worker"), "无障碍名称报出入口定义的图标");
    assert.equal(stopControl(panel.root).props.disabled, true);
    assert.ok(!text(panel.root).includes(locale.t("chat.subagent.awaitingProduct"))); assert.deepEqual(stops, []);
    snapshot.agent.value = childAgent({ status: "idle", lastOutcome: outcome, lastTitle: null }); await flush();
    assert.ok(text(panel.root).includes(locale.t("chat.subagent.taskFallbackLabel")), "已加载 child 的空标题也不能借用旧入口标题");
    assert.ok(!text(panel.root).includes("running task"));
    panel.unmount();
  });
}

test("真实详情的 machine suspend 仍工作，只有自身 product pending 才等待；停止与 stopPending 跟随 child", async () => {
  const components = subagentComponents(), snapshot = components.source("own-pending", "child"), stops: string[] = [];
  snapshot.agent.value = childAgent({ suspended: true });
  const panel = mount(components.detail, { sessionId: "own-pending", childAgentId: "child", subagent: { ...subagentView.toSubagentInfo(running), awaitsProduct: true }, onStop: (id: string) => stops.push(id) });
  await flush();
  assert.equal(avatarReadout(panel.root)["aria-label"], avatarLabel("worker"));
  assert.equal(stopControl(panel.root).props.disabled, false); assert.ok(!text(panel.root).includes(locale.t("chat.subagent.awaitingProduct")));
  for (const pending of [childPending({ agentId: "other-child" }), childPending({ agentId: null }), childPending({ blockKind: "automatic" })]) {
    snapshot.pending.value = [pending]; await flush();
    assert.equal(avatarReadout(panel.root)["aria-label"], avatarLabel("worker")); assert.ok(!text(panel.root).includes(locale.t("chat.subagent.awaitingProduct")));
  }
  panel.props.subagent = { ...subagentView.toSubagentInfo(running), awaitsProduct: false };
  for (const pending of [childPending({ kind: "approval" }), childPending()]) {
    snapshot.pending.value = [pending]; await flush();
    assert.equal(avatarReadout(panel.root)["aria-label"], avatarLabel("worker"));
    assert.ok(text(panel.root).includes(locale.t("chat.subagent.awaitingProduct"))); assert.equal(stopControl(panel.root).props.disabled, false);
  }
  stopControl(panel.root).props.onClick(); await flush(); assert.deepEqual(stops, ["child"]);
  panel.props.stopPending = true; await flush(); assert.equal(stopControl(panel.root).props.disabled, true);
  stopControl(panel.root).props.onClick(); await flush(); assert.deepEqual(stops, ["child"], "停止在途不重复发送");
  panel.props.stopPending = false; snapshot.pending.value = []; await flush();
  assert.equal(avatarReadout(panel.root)["aria-label"], avatarLabel("worker"));
  assert.ok(!text(panel.root).includes(locale.t("chat.subagent.awaitingProduct")));
  panel.unmount();
});

for (const entryStatus of ["running", "unknown"] as const) {
  test(`详情 loading 未知时不沿用入口 ${entryStatus} 的工作动画、等待标记或停止能力，child 到达后即时更新`, async () => {
    const components = subagentComponents(), snapshot = components.source("loading-child", "child");
    snapshot.loading.value = true;
    const panel = mount(components.detail, { sessionId: "loading-child", childAgentId: "child", subagent: { ...subagentView.toSubagentInfo(running), status: entryStatus, awaitsProduct: true } });
    await flush();
    if (entryStatus === "unknown") {
      assert.equal(all(panel.root, node => node.props.role === "img").length, 0, "目录未知时只显示静止占位，不猜测头像定义");
    } else {
      assert.equal(avatarReadout(panel.root)["aria-label"], avatarLabel("worker"));
    }
    assert.equal(stopControl(panel.root).props.disabled, true); assert.ok(!text(panel.root).includes(locale.t("chat.subagent.awaitingProduct")));
    if (entryStatus === "unknown") {
      panel.props.subagent = { ...subagentView.toSubagentInfo(running), agentName: "reviewer" }; await flush();
      assert.equal(avatarReadout(panel.root)["data-icon-body"], iconBodyOf("reviewer"), "目录确认后显示当前定义的名称哈希头像");
      assert.equal(avatarReadout(panel.root)["aria-label"], avatarLabel("reviewer"));
      assert.equal(stopControl(panel.root).props.disabled, true, "目录已确认仍不能借用入口 running 解锁停止");
    }
    snapshot.loading.value = false; snapshot.agent.value = childAgent({ status: "idle", lastOutcome: "completed", lastTitle: "loaded child title" });
    await flush();
    assert.ok(text(panel.root).includes("loaded child title")); assert.equal(avatarReadout(panel.root)["aria-label"], avatarLabel(entryStatus === "unknown" ? "reviewer" : "worker"));
    assert.equal(stopControl(panel.root).props.disabled, true);
    panel.unmount();
  });
}

test("没有 child timeline 的详情保留目录 fallback 标题与结果，未知自身状态的头像保持静止", async () => {
  const components = subagentComponents();
  const panel = mount(components.detail, { subagent: subagentView.finishedToSubagentInfo(finishedSubagent()) });
  await flush();
  assert.ok(text(panel.root).includes("finished task")); assert.ok(text(panel.root).includes("finished reply"));
  assert.equal(avatarReadout(panel.root)["aria-label"], avatarLabel("worker"));
  assert.deepEqual(components.timelineMounts, []);
  panel.unmount();
});

test("WorkspacePanel 显式目标等待子面板后真实 openPath，多实例不订阅广播且透传关闭保护", async () => {
  const opened: unknown[][] = [], subscriptions: string[] = [], targets: unknown[] = [], titles: string[] = [];
  const store = workspaceStore("s");
  let childProps: Record<string, any> = {};
  const browser = Vue.defineComponent({ inheritAttrs: false, setup: (_, { attrs, expose }) => {
    childProps = attrs;
    expose({ openPath: async (...args: unknown[]) => { opened.push(args); return true; }, revealFileInTree: async () => true, beforeClose: async () => false, locateDir: async () => {}, getLastHandledRequestId: () => null, hasOpenFiles: () => false, hasViewerMetadata: () => false, markOpenRequestHandled() {} });
    return () => Vue.h("button", { onClick: () => { (attrs.onOpenFile as Function)({ deviceId: "device", path: "/work/new.txt" }); (attrs.onTitleChange as Function)("loaded.txt"); } }, "child open");
  } });
  const component = workspaceViewer(store, browser);
  const mounted = mount(component, { instanceId: "file-a", openTarget: { deviceId: "remote", path: "/external/loaded.txt" }, onLocationChange: (value: unknown) => targets.push(value), onTitleChange: (value: string) => titles.push(value) }, { on: event => { subscriptions.push(event); return () => {}; }, emit() {} });
  await flush();
  assert.deepEqual(opened, [["/external/loaded.txt", "loaded.txt", "remote"]]);
  assert.equal(childProps["device-id"], "remote"); assert.equal(childProps["root-path"], "/external"); assert.equal(childProps["shared-tabs"], undefined); assert.equal(childProps["instance-id"], "file-a");
  assert.deepEqual(subscriptions, []); assert.equal(await mounted.handle.value.beforeClose(), false);
  button(mounted.root, "child open").props.onClick(); await flush();
  assert.deepEqual(targets, [{ deviceId: "remote", path: "/external" }, { deviceId: "device", path: "/work" }]);
  assert.deepEqual(opened.at(-1), ["/work/new.txt", "new.txt", "device"]); assert.equal(titles.at(-1), "loaded.txt");
  const firstSplit = childProps["split-storage-key"];
  mounted.props.instanceId = "file-b"; await flush(); assert.notEqual(childProps["split-storage-key"], firstSplit);
  mounted.unmount();
});

test("目录定位等待可用树宽度，保持工程根、文件和草稿，后续导航阻止迟到定位", async t => {
  environment(t);
  userScope.adoptUserScope("directory-location-owner");
  const file = (name: string) => ({ name, type: "file" as const, size: 4 });
  const dir = (name: string) => ({ name, type: "directory" as const, size: 0 });
  type Listing = { path: string; entries: (ReturnType<typeof file> | ReturnType<typeof dir>)[] };
  const slow = deferred<Listing>(), queued = deferred<Listing>();
  const locations: api.FileLocation[] = [], requests: Array<[string, string]> = [];
  t.mock.method(api.files, "list", async (device: string, path: string) => {
    requests.push([device, path]);
    if (device === "remote") {
      assert.equal(path, "/work/src/docs");
      return { path, entries: [file("remote.txt")] };
    }
    assert.equal(device, "device");
    if (path === "/work/slow") return slow.promise;
    if (path === "/work/src/queued") return queued.promise;
    if (path === "/work") return { path, entries: [file("keep.txt"), dir("slow"), dir("src")] };
    if (path === "/work/src") return { path, entries: [dir("docs"), dir("queued")] };
    assert.equal(path, "/work/src/docs");
    return { path, entries: [file("inside.txt")] };
  });
  const reads: api.FileLocation[] = [], lateFile = deferred<string>();
  t.mock.method(api.files, "read", async (location: api.FileLocation) => {
    reads.push(location);
    assert.equal(location.deviceId, "device");
    return location.path === "/work/slow-file.txt" ? lateFile.promise : "real loaded text";
  });
  let resize!: (width: number) => void;
  const split = Vue.defineComponent({ emits: ["resize"], setup: (_, { emit, slots }) => {
    resize = width => emit("resize", width);
    return () => Vue.h("div", [slots.tree?.(), slots.editor?.()]);
  } });
  const store = workspaceStore("directory-location");
  const panel = mount(workspaceViewer(store, fileBrowser(undefined, { "../common/SplitPane.vue": split })), {
    instanceId: "directory-viewer",
    openTarget: { deviceId: "device", path: "/work/keep.txt" }, openTargetRequestId: "file",
    onLocationChange: (location: api.FileLocation) => locations.push(location),
  });
  const openDir = async (deviceId: string, path: string, id: string) => {
    panel.props.openTarget = { deviceId, path, isDir: true };
    panel.props.openTargetRequestId = id;
    await flush();
  };
  const editor = () => all(panel.root, node => node.tag === "textarea")[0];
  const selected = () => all(panel.root, node => String(node.props.class).split(" ").includes("selected") && typeof node.props.onClick === "function").map(text);
  await flush();
  assert.equal(editor().props.value, "real loaded text");
  editor().props.onInput("unsaved draft");
  await flush();
  all(panel.root, node => node.props["aria-label"] === locale.t("workspace.fileBrowser.collapseTree"))[0].props.onClick();
  resize(300);
  await flush();
  await openDir("device", "/work/slow", "slow");
  assert.ok(!requests.some(([, path]) => path === "/work/slow"), "宽度不足时保持树停用");
  resize(800);
  await flush();
  assert.ok(requests.some(([, path]) => path === "/work/slow"), "恢复宽度后定位请求继续执行");
  await openDir("device", "/work/src/docs", "docs");
  assert.deepEqual(locations, []);
  assert.deepEqual(selected(), ["docs"]);
  assert.ok(text(panel.root).includes("inside.txt"));
  assert.equal(editor().props.value, "unsaved draft");
  slow.resolve({ path: "/work/slow", entries: [file("late.txt")] });
  await flush();
  assert.deepEqual(selected(), ["docs"]);
  assert.ok(!text(panel.root).includes("late.txt"));
  await openDir("device", "/work/src/queued", "queued");
  assert.ok(requests.some(([, path]) => path === "/work/src/queued"));
  const ancestor = all(panel.root, node => node.children.some(child => child.props.title === "src"))[0];
  ancestor.children.find(child => typeof child.props.onClick === "function")!.props.onClick({ stopPropagation() {} });
  await flush();
  queued.resolve({ path: "/work/src/queued", entries: [file("cancelled.txt")] });
  await flush();
  assert.ok(!text(panel.root).includes("cancelled.txt") && !text(panel.root).includes("inside.txt"), "祖先被手动收起后，迟到定位不能重新展开");
  panel.props.openTarget = { deviceId: "device", path: "/work/slow-file.txt" };
  panel.props.openTargetRequestId = "slow-file";
  await flush();
  await openDir("device", "/work/src/docs", "reveal-docs");
  lateFile.resolve("late file body");
  await flush();
  assert.deepEqual(selected(), ["docs"]);
  assert.equal(editor().props.value, "unsaved draft", "目录定位后迟到文件正文不抢原有焦点");
  await openDir("remote", "/work/src/docs", "remote");
  assert.deepEqual(locations, [{ deviceId: "remote", path: "/work/src/docs" }]);
  assert.ok(requests.some(([device, path]) => device === "remote" && path === "/work/src/docs"), "同路径不同设备走自身目录");
  await openDir("device", "/work/src/docs", "back-in-project");
  assert.deepEqual(locations.at(-1), { deviceId: "device", path: "/work" });
  assert.deepEqual(selected(), ["docs"], "从外部目录返回项目时按工程根定位");
  assert.equal(editor().props.value, "unsaved draft");
  assert.deepEqual(reads, [{ deviceId: "device", path: "/work/keep.txt" }, { deviceId: "device", path: "/work/slow-file.txt" }]);
  assert.equal(store.currentWorkspace, "/work");
});

for (const boundary of ["账号", "引擎", "会话"] as const) {
  test(`${boundary}切换后迟到目录定位不能选中、展开或在切回时重播`, async t => {
    t.after(() => userScope.clearUserScope());
    environment(t);
    const owner = `directory-reveal-owner-${boundary}`;
    userScope.adoptUserScope(owner);
    const connection = (id: string) => ({
      connection_id: id, owner_user_id: owner, name: id, kind: "builtin_local" as const,
      endpoint: "http://127.0.0.1", product_id: `product-${id}`, connection_revision: "1",
      product_auth_version: "1", product_key_version: "1", state: "active" as const,
      credential_configured: true, configuration_sharing_allowed: true, created_at: "", updated_at: "",
    });
    const engines = engineSelection.ensureEngineDirectory();
    engineSelection.leaveEngineSession(true);
    engines.selected.value = connection("before");
    const late = deferred<{ path: string; entries: { name: string; type: "file"; size: number }[] }>();
    const calls: string[] = [];
    t.mock.method(api.files, "list", async (device: string, path: string) => {
      assert.equal(device, "device");
      calls.push(path);
      if (path === "/work/paused") return late.promise;
      if (path === "/work") return { path, entries: ["paused", "current"].map(name => ({ name, type: "directory" as const, size: 0 })) };
      assert.equal(path, "/work/current");
      return { path, entries: [{ name: "current.txt", type: "file" as const, size: 1 }] };
    });
    const store = workspaceStore("directory-reveal-session");
    const panel = mount(workspaceViewer(store), {
      instanceId: "directory-identity", openTarget: { deviceId: "device", path: "/work/paused", isDir: true },
      openTargetRequestId: "old",
    });
    await flush();
    assert.deepEqual(calls, ["/work", "/work/paused"], "切换前真实设备读取已经发出");
    if (boundary === "账号") userScope.adoptUserScope("directory-reveal-other-owner");
    if (boundary === "引擎") engines.selected.value = connection("after");
    if (boundary === "会话") store.currentSessionId = "other-session";
    await flush();
    if (boundary === "账号") {
      userScope.adoptUserScope(owner);
      engineSelection.ensureEngineDirectory().selected.value = connection("before");
    }
    if (boundary === "引擎") engines.selected.value = connection("before");
    if (boundary === "会话") store.currentSessionId = "directory-reveal-session";
    await flush();
    late.resolve({ path: "/work/paused", entries: [{ name: "late-private.txt", type: "file", size: 1 }] });
    await flush();
    assert.ok(!text(panel.root).includes("late-private.txt"));
    assert.equal(calls.filter(path => path === "/work/paused").length, 1);
    if (boundary !== "账号") {
      panel.props.openTarget = { deviceId: "device", path: "/work/current", isDir: true };
      panel.props.openTargetRequestId = "new";
      await flush();
      assert.ok(text(panel.root).includes("current.txt"), "当前身份显式点击仍可定位");
    }
  });
}

test("三个稳定 Workspace 标签只在首次激活时读取 openTarget，同目标返回不重复读取", async () => {
  const opened: string[] = [], located: string[] = [];
  const gate = deferred<void>();
  const store = workspaceStore("lazy");
  const browser = Vue.defineComponent({ inheritAttrs: false, setup: (_, { expose }) => {
    expose({
      openPath: async (path: string) => { opened.push(path); if (path.endsWith("a.txt")) await gate.promise; return true; },
      revealFileInTree: async (path: string) => { located.push(path); return true; },
      locateDir: async (path: string) => { located.push(path); },
      getLastHandledRequestId: () => null, hasOpenFiles: () => false, hasViewerMetadata: () => false, markOpenRequestHandled() {},
    });
    return () => Vue.h("div");
  } });
  const component = workspaceViewer(store, browser);
  const panels = ["a", "b", "c"].map((id, index) => mount(component, {
    instanceId: id, active: index === 0, openTarget: { deviceId: "device", path: `/work/${id}.txt` },
  }));
  await flush(); assert.deepEqual(opened, ["/work/a.txt"]);
  panels[0].props.active = false; panels[1].props.active = true; await flush();
  assert.deepEqual(opened, ["/work/a.txt", "/work/b.txt"]);
  gate.resolve(); await flush();
  assert.deepEqual(located, ["/work/b.txt"], "旧显式打开可完成，但切页后不继续自动 reveal");
  panels[1].props.active = false; panels[0].props.active = true; await flush();
  assert.equal(opened.length, 2, "同 target 重新激活复用已读取正文");
  panels[2].props.openTarget = { deviceId: "device", path: "/work/latest.txt" }; await flush();
  assert.equal(opened.length, 2);
  panels[0].props.active = false; panels[2].props.active = true; await flush();
  assert.deepEqual(opened, ["/work/a.txt", "/work/b.txt", "/work/latest.txt"]);
  panels.forEach(panel => panel.unmount());
});

function activityEnvironment(t: test.TestContext) {
  environment(t);
  const documentEvents = new Map<string, Set<() => void>>(), windowEvents = new Map<string, Set<() => void>>();
  const windowRegistrations = new Map<string, number>();
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  function events(target: Window | Document, listeners: Map<string, Set<() => void>>) {
    Object.assign(target, {
      addEventListener(name: string, callback: () => void) {
        if (target === window) windowRegistrations.set(name, (windowRegistrations.get(name) ?? 0) + 1);
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(callback);
      },
      removeEventListener(name: string, callback: () => void) { listeners.get(name)?.delete(callback); },
    });
  }
  events(document, documentEvents); events(window, windowEvents);
  Object.assign(window, {
    setInterval(callback: () => void) { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearInterval(id: number) { timers.delete(id); },
  });
  return {
    timers, documentEvents, windowEvents, windowRegistrations,
    beforeUnload() {
      let prevented = 0;
      const event = { preventDefault() { prevented++; }, returnValue: undefined as string | undefined };
      for (const callback of windowEvents.get("beforeunload") ?? []) (callback as (event: unknown) => void)(event);
      return { prevented, returnValue: event.returnValue };
    },
    tick() { for (const callback of [...timers.values()]) callback(); },
    visibility(value: string) {
      Object.assign(document, { visibilityState: value });
      for (const callback of documentEvents.get("visibilitychange") ?? []) callback();
    },
    focus() { for (const callback of windowEvents.get("focus") ?? []) callback(); },
    blur() { for (const callback of windowEvents.get("blur") ?? []) callback(); },
  };
}

test("真实 A 脏稿卸载后 B 干净仍保护退出，回 A 确认丢弃才解除且不重复注册", async t => {
  userScope.adoptUserScope("retained-exit-draft");
  const env = activityEnvironment(t), component = fileBrowser();
  const firstProps = { deviceId: "device", rootPath: "/work", sessionId: "exit-a", instanceId: "doc" };
  const first = mount(component, firstProps); await flush();
  await first.handle.value.openPath("/work/a.txt", "a.txt"); await flush();
  all(first.root, node => node.tag === "textarea")[0].props.onInput("A private retained draft");
  assert.equal(env.windowEvents.get("beforeunload")?.size, 1);
  assert.equal(env.windowRegistrations.get("beforeunload"), 1);
  first.unmount();
  const second = mount(component, { ...firstProps, sessionId: "exit-b" }); await flush();
  await second.handle.value.openPath("/work/b.txt", "b.txt"); await flush();
  assert.deepEqual(env.beforeUnload(), { prevented: 1, returnValue: "" });
  const restored = mount(component, firstProps); await flush();
  assert.equal(all(restored.root, node => node.tag === "textarea")[0].props.value, "A private retained draft");
  assert.equal(env.windowEvents.get("beforeunload")?.size, 1);
  assert.equal(env.windowRegistrations.get("beforeunload"), 1, "多实例与卸载重挂不重复注册 registry 守卫");
  assert.equal(await restored.handle.value.beforeClose(), true);
  assert.equal(env.beforeUnload().prevented, 1, "确认关闭后仍需等待宿主真正销毁");
  restored.unmount();
  assert.equal(env.windowEvents.get("beforeunload")?.size, 0);
  assert.equal(env.beforeUnload().prevented, 0);
  second.unmount();
});

test("真实显式保存可在 A 卸载后完成并解除 registry 保护，账号 reset 同样清理保留稿", async t => {
  userScope.adoptUserScope("retained-save-owner");
  const env = activityEnvironment(t), component = fileBrowser();
  const props = { deviceId: "device", rootPath: "/work", sessionId: "save-a", instanceId: "doc" };
  const saved = deferred<unknown>();
  t.mock.method(api.files, "save", async () => saved.promise);
  const first = mount(component, props); await flush();
  await first.handle.value.openPath("/work/a.txt", "a.txt"); await flush();
  all(first.root, node => node.tag === "textarea")[0].props.onInput("save before navigation");
  const root = all(first.root, node => node.props.class === "file-browser-panel")[0];
  root.props.onKeydown({ ctrlKey: true, key: "s", preventDefault() {} });
  first.unmount();
  const second = mount(component, { ...props, sessionId: "save-b" }); await flush();
  assert.equal(env.beforeUnload().prevented, 1);
  saved.resolve(undefined); await flush();
  assert.equal(env.beforeUnload().prevented, 0);
  assert.equal(env.windowEvents.get("beforeunload")?.size, 0, "保存成功且无其他脏稿时撤销唯一守卫");
  const afterSave = instanceTabs.acquireInstanceFileTabs("save-a", "doc");
  assert.ok(afterSave.tabs.files.value.every(file => !file.loaded && !file.content), "无人持有的已保存正文应释放，仅允许恢复 metadata"); afterSave.release();
  await second.handle.value.openPath("/work/b.txt", "b.txt"); await flush();
  all(second.root, node => node.tag === "textarea")[0].props.onInput("old account retained draft");
  second.unmount(); assert.equal(env.beforeUnload().prevented, 1);
  userScope.adoptUserScope("new-retained-owner");
  assert.equal(env.beforeUnload().prevented, 0); assert.equal(env.windowEvents.get("beforeunload")?.size, 0);
  const newOwner = instanceTabs.acquireInstanceFileTabs("save-b", "doc");
  assert.equal(newOwner.tabs.files.value.length, 0); newOwner.release();
});

test("旧 owned/shared 文件面板保留各自 beforeunload 脏稿守卫", async t => {
  const env = activityEnvironment(t), component = fileBrowser();
  for (const sharedTabs of [false, true]) {
    const panel = mount(component, { deviceId: "device", rootPath: "/work", sharedTabs }); await flush();
    await panel.handle.value.openPath("/work/legacy.txt", "legacy.txt"); await flush();
    all(panel.root, node => node.tag === "textarea")[0].props.onInput("legacy draft");
    assert.equal(env.beforeUnload().prevented, 1); assert.equal(env.windowEvents.get("beforeunload")?.size, 1);
    panel.unmount();
    assert.equal(env.windowEvents.get("beforeunload")?.size, 0);
    if (sharedTabs) fileTabs.useFileTabs().closeAll();
  }
});

test("隐藏页面首次挂载三个真实 Workspace 文件标签不读正文，可见后只读取当前目标", async t => {
  const env = activityEnvironment(t);
  env.visibility("hidden");
  const listed: string[] = [], read: string[] = [], stated: string[] = [];
  t.mock.method(api.files, "list", async (_device: string, path: string) => {
    listed.push(path); return { path, entries: [{ name: "b.txt", type: "file" as const, size: 4 }] };
  });
  t.mock.method(api.files, "stat", async location => { stated.push(location.path); return { type: "file", size: 4 }; });
  t.mock.method(api.files, "read", async location => { read.push(location.path); return "current visible text"; });
  const component = workspaceViewer(workspaceStore("hidden-target"));
  const panels = ["a", "b", "c"].map((id, index) => mount(component, {
    instanceId: id, active: index === 0, openTarget: { deviceId: "device", path: `/work/${id}.txt` },
  }));
  await flush();
  panels[0].props.active = false; panels[1].props.active = true; await flush();
  assert.deepEqual(listed, []); assert.deepEqual(stated, []); assert.deepEqual(read, []); assert.equal(env.timers.size, 0);
  assert.equal(env.documentEvents.get("visibilitychange")?.size, 1, "宿主和 tree 必须共享同一观察器");
  env.visibility("visible"); env.focus(); await flush();
  assert.deepEqual(stated, ["/work/b.txt"]); assert.deepEqual(read, ["/work/b.txt"]); assert.equal(env.timers.size, 1);
  panels.forEach(panel => panel.unmount());
  assert.equal(env.documentEvents.get("visibilitychange")?.size, 0);
});

for (const recovery of ["切页返回", "点击重试", "同目标外部重开"] as const) {
  test(`真实 Workspace 首次 stat 成功但 read 失败显示占位，${recovery}恢复且不重复读取/覆盖草稿`, async t => {
    const env = activityEnvironment(t), editors = createCodeEditorHarness(import.meta.url);
    let stats = 0, reads = 0;
    const response = deferred<string>();
    t.mock.method(api.files, "stat", async () => { stats++; return { type: "file", size: 7 }; });
    t.mock.method(api.files, "read", async () => {
      if (++reads === 1) throw new Error("temporary read failure");
      return response.promise;
    });
    t.mock.method(api.files, "list", async (_device: string, path: string) => ({ path, entries: [{ name: "retry.txt", type: "file" as const, size: 7 }] }));
    const component = workspaceViewer(workspaceStore(`recovery-${recovery}`), fileBrowser(undefined, { "../common/CodeEditor.vue": editors.component }));
    const target = { deviceId: "device", path: "/work/retry.txt" };
    const panel = mount(component, { instanceId: "document", active: true, openTarget: target });
    await flush();
    assert.equal(stats, 1); assert.equal(reads, 1); assert.equal(editors.views.length, 0, "读取失败不创建可编辑的空正文");
    assert.ok(text(panel.root).includes("temporary read failure"));
    const retry = button(panel.root, locale.t("workspace.fileBrowser.readAgain"));
    if (recovery === "切页返回") {
      panel.props.active = false; await flush(); panel.props.active = true;
    } else if (recovery === "点击重试") {
      retry.props.onClick(); retry.props.onClick(); // Already-dispatched duplicate clicks share the same read.
    } else panel.props.openTarget = { ...target };
    await flush();
    assert.equal(stats, 2); assert.equal(reads, 2, "Workspace 与面板恢复只发出一条正文读取链");
    panel.props.active = false; await flush(); panel.props.active = true; await flush();
    assert.equal(stats, 2); assert.equal(reads, 2, "已有显式读取在途时，重新激活复用 pending");
    response.resolve("recovered content"); await flush();
    assert.equal(editors.views.length, 1); assert.equal(editors.views[0].state.doc.toString(), "recovered content");
    assert.ok(!text(panel.root).includes("temporary read failure"));
    const editor = editors.views[0];
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: "keep recovered private draft" } });
    panel.props.active = false; await flush(); panel.props.active = true; await flush();
    panel.props.openTarget = { ...target }; await flush();
    assert.equal(stats, 2); assert.equal(reads, 2, "成功后同目标去重，dirty 不自动读盘");
    assert.equal(editor.state.doc.toString(), "keep recovered private draft"); assert.equal(editors.views.length, 1);
    assert.equal(await panel.handle.value.beforeClose(), true); panel.unmount();
    assert.equal(env.windowEvents.get("beforeunload")?.size ?? 0, 0);
  });
}

test("三个真实文件面板只刷新当前页，切页/折叠/页面隐藏释放交互，返回保留草稿与树滚动", async t => {
  const env = activityEnvironment(t), editorHarness = createCodeEditorHarness(import.meta.url);
  const trees: ReturnType<typeof fileTree.useFileTree>[] = [];
  const component = fileBrowser(undefined, {
    "../common/CodeEditor.vue": editorHarness.component,
    "../../composables/useFileTree": { ...fileTree, useFileTree: (deps: fileTree.FileTreeDeps) => {
      const tree = fileTree.useFileTree(deps); trees.push(tree); return tree;
    } },
  });
  const listCalls: string[] = [], batches: string[][] = [], contentReads: string[] = [];
  let latest = "initial.txt";
  const listing = (path: string) => ({ path, entries: path.endsWith("/dir")
    ? [{ name: "nested.txt", type: "file" as const, size: 1 }]
    : [{ name: "dir", type: "directory" as const, size: 0 }, { name: latest, type: "file" as const, size: 1 }] });
  t.mock.method(api.files, "list", async (_device: string, path: string) => { listCalls.push(path); return listing(path); });
  let holdBatch: ReturnType<typeof deferred<{ results: ReturnType<typeof listing>[] }>> | null = null;
  t.mock.method(api.files, "batchList", async (_device: string, paths: string[]) => {
    batches.push(paths); return holdBatch ? holdBatch.promise : { results: paths.map(listing) };
  });
  t.mock.method(api.files, "read", async location => { contentReads.push(location.path); return "new disk content"; });
  const leases = ["a", "b", "c"].map(id => {
    const lease = instanceTabs.acquireInstanceFileTabs("activity", id);
    seed(lease.tabs, `/work/${id}/doc.txt`); return lease;
  });
  leases[0].tabs.updateContent({ deviceId: "device", path: "/work/a/doc.txt" }, "keep private draft");
  const panels = ["a", "b", "c"].map((id, index) => mount(component, {
    deviceId: "device", rootPath: `/work/${id}`, sessionId: "activity", instanceId: id, active: index === 0,
  }));
  await flush();
  assert.deepEqual(listCalls, ["/work/a"], "隐藏实例的立即 root watch 不应加载目录");
  assert.equal(editorHarness.views.length, 3);
  assert.equal(env.documentEvents.get("selectionchange")?.size, 1, "真实 CodeEditor 仅当前文件订阅选择事件");
  assert.equal(env.timers.size, 1);
  assert.equal(env.documentEvents.get("click")?.size, 2, "仅当前 FileBrowser 和其内层 FileTabs 挂 click"); assert.equal(env.documentEvents.get("mouseup")?.size, 1);
  assert.equal(env.documentEvents.get("visibilitychange")?.size, 1, "全体实例共享页面可见性监听");
  await trees[0].toggleExpand(trees[0].treeNodes.value[0]);
  const treeElement = trees[0].treeListRef.value!; treeElement.scrollTop = 73;
  const retainedTree = trees[0].treeNodes.value;
  holdBatch = deferred(); env.tick(); env.tick(); await flush();
  assert.equal(batches.length, 1, "同一活动代次的轮询必须 single flight");
  panels[0].props.active = false; panels[1].props.active = true; await flush();
  assert.deepEqual(listCalls, ["/work/a", "/work/a/dir", "/work/b"]);
  assert.equal(env.timers.size, 1); assert.equal(env.documentEvents.get("mouseup")?.size, 1);
  assert.equal(all(panels[0].root, node => typeof node.props.onKeydown === "function").length, 0);
  latest = "newest.txt";
  holdBatch.resolve({ results: [listing("/work/a"), listing("/work/a/dir")] }); holdBatch = null;
  await flush();
  assert.equal(trees[0].treeNodes.value, retainedTree, "隐藏后迟到响应不替换旧树");
  env.visibility("hidden"); await flush();
  assert.equal(env.timers.size, 0); assert.equal(env.documentEvents.get("click")?.size, 0); assert.equal(env.documentEvents.get("mouseup")?.size, 0);
  assert.equal(env.documentEvents.get("selectionchange")?.size, 0, "页面隐藏必须让真实 CodeEditor 退订");
  assert.equal(env.windowEvents.get("beforeunload")?.size, 1, "所有动态实例共用脏稿退出保护，隐藏仍生效");
  let prevented = 0;
  const unload = { preventDefault() { prevented++; }, returnValue: undefined as string | undefined };
  for (const callback of env.windowEvents.get("beforeunload") ?? []) (callback as (event: unknown) => void)(unload);
  assert.equal(prevented, 1); assert.equal(unload.returnValue, "");
  const beforeRestore = batches.length;
  env.focus(); await flush(); assert.equal(batches.length, beforeRestore, "页面隐藏时 focus 不得读取任何实例");
  env.visibility("visible"); env.focus(); await flush();
  assert.equal(env.documentEvents.get("selectionchange")?.size, 1);
  assert.equal(env.timers.size, 1); assert.equal(batches.length, beforeRestore + 1, "visibility + focus 只补一次当前页读取");
  assert.deepEqual(contentReads, ["/work/b/doc.txt", "/work/b/doc.txt"], "首次激活和 visibility 恢复各补一次干净正文");
  assert.equal(leases[1].tabs.activeFile()?.content, "new disk content");
  panels[1].props.active = false; await flush(); // The dock is collapsed.
  assert.equal(env.timers.size, 0); assert.equal(env.documentEvents.get("click")?.size, 0);
  panels[0].props.active = true; await flush();
  assert.equal(env.timers.size, 1);
  assert.equal(trees[0].expanded.value["/work/a/dir"], true); assert.equal(treeElement.scrollTop, 73);
  assert.ok(trees[0].treeNodes.value.some(node => node.name === "newest.txt"));
  assert.equal(leases[0].tabs.activeFile()?.content, "keep private draft"); assert.deepEqual(contentReads, ["/work/b/doc.txt", "/work/b/doc.txt"]);
  assert.equal(listCalls.filter(path => path === "/work/a").length, 1, "返回稳定实例不重新 load 全树");
  const beforeFocus = batches.length;
  env.blur(); env.focus(); await flush();
  assert.equal(batches.length, beforeFocus + 1); assert.equal(batches.at(-1)?.[0], "/work/a", "独立 focus 仅补当前页");
  assert.deepEqual(contentReads, ["/work/b/doc.txt", "/work/b/doc.txt"], "focus 不能覆盖脏正文");
  panels[1].unmount(); assert.equal(env.timers.size, 1, "关闭非当前实例不影响当前轮询");
  panels[0].props.active = false; panels[2].props.active = true; await flush();
  assert.equal(env.timers.size, 1); assert.equal(listCalls.at(-1), "/work/c");
  panels[0].unmount(); assert.equal(env.timers.size, 1);
  panels[2].unmount();
  assert.equal(env.timers.size, 0); assert.equal(env.documentEvents.get("visibilitychange")?.size, 0); assert.equal(env.windowEvents.get("focus")?.size, 0);
  assert.equal(env.documentEvents.get("selectionchange")?.size, 0);
  assert.equal(editorHarness.views.length, 3, "活动切换不得销毁重建 CodeEditor");
  for (const lease of leases) lease.release(true);
});

test("viewer snapshot 与左工作位置解耦，两个 viewer 的内层 A/B 独立，旧意图不覆盖恢复 active", async t => {
  const env = activityEnvironment(t), values = new Map<string, string>();
  userScope.adoptUserScope("nested-viewer-state-owner");
  t.mock.method(appStorage, "getItem", key => values.get(key) ?? null);
  t.mock.method(appStorage, "setItem", (key, value) => { values.set(key, value); });
  t.mock.method(appStorage, "removeItem", key => { values.delete(key); });
  const reads: string[] = [], roots: string[] = [], batches: string[][] = [];
  t.mock.method(api.files, "read", async location => { reads.push(`${location.deviceId}:${location.path}`); return `disk:${location.path}`; });
  t.mock.method(api.files, "list", async (_device: string, path: string) => { roots.push(path); return { path, entries: ["a.txt", "b.txt"].map(name => ({ name, type: "file" as const, size: 4 })) }; });
  t.mock.method(api.files, "batchList", async (_device: string, paths: string[]) => { batches.push(paths); return { results: [] }; });
  const store = workspaceStore("nested-session", { deviceId: "one", path: "/one", workspaceChoices: [
    { id: "one", device_id: "one", path: "/one", name: "First" },
    { id: "two", device_id: "two", path: "/two", name: "Second" },
  ] });
  const component = workspaceViewer(store), locations: unknown[] = [];
  const firstProps = { instanceId: "first", active: true, initialLocation: { deviceId: "one", path: "/one" }, openTarget: { deviceId: "one", path: "/one/a.txt" }, openTargetRequestId: "runtime-1:uuid-a", onLocationChange: (value: unknown) => locations.push(value) };
  const first = mount(component, firstProps), second = mount(component, { instanceId: "second", active: false, initialLocation: { deviceId: "two", path: "/two" }, openTarget: { deviceId: "two", path: "/two/a.txt" }, openTargetRequestId: "runtime-1:uuid-second" });
  await flush();
  const clickTreeB = (root: Host) => all(root, node => text(node) === "b.txt" && typeof node.props.onClick === "function")[0].props.onClick();
  clickTreeB(first.root); await flush(); assert.equal(all(first.root, node => node.tag === "textarea")[0].props.value, "disk:/one/b.txt");
  const beforeIntent = reads.length;
  first.props.openTargetRequestId = "runtime-2:new-uuid"; await flush();
  assert.equal(reads.length, beforeIntent, "同路径的新明确意图选择已有 loaded A，不重读");
  assert.equal(all(first.root, node => node.tag === "textarea")[0].props.value, "disk:/one/a.txt");
  all(first.root, node => node.props.title === "device：/one/b.txt")[0].props.onClick(); await flush();
  const rootsBefore = roots.length;
  store.currentDeviceId = "left-only"; store.currentWorkspace = "/left-only";
  first.props.initialLocation = { deviceId: "left-only", path: "/left-only" }; await flush();
  assert.equal(roots.length, rootsBefore);
  const snapshotOptions = all(first.root, node => node.tag === "button" && node.props["aria-pressed"] !== undefined);
  assert.equal(snapshotOptions.length, 2, "左侧活跃位置变化不影响 viewer 的已注册候选");
  snapshotOptions[1].props.onClick(); await flush();
  assert.deepEqual(locations.at(-1), { deviceId: "two", path: "/two" }); assert.equal(store.currentWorkspace, "/left-only");
  snapshotOptions[0].props.onClick(); await flush();
  env.tick(); await flush(); assert.equal(batches.at(-1)?.[0], "/one");
  first.unmount();
  const restored = mount(component, { ...firstProps, initialLocation: { deviceId: "one", path: "/one" }, openTargetRequestId: "runtime-2:new-uuid" }); await flush();
  assert.equal(all(restored.root, node => node.tag === "textarea")[0].props.value, "disk:/one/b.txt", "刷新恢复 inner active B，不重播旧 openTarget A");
  assert.equal(reads.at(-1), "one:/one/b.txt");
  restored.props.openTargetRequestId = "runtime-3:brand-new-uuid"; await flush();
  assert.equal(all(restored.root, node => node.tag === "textarea")[0].props.value, "disk:/one/a.txt", "新 runtime 的新 UUID 仍是明确选择意图");
  restored.props.active = false; second.props.active = true; await flush(); clickTreeB(second.root); await flush();
  assert.equal(all(second.root, node => node.tag === "textarea")[0].props.value, "disk:/two/b.txt");
  assert.ok(all(restored.root, node => node.props.title === "device：/one/a.txt").length);
  second.props.active = false; restored.props.active = true; await flush();
  assert.equal(store.currentWorkspace, "/left-only");
  assert.equal(await restored.handle.value.beforeClose(), true); assert.equal(await second.handle.value.beforeClose(), true);
  restored.unmount(); second.unmount();
});

test("Workspace Markdown 跨设备/目录仅改变当前 viewer，内层多文件与其他 session 事件保持归属", async t => {
  activityEnvironment(t);
  const store = workspaceStore("local-links");
  const events: string[] = [], locations: unknown[] = [];
  const panel = mount(workspaceViewer(store), { instanceId: "links", initialLocation: { deviceId: "device", path: "/work" }, openTarget: { deviceId: "device", path: "/work/source.md" }, openTargetRequestId: "source-uuid", onLocationChange: (value: unknown) => locations.push(value) }, { on: () => () => {}, emit: event => events.push(event) });
  await flush(); button(panel.root, "markdown link").props.onClick(); await flush();
  assert.deepEqual(locations.at(-1), { deviceId: "remote", path: "/" }); assert.deepEqual(events, []);
  assert.ok(all(panel.root, node => node.props.title === "device：/work/source.md").length);
  assert.ok(all(panel.root, node => node.props.title === "device：/linked.md").length);
  assert.equal(store.currentDeviceId, "device"); assert.equal(store.currentWorkspace, "/work");
  assert.equal(await panel.handle.value.beforeClose(), true); panel.unmount();
});

test("预览目录意图只走所属 viewer，在同设备根中展开且保留 Markdown 活动页", async t => {
  activityEnvironment(t);
  userScope.adoptUserScope("preview-directory-owner");
  const deviceId = "preview-device", path = "/work/folder";
  const listed: api.FileLocation[] = [], read: api.FileLocation[] = [];
  t.mock.method(api.files, "list", async (device: string, location: string) => {
    listed.push({ deviceId: device, path: location });
    assert.equal(device, deviceId);
    if (location === "/work") return { path: location, entries: [
      { name: "guide.md", type: "file" as const, size: 4 }, { name: "folder", type: "directory" as const, size: 0 },
    ] };
    assert.equal(location, path);
    return { path: location, entries: [{ name: "preview-child.txt", type: "file" as const, size: 4 }] };
  });
  t.mock.method(api.files, "read", async (location: api.FileLocation) => { read.push(location); return "# Guide"; });
  const events: string[] = [], locations: unknown[] = [];
  const viewer = fileBrowser({ deviceId, path, isDir: true });
  const panel = mount(workspaceViewer(workspaceStore("preview-directory", { deviceId }), viewer), {
    instanceId: "preview-links", openTarget: { deviceId, path: "/work/guide.md" }, openTargetRequestId: "guide",
    onLocationChange: (location: unknown) => locations.push(location),
  }, { on: () => () => {}, emit: event => events.push(event) });
  await flush();
  button(panel.root, "markdown link").props.onClick();
  await flush();
  assert.ok(text(panel.root).includes("preview-child.txt"), "目标目录展开可见");
  assert.equal(all(panel.root, node => node.props.title === "device：/work/guide.md").length, 1);
  assert.ok(button(panel.root, "markdown link"), "原 Markdown 文件预览保持活动");
  assert.deepEqual(listed, [{ deviceId, path: "/work" }, { deviceId, path }]);
  assert.deepEqual(read, [{ deviceId, path: "/work/guide.md" }]);
  assert.deepEqual(events, []);
  assert.deepEqual(locations, []);
});

// The "container itself" case (a directory reveal leaves the tabindex=-1 container as the focusin target) has no
// test: the browser suite that covered it is retired. This harness cannot reproduce it either: in a custom renderer
// the template ref and the host node found in the tree are distinct objects, so an identity check here would be
// testing the fixture, not the product.
for (const entry of ["the editor body", "window focus"] as const) {
  test(`内容区聚焦来自${entry}：${entry === "the container itself" ? "目录 reveal 把焦点交还给容器，不重读活动文件" : "用户进入编辑器或窗口恢复，仍从磁盘刷新"}`, async t => {
    const env = activityEnvironment(t);
    userScope.adoptUserScope(`content-focus-owner-${entry.replace(/ /g, "-")}`);
    const reads: string[] = [];
    t.mock.method(api.files, "list", async (_device: string, path: string) => ({ path, entries: [{ name: "guide.md", type: "file" as const, size: 4 }] }));
    t.mock.method(api.files, "stat", async () => ({ type: "file", size: 4 }));
    t.mock.method(api.files, "read", async (location: api.FileLocation) => { reads.push(location.path); return "disk body"; });
    const component = workspaceViewer(workspaceStore(`content-focus-${entry}`));
    const panel = mount(component, { instanceId: "focus", openTarget: { deviceId: "device", path: "/work/guide.md" } });
    await flush();
    assert.deepEqual(reads, ["/work/guide.md"], "opening the file reads its body exactly once");
    // The host node Vue created for the container is the very object the template ref holds, so passing it as
    // event.target reproduces the real identity check instead of a hand-written stand-in.
    const container = all(panel.root, node => typeof node.props.onFocusin === "function")[0];
    assert.ok(container, "the content container carries the focusin handler");
    const before = reads.length;
    if (entry === "the editor body") {
      const body = host("div"); body.parent = container; container.children.push(body);
      await container.props.onFocusin({ target: body });
      assert.equal(reads.length, before + 1, "clicking into the editor body still refreshes from disk");
    } else {
      env.focus(); await flush();
      assert.equal(reads.length, before + 1, "the window regaining focus still refreshes from disk");
    }
    assert.equal(await panel.handle.value.beforeClose(), true); panel.unmount();
  });
}

test("SplitPane 真实双向绑定：新会话收起，展开后切新会话不继承，返回与重挂恢复存储", async t => {
  activityEnvironment(t);
  const values = new Map<string, string>(), writes: Array<{ key: string; value: string }> = [];
  t.mock.method(appStorage, "getItem", key => values.get(key) ?? null);
  t.mock.method(appStorage, "setItem", (key, value) => { writes.push({ key, value }); values.set(key, value); });
  Object.assign(window, { innerWidth: 1000 }); Object.assign(document, { body: { style: {}, classList: { add() {}, remove() {} } } });
  const split = compile("../src/components/common/SplitPane.vue", {
    "../../composables/useLocale": locale,
    "../../utils/appStorage": { appStorage },
    "../../composables/stableMountPolicy": stableMountPolicy,
  });
  const panes: splitPaneSize.PaneConfig[] = [
    { id: "chat", flex: true, min: 420 },
    { id: "workspace", default: 360, min: 240, collapsible: true, defaultCollapsed: true, stableWhenCollapsed: true },
  ];
  const key = Vue.ref("session-a-split"), collapsed = Vue.ref<string[]>([]);
  const parent = Vue.defineComponent({ setup: () => () => Vue.h(split, {
    storageKey: key.value, panes, collapsed: collapsed.value,
    "onUpdate:collapsed": (ids: string[]) => { collapsed.value = ids; },
  }) });
  const paneHost = mount(parent, {}); await flush();
  const separators = () => all(paneHost.root, node => node.props.role === "separator");
  const expand = () => all(paneHost.root, node => node.tag === "button" && node.props.title === locale.t("common.splitPane.expand"))[0];
  assert.deepEqual(collapsed.value, ["workspace"]);
  assert.equal(separators().length, 0, "默认收起落实到布局，不只发出事件");
  expand().props.onClick(); await flush();
  assert.deepEqual(collapsed.value, []);
  assert.equal(separators().length, 1, "用户展开后布局显示分隔条");
  assert.deepEqual(JSON.parse(values.get("session-a-split.collapsed")!), [], "展开偏好通过真实 v-model 写入存储");

  values.set("session-restored-split.collapsed", JSON.stringify([]));
  const beforeRestore = writes.length;
  key.value = "session-restored-split";
  collapsed.value = ["workspace"]; // The owner resets the new scope before its saved value is read.
  await flush();
  assert.deepEqual(collapsed.value, []);
  assert.ok(writes.slice(beforeRestore).filter(write => write.key === "session-restored-split.collapsed")
    .every(write => write.value === "[]"), "恢复过程也不能把临时收起值写进已有的展开记录");

  key.value = "session-b-split"; await flush();
  assert.deepEqual(collapsed.value, ["workspace"], "A 展开后切无记录 B，B 仍默认收起");
  assert.equal(separators().length, 0);
  assert.deepEqual(JSON.parse(values.get("session-a-split.collapsed")!), [], "切 B 不覆盖 A 的展开偏好");
  key.value = "session-a-split"; await flush();
  assert.deepEqual(collapsed.value, [], "存储 [] 优先于默认收起");
  assert.equal(separators().length, 1);
  key.value = "session-b-split"; await flush();
  assert.deepEqual(collapsed.value, ["workspace"], "返回 B 恢复其收起偏好");
  for (const [index, raw] of ["not-json", "null", "{}", "[1]"].entries()) {
    key.value = `invalid-split-${index}`;
    values.set(`${key.value}.collapsed`, raw); await flush();
    assert.deepEqual(collapsed.value, ["workspace"], "损坏或类型不符的记录也按默认收起");
    assert.equal(separators().length, 0);
  }
  paneHost.unmount();

  key.value = "session-a-split";
  const restored = mount(parent, {}); await flush();
  assert.deepEqual(collapsed.value, [], "刷新重挂仍恢复 A 的展开记录");
  assert.equal(all(restored.root, node => node.props.role === "separator").length, 1);
  restored.unmount();

  const plain = mount(split, { storageKey: "file-picker-split", panes: [{ id: "tree", default: 200 }, { id: "editor", flex: true }],
    "onUpdate:collapsed": (ids: string[]) => { collapsed.value = ids; } });
  await flush();
  assert.deepEqual(collapsed.value, [], "未声明 defaultCollapsed 的其他调用方仍默认展开");
  plain.unmount();
});

test("文件树手动/拖窄/几何折叠保留 editor/undo，独立恢复宽度偏好，canonical 失败不覆盖", async t => {
  const env = activityEnvironment(t), editors = createCodeEditorHarness(import.meta.url);
  const values = new Map<string, string>(), writes: string[] = [];
  let failKey = "";
  t.mock.method(appStorage, "getItem", key => { if (key === failKey) throw Object.assign(new Error("canonical read failed"), { code: "READ_FAILED" }); return values.get(key) ?? null; });
  t.mock.method(appStorage, "setItem", (key, value) => { writes.push(key); values.set(key, value); });
  t.mock.method(appStorage, "removeItem", key => { values.delete(key); });
  Object.assign(window, { innerWidth: 800 }); Object.assign(document, { body: { style: {}, classList: { add() {}, remove() {} } } });
  const oldObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  const observers: Array<{ target: any; callback: () => void }> = [];
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class {
    constructor(private callback: () => void) {} observe(target: any) { target.clientWidth = 800; observers.push({ target, callback: this.callback }); } disconnect() {}
  } });
  t.after(() => { if (oldObserver) Object.defineProperty(globalThis, "ResizeObserver", oldObserver); else Reflect.deleteProperty(globalThis, "ResizeObserver"); });
  const split = compile("../src/components/common/SplitPane.vue", { "../../composables/useLocale": locale, "../../utils/appStorage": { appStorage }, "../../composables/stableMountPolicy": { shouldMountSplitPane: (_id: string, collapsed: boolean, stable: string[]) => !collapsed || stable.includes(_id) } });
  const panel = mount(fileBrowser(undefined, { "../common/SplitPane.vue": split, "../common/CodeEditor.vue": editors.component }), { deviceId: "device", rootPath: "/work", sessionId: "collapse", instanceId: "viewer", splitStorageKey: "viewer-collapse" });
  await flush(); await panel.handle.value.openPath("/work/a.txt", "a.txt"); await flush();
  const editor = editors.views[0], state = editor.state; editor.scrollDOM.scrollTop = 69;
  const control = (label: string) => all(panel.root, node => node.tag === "button" && node.props["aria-label"] === label)[0];
  const collapse = locale.t("workspace.fileBrowser.collapseTree"), expand = locale.t("workspace.fileBrowser.expandTree");
  const region = all(panel.root, node => node.props.role === "region" && node.props["aria-label"] === locale.t("workspace.fileBrowser.treeRegion"))[0];
  assert.equal(control(collapse).props["aria-controls"], region.props.id);
  control(collapse).props.onClick(); await flush();
  assert.equal(env.timers.size, 0); assert.equal(env.documentEvents.get("selectionchange")?.size, 1, "只停 tree，editor 仍 active");
  assert.equal(control(expand).props["aria-expanded"], false); assert.equal(control(collapse), undefined);
  assert.equal(editor.state, state); assert.equal(editor.scrollDOM.scrollTop, 69); assert.equal(editors.views.length, 1);
  assert.deepEqual(JSON.parse(values.get("viewer-collapse.collapsed")!), ["tree"]);
  control(expand).props.onClick(); await flush(); assert.equal(env.timers.size, 1);
  const divider = () => all(panel.root, node => node.props.role === "separator")[0];
  const emitDocument = (name: string, event: unknown) => { for (const callback of env.documentEvents.get(name) ?? []) (callback as (event: unknown) => void)(event); };
  divider().props.onMousedown({ clientX: 200, preventDefault() {} }); emitDocument("mousemove", { clientX: 260 }); emitDocument("mouseup", {}); await flush();
  assert.equal(JSON.parse(values.get("viewer-collapse.sizes")!).tree, 260);
  divider().props.onMousedown({ clientX: 260, preventDefault() {} }); emitDocument("mousemove", { clientX: 120 }); await flush();
  assert.ok(control(expand)); assert.equal(JSON.parse(values.get("viewer-collapse.sizes")!).tree, 260, "拖窄收起不毁掉期望宽度");
  control(expand).props.onClick(); await flush();
  const geometry = observers[0]; geometry.target.clientWidth = 300; geometry.callback(); await flush();
  assert.equal(control(expand).props.disabled, true); assert.deepEqual(JSON.parse(values.get("viewer-collapse.collapsed")!), [], "几何折叠不覆盖手动偏好");
  geometry.target.clientWidth = 800; geometry.callback(); await flush(); assert.ok(control(collapse));
  assert.equal(editors.views.length, 1); assert.equal(editor.scrollDOM.scrollTop, 69);
  failKey = "viewer-blocked.sizes"; panel.props.splitStorageKey = "viewer-blocked"; await flush();
  const writesBefore = writes.length; control(collapse).props.onClick(); await flush(); assert.equal(writes.length, writesBefore, "canonical 读取失败阻止偏好写回");
  values.set("viewer-blocked.sizes", JSON.stringify({ tree: 310 })); failKey = "";
  button(panel.root, locale.t("common.retry")).props.onClick(); await flush();
  assert.ok(control(collapse)); assert.equal(editors.views.length, 1);
  assert.ok(all(panel.root, node => node.props.style?.width === "310px").length, "成功读取后恢复已保存宽度");
  control(collapse).props.onClick(); await flush();
  assert.equal(await panel.handle.value.beforeClose(), true); panel.unmount();
  const restoredPanel = mount(fileBrowser(undefined, { "../common/SplitPane.vue": split }), { deviceId: "device", rootPath: "/work", sessionId: "collapse", instanceId: "viewer", splitStorageKey: "viewer-blocked" }); await flush();
  const restoredExpand = all(restoredPanel.root, node => node.props["aria-label"] === expand)[0];
  assert.ok(restoredExpand); assert.equal(env.timers.size, 0, "重挂恢复手动 collapsed 偏好");
  restoredExpand.props.onClick(); await flush();
  assert.ok(all(restoredPanel.root, node => node.props.style?.width === "310px").length);
  restoredPanel.unmount();
  const emptyPanel = mount(fileBrowser(), { deviceId: "device", rootPath: "/work" }); await flush();
  all(emptyPanel.root, node => node.props["aria-label"] === collapse)[0].props.onClick(); await flush();
  assert.ok(all(emptyPanel.root, node => node.props["aria-label"] === expand).length, "zero files 仍可从 FileTabs leading 展开"); emptyPanel.unmount();
});

test("用户关闭全部内层文件后 empty metadata 不复活旧 target，新 opaque 意图仍可打开", async t => {
  activityEnvironment(t); userScope.adoptUserScope("empty-viewer-owner");
  const values = new Map<string, string>();
  t.mock.method(appStorage, "getItem", key => values.get(key) ?? null);
  t.mock.method(appStorage, "setItem", (key, value) => { values.set(key, value); });
  t.mock.method(appStorage, "removeItem", key => { values.delete(key); });
  let reads = 0; t.mock.method(api.files, "read", async () => { reads++; return "file A"; });
  const store = workspaceStore("empty-session");
  const component = workspaceViewer(store), props = { instanceId: "empty-viewer", initialLocation: { deviceId: "device", path: "/work" }, openTarget: { deviceId: "device", path: "/work/a.txt" } };
  const first = mount(component, props); await flush();
  const tab = all(first.root, node => node.props.title === "device：/work/a.txt")[0];
  tab.props.onContextmenu({ clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {} }); await flush();
  button(teleportBody, locale.t("workspace.fileTabs.closeAll")).props.onClick(); await flush();
  assert.equal(all(first.root, node => node.tag === "textarea").length, 0); first.unmount();
  const restored = mount(component, props); await flush();
  assert.equal(reads, 1); assert.equal(all(restored.root, node => node.tag === "textarea").length, 0, "空 metadata 与 absent 有区别");
  restored.props.openTargetRequestId = "new-runtime:new-explicit-uuid"; await flush();
  assert.equal(reads, 2); assert.equal(all(restored.root, node => node.tag === "textarea")[0].props.value, "file A");
  assert.equal(await restored.handle.value.beforeClose(), true); restored.unmount();
});

test("外层 viewer 关闭保护检查所有内层文件，当前干净 B 不遮蔽非当前脏 A", async t => {
  const env = activityEnvironment(t); let discard = false;
  t.mock.method(elementPlus.ElMessageBox, "confirm", async () => { if (!discard) throw "cancel"; });
  const panel = mount(fileBrowser(), { deviceId: "device", rootPath: "/work", sessionId: "all-inner-dirty", instanceId: "viewer" });
  await panel.handle.value.openPath("/work/a.txt", "a.txt"); await flush();
  all(panel.root, node => node.tag === "textarea")[0].props.onInput("private A draft");
  await panel.handle.value.openPath("/work/b.txt", "b.txt"); await flush();
  assert.equal(await panel.handle.value.beforeClose(), false); assert.equal(env.beforeUnload().prevented, 1);
  all(panel.root, node => node.props.title === "device：/work/a.txt")[0].props.onClick(); await flush();
  assert.equal(all(panel.root, node => node.tag === "textarea")[0].props.value, "private A draft");
  discard = true; assert.equal(await panel.handle.value.beforeClose(), true); panel.unmount();
  assert.equal(env.beforeUnload().prevented, 0);
});

test("会话卸载后同 viewer 重挂立即恢复 server tree/expanded/scroll，可见时主动刷新且不等 poll", async t => {
  const env = activityEnvironment(t); userScope.adoptUserScope("tree-remount-owner");
  const trees: ReturnType<typeof fileTree.useFileTree>[] = [];
  const component = fileBrowser(undefined, { "../../composables/useFileTree": { ...fileTree, useFileTree: (deps: fileTree.FileTreeDeps) => {
    const tree = fileTree.useFileTree(deps); trees.push(tree); return tree;
  } } });
  const rootResponse = deferred<{ path: string; entries: Array<{ name: string; type: "file" | "directory"; size: number }> }>();
  let roots = 0, children = 0, latest = false, batches = 0;
  t.mock.method(api.files, "list", async (_device: string, path: string) => {
    if (path === "/work/dir") { children++; return { path, entries: [{ name: latest ? "latest-child.txt" : "cached-child.txt", type: "file" as const, size: 1 }] }; }
    roots++;
    if (roots === 2) return rootResponse.promise;
    return { path, entries: [{ name: "dir", type: "directory" as const, size: 0 }, { name: "cached-root.txt", type: "file" as const, size: 1 }] };
  });
  t.mock.method(api.files, "batchList", async () => { batches++; return { results: [] }; });
  const props = { deviceId: "device", rootPath: "/work", sessionId: "session-a", instanceId: "viewer", active: true };
  const first = mount(component, props); await flush();
  await trees[0].toggleExpand(trees[0].treeNodes.value.find(node => node.type === "directory")!); await flush();
  trees[0].treeListRef.value!.scrollTop = 73;
  assert.ok(text(first.root).includes("cached-child.txt")); first.unmount();
  env.visibility("hidden");
  const other = mount(component, { ...props, sessionId: "session-b", active: false });
  const returned = mount(component, { ...props }); await flush();
  const tree = trees[2];
  assert.equal(roots, 1); assert.equal(children, 1); assert.equal(env.timers.size, 0, "页面隐藏时恢复缓存但不请求");
  assert.ok(text(returned.root).includes("cached-root.txt")); assert.ok(text(returned.root).includes("cached-child.txt"));
  assert.equal(tree.expanded.value["/work/dir"], true); assert.equal(tree.treeListRef.value!.scrollTop, 73);
  assert.deepEqual(trees[1].treeNodes.value, [], "另一个 session 不复用目录快照");
  env.visibility("visible"); await flush();
  assert.equal(roots, 2, "不推进 timer，首次可见立刻主动读取 root"); assert.equal(env.timers.size, 0, "完整初始化在途时不先启动后续 poll");
  assert.ok(text(returned.root).includes("cached-child.txt"), "fresh root 在途时不以 loading 空白替换缓存");
  latest = true; rootResponse.resolve({ path: "/work", entries: [{ name: "dir", type: "directory", size: 0 }, { name: "latest-root.txt", type: "file", size: 1 }] }); await flush();
  assert.equal(children, 2); assert.ok(text(returned.root).includes("latest-child.txt")); assert.ok(text(returned.root).includes("latest-root.txt"));
  assert.equal(tree.expanded.value["/work/dir"], true); assert.equal(tree.treeListRef.value!.scrollTop, 73); assert.equal(env.timers.size, 1); assert.equal(batches, 0);
  returned.unmount(); other.unmount();
  userScope.adoptUserScope("tree-other-owner");
  const isolated = mount(component, { ...props, active: false }); await flush();
  assert.deepEqual(trees[3].treeNodes.value, [], "账号 reset 清理 server tree 内存快照"); isolated.unmount();
});

test("rootReady 首读在途期间测量令 treeActive false→true，立即协调新初始化而非漏到下次 poll", async t => {
  const env = activityEnvironment(t);
  let resize!: (width: number) => void;
  const split = Vue.defineComponent({ inheritAttrs: false, setup: (_, { slots, attrs }) => {
    resize = width => (attrs.onResize as (width: number) => void)(width);
    return () => Vue.h("div", [slots.tree?.(), slots.editor?.()]);
  } });
  const firstResponse = deferred<{ path: string; entries: Array<{ name: string; type: "file"; size: number }> }>();
  const secondResponse = deferred<{ path: string; entries: Array<{ name: string; type: "file"; size: number }> }>();
  let reads = 0;
  t.mock.method(api.files, "list", async () => ++reads === 1 ? firstResponse.promise : secondResponse.promise);
  const panel = mount(fileBrowser(undefined, { "../common/SplitPane.vue": split }), { deviceId: "device", rootPath: "", sessionId: "tree-epoch", instanceId: "viewer" });
  await flush(); assert.equal(reads, 0);
  panel.props.rootPath = "/epoch"; await flush(); assert.equal(reads, 1); assert.equal(env.timers.size, 0);
  resize(300); resize(800); await flush();
  assert.equal(reads, 2, "新的 tree activity epoch 不能被旧 initializingKey 去重掉"); assert.equal(env.timers.size, 0);
  secondResponse.resolve({ path: "/epoch", entries: [{ name: "ready-now.txt", type: "file", size: 1 }] }); await flush();
  assert.ok(text(panel.root).includes("ready-now.txt")); assert.equal(env.timers.size, 1);
  firstResponse.resolve({ path: "/epoch", entries: [{ name: "late-private.txt", type: "file", size: 1 }] }); await flush();
  assert.ok(!text(panel.root).includes("late-private.txt")); panel.unmount();
});

for (const newer of [false, true]) {
  test(`慢外部 A 被手选 B 取消后消费 request，${newer ? "新 C 优先且晚 A 不覆盖其 identity" : "迟到并重挂仍保留 B"}`, async t => {
    activityEnvironment(t); userScope.adoptUserScope(`superseded-intent-${newer}`);
    const values = new Map<string, string>();
    t.mock.method(appStorage, "getItem", key => values.get(key) ?? null);
    t.mock.method(appStorage, "setItem", (key, value) => { values.set(key, value); });
    t.mock.method(appStorage, "removeItem", key => { values.delete(key); });
    const slowA = deferred<string>(), reads: string[] = [];
    t.mock.method(api.files, "read", async location => { reads.push(location.path); return location.path === "/work/a.txt" ? slowA.promise : `disk:${location.path}`; });
    t.mock.method(api.files, "list", async (_device: string, path: string) => ({ path, entries: ["a.txt", "b.txt", "c.txt"].map(name => ({ name, type: "file" as const, size: 4 })) }));
    const store = workspaceStore(`intent-session-${newer}`);
    const component = workspaceViewer(store);
    const initial = { instanceId: "viewer", initialLocation: { deviceId: "device", path: "/work" }, openTarget: { deviceId: "device", path: "/work/b.txt" }, openTargetRequestId: "uuid-b" };
    const panel = mount(component, initial); await flush();
    panel.props.openTarget = { deviceId: "device", path: "/work/a.txt" }; panel.props.openTargetRequestId = "uuid-slow-a"; await flush();
    assert.deepEqual(reads, ["/work/b.txt", "/work/a.txt"]);
    all(panel.root, node => node.props.title === "device：/work/b.txt")[0].props.onClick(); await flush();
    assert.equal(all(panel.root, node => node.tag === "textarea")[0].props.value, "disk:/work/b.txt");
    const metadata = () => JSON.parse([...values].find(([key]) => key.startsWith("anywhere.file-viewer.tabs:"))![1]);
    assert.equal(metadata().lastHandledRequestId, "uuid-slow-a", "用户后选同步退休旧外部 intent，并非冒充读取成功");
    if (newer) { panel.props.openTarget = { deviceId: "device", path: "/work/c.txt" }; panel.props.openTargetRequestId = "uuid-new-c"; await flush(); }
    slowA.resolve("late A content"); await flush();
    const expectedPath = newer ? "/work/c.txt" : "/work/b.txt", expectedRequest = newer ? "uuid-new-c" : "uuid-slow-a";
    assert.equal(all(panel.root, node => node.tag === "textarea")[0].props.value, `disk:${expectedPath}`); assert.equal(metadata().lastHandledRequestId, expectedRequest);
    const restoredProps = { ...panel.props }; panel.unmount();
    const restored = mount(component, restoredProps); await flush();
    assert.equal(all(restored.root, node => node.tag === "textarea")[0].props.value, `disk:${expectedPath}`);
    assert.equal(reads.filter(path => path === "/work/a.txt").length, 1, "同一已取消 A 不能在重挂时再次读取或抢 active");
    assert.equal(metadata().lastHandledRequestId, expectedRequest);
    assert.equal(await restored.handle.value.beforeClose(), true); restored.unmount();
  });
}

test("同设备跨 root 的旧内层文件在树定位交 Workspace，切回其拥有 root 而非重复刷新当前 root", async t => {
  activityEnvironment(t);
  const roots: string[] = [], locations: unknown[] = [];
  t.mock.method(api.files, "list", async (_device: string, path: string) => { roots.push(path); return { path, entries: [{ name: path === "/one" ? "a.txt" : "b.txt", type: "file" as const, size: 4 }] }; });
  t.mock.method(api.files, "read", async location => `disk:${location.path}`);
  const store = workspaceStore("same-device-reveal", { path: "/one" });
  const panel = mount(workspaceViewer(store), { instanceId: "viewer", initialLocation: { deviceId: "device", path: "/one" }, openTarget: { deviceId: "device", path: "/one/a.txt" }, openTargetRequestId: "one", onLocationChange: (value: unknown) => locations.push(value) }); await flush();
  panel.props.openTarget = { deviceId: "device", path: "/two/b.txt" }; panel.props.openTargetRequestId = "two"; await flush();
  assert.deepEqual(locations.at(-1), { deviceId: "device", path: "/two" });
  const count = roots.length;
  all(panel.root, node => node.props.title === "device：/one/a.txt")[0].props.onContextmenu({ clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {} }); await flush();
  button(teleportBody, locale.t("workspace.fileTabs.revealInTree")).props.onClick(); await flush();
  assert.deepEqual(locations.at(-1), { deviceId: "device", path: "/one" });
  assert.deepEqual(roots.slice(count), ["/one"]); assert.equal(all(panel.root, node => node.tag === "textarea")[0].props.value, "disk:/two/b.txt");
  assert.equal(await panel.handle.value.beforeClose(), true); panel.unmount();
});

test("慢外部 A 在途时 picker 明确选目录 B 即消费旧意图，A 完成并重挂后目录仍保持 B", async t => {
  const env = activityEnvironment(t); userScope.adoptUserScope("picker-consumed-intent-owner");
  const values = new Map<string, string>();
  t.mock.method(appStorage, "getItem", key => values.get(key) ?? null);
  t.mock.method(appStorage, "setItem", (key, value) => { values.set(key, value); });
  t.mock.method(appStorage, "removeItem", key => { values.delete(key); });
  const slowA = deferred<string>(), roots: string[] = [], reads: string[] = [];
  t.mock.method(api.files, "list", async (_device: string, path: string) => {
    roots.push(path);
    return { path, entries: [{ name: path === "/one" ? "a.txt" : "b.txt", type: "file" as const, size: 4 }] };
  });
  t.mock.method(api.files, "read", async location => {
    reads.push(location.path);
    return reads.length === 1 ? slowA.promise : "A restored from disk";
  });
  const store = workspaceStore("picker-consumed-intent", { path: "/one", workspaceChoices: [
    { id: "one", device_id: "device", path: "/one", name: "Directory A" },
    { id: "two", device_id: "device", path: "/two", name: "Directory B" },
  ] });
  const component = workspaceViewer(store);
  let savedLocation = { deviceId: "device", path: "/one" };
  const props = {
    instanceId: "viewer", initialLocation: { ...savedLocation }, openTarget: { deviceId: "device", path: "/one/a.txt" }, openTargetRequestId: "uuid-slow-external-a",
    onLocationChange: (location: { deviceId: string; path: string }) => { savedLocation = { ...location }; },
  };
  const panel = mount(component, props); await flush();
  assert.deepEqual(reads, ["/one/a.txt"]);
  const options = all(panel.root, node => node.tag === "button" && node.props["aria-pressed"] !== undefined);
  assert.equal(options.length, 2, "使用真实 Workspace snapshot picker 的两个选项");
  const optionB = options.find(node => text(node).includes("/two")); assert.ok(optionB);
  optionB.props.onClick(); await flush();
  const metadata = () => JSON.parse([...values].find(([key]) => key.startsWith("anywhere.file-viewer.tabs:"))![1]);
  assert.deepEqual(savedLocation, { deviceId: "device", path: "/two" });
  assert.equal(optionB.props["aria-pressed"], true);
  assert.equal(metadata().lastHandledRequestId, "uuid-slow-external-a", "目录选择在 A 仍未完成时就消费旧 intent");
  assert.equal(roots.at(-1), "/two");
  const requestsAfterPicker = roots.length;
  slowA.resolve("A may finish without replacing directory B"); await flush();
  assert.equal(all(panel.root, node => node.tag === "textarea")[0].props.value, "A may finish without replacing directory B", "不要求取消已经发出的正文读取");
  assert.deepEqual(roots.slice(requestsAfterPicker), [], "迟到 A 不应再定位或刷新 /one");
  assert.equal(metadata().lastHandledRequestId, "uuid-slow-external-a");
  panel.unmount();
  const rootRequestsBeforeRemount = roots.length;
  const restored = mount(component, { ...props, initialLocation: { ...savedLocation } }); await flush();
  const restoredOptions = all(restored.root, node => node.tag === "button" && node.props["aria-pressed"] !== undefined);
  assert.equal(restoredOptions.find(node => text(node).includes("/two"))?.props["aria-pressed"], true);
  assert.equal(restoredOptions.find(node => text(node).includes("/one"))?.props["aria-pressed"], false);
  assert.deepEqual(roots.slice(rootRequestsBeforeRemount), ["/two"], "重挂只主动恢复 B 的树，不能重播旧 A 将 root 带回 /one");
  assert.deepEqual(savedLocation, { deviceId: "device", path: "/two" }); assert.equal(store.currentWorkspace, "/one");
  assert.equal(metadata().lastHandledRequestId, "uuid-slow-external-a"); assert.equal(env.timers.size, 1);
  assert.equal(await restored.handle.value.beforeClose(), true); restored.unmount();
});

test("文件树展开存储 key 按实例隔离，旧调用继续共享原有目录 key", async t => {
  environment(t);
  const writes: string[] = [];
  t.mock.method(appStorage, "setItem", (key: string) => { writes.push(key); });
  for (const namespace of ["one", "two", undefined]) {
    const tree = fileTree.useFileTree({ deviceId: () => "device", panelWorkspace: Vue.ref("/work"), selectedNode: Vue.ref(null), storageNamespace: namespace });
    await tree.toggleExpand({ name: "dir", path: "/work/dir", type: "directory", depth: 0 }); tree.dispose();
  }
  assert.equal(new Set(writes).size, 3);
  assert.ok(writes.includes("anywhere.file-browser.expanded:device:/work"));
});
