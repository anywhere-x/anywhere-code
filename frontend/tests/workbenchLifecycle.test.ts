import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { useWorkbenchPanels } from "../src/composables/useWorkbenchPanels";
import { serializeWorkbench, workbenchResourceKey, type WorkbenchState } from "../src/composables/workbenchPanels";
import { t as translate } from "../src/composables/useLocale";
import { appStorage } from "../src/utils/appStorage";
import { adoptUserScope, clearUserScope, userScopeVersion } from "../src/utils/userScope";
import type { BrowserTab } from "../src/types/embeddedBrowser";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");
const { parse } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const descriptor = parse(readFileSync(new URL("../src/views/ChatView.vue", import.meta.url), "utf8")).descriptor;
const script = descriptor.scriptSetup!.content;
const ast = ts.createSourceFile("ChatView.ts", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const functions = new Set(["captureDockScope", "dockPanelExists", "dockInstanceId", "dockSourceExists", "ensureDockTab", "createDockPanel", "closeDockPanel", "closeDockPanels", "openDockContent", "openBrowserLink", "dockFileLocation", "openFilePanel", "reorderDockPanels", "updateDockTitle", "renameDockPanel", "clearSideChatConnectionTimers", "hideSideChatConnection", "clearSideChatConnection"]);
const variables = new Set(["dockScopeEpoch", "dockActivityRevision", "activeDockTab", "dockPanels", "dockClosePending", "handledBrowserFocus", "workspaceSplitStorageKey", "sideChatConnection", "sideChatConnectionFading", "sideChatSourceRequestVersion", "sideChatConnectionTimer", "sideChatConnectionFadeTimer"]);
// Execute actual page orchestration. The harness supplies only outside services and authorized identity.
const selected = ast.statements.filter(statement => {
  if (ts.isFunctionDeclaration(statement)) return !!statement.name && functions.has(statement.name.text);
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.some(declaration => ts.isIdentifier(declaration.name) && variables.has(declaration.name.text));
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
  const call = statement.expression;
  if (!ts.isIdentifier(call.expression) || call.expression.text !== "watch") return false;
  const source = call.arguments[0];
  if (ts.isIdentifier(source)) return source.text === "dockScope";
  if (ts.isArrayLiteralExpression(source)) {
    const first = source.elements[0];
    if (!ts.isIdentifier(first)) return false;
    if (first.text !== "dockScope") return ["workspaceCollapsed", "browserTabs", "browserFocusRequest"].includes(first.text);
    // Other dockScope consumers (such as the side-chat connector) belong to separate harnesses.
    const callback = call.arguments[1];
    return ts.isArrowFunction(callback) && ts.isBlock(callback.body) && callback.body.statements.some(statement =>
      ts.isExpressionStatement(statement) && ts.isPostfixUnaryExpression(statement.expression)
      && ts.isIdentifier(statement.expression.operand) && statement.expression.operand.text === "dockActivityRevision");
  }
  if (!ts.isArrowFunction(source)) return false;
  const body = ts.isParenthesizedExpression(source.body) ? source.body.expression : source.body;
  return ts.isObjectLiteralExpression(body) && body.properties.some(property => property.name && ts.isIdentifier(property.name) && property.name.text === "boardScope");
});
const deps = ["computed", "ref", "shallowRef", "watch", "workbench", "dockScope", "workspaceCollapsed", "store", "browserTabs", "browserTabsForSession", "browserFocusRequest", "isDesktop", "browserEnabled", "createBrowserTab", "closeBrowserTab", "t", "dockCreateOptions", "dockPanelRefs", "closingDockPanels", "processListRequest", "subagentListRequest", "sessionProcesses", "ElMessage", "ElMessageBox", "sendViewAlive", "userScopeVersion", "workbenchResourceKey", "currentAgentId", "nextTick"];
const code = transformSync(selected.map(statement => statement.getText(ast)).join("\n"), { loader: "ts", format: "cjs" }).code;
// The view lifetime is an outside boundary; retire() models ChatView's onBeforeUnmount flag.
const install = new Function(...deps, `${code}\nreturn {createDockPanel,closeDockPanel,closeDockPanels,dockClosePending,openBrowserLink,activeDockTab,openFilePanel,reorderDockPanels,renameDockPanel,updateDockTitle,dockPanels,workspaceSplitStorageKey,retire:()=>{sendViewAlive=false;}};`);
async function flush() { for (let n = 0; n < 6; n++) await Vue.nextTick(); }
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; }
let serial = 0;
function fixture(context: test.TestContext, initiallyCollapsed = true, saved?: WorkbenchState) {
  const scope = Vue.effectScope();
  const store = Vue.reactive({ currentSessionId: "A" as string | null, currentDeviceId: "local", currentWorkspace: "/workspace" });
  const connection = Vue.ref("engine-a"), authorized = Vue.ref(true), collapsed = Vue.ref(initiallyCollapsed);
  const desktop = Vue.ref(true), enabled = Vue.ref(true);
  const id = ++serial;
  const dockScope = Vue.computed(() => authorized.value && store.currentSessionId ? `lifecycle-${id}:${connection.value}:${store.currentSessionId}` : null);
  const tabs = Vue.ref<BrowserTab[]>([]), focus = Vue.shallowRef<{sessionId: string; tabId: string; revision: number} | null>(null);
  const refs = new Map<string, {beforeClose?: () => Promise<boolean>}>();
  const errors: string[] = [], prompts: unknown[] = [], browserCreates: string[] = [];
  const browserRequests: {sessionId: string; url?: string}[] = [];
  let makeBrowser: (sid: string, url?: string) => Promise<BrowserTab | null> = async () => null;
  let closeBrowser: (sid: string, tabId: string) => Promise<boolean> = async (_sid, tabId) => { tabs.value = tabs.value.filter(tab => tab.tabId !== tabId); return true; };
  let prompt: () => Promise<{value: string}> = async () => ({ value: "自定义标签" });
  adoptUserScope(`lifecycle-owner-${id}`);
  const persisted = new Map<string, string>();
  if (saved) persisted.set(`anywhere.workbench.v1.${dockScope.value}`, serializeWorkbench(saved));
  context.mock.method(appStorage, "getItem", (key: string) => persisted.get(key) ?? null);
  context.mock.method(appStorage, "setItem", (key: string, value: string) => { persisted.set(key, value); });
  let board!: ReturnType<typeof useWorkbenchPanels>;
  const api = scope.run(() => {
    board = useWorkbenchPanels(() => dockScope.value);
    return install(Vue.computed, Vue.ref, Vue.shallowRef, Vue.watch, board, dockScope, collapsed, store, tabs,
      (sid: string) => tabs.value.filter(tab => tab.sessionId === sid), focus, desktop, enabled,
      (sid: string, url?: string) => { browserCreates.push(sid); browserRequests.push({sessionId: sid, url}); return makeBrowser(sid, url); },
      (sid: string, tabId: string) => closeBrowser(sid, tabId), translate,
      Vue.ref([{id: "files", title: "文件", icon: "files"}, {id: "browser", title: "浏览器", icon: "browser"}]), refs, Vue.reactive(new Set<string>()), Vue.ref(0), Vue.ref(0), {refresh: async () => {}},
      {error: (message: string) => errors.push(message)}, {prompt: (...args: unknown[]) => { prompts.push(args); return prompt(); }}, true, userScopeVersion, workbenchResourceKey, Vue.ref("m"), Vue.nextTick);
  })!;
  context.after(() => { scope.stop(); clearUserScope(); });
  const browser = (tabId = "page"): BrowserTab => ({ sessionId: store.currentSessionId!, tabId, guestId: `guest-${tabId}`, title: `Page ${tabId}`, url: "about:blank" });
  return { api, board, store, collapsed, dockScope, authorized, connection, desktop, enabled, tabs, refs, errors, prompts, persisted, browserCreates, browserRequests, browser,
    makeBrowser: (callback: typeof makeBrowser) => { makeBrowser = callback; }, closeBrowser: (callback: typeof closeBrowser) => { closeBrowser = callback; },
    prompt: (callback: typeof prompt) => { prompt = callback; },
    retire: () => { api.retire(); scope.stop(); } };
}

