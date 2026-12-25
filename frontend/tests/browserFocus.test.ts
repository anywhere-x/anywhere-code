import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as embedded from "../src/composables/useEmbeddedBrowser";
import { useWorkbenchPanels } from "../src/composables/useWorkbenchPanels";
import { appStorage } from "../src/utils/appStorage";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import type { EmbeddedBrowserEvent } from "../src/types/embeddedBrowser";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");
const { parse } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");

// Execute the production ChatView browser assembly with real Vue watchers and the real workbench.
// AST selection isolates this workflow from unrelated chat/network services; no watch logic is copied.
const script = parse(readFileSync(new URL("../src/views/ChatView.vue", import.meta.url), "utf8")).descriptor.scriptSetup!.content;
const ast = ts.createSourceFile("ChatView.ts", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const statements = ast.statements.filter(statement => {
  if (ts.isFunctionDeclaration(statement)) return statement.name?.text === "openDockContent";
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.some(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === "handledBrowserFocus");
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
  const call = statement.expression;
  if (!ts.isIdentifier(call.expression) || call.expression.text !== "watch") return false;
  const sources = call.arguments[0];
  return sources && ts.isArrayLiteralExpression(sources) && ts.isIdentifier(sources.elements[0])
    && ["browserFocusRequest", "browserTabs"].includes(sources.elements[0].text);
});
assert.equal(statements.length, 4, "execute the page's open function, focus cursor and both browser watchers");
const code = transformSync(statements.map(statement => statement.getText(ast)).join("\n"), { loader: "ts", format: "cjs" }).code;
const install = new Function("watch", "browserFocusRequest", "browserTabs", "browserTabsForSession", "store", "browserEnabled", "isDesktop", "dockScope", "workbench", "workspaceCollapsed", "t", code);
const flush = async () => { await Vue.nextTick(); await Vue.nextTick(); };

test("Main tab-focus 投影与真实 ChatView Vue 装配：前台限定、事实到达、一次性消费", async t => {
  const previousWindow = globalThis.window;
  let listener!: (event: EmbeddedBrowserEvent) => void;
  let scopeId = "focus-scope-A";
  let nativeCreates = 0;
  (globalThis as any).window = { anywhereDesktop: { browser: {
    onBrowserEvent: (callback: typeof listener) => { listener = callback; },
    guestUserScope: async (userId: string | null) => ({ userId, scopeId }),
    guestSnapshot: async () => ({ scopeId, intents: [], states: [], surfaceRequests: [] }),
    tabNew: async () => { nativeCreates++; throw new Error("focus must not create a page"); },
  } } };
  t.mock.method(appStorage, "getItem", () => null);
  t.mock.method(appStorage, "setItem", () => {});
  adoptUserScope("focus-owner-A");
  await embedded.refreshBrowserSnapshot();
  const focus = (sessionId: string, tabId: string, eventScope = scopeId) => listener({ scopeId: eventScope, type: "tab-focus", sessionId, tabId });
  const page = (sessionId: string, tabId: string, guestId = `guest-${tabId}`) => listener({ scopeId, type: "guest-intent", sessionId: guestId,
    intent: { scopeId, sessionId: guestId, productSessionId: sessionId, tabId, guestId, generation: 1, partition: `partition-${guestId}`, src: "about:blank" } });
  let serial = 0;
  function fixture() {
    const effect = Vue.effectScope();
    const store = Vue.reactive({ currentSessionId: "A" as string | null });
    const enabled = Vue.ref(true), desktop = Vue.ref(true), ready = Vue.ref(true), collapsed = Vue.ref(true);
    const instance = ++serial;
    const dockScope = Vue.computed(() => ready.value && store.currentSessionId ? `focus-test-${instance}:${store.currentSessionId}` : null);
    const board = effect.run(() => {
      const workbench = useWorkbenchPanels(() => dockScope.value);
      install(Vue.watch, embedded.browserFocusRequest, embedded.browserTabs, embedded.browserTabsForSession,
        store, enabled, desktop, dockScope, workbench, collapsed, (key: string) => key);
      return workbench;
    })!;
    const active = () => board.panels.value.find(panel => panel.id === board.activeId.value);
    return { store, enabled, desktop, ready, collapsed, board, active, stop: () => effect.stop() };
  }
  try {
    await t.test("账号围栏、重复相同目标产生新 revision、reset 清空", async () => {
      focus("A", "a");
      const first = embedded.browserFocusRequest.value!;
      assert.deepEqual(first, { sessionId: "A", tabId: "a", revision: 1 });
      focus("A", "a");
      assert.equal(embedded.browserFocusRequest.value!.revision, 2);
      focus("A", "leak", "old-scope");
      assert.equal(embedded.browserFocusRequest.value!.tabId, "a");
      clearUserScope();
      assert.equal(embedded.browserFocusRequest.value, null);
      scopeId = "focus-scope-B";
      adoptUserScope("focus-owner-B");
      await embedded.refreshBrowserSnapshot();
      focus("A", "leak", "focus-scope-A");
      assert.equal(embedded.browserFocusRequest.value, null);
    });
    await t.test("默认零面板；被动 intent 不展开；focus 精确定位多页面且不创建页面", async () => {
      const f = fixture();
      assert.deepEqual(f.board.panels.value, []);
      page("A", "first"); page("A", "second"); await flush();
      assert.equal(f.collapsed.value, true);
      assert.equal(f.board.panels.value.length, 2);
      focus("A", "second");
      assert.equal(f.collapsed.value, false);
      assert.equal(f.active()?.kind, "browser");
      assert.equal((f.active() as any).guestId, "guest-second");
      assert.equal(f.board.panels.value.length, 2);
      assert.equal(nativeCreates, 0);
      f.stop(); embedded.browserGuestIntents.clear();
    });
    await t.test("focus 早于 tab 投影时等真实事实，不使用伪 tab；应用后状态变化不再次夺焦", async () => {
      const f = fixture();
      f.board.open({ kind: "subagents" });
      focus("A", "late");
      assert.equal(f.collapsed.value, true);
      assert.equal(f.active()?.kind, "subagents");
      assert.equal(f.board.panels.value.length, 1);
      page("foreign", "late", "wrong-guest"); await flush();
      assert.equal(f.collapsed.value, true);
      page("A", "late", "real-guest"); await flush();
      assert.equal((f.active() as any).guestId, "real-guest");
      assert.equal(f.collapsed.value, false);
      f.board.open({ kind: "processes" }); f.collapsed.value = true;
      page("A", "additional"); await flush();
      assert.equal(f.active()?.kind, "processes");
      assert.equal(f.collapsed.value, true);
      focus("A", "late");
      assert.equal((f.active() as any).tabId, "late");
      assert.equal(f.collapsed.value, false);
      f.stop(); embedded.browserGuestIntents.clear();
    });
    await t.test("后台请求同步丢弃：同 tick 切会话、返回原会话与重新挂载均不重放", async () => {
      const f = fixture();
      page("B", "background");
      focus("B", "background");
      f.store.currentSessionId = "B";
      await flush();
      assert.equal(f.collapsed.value, true);
      f.store.currentSessionId = "A"; await flush();
      focus("A", "not-yet-existing");
      f.store.currentSessionId = "B";
      page("A", "not-yet-existing");
      f.store.currentSessionId = "A"; await flush();
      assert.equal(f.collapsed.value, true);
      f.stop();
      const remounted = fixture(); await flush();
      assert.equal(remounted.collapsed.value, true);
      remounted.stop(); embedded.browserGuestIntents.clear();
    });
    await t.test("禁用和非桌面请求不重放；当前会话身份尚未投影则等待 scope", async () => {
      const f = fixture();
      page("A", "gated"); await flush();
      f.enabled.value = false; focus("A", "gated"); f.enabled.value = true;
      assert.equal(f.collapsed.value, true);
      f.desktop.value = false; focus("A", "gated"); f.desktop.value = true;
      assert.equal(f.collapsed.value, true);
      f.ready.value = false; focus("A", "gated");
      assert.equal(f.collapsed.value, true);
      f.ready.value = true; await flush();
      assert.equal(f.collapsed.value, false);
      assert.equal((f.active() as any).tabId, "gated");
      f.stop(); embedded.browserGuestIntents.clear();
    });
  } finally {
    clearUserScope();
    (globalThis as any).window = previousWindow;
  }
});