test("展开零标签工作台才创建真实 New tab，恢复展开和切换 session/连接写入正确 board", async context => {
  const f = fixture(context);
  await flush(); assert.deepEqual(f.board.panels.value, []);
  f.collapsed.value = false; await flush();
  assert.equal(f.board.panels.value.length, 1); assert.equal(f.board.panels.value[0]?.kind, "new");
  const first = f.board.activeId.value;
  f.store.currentSessionId = "B"; await flush();
  assert.equal(f.collapsed.value, false); assert.equal(f.board.panels.value[0]?.kind, "new");
  assert.notEqual(f.board.activeId.value, first);
  f.store.currentSessionId = "A"; await flush(); assert.equal(f.board.activeId.value, first);
  f.connection.value = "engine-b"; await flush(); assert.notEqual(f.board.activeId.value, first);
});

test("初始恢复展开会创建 New tab；最后关闭包括 New tab 后收起，不自动循环补页", async context => {
  const f = fixture(context, false); await flush();
  const first = f.board.activeId.value;
  assert.ok(first); assert.equal(f.board.panels.value[0]?.kind, "new");
  await f.api.createDockPanel("new");
  const second = f.board.activeId.value;
  await f.api.closeDockPanel(first); await flush(); assert.equal(f.collapsed.value, false);
  await f.api.closeDockPanel(second); await flush();
  assert.equal(f.collapsed.value, true); assert.deepEqual(f.board.panels.value, []);
  await flush(); assert.deepEqual(f.board.panels.value, []);
  f.collapsed.value = false; await flush();
  assert.equal(f.board.panels.value[0]?.kind, "new"); assert.notEqual(f.board.activeId.value, second);
});

test("ChatView 空 Main 时真实 New 可见，保存的 active browser 迟到后选中且清除纯自动占位", async context => {
  const saved: WorkbenchState = {panels: [{id: "saved-ui", kind: "browser", tabId: "saved-logical", guestId: "prior-renderer"}], activeId: "saved-ui"};
  const f = fixture(context, false, saved); await flush();
  const fallback = f.board.activeId.value;
  assert.equal(f.board.panels.value[0]?.kind, "new");
  assert.deepEqual(f.browserCreates, [], "a stored UI preference must never create a native page");
  assert.equal(JSON.parse(f.persisted.get(`anywhere.workbench.v1.${f.dockScope.value}`)!).activeId, "saved-ui");
  f.tabs.value = [f.browser("saved-logical")]; await flush();
  assert.equal(f.board.activeId.value, "saved-ui");
  assert.equal(f.board.panels.value.length, 1); assert.equal(f.board.panels.value[0]?.kind, "browser");
  assert.equal(f.board.panels.value.some(panel => panel.id === fallback), false);
  assert.equal(f.collapsed.value, false);
});

test("ChatView 用户先选可见 New 后 saved browser 被动到达不改变新选择", async context => {
  const saved: WorkbenchState = {panels: [{id: "saved-ui", kind: "browser", tabId: "saved-logical", guestId: "prior-renderer"}], activeId: "saved-ui"};
  const f = fixture(context, false, saved); await flush();
  const chosen = f.board.activeId.value;
  f.board.activeId.value = chosen; // Clicking the already selected fallback is still explicit user intent.
  f.tabs.value = [f.browser("saved-logical")]; await flush();
  assert.equal(f.board.activeId.value, chosen);
  assert.equal(f.board.panels.value.find(panel => panel.id === chosen)?.kind, "new");
  assert.equal(JSON.parse(f.persisted.get(`anywhere.workbench.v1.${f.dockScope.value}`)!).activeId, chosen);
});

test("用户发起异步 browser 创建时即取消旧恢复，不等 Promise 完成才算新意图", async context => {
  const saved: WorkbenchState = {panels: [{id: "saved-ui", kind: "browser", tabId: "saved-logical", guestId: "prior-renderer"}], activeId: "saved-ui"};
  const f = fixture(context, false, saved); await flush();
  const source = f.board.activeId.value, pending = deferred<BrowserTab | null>();
  f.makeBrowser(() => pending.promise);
  const creating = f.api.createDockPanel("browser", source);
  f.tabs.value = [f.browser("saved-logical")]; await flush();
  assert.equal(f.board.activeId.value, source, "the old saved page cannot steal the pending user's New tab");
  const page = f.browser("user-created"); f.tabs.value = [...f.tabs.value, page]; await flush();
  pending.resolve(page); await creating; await flush();
  assert.equal((f.board.panels.value.find(panel => panel.id === f.board.activeId.value) as any)?.tabId, "user-created");
});

test("openBrowserLink 从收起零标签只创建请求 URL 的真实页，Main 投影先于 ACK 不造空页", async context => {
  const f = fixture(context); await flush();
  const request = {sessionId: "A", url: "https://example.test/docs?q=a%20b&lang=中文#section-2"};
  const pending = deferred<BrowserTab | null>(); f.makeBrowser(() => pending.promise);
  assert.equal(f.collapsed.value, true); assert.deepEqual(f.board.panels.value, []);
  const opening = f.api.openBrowserLink(request);
  await flush();
  assert.deepEqual(f.browserRequests, [request]);
  assert.equal(f.collapsed.value, true); assert.deepEqual(f.board.panels.value, []);
  const tab = {...f.browser("linked"), guestId: "main-real-guest", url: request.url};
  f.tabs.value = [tab]; await flush();
  assert.equal(f.collapsed.value, true); assert.equal(f.board.activeId.value, "");
  assert.equal(f.board.panels.value.length, 1); assert.equal(f.board.panels.value[0]?.kind, "browser");
  const projectedId = f.board.panels.value[0]!.id;
  pending.resolve(tab); await opening; await flush();
  assert.equal(f.collapsed.value, false); assert.equal(f.board.activeId.value, projectedId);
  assert.deepEqual(f.board.panels.value.map(panel => panel.kind === "browser"
    ? {kind: panel.kind, tabId: panel.tabId, guestId: panel.guestId} : {kind: panel.kind}),
  [{kind: "browser", tabId: tab.tabId, guestId: tab.guestId}]);
  assert.deepEqual(f.browserRequests, [request], "projection and expansion must not create another native page");
});

test("openBrowserLink 在多网页或文件选中时追加并精确定位 ACK 页，原资源与标签顺序保留", async context => {
  for (const selection of ["browser", "files"] as const) await context.test(selection, async context => {
    const f = fixture(context, false); await flush();
    const fileId = f.board.activeId.value;
    await f.api.createDockPanel("files", fileId);
    f.tabs.value = [f.browser("one"), f.browser("two")]; await flush();
    const existing = f.board.panels.value.map(panel => ({...panel}));
    const selected = selection === "files" ? fileId : existing.find(panel => panel.kind === "browser")!.id;
    f.board.activeId.value = selected;
    const request = {sessionId: "A", url: "https://example.test/new-page"};
    const pending = deferred<BrowserTab | null>(); f.makeBrowser(() => pending.promise);
    const opening = f.api.openBrowserLink(request);
    const tab = {...f.browser("three"), guestId: "guest-ack-three", url: request.url};
    await flush(); assert.equal(f.board.activeId.value, selected);
    pending.resolve(tab); await opening; await flush();
    const active = f.board.panels.value.find(panel => panel.id === f.board.activeId.value);
    assert.ok(active?.kind === "browser");
    assert.equal(active.tabId, tab.tabId); assert.equal(active.guestId, tab.guestId);
    f.tabs.value = [...f.tabs.value, tab]; await flush();
    assert.equal(f.board.activeId.value, active.id, "a later Main projection must reuse the ACK-selected panel");
    assert.deepEqual(f.board.panels.value.slice(0, existing.length), existing);
    assert.equal(f.board.panels.value.length, 4); assert.equal(f.collapsed.value, false);
    assert.deepEqual(f.browserRequests, [request]);
  });
});

test("openBrowserLink 发起即取消 saved active 恢复，迟到旧页不阻断请求页选中", async context => {
  const saved: WorkbenchState = {panels: [{id: "saved-ui", kind: "browser", tabId: "saved-logical", guestId: "prior-renderer"}], activeId: "saved-ui"};
  const f = fixture(context, false, saved); await flush();
  const fallback = f.board.activeId.value, pending = deferred<BrowserTab | null>();
  f.makeBrowser(() => pending.promise);
  const request = {sessionId: "A", url: "https://example.test/explicit-link"};
  const opening = f.api.openBrowserLink(request);
  f.tabs.value = [f.browser("saved-logical")]; await flush();
  assert.equal(f.board.activeId.value, fallback, "saved active must be cancelled while the link request is pending");
  const tab = {...f.browser("linked"), url: request.url};
  f.tabs.value = [...f.tabs.value, tab]; await flush();
  pending.resolve(tab); await opening; await flush();
  const active = f.board.activeId.value;
  assert.equal((f.board.panels.value.find(panel => panel.id === active) as any)?.tabId, tab.tabId);
  f.tabs.value = f.tabs.value.map(page => page.tabId === "saved-logical" ? {...page, title: "Late restored title"} : page);
  await flush();
  assert.equal(f.board.activeId.value, active); assert.equal(f.collapsed.value, false);
  assert.deepEqual(f.browserRequests, [request]);
});

test("openBrowserLink 创建返回 null 保持零标签收起，不通过空页伪造成功", async context => {
  const f = fixture(context); await flush();
  const request = {sessionId: "A", url: "https://example.test/failed"};
  const pending = deferred<BrowserTab | null>(); f.makeBrowser(() => pending.promise);
  const opening = f.api.openBrowserLink(request); await flush();
  pending.resolve(null); await opening; await flush();
  assert.deepEqual(f.browserRequests, [request]);
  assert.equal(f.collapsed.value, true); assert.equal(f.board.activeId.value, "");
  assert.deepEqual(f.board.panels.value, []);
});

test("openBrowserLink 同 tick 会话/连接/授权往返、账号切换与卸载使旧 ACK 失效", async context => {
  for (const boundary of ["session", "connection", "authorization", "owner", "unmount", "disabled", "nonDesktop"] as const) await context.test(boundary, async context => {
    const f = fixture(context, false); await flush();
    const source = f.board.activeId.value;
    await f.api.createDockPanel("files", source);
    const pending = deferred<BrowserTab | null>(); f.makeBrowser(() => pending.promise);
    const request = {sessionId: "A", url: "https://example.test/late"};
    const opening = f.api.openBrowserLink(request), tab = {...f.browser("late"), url: request.url};
    if (boundary === "session") { f.store.currentSessionId = "B"; f.store.currentSessionId = "A"; }
    if (boundary === "connection") { f.connection.value = "engine-b"; f.connection.value = "engine-a"; }
    if (boundary === "authorization") { f.authorized.value = false; f.authorized.value = true; }
    if (boundary === "owner") adoptUserScope("link-new-owner");
    if (boundary === "unmount") f.retire();
    if (boundary === "disabled") f.enabled.value = false;
    if (boundary === "nonDesktop") f.desktop.value = false;
    f.tabs.value = [tab]; await flush();
    const before = JSON.stringify(f.board.panels.value), active = f.board.activeId.value, collapsed = f.collapsed.value;
    pending.resolve(tab); await opening; await flush();
    assert.equal(JSON.stringify(f.board.panels.value), before, "obsolete ACK must not change the current board");
    assert.equal(f.board.activeId.value, active); assert.equal(f.collapsed.value, collapsed);
    assert.equal(active, boundary === "owner" ? "" : source);
    if (boundary !== "owner" && boundary !== "unmount") {
      assert.equal(f.board.panels.value.filter(panel => panel.kind === "browser" && panel.tabId === tab.tabId).length, 1,
        "Main retains a real background page even when its opening intent has expired");
    }
    assert.deepEqual(f.browserRequests, [request]);
  });
});

test("openBrowserLink 等待期间用户选择新 tab 或折叠，Main 先到与迟到 ACK 均不夺焦", async context => {
  for (const action of ["select", "collapse"] as const) await context.test(action, async context => {
    const f = fixture(context, false); await flush();
    const source = f.board.activeId.value; await f.api.createDockPanel("files", source);
    const pending = deferred<BrowserTab | null>(); f.makeBrowser(() => pending.promise);
    const opening = f.api.openBrowserLink({sessionId: "A", url: "https://example.test/background"});
    if (action === "select") await f.api.createDockPanel("new");
    else f.collapsed.value = true;
    const selected = f.board.activeId.value, tab = f.browser("background");
    f.tabs.value = [tab]; await flush();
    assert.equal(f.board.activeId.value, selected); assert.equal(f.collapsed.value, action === "collapse");
    pending.resolve(tab); await opening; await flush();
    assert.equal(f.board.activeId.value, selected); assert.equal(f.collapsed.value, action === "collapse");
    assert.equal(f.board.panels.value.find(panel => panel.id === source)?.kind, "files");
    assert.equal(f.board.panels.value.filter(panel => panel.kind === "browser" && panel.tabId === tab.tabId).length, 1);
  });
});

test("openBrowserLink 等待期间同一 active viewer 打开新文件或重选当前标签仍取消旧焦点意图", async context => {
  for (const action of ["open-file", "reselect"] as const) await context.test(action, async context => {
    const f = fixture(context, false); await flush();
    const viewer = f.board.activeId.value; await f.api.createDockPanel("files", viewer);
    const pending = deferred<BrowserTab | null>(); f.makeBrowser(() => pending.promise);
    const opening = f.api.openBrowserLink({sessionId: "A", url: "https://example.test/older-intent"});
    const target = {deviceId: "local", path: "/workspace/new-selection.ts"};
    if (action === "open-file") f.api.openFilePanel(target);
    else f.api.activeDockTab.value = viewer;
    assert.equal(f.board.activeId.value, viewer, "explicit intent need not change the active panel ID");
    const tab = f.browser("older-intent"); f.tabs.value = [tab]; await flush();
    pending.resolve(tab); await opening; await flush();
    assert.equal(f.board.activeId.value, viewer); assert.equal(f.collapsed.value, false);
    const panel = f.board.panels.value.find(panel => panel.id === viewer);
    assert.ok(panel?.kind === "files");
    if (action === "open-file") assert.deepEqual(panel.target, target);
    assert.equal(f.board.panels.value.filter(panel => panel.kind === "browser" && panel.tabId === tab.tabId).length, 1);
  });
});

test("openBrowserLink 等待期间 New tab 原位选择资源保留同 ID，迟到网页不夺焦", async context => {
  for (const kind of ["files", "terminal", "subagents", "processes", "side-chat"] as const) await context.test(kind, async context => {
    const f = fixture(context, false); await flush();
    const source = f.board.activeId.value;
    assert.equal(f.board.panels.value.find(panel => panel.id === source)?.kind, "new");
    const pending = deferred<BrowserTab | null>(); f.makeBrowser(() => pending.promise);
    const opening = f.api.openBrowserLink({sessionId: "A", url: "https://example.test/older-launcher-intent"});
    await f.api.createDockPanel(kind, source);
    assert.equal(f.board.activeId.value, source, "launcher replaces the selected New tab without changing its ID");
    assert.equal(f.board.panels.value.find(panel => panel.id === source)?.kind, kind);
    const tab = f.browser("older-launcher-intent"); f.tabs.value = [tab]; await flush();
    assert.equal(f.board.activeId.value, source, "passive Main projection must preserve the launcher selection");
    pending.resolve(tab); await opening; await flush();
    assert.equal(f.board.activeId.value, source, "an older Markdown ACK must not override the explicit resource choice");
    assert.equal(f.board.panels.value.find(panel => panel.id === source)?.kind, kind);
    assert.equal(f.board.panels.value.filter(panel => panel.kind === "browser" && panel.tabId === tab.tabId).length, 1);
    assert.equal(f.collapsed.value, false);
  });
});

test("openBrowserLink disabled/nonDesktop/wrongSession 和无授权会话不创建资源或展开", async context => {
  for (const gate of ["disabled", "nonDesktop", "wrongSession", "unauthorized", "noSession"] as const) await context.test(gate, async context => {
    const f = fixture(context); await flush();
    if (gate === "disabled") f.enabled.value = false;
    if (gate === "nonDesktop") f.desktop.value = false;
    if (gate === "unauthorized") f.authorized.value = false;
    if (gate === "noSession") f.store.currentSessionId = null;
    await f.api.openBrowserLink({sessionId: gate === "wrongSession" ? "B" : "A", url: "https://example.test/blocked"});
    await flush();
    assert.deepEqual(f.browserRequests, []); assert.equal(f.collapsed.value, true);
    assert.deepEqual(f.board.panels.value, []);
  });
});

test("openBrowserLink 连续两次点击按顺序或倒序 ACK 都由最新点击选中，两页均保留", async context => {
  for (const order of ["in-order", "reverse"] as const) await context.test(order, async context => {
    const f = fixture(context); await flush();
    const requests = [
      {sessionId: "A", url: "https://example.test/first"},
      {sessionId: "A", url: "https://example.test/latest?q=2#target"},
    ];
    const pending = [deferred<BrowserTab | null>(), deferred<BrowserTab | null>()];
    f.makeBrowser((_sid, url) => pending[requests.findIndex(request => request.url === url)]!.promise);
    const openings = requests.map(request => f.api.openBrowserLink(request));
    const tabs = requests.map((request, index) => ({...f.browser(`click-${index}`), url: request.url}));
    for (const index of order === "in-order" ? [0, 1] : [1, 0]) {
      f.tabs.value = [...f.tabs.value, tabs[index]!]; await flush();
      pending[index]!.resolve(tabs[index]!); await openings[index]; await flush();
      if (order === "in-order" && index === 0) {
        assert.equal(f.board.activeId.value, "", "older ACK must not win before the latest click returns");
        assert.equal(f.collapsed.value, true);
      } else {
        const active = f.board.panels.value.find(panel => panel.id === f.board.activeId.value);
        assert.ok(active?.kind === "browser");
        assert.equal(active.tabId, tabs[1]!.tabId); assert.equal(active.guestId, tabs[1]!.guestId);
        assert.equal(f.collapsed.value, false);
      }
    }
    assert.deepEqual(f.browserRequests, requests);
    assert.deepEqual(f.board.panels.value.map(panel => panel.kind === "browser" ? panel.tabId : panel.kind).sort(), tabs.map(tab => tab.tabId).sort());
  });
});

test("Markdown 与 launcher 交叉创建按最新入口意图仲裁，两个方向及 ACK 顺序均保留两页", async context => {
  for (const latest of ["launcher", "link"] as const) for (const order of ["older-first", "newer-first"] as const) {
    await context.test(`${latest}/${order}`, async context => {
      const f = fixture(context, false); await flush();
      const source = f.board.activeId.value;
      const link = deferred<BrowserTab | null>(), launcher = deferred<BrowserTab | null>();
      const request = {sessionId: "A", url: "https://example.test/cross-entry"};
      f.makeBrowser((_sid, url) => url === request.url ? link.promise : launcher.promise);
      const startLink = () => f.api.openBrowserLink(request);
      const startLauncher = () => f.api.createDockPanel("browser", source);
      const older = latest === "launcher" ? startLink() : startLauncher();
      const newer = latest === "launcher" ? startLauncher() : startLink();
      const pages = {link: {...f.browser("cross-link"), url: request.url}, launcher: f.browser("cross-launcher")};
      const entries = latest === "launcher"
        ? [{pending: link, opening: older, tab: pages.link}, {pending: launcher, opening: newer, tab: pages.launcher}]
        : [{pending: launcher, opening: older, tab: pages.launcher}, {pending: link, opening: newer, tab: pages.link}];
      for (const index of order === "older-first" ? [0, 1] : [1, 0]) {
        const entry = entries[index]!;
        f.tabs.value = [...f.tabs.value, entry.tab]; await flush();
        entry.pending.resolve(entry.tab); await entry.opening; await flush();
        if (order === "older-first" && index === 0) {
          assert.equal(f.board.activeId.value, source, "the older entry must not invalidate the newer pending request");
          assert.equal(f.board.panels.value.find(panel => panel.id === source)?.kind, "new");
        } else {
          const active = f.board.panels.value.find(panel => panel.id === f.board.activeId.value);
          assert.ok(active?.kind === "browser");
          assert.equal(active.tabId, pages[latest].tabId); assert.equal(active.guestId, pages[latest].guestId);
        }
      }
      assert.deepEqual(f.browserRequests, latest === "launcher" ? [request, {sessionId: "A", url: undefined}] : [{sessionId: "A", url: undefined}, request]);
      assert.deepEqual(f.board.panels.value.filter(panel => panel.kind === "browser").map(panel => panel.tabId).sort(), [pages.link.tabId, pages.launcher.tabId].sort());
      assert.equal(f.board.panels.value.filter(panel => panel.kind === "new").length, latest === "launcher" ? 0 : 1);
      assert.equal(f.collapsed.value, false);
    });
  }
});

test("关闭确认取消/失败与浏览器 close 失败保留最后标签和展开状态", async context => {
  const f = fixture(context, false); await flush();
  const id = f.board.activeId.value, key = `${f.dockScope.value}:${id}`;
  await f.api.createDockPanel("files", id);
  f.refs.set(key, {beforeClose: async () => false});
  await f.api.closeDockPanel(id); assert.equal(f.collapsed.value, false); assert.equal(f.board.panels.value.length, 1);
  f.refs.set(key, {beforeClose: async () => { throw new Error("save failed"); }});
  await f.api.closeDockPanel(id); assert.equal(f.collapsed.value, false); assert.equal(f.board.panels.value.length, 1);
  assert.deepEqual(f.errors, ["save failed"]);
  f.refs.clear(); f.tabs.value = [f.browser()]; await flush();
  f.refs.set(key, {beforeClose: async () => true});
  await f.api.closeDockPanel(id);
  f.closeBrowser(async () => false);
  await f.api.closeDockPanel(f.board.activeId.value); await flush();
  assert.equal(f.collapsed.value, false); assert.equal(f.board.panels.value.length, 1);
});

test("closing an inactive file viewer mounts its draft guard without selecting it", async context => {
  const f = fixture(context, false); await flush();
  const launcher = f.board.activeId.value;
  const files = f.board.open({ kind: "files" }, { activate: false })!.id;
  const close = deferred<boolean>();
  const stop = Vue.watchEffect(() => {
    if (f.api.dockPanels.value.find((panel: { id: string }) => panel.id === files)?.stable) {
      f.refs.set(`${f.dockScope.value}:${files}`, { beforeClose: () => close.promise });
    }
  });
  context.after(stop);
  assert.ok(!f.api.dockPanels.value.find((panel: { id: string }) => panel.id === files)?.stable);
  const closing = f.api.closeDockPanel(files);
  await flush();
  assert.equal(f.board.activeId.value, launcher);
  close.resolve(true);
  assert.equal(await closing, true);
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [launcher]);
});

test("菜单 current/right/others 按真实有序 source 快照，保持原邻居 active 状态机", async context => {
  const f = fixture(context, false); await flush();
  const source = f.board.activeId.value;
  const left = f.board.open({kind: 'files'}, {duplicate: true})!.id;
  const firstRight = f.board.open({kind: 'terminal'}, {duplicate: true})!.id;
  const last = f.board.open({kind: 'files'}, {duplicate: true})!.id;
  f.board.move(source, left); // left, source, firstRight, last
  f.board.activeId.value = last;
  const order: string[] = [];
  for (const id of [left, source, firstRight, last]) f.refs.set(`${f.dockScope.value}:${id}`, {beforeClose: async () => { order.push(id); return true; }});
  const request = (mode: 'current' | 'right' | 'others', sourceId = source) => ({scopeKey: f.dockScope.value, scopeEpoch: 0, sourceId, mode});
  assert.equal(await f.api.closeDockPanels(request('right')), true);
  assert.deepEqual(order, [firstRight, last]);
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [left, source]);
  assert.equal(f.board.activeId.value, source, 'adjacent selection comes from each actual close');
  f.board.activeId.value = left;
  assert.equal(await f.api.closeDockPanels(request('current')), true);
  assert.equal(f.board.activeId.value, left, 'closing inactive source does not activate it');
  const kept = f.board.open({kind: 'new'})!.id;
  const active = f.board.open({kind: 'terminal'}, {duplicate: true})!.id;
  f.board.move(kept, left); // kept, left, active
  const visited: string[] = [];
  f.refs.set(`${f.dockScope.value}:${left}`, {beforeClose: async () => { visited.push(f.board.activeId.value); return true; }});
  assert.equal(await f.api.closeDockPanels(request('others', kept)), true);
  assert.deepEqual(visited, [active], 'keeping source must not focus it before closing another active resource');
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [kept]);
  assert.equal(f.board.activeId.value, kept);
  assert.equal(await f.api.closeDockPanels(request('current', kept)), true);
  await flush(); assert.equal(f.collapsed.value, true); assert.deepEqual(f.board.panels.value, []);
});

test("批量逐个 await beforeClose，冻结目标与顺序，pending/重复单关不会重复关闭 PTY", async context => {
  const f = fixture(context, false); await flush(); const source = f.board.activeId.value;
  const a = f.board.open({kind: 'terminal'}, {duplicate: true})!.id;
  const b = f.board.open({kind: 'files'}, {duplicate: true})!.id;
  const pending = deferred<boolean>(), calls: string[] = [];
  f.refs.set(`${f.dockScope.value}:${a}`, {beforeClose: () => { calls.push(a); return pending.promise; }});
  f.refs.set(`${f.dockScope.value}:${b}`, {beforeClose: async () => { calls.push(b); return true; }});
  const request = {scopeKey: f.dockScope.value, scopeEpoch: 0, sourceId: source, mode: 'right'};
  const closing = f.api.closeDockPanels(request);
  assert.equal(f.api.dockClosePending.value, true); assert.deepEqual(calls, [a]);
  assert.equal(await f.api.closeDockPanels(request), false);
  assert.equal(await f.api.closeDockPanel(a), false); assert.deepEqual(calls, [a]);
  f.board.move(b, a);
  const newResource = f.board.open({kind: 'terminal'}, {duplicate: true})!.id;
  pending.resolve(true); assert.equal(await closing, true); await flush();
  assert.deepEqual(calls, [a, b], 'closing order is the click-time order even after reordering');
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [source, newResource]);
  assert.equal(f.api.dockClosePending.value, false);
});

test("批量取消/抛错立刻停止剩余，已关闭资源不会伪造 rollback，重试仍可用", async context => {
  for (const failure of ['cancel', 'throw'] as const) await context.test(failure, async context => {
    const f = fixture(context, false); await flush(); const source = f.board.activeId.value;
    const ids = Array.from({length: 3}, () => f.board.open({kind: 'terminal'}, {duplicate: true})!.id);
    const calls: string[] = [];
    ids.forEach((id, index) => f.refs.set(`${f.dockScope.value}:${id}`, {beforeClose: async () => {
      calls.push(id); if (index !== 1) return true;
      if (failure === 'throw') throw new Error('PTY close failed');
      return false;
    }}));
    const request = {scopeKey: f.dockScope.value, scopeEpoch: 0, sourceId: source, mode: 'others'};
    assert.equal(await f.api.closeDockPanels(request), false);
    assert.deepEqual(calls, ids.slice(0, 2));
    assert.deepEqual(f.board.panels.value.map(panel => panel.id), [source, ...ids.slice(1)]);
    assert.deepEqual(f.errors, failure === 'throw' ? ['PTY close failed'] : []);
    assert.equal(f.api.dockClosePending.value, false);
    f.refs.set(`${f.dockScope.value}:${ids[1]}`, {beforeClose: async () => true});
    assert.equal(await f.api.closeDockPanels(request), true);
    assert.deepEqual(f.board.panels.value.map(panel => panel.id), [source]);
  });
});

test("browser close 失败停止队列；Main 在 ACK 前移除目标仍算成功继续", async context => {
  const f = fixture(context, false); await flush(); const source = f.board.activeId.value;
  f.tabs.value = [f.browser('one'), f.browser('two')]; await flush();
  const one = f.board.panels.value.find(panel => panel.kind === 'browser' && panel.tabId === 'one')!.id;
  const two = f.board.panels.value.find(panel => panel.kind === 'browser' && panel.tabId === 'two')!.id;
  const calls: string[] = [];
  f.closeBrowser(async (_sid, id) => { calls.push(id); return false; });
  const request = {scopeKey: f.dockScope.value, scopeEpoch: 0, sourceId: source, mode: 'right'};
  assert.equal(await f.api.closeDockPanels(request), false); assert.deepEqual(calls, ['one']);
  assert.ok(f.board.panels.value.some(panel => panel.id === one)); assert.ok(f.board.panels.value.some(panel => panel.id === two));
  calls.length = 0;
  f.closeBrowser(async (_sid, id) => {
    calls.push(id); f.tabs.value = f.tabs.value.filter(tab => tab.tabId !== id); await flush(); return true;
  });
  assert.equal(await f.api.closeDockPanels(request), true); assert.deepEqual(calls, ['one', 'two']);
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [source]);
});

test("批量等待期间 Main 已移除后续目标可跳过，源资源转型和相同 browser id 的新 guest 会停止", async context => {
  const f = fixture(context, false); await flush(); const source = f.board.activeId.value;
  const first = f.board.open({kind: 'terminal'}, {duplicate: true})!.id;
  f.tabs.value = [f.browser('removed')]; await flush();
  const pending = deferred<boolean>(), calls: string[] = [];
  f.refs.set(`${f.dockScope.value}:${first}`, {beforeClose: () => pending.promise});
  f.closeBrowser(async (_sid, id) => { calls.push(id); return true; });
  const closing = f.api.closeDockPanels({scopeKey: f.dockScope.value, scopeEpoch: 0, sourceId: source, mode: 'right'});
  f.tabs.value = []; await flush(); pending.resolve(true);
  assert.equal(await closing, true); assert.deepEqual(calls, []);
  const waiting = f.board.open({kind: 'terminal'}, {duplicate: true})!.id;
  const converted = f.board.open({kind: 'new'})!.id;
  const after = f.board.open({kind: 'files'}, {duplicate: true})!.id;
  const second = deferred<boolean>(); f.refs.set(`${f.dockScope.value}:${waiting}`, {beforeClose: () => second.promise});
  const converting = f.api.closeDockPanels({scopeKey: f.dockScope.value, scopeEpoch: 0, sourceId: source, mode: 'others'});
  f.board.open({kind: 'files'}, {replaceId: converted}); second.resolve(true);
  assert.equal(await converting, false);
  assert.equal(f.board.panels.value.find(panel => panel.id === converted)?.kind, 'files');
  assert.ok(f.board.panels.value.some(panel => panel.id === after));
  f.tabs.value = [f.browser('reused')]; await flush();
  const browserPanel = f.board.panels.value.find(panel => panel.kind === 'browser')!;
  const replacement = deferred<boolean>(); f.refs.set(`${f.dockScope.value}:${browserPanel.id}`, {beforeClose: () => replacement.promise});
  const replacing = f.api.closeDockPanels({scopeKey: f.dockScope.value, scopeEpoch: 0, sourceId: browserPanel.id, mode: 'current'});
  f.tabs.value = [{...f.browser('reused'), guestId: 'new-physical-resource'}]; await flush();
  replacement.resolve(true); assert.equal(await replacing, false); assert.deepEqual(calls, []);
  assert.equal((f.board.panels.value.find(panel => panel.id === browserPanel.id) as any).guestId, 'new-physical-resource');
});

test("同 ID 移除后恢复相同资源也使旧批目标退役，不关闭新访问的资源", async context => {
  const f = fixture(context, false); await flush(); const source = f.board.activeId.value;
  const first = f.board.open({kind: 'terminal'}, {duplicate: true})!.id;
  const reused = f.board.open({kind: 'files'}, {duplicate: true})!.id;
  const pending = deferred<boolean>(); f.refs.set(`${f.dockScope.value}:${first}`, {beforeClose: () => pending.promise});
  const closing = f.api.closeDockPanels({scopeKey: f.dockScope.value, scopeEpoch: 0, sourceId: source, mode: 'right'});
  f.board.close(reused);
  f.persisted.set(`anywhere.workbench.v1.${f.dockScope.value}`, serializeWorkbench({panels: [...f.board.panels.value, {id: reused, kind: 'files'}], activeId: source}));
  assert.equal(f.board.reload(), true);
  pending.resolve(true); assert.equal(await closing, false);
  assert.ok(f.board.panels.value.some(panel => panel.id === reused));
});

test("批量会话/连接 A→B→A、owner 失效和卸载均退休，旧关闭不会进入下一目标", async context => {
  for (const boundary of ['session', 'connection', 'authorization', 'owner', 'unmount'] as const) await context.test(boundary, async context => {
    const f = fixture(context, false); await flush(); const source = f.board.activeId.value;
    const first = f.board.open({kind: 'terminal'}, {duplicate: true})!.id;
    const next = f.board.open({kind: 'terminal'}, {duplicate: true})!.id;
    const pending = deferred<boolean>(), calls: string[] = [];
    f.refs.set(`${f.dockScope.value}:${first}`, {beforeClose: () => { calls.push(first); return pending.promise; }});
    f.refs.set(`${f.dockScope.value}:${next}`, {beforeClose: async () => { calls.push(next); return true; }});
    const closing = f.api.closeDockPanels({scopeKey: f.dockScope.value, scopeEpoch: 0, sourceId: source, mode: 'right'});
    if (boundary === 'session') { f.store.currentSessionId = 'B'; f.store.currentSessionId = 'A'; }
    if (boundary === 'connection') { f.connection.value = 'B'; f.connection.value = 'engine-a'; }
    if (boundary === 'authorization') { f.authorized.value = false; f.authorized.value = true; }
    if (boundary === 'owner') adoptUserScope('new-owner');
    if (boundary === 'unmount') f.retire();
    pending.resolve(true); assert.equal(await closing, false); await flush();
    assert.deepEqual(calls, [first]); assert.equal(f.api.dockClosePending.value, false);
    if (boundary !== 'owner') {
      assert.ok(f.board.panels.value.some(panel => panel.id === first));
      assert.ok(f.board.panels.value.some(panel => panel.id === next));
    }
  });
});

test("ChatView 模板 AST 将菜单请求和 pending 接到受测的真实关闭处理器", () => {
  const { baseParse } = require('@vue/compiler-dom') as typeof import('@vue/compiler-dom');
  const template = baseParse(descriptor.template!.content);
  const walk = (node: any): any[] => [node, ...(node.children ?? []).flatMap(walk)];
  const docks = walk(template).filter(node => node.tag === 'SideDock');
  assert.equal(docks.length, 1);
  const binding = (name: string, argument: string) => docks[0].props.find((prop: any) =>
    prop.type === 7 && prop.name === name && prop.arg?.content === argument)?.exp?.content;
  assert.equal(binding('on', 'close-request'), 'closeDockPanels');
  assert.equal(binding('bind', 'close-pending'), 'dockClosePending');
  assert.equal(binding('bind', 'scope-epoch'), 'dockScopeEpoch');
  assert.equal(binding('on', 'close'), 'closeDockPanel');
});

test("子智能体/后台进程单例菜单关闭逐一走原 beforeClose 并只移除观察标签", async context => {
  const f = fixture(context, false); await flush(); const source = f.board.activeId.value;
  const subagents = f.board.open({kind: 'subagents'})!.id;
  const processes = f.board.open({kind: 'processes'})!.id;
  assert.equal(f.board.open({kind: 'subagents'})!.id, subagents);
  assert.equal(f.board.open({kind: 'processes'})!.id, processes);
  const visited: string[] = [];
  for (const id of [subagents, processes]) f.refs.set(`${f.dockScope.value}:${id}`, {beforeClose: async () => { visited.push(id); return true; }});
  assert.equal(await f.api.closeDockPanels({scopeKey: f.dockScope.value, scopeEpoch: 0, sourceId: source, mode: 'others'}), true);
  assert.deepEqual(visited, [subagents, processes]);
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [source]);
  assert.equal(f.refs.has(`${f.dockScope.value}:${subagents}`), false);
  assert.equal(f.refs.has(`${f.dockScope.value}:${processes}`), false);
});

test("过期 scope/source 请求不能关资源，空 right/others 成功无副作用", async context => {
  const f = fixture(context, false); await flush(); const source = f.board.activeId.value;
  const request = {scopeKey: f.dockScope.value, scopeEpoch: 0, sourceId: source, mode: 'right'};
  assert.equal(await f.api.closeDockPanels({...request, scopeKey: 'foreign'}), false);
  assert.equal(await f.api.closeDockPanels({...request, sourceId: 'missing'}), false);
  assert.equal(await f.api.closeDockPanels(request), true);
  assert.equal(await f.api.closeDockPanels({...request, mode: 'others'}), true);
  assert.equal(await f.api.closeDockPanel('missing'), false);
  f.store.currentSessionId = 'B'; f.store.currentSessionId = 'A';
  assert.equal(await f.api.closeDockPanels({...request, mode: 'current'}), false, 'a command chosen from an old menu cannot close the returned-to A visit');
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [source]);
  assert.equal(await f.api.closeDockPanels({...request, scopeEpoch: 2, mode: 'current'}), true, 'the new visit can issue its own close command');
});

test("Main/更多菜单移除最后 browser 同样收起，页面替换不因中间空列表误收起", async context => {
  const f = fixture(context); f.tabs.value = [f.browser("old")]; await flush();
  f.collapsed.value = false; await flush();
  assert.equal(f.board.panels.value[0]?.kind, "browser");
  f.tabs.value = [f.browser("new")]; await flush();
  assert.equal(f.collapsed.value, false); assert.equal(f.board.panels.value.length, 1);
  f.tabs.value = []; await flush();
  assert.equal(f.collapsed.value, true); assert.deepEqual(f.board.panels.value, []);
});

test("已关闭来源 New tab 的迟到 browser 创建只留真实后台页，不复活来源或抢焦点", async context => {
  const f = fixture(context, false); await flush();
  const source = f.board.activeId.value, pending = deferred<BrowserTab | null>();
  f.makeBrowser(() => pending.promise);
  const creating = f.api.createDockPanel("browser", source);
  await f.api.closeDockPanel(source); await flush(); assert.equal(f.collapsed.value, true);
  const tab = f.browser(); f.tabs.value = [tab]; await flush();
  pending.resolve(tab); await creating; await flush();
  assert.equal(f.collapsed.value, true); assert.equal(f.board.panels.value.length, 1);
  assert.equal(f.board.panels.value[0]?.kind, "browser");
  assert.equal(f.board.panels.value.some(panel => panel.id === source), false);
});

test("browser 挂起后 A→B→A、另选 New tab 并折叠，被动 tabs 先到也不夺焦或展开", async context => {
  const f = fixture(context, false); await flush();
  const source = f.board.activeId.value, pending = deferred<BrowserTab | null>();
  f.makeBrowser(() => pending.promise);
  const creating = f.api.createDockPanel("browser", source);
  f.store.currentSessionId = "B"; await flush();
  f.store.currentSessionId = "A"; await flush();
  assert.equal(f.board.activeId.value, source, "the original New tab still exists after returning to A");
  await f.api.createDockPanel("new"); const selected = f.board.activeId.value;
  f.collapsed.value = true;
  const page = f.browser(); f.tabs.value = [page]; await flush();
  assert.equal(f.board.activeId.value, selected);
  pending.resolve(page); await creating; await flush();
  assert.equal(f.collapsed.value, true);
  assert.equal(f.board.activeId.value, selected);
  assert.equal(f.board.panels.value.find(panel => panel.id === source)?.kind, "new");
  assert.equal(f.board.panels.value.filter(panel => panel.kind === "browser").length, 1);
});

test("browser 创建同 tick A→B→A 仍失效，同 scope 后续选择也不会被旧请求覆盖", async context => {
  const f = fixture(context, false); await flush();
  const source = f.board.activeId.value, first = deferred<BrowserTab | null>();
  f.makeBrowser(() => first.promise);
  const creating = f.api.createDockPanel("browser", source);
  f.store.currentSessionId = "B"; f.store.currentSessionId = "A";
  const page = f.browser("same-tick"); f.tabs.value = [page];
  first.resolve(page); await creating; await flush();
  assert.equal(f.board.activeId.value, source);
  assert.equal(f.board.panels.value.find(panel => panel.id === source)?.kind, "new");
  const second = deferred<BrowserTab | null>(); f.makeBrowser(() => second.promise);
  const nextCreating = f.api.createDockPanel("browser", source);
  await f.api.createDockPanel("new"); const selected = f.board.activeId.value;
  second.resolve(f.browser("newer-selection")); await nextCreating; await flush();
  assert.equal(f.board.activeId.value, selected);
});

test("退役 view 的 browser/rename/close Promise 不能更新仍共享的原 board", async context => {
  const f = fixture(context, false); await flush(); const source = f.board.activeId.value;
  const browser = deferred<BrowserTab | null>();
  f.makeBrowser(() => browser.promise);
  const creating = f.api.createDockPanel("browser", source);
  await f.api.createDockPanel("files", source);
  const label = deferred<{value: string}>(), close = deferred<boolean>();
  f.prompt(() => label.promise);
  const renaming = f.api.renameDockPanel(source);
  f.refs.set(`${f.dockScope.value}:${source}`, {beforeClose: () => close.promise});
  const closing = f.api.closeDockPanel(source);
  const before = JSON.stringify(f.board.panels.value), active = f.board.activeId.value;
  f.retire();
  browser.resolve(f.browser("retired"));
  label.resolve({value: "late label"}); close.resolve(true);
  await Promise.all([creating, renaming, closing]);
  assert.equal(JSON.stringify(f.board.panels.value), before);
  assert.equal(f.board.activeId.value, active);
});

test("rename/close 确认经过 A→B→A 后不再作用旧访问的资源", async context => {
  const f = fixture(context, false); await flush(); const id = f.board.activeId.value;
  await f.api.createDockPanel("files", id);
  const label = deferred<{value: string}>(), close = deferred<boolean>();
  f.prompt(() => label.promise);
  const renaming = f.api.renameDockPanel(id);
  f.refs.set(`${f.dockScope.value}:${id}`, {beforeClose: () => close.promise});
  const closing = f.api.closeDockPanel(id);
  f.store.currentSessionId = "B"; f.store.currentSessionId = "A";
  label.resolve({value: "old visit"}); close.resolve(true);
  await Promise.all([renaming, closing]); await flush();
  assert.equal(f.board.panels.value.length, 1);
  assert.equal(f.board.panels.value[0]?.id, id);
  assert.equal(f.board.panels.value[0]?.customTitle, undefined);
  assert.equal(f.collapsed.value, false);
});

test("旧 close 确认不能关闭已由 New tab 转为文件的相同 id，rename 也不误改替换资源", async context => {
  const f = fixture(context, false); await flush(); const id = f.board.activeId.value;
  const close = deferred<boolean>(); f.refs.set(`${f.dockScope.value}:${id}`, {beforeClose: () => close.promise});
  const closing = f.api.closeDockPanel(id);
  await f.api.createDockPanel("files", id);
  close.resolve(true); await closing;
  assert.equal(f.board.panels.value.find(panel => panel.id === id)?.kind, "files");
  const label = deferred<{value: string}>(); f.prompt(() => label.promise);
  const renaming = f.api.renameDockPanel(id);
  f.board.close(id);
  f.board.open({kind: "files", target: {deviceId: "local", path: "/different.ts"}});
  label.resolve({value: "wrong resource"}); await renaming;
  assert.equal(f.board.panels.value[0]?.customTitle, undefined);
});

test("ChatView 外链复用当前或 MRU viewer，同路径重复触发独立意图，root 只在新建时快照", async context => {
  const f = fixture(context, false); await flush(); const first = f.board.activeId.value;
  await f.api.createDockPanel("files", first);
  const viewer = () => f.board.panels.value.find(panel => panel.id === first)!;
  assert.ok(viewer().kind === "files");
  assert.deepEqual((viewer() as any).location, {deviceId: "local", path: "/workspace", isDir: true});
  f.store.currentWorkspace = "/different-workspace";
  f.api.openFilePanel({deviceId: "local", path: "/workspace/a.ts"});
  const initialRequest = (viewer() as any).openRequestId;
  f.api.openFilePanel({deviceId: "local", path: "/workspace/b.ts"});
  f.api.openFilePanel({deviceId: "local", path: "/workspace/a.ts"});
  assert.notEqual((viewer() as any).openRequestId, initialRequest);
  assert.equal(f.board.panels.value.length, 1);
  assert.deepEqual((viewer() as any).location, {deviceId: "local", path: "/workspace", isDir: true});
  await f.api.createDockPanel("new"); const second = f.board.activeId.value;
  await f.api.createDockPanel("files", second);
  assert.notEqual(second, first);
  f.board.activeId.value = first; f.board.open({kind: "terminal"});
  f.api.openFilePanel({deviceId: "remote", path: "/outside/readme.md"});
  assert.equal(f.board.activeId.value, first);
  assert.equal(f.api.dockPanels.value.find((panel: {id: string}) => panel.id === first)?.title, translate("chat.dockFileViewer"));
});

test("ChatView 全类型 rename/reorder 只改变 UI metadata，scope 不匹配拒绝重排", async context => {
  const f = fixture(context, false); await flush(); const first = f.board.activeId.value;
  await f.api.renameDockPanel(first);
  assert.equal(f.board.panels.value[0]?.customTitle, "自定义标签");
  await f.api.createDockPanel("terminal", first);
  assert.equal(f.board.panels.value[0]?.customTitle, "自定义标签", "meaningful New tab label survives resource conversion");
  await f.api.createDockPanel("new"); const second = f.board.activeId.value;
  const active = f.board.activeId.value;
  f.api.reorderDockPanels({scopeKey: "foreign-session", sourceId: first, targetId: second});
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [first, second]);
  f.api.reorderDockPanels({scopeKey: f.dockScope.value, sourceId: first, targetId: second});
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [second, first]);
  assert.equal(f.board.activeId.value, active);
});

test("右侧整体宽度存储键使用 owner/connection/product/session scope，返回原 scope 可恢复同一键", async context => {
  const f = fixture(context); await flush(); const first = f.api.workspaceSplitStorageKey.value;
  assert.ok(first.includes(f.dockScope.value));
  f.store.currentSessionId = "B"; await flush(); assert.notEqual(f.api.workspaceSplitStorageKey.value, first);
  f.store.currentSessionId = "A"; await flush(); assert.equal(f.api.workspaceSplitStorageKey.value, first);
  f.connection.value = "other-connection"; await flush(); assert.notEqual(f.api.workspaceSplitStorageKey.value, first);
});

test("外层 FileViewer 永远保持文件查看或自定义名；内层文件目标不改 UI 名称", async context => {
  const f = fixture(context, false); await flush(); const id = f.board.activeId.value;
  await f.api.createDockPanel("files", id);
  f.api.updateDockTitle(id, "ws-random-root");
  assert.equal(f.api.dockPanels.value[0]?.title, translate("chat.dockFileViewer"));
  await f.api.renameDockPanel(id); f.api.updateDockTitle(id, "late-root-name");
  assert.equal(f.board.activeId.value, id); assert.equal(f.api.dockPanels.value[0]?.title, "自定义标签");
  const saved = JSON.parse(f.persisted.get(`anywhere.workbench.v1.${f.dockScope.value}`)!);
  assert.equal(saved.panels[0].customTitle, "自定义标签"); assert.equal(saved.panels[0].id, id);
  assert.equal(f.board.panels.value[0]?.kind, "files"); assert.equal((f.board.panels.value[0] as any).target, undefined);
  f.board.open({kind: "files", target: {deviceId: "local", path: "/workspace/main.ts"}});
  assert.equal(f.api.dockPanels.value.at(-1)?.title, translate("chat.dockFileViewer"));
  const original = f.board.activeId.value, pending = deferred<{value: string}>(); f.prompt(() => pending.promise);
  const rename = f.api.renameDockPanel(original); f.store.currentSessionId = "B"; await flush();
  pending.resolve({value: "late rename"}); await rename;
  assert.equal(f.board.panels.value[0]?.kind, "new");
  f.store.currentSessionId = "A"; await flush();
  assert.equal(f.api.dockPanels.value.find((panel: {id: string}) => panel.id === original)?.title, translate("chat.dockFileViewer"));
});
