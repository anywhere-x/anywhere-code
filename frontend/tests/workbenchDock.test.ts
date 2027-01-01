import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as locale from "../src/composables/useLocale";
import * as stableMount from "../src/composables/stableMountPolicy";
import { useWorkbenchPanels } from "../src/composables/useWorkbenchPanels";
import type { WorkbenchPanel, WorkbenchPanelContent } from "../src/composables/workbenchPanels";
import { appStorage } from "../src/utils/appStorage";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";

// Run the actual SFC render functions and Vue lifecycle. The host supplies only DOM
// event/focus primitives; state, slots, keyboard handlers and mount policy are production code.
interface Host {
  tag: string; tagName: string; text: string; value: string; type: string;
  children: Host[]; parent: Host | null; readonly parentElement: Host | null; props: Record<string, any>; style: Record<string, string>;
  listeners: Map<string, Array<(event: any) => void>>; scrollLeft: number;
  addEventListener(name: string, listener: (event: any) => void): void;
  removeEventListener(name: string, listener: (event: any) => void): void;
  contains(node: Host): boolean;
  querySelector(selector: string): Host | null;
  querySelectorAll(selector: string): Host[];
  focus(): void;
  getBoundingClientRect(): { left: number; right: number; width: number; top: number; bottom: number; height: number };
}
let focused: Host | null = null;
function host(tag = ""): Host {
  return { tag, tagName: tag.toUpperCase(), text: "", value: "", type: "text", children: [], parent: null,
    get parentElement() { return this.parent; },
    props: {}, style: {}, listeners: new Map(), scrollLeft: 0,
    addEventListener(name, listener) { this.listeners.set(name, [...this.listeners.get(name) || [], listener]); },
    removeEventListener(name, listener) { this.listeners.set(name, (this.listeners.get(name) || []).filter(value => value !== listener)); },
    contains(node) { return all(this, child => Vue.toRaw(child) === Vue.toRaw(node)).length > 0; },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
    querySelectorAll(selector) {
      assert.equal(selector, '[role="menuitem"]:not(:disabled)');
      return all(this, node => node.props.role === 'menuitem' && !node.props.disabled).map(Vue.toRaw);
    },
    focus() { focused = Vue.toRaw(this); },
    getBoundingClientRect: () => ({ left: 0, right: 800, width: 800, top: 0, bottom: 600, height: 600 }),
  };
}
const renderer = Vue.createRenderer<Host, Host>({
  createElement: host, createText: text => ({ ...host(), text }), createComment: () => host(),
  setText: (node, text) => { node.text = text; }, setElementText: (node, text) => { node.text = text; },
  patchProp(node, key, _old, value) {
    node.props[key] = value;
    if (key === "value") node.value = value ?? "";
    if (key === "type") node.type = value;
  },
  insert(node, parent, anchor) {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, node);
  },
  remove(node) { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); },
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
});
function all(node: Host, predicate: (node: Host) => boolean): Host[] {
  return [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => all(child, predicate))];
}
function one(root: Host, predicate: (node: Host) => boolean): Host {
  const result = all(root, predicate); assert.equal(result.length, 1, "expected one matching accessible control"); return result[0];
}
function text(node: Host): string { return node.text + node.children.map(text).join(""); }
function button(root: Host, label: string): Host { return one(root, node => node.tag === "button" && text(node) === label); }
function event(patch: Record<string, unknown> = {}) {
  return { key: "", button: 0, target: null as Host | null, currentTarget: null as Host | null,
    defaultPrevented: false, propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.propagationStopped = true; }, ...patch };
}
function click(node: Host) { node.props.onClick(event({ target: node, currentTarget: node })); }
async function flush() { for (let n = 0; n < 12; n++) { await Promise.resolve(); await Vue.nextTick(); } }
const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const icon = Vue.defineComponent({ render: () => Vue.h("i", { "aria-hidden": true }) });
function compile(path: string): Vue.Component {
  const { descriptor } = parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const content = compileScript(descriptor, { id: path, inlineTemplate: true }).content;
  const code = transformSync(content, { loader: "ts", format: "cjs" }).code;
  const module = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", code)((name: string) => {
    if (name === "vue") return Vue;
    if (name.endsWith("/icons/element")) return new Proxy({}, { get: () => icon });
    if (name === "../../composables/useLocale") return locale;
    if (name === "../../composables/stableMountPolicy") return stableMount;
    if (name === "../chat/ChatIcon.vue") return { default: icon };
    throw new Error(`Unexpected dock dependency: ${name}`);
  }, module, module.exports);
  return module.exports.default;
}
const Dock = compile("../src/components/workspace/SideDock.vue");
const Launcher = compile("../src/components/workspace/WorkbenchLauncher.vue");
const options = [
  { id: "files", title: locale.t("chat.dockFiles"), icon: "files" },
  { id: "side-chat", title: locale.t("chat.sideChat.title"), icon: "side-chat" },
  { id: "browser", title: locale.t("chat.dockBrowser"), icon: "browser" },
  { id: "subagents", title: locale.t("chat.dockSubagents"), icon: "agent" },
  { id: "processes", title: locale.t("chat.dockProcesses"), icon: "terminal" },
  { id: "terminal", title: locale.t("chat.dockTerminal"), icon: "terminal" },
];
const commandKey: Vue.InjectionKey<(id: string) => void> = Symbol("dropdown-command");
function register(app: Vue.App) {
  app.component("el-icon", Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h("span", slots.default?.()) }));
  app.component("el-dropdown", Vue.defineComponent({ emits: ["command"], setup: (_, { slots, emit }) => {
    Vue.provide(commandKey, command => emit("command", command));
    return () => Vue.h("div", [slots.default?.(), slots.dropdown?.()]);
  } }));
  app.component("el-dropdown-menu", Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h("nav", { role: "menu" }, slots.default?.()) }));
  app.component("el-dropdown-item", Vue.defineComponent({ props: ["command"], setup: (props, { slots }) => {
    const command = Vue.inject(commandKey)!;
    return () => Vue.h("button", { role: "menuitem", onClick: () => command(props.command) }, slots.default?.());
  } }));
  app.directive("drag-region", {});
}
function fixture(t: test.TestContext) {
  const root = host("root");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const documentHost = host('document'), windowHost = host('window');
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    addEventListener: documentHost.addEventListener.bind(documentHost),
    removeEventListener: documentHost.removeEventListener.bind(documentHost),
    get activeElement() { return focused; },
    getElementById: (id: string) => all(root, node => node.props.id === id)[0] ?? null,
  } });
  const viewport = { innerWidth: 1000, innerHeight: 700,
    addEventListener: windowHost.addEventListener.bind(windowHost), removeEventListener: windowHost.removeEventListener.bind(windowHost) };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: viewport });
  const storage = new Map<string, string>();
  t.mock.method(appStorage, "getItem", (key: string) => storage.get(key) ?? null);
  t.mock.method(appStorage, "setItem", (key: string, value: string) => { storage.set(key, value); });
  adoptUserScope(`dock-fixture-${t.name}`);
  const state = Vue.reactive({ runningId: "", suspended: false, closePending: false, scopeKey: `owner:engine:${t.name}`, scopeEpoch: 0, iconUrls: {} as Record<string, string | null> });
  const closeRequests: Array<{scopeKey: string; scopeEpoch: number; sourceId: string; mode: 'current' | 'right' | 'others'}> = [];
  const created: string[] = [], closed: string[] = [], selected: string[] = [];
  const mounts = new Map<string, number>(), unmounted: string[] = [];
  let serial = 0;
  const Probe = Vue.defineComponent({ props: { id: { type: String, required: true }, active: Boolean }, setup(props) {
    const token = ++serial, draft = Vue.ref("");
    mounts.set(props.id, (mounts.get(props.id) || 0) + 1);
    Vue.onBeforeUnmount(() => { unmounted.push(props.id); });
    return () => Vue.h("section", { "data-resource": props.id, "data-token": token, "data-observing": props.active }, [
      Vue.h("input", { "aria-label": `draft ${props.id}`, value: draft.value, onInput: (e: { target: { value: string } }) => { draft.value = e.target.value; } }),
    ]);
  } });
  let board!: ReturnType<typeof useWorkbenchPanels>;
  function create(kind: string, sourceId?: string) {
    created.push(kind);
    const content: WorkbenchPanelContent = kind === "browser" ? { kind, tabId: `tab-${created.length}`, guestId: `guest-${created.length}` }
      : kind === "side-chat" ? { kind, sourceSessionId: "source-session", sourceAgentId: "main" }
      : { kind: kind as "new" | "files" | "terminal" | "subagents" | "processes" };
    board.open(content, { duplicate: true, replaceId: sourceId });
  }
  const renamed: string[] = [];
  const reordered: Array<{ scopeKey: string; sourceId: string; targetId: string }> = [];
  const launcher = (sourceId?: string) => Vue.h(Launcher, { options, onCreate: (kind: string) => create(kind, sourceId) });
  const app = renderer.createApp({ setup() {
    board = useWorkbenchPanels(() => `owner:engine:${t.name}`);
    return () => Vue.h(Dock, {
      panels: board.panels.value.map(panel => ({ ...panel, running: state.runningId === panel.id, title: panel.customTitle || panel.title || (panel.kind === "new" ? locale.t("chat.dockNewTabTitle") : options.find(option => option.id === panel.kind)!.title),
        icon: panel.kind === "new" ? "new" : options.find(option => option.id === panel.kind)!.icon,
        ...(panel.kind === "browser" ? { iconUrl: state.iconUrls[panel.id] ?? null } : {}), stable: true })),
      modelValue: board.activeId.value, suspended: state.suspended, scopeKey: state.scopeKey, scopeEpoch: state.scopeEpoch, closePending: state.closePending,
      onCloseRequest: (request: typeof closeRequests[number]) => { closeRequests.push(request); },
      onCreate: create, onClose: (id: string) => { closed.push(id); board.close(id); }, onRename: (id: string) => { renamed.push(id); },
      onReorder: (request: {scopeKey: string; sourceId: string; targetId: string}) => {
        if (request.scopeKey !== state.scopeKey) return;
        reordered.push(request); board.move(request.sourceId, request.targetId);
      },
      "onUpdate:modelValue": (id: string) => { selected.push(id); board.activeId.value = id; },
    }, {
      panel: ({ panel, active }: { panel: WorkbenchPanel; active: boolean }) => panel.kind === "new"
        ? Vue.h("div", { "data-resource": panel.id }, [launcher(panel.id)])
        : Vue.h(Probe, { key: panel.id, id: panel.id, active }),
    });
  } });
  register(app); app.config.globalProperties.$t = locale.t;
  const errors: unknown[] = [];
  app.config.errorHandler = error => { errors.push(error); };
  app.mount(root);
  t.after(() => {
    app.unmount(); clearUserScope(); focused = null;
    if (previous) Object.defineProperty(globalThis, "document", previous); else Reflect.deleteProperty(globalThis, "document");
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow); else Reflect.deleteProperty(globalThis, 'window');
    assert.ok([...documentHost.listeners.values(), ...windowHost.listeners.values()].every(listeners => listeners.length === 0), 'menu listeners are released on unmount');
    assert.deepEqual(errors, [], "real dock component lifecycle must not throw");
  });
  const tabs = () => all(root, node => node.props.role === "tab");
  const panels = () => all(root, node => node.props.role === "tabpanel");
  const tab = (id: string) => {
    const panel = one(root, node => node.props.role === "tabpanel" && all(node, child => child.props["data-resource"] === id).length === 1);
    return one(root, node => node.props.role === "tab" && node.props["aria-controls"] === panel.props.id);
  };
  const launcherRoot = () => one(root, node => node.tag === "section" && node.props["aria-label"] === locale.t("chat.dockNewPanel"));
  const closeButton = (id: string) => {
    const target = tab(id);
    const sameTitle = tabs().filter(node => node.props.title === target.props.title);
    const matches = all(root, node => node.tag === "button" && node.props["aria-label"] === locale.t("chat.dockClosePanel", { title: target.props.title }));
    assert.equal(matches.length, sameTitle.length);
    return matches[sameTitle.indexOf(target)];
  };
  const addNew = async () => { click(one(root, node => node.tag === "button" && node.props["aria-label"] === locale.t("chat.dockNewTab"))); await flush(); return board.activeId.value; };
  const categoryCreate = async (kind: string) => {
    await addNew(); click(button(launcherRoot(), options.find(option => option.id === kind)!.title)); await flush();
  };
  const key = async (id: string, value: string) => { const e = event({ key: value }); tab(id).props.onKeydown(e); await flush(); return e; };
  const contextMenu = async (id: string, x = 50, y = 40) => {
    const row = tab(id).parentElement!, e = event({ button: 2, clientX: x, clientY: y });
    row.props.onMousedown(e); row.props.onContextmenu(e); await flush(); return e;
  };
  const dispatch = async (name: string, patch: Record<string, unknown> = {}, target = documentHost) => {
    const e = event(patch); for (const listener of target.listeners.get(name) ?? []) listener(e); await flush(); return e;
  };
  return { root, board, state, created, closed, closeRequests, selected, renamed, reordered, mounts, unmounted, tabs, tab, panels, launcherRoot, closeButton, addNew, categoryCreate, key,
    contextMenu, dispatch, documentHost, windowHost, viewport, unmount: () => app.unmount(),
    async add(kind: WorkbenchPanelContent["kind"], title?: string) { create(kind); const id = board.activeId.value; if (title) board.title(id, title); await flush(); return id; },
  };
}

test("empty dock has no source-less launcher; plus creates real New tabs without a type menu", async t => {
  const f = fixture(t); await flush();
  assert.deepEqual(f.board.panels.value, []); assert.equal(f.tabs().length, 0); assert.equal(f.panels().length, 0);
  assert.equal(all(f.root, node => node.props.role === "menuitem").length, 0);
  assert.equal(all(f.root, node => node.tag === "section" && node.props["aria-label"] === locale.t("chat.dockNewPanel")).length, 0);
  const sourceId = await f.addNew();
  assert.equal(f.board.panels.value[0]?.kind, "new");
  assert.equal(all(f.launcherRoot(), node => node.tag === "input" || node.tag === "form").length, 0, "New tab address input is retired");
  assert.equal(text(one(f.launcherRoot(), node => node.tag === "h2")), locale.t("chat.dockNewPanel"));
  for (const option of options) assert.ok(button(f.launcherRoot(), option.title));
  click(button(f.launcherRoot(), locale.t("chat.dockFiles"))); await flush();
  assert.deepEqual(f.created, ["new", "files"]); assert.equal(f.tabs().length, 1);
  assert.equal(f.board.activeId.value, sourceId, "replacing a New tab preserves its stable tab id");
  const second = await f.addNew(), third = await f.addNew();
  assert.notEqual(second, third);
  assert.equal(f.board.panels.value.filter(panel => panel.kind === "new").length, 2);
  assert.equal(all(f.root, node => node.props.role === "menuitem").length, 0);
});

test("New tab category actions allow multiple files/terminals but retain one subagent and one process panel", async t => {
  const f = fixture(t);
  for (const kind of ["files", "files", "terminal", "terminal", "subagents", "subagents", "processes", "processes"]) await f.categoryCreate(kind);
  assert.deepEqual(f.created.filter(kind => kind !== "new"), ["files", "files", "terminal", "terminal", "subagents", "subagents", "processes", "processes"]);
  assert.equal(f.board.panels.value.filter(panel => panel.kind === "files").length, 2);
  assert.equal(f.board.panels.value.filter(panel => panel.kind === "terminal").length, 2);
  assert.equal(f.board.panels.value.filter(panel => panel.kind === "subagents").length, 1);
  assert.equal(f.board.panels.value.filter(panel => panel.kind === "processes").length, 1);
  assert.equal(new Set(f.board.panels.value.map(panel => panel.id)).size, 6);
  assert.equal(f.tabs().length, 6); assert.equal(f.panels().length, 6);
});

test("browser favicon uses the real image, falls back once on error, and accepts the next URL", async t => {
  const f = fixture(t);
  const id = await f.add("browser", "Example");
  f.state.iconUrls[id] = "https://cdn.example/favicon.png";
  await flush();
  const image = () => one(f.root, node => node.tag === "img");
  assert.equal(image().props.src, "https://cdn.example/favicon.png");
  assert.equal(image().props.referrerpolicy, "no-referrer");
  image().props.onError(event({ target: image() }));
  await flush();
  assert.equal(all(f.root, node => node.tag === "img").length, 0);
  assert.equal(all(f.root, node => node.tag === "i").length > 0, true, "default icon is rendered after image failure");
  f.state.iconUrls[id] = "https://cdn.example/next.png";
  await flush();
  assert.equal(image().props.src, "https://cdn.example/next.png");
  image().props.onError(event({ target: image() }));
  f.state.iconUrls[id] = "https://cdn.example/next.png";
  await flush();
  assert.equal(all(f.root, node => node.tag === "img").length, 0, "same failed URL is not retried");
});

test("Side Chat launcher replaces its own New tab, allows independent instances and closes an unbound tab", async t => {
  const f = fixture(t);
  await f.categoryCreate("side-chat");
  const first = f.board.activeId.value;
  await f.categoryCreate("side-chat");
  const second = f.board.activeId.value;
  assert.notEqual(first, second);
  assert.deepEqual(f.created, ["new", "side-chat", "new", "side-chat"]);
  assert.equal(f.board.panels.value.length, 2);
  for (const panel of f.board.panels.value) {
    assert.ok(panel.kind === "side-chat");
    assert.equal(panel.sessionId, undefined);
    assert.equal(panel.sourceSessionId, "source-session");
  }
  click(f.closeButton(first)!); await flush();
  assert.deepEqual(f.closed, [first]);
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [second]);
});

test("a background side tab shows its own running indicator and keeps its title on completion", async t => {
  const f = fixture(t);
  await f.categoryCreate("side-chat");
  const first = f.board.activeId.value;
  f.board.title(first, "Fix build");
  await f.categoryCreate("side-chat");
  const second = f.board.activeId.value;
  const indicators = (id: string) => all(f.tab(id), node => node.props["aria-label"] === locale.t("chat.runNav.running"));
  f.state.runningId = first;
  await flush();
  assert.equal(indicators(first).length, 1);
  assert.equal(indicators(second).length, 0);
  f.state.runningId = "";
  await flush();
  assert.equal(indicators(first).length, 0);
  assert.equal(f.tab(first).props.title, "Fix build");
});

test("tabs and tabpanels have reciprocal ARIA identities, roving tab order and inactive inert content", async t => {
  const f = fixture(t); const a = await f.add("files", "File A"), b = await f.add("terminal", "Shell B");
  const ids = new Set<string>();
  for (const tab of f.tabs()) {
    assert.ok(tab.props.id); assert.equal(ids.has(tab.props.id), false); ids.add(tab.props.id);
    const panel = one(f.root, node => node.props.role === "tabpanel" && node.props.id === tab.props["aria-controls"]);
    assert.equal(panel.props["aria-labelledby"], tab.props.id);
    assert.equal(panel.props.inert, !tab.props["aria-selected"]);
    assert.equal(panel.props["aria-hidden"], !tab.props["aria-selected"]);
    assert.equal(tab.props.tabindex, tab.props["aria-selected"] ? 0 : -1);
  }
  assert.equal(f.tab(b).props["aria-selected"], true);
  click(f.tab(a)); await flush();
  assert.equal(f.board.activeId.value, a); assert.equal(f.selected.at(-1), a);
  assert.equal(f.tab(a).props["aria-selected"], true); assert.equal(f.tab(b).props.tabindex, -1);
  assert.ok(one(f.root, node => node.props.role === "tablist").props["aria-label"]);
});

test("selected tab scrolls its whole row including close into a narrow strip, and keeps it reachable after resize", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  let observed: unknown, resize: (() => void) | undefined;
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class {
    constructor(callback: ResizeObserverCallback) { resize = () => callback([], this as unknown as ResizeObserver); }
    observe(target: unknown) { observed = target; }
    disconnect() {}
  } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "ResizeObserver", previous); else Reflect.deleteProperty(globalThis, "ResizeObserver"); });
  const f = fixture(t), a = await f.add("files", "A"), b = await f.add("files", "Long file viewer label");
  const strip = one(f.root, node => node.props.role === "tablist");
  assert.equal(Vue.toRaw(observed), strip);
  let width = 120;
  const rect = (left: number, right: number) => ({ left, right, width: right - left, top: 4, bottom: 36, height: 32 });
  strip.getBoundingClientRect = () => rect(100, 100 + width);
  f.tab(a).parentElement!.getBoundingClientRect = () => rect(100 - strip.scrollLeft, 160 - strip.scrollLeft);
  // The text button fits at the right edge, while its adjacent close is initially outside it.
  f.tab(b).getBoundingClientRect = () => rect(180 - strip.scrollLeft, 220 - strip.scrollLeft);
  f.tab(b).parentElement!.getBoundingClientRect = () => rect(180 - strip.scrollLeft, 248 - strip.scrollLeft);
  f.closeButton(b).getBoundingClientRect = () => rect(220 - strip.scrollLeft, 244 - strip.scrollLeft);
  click(f.tab(a)); await flush();
  click(f.tab(b)); await flush();
  assert.equal(strip.scrollLeft, 28, "scroll must account for close and its margin, not only the tab button");
  assert.ok(f.closeButton(b).getBoundingClientRect().right <= strip.getBoundingClientRect().right);
  width = 100; resize!(); await flush();
  assert.equal(strip.scrollLeft, 48);
  assert.ok(f.closeButton(b).getBoundingClientRect().right <= strip.getBoundingClientRect().right);
  assert.equal(f.root.scrollLeft, 0, "the surrounding page is never scrolled");
  click(f.tab(a)); await flush(); assert.equal(strip.scrollLeft, 0);
  click(f.tab(b)); await flush(); click(f.closeButton(b)); await flush();
  assert.deepEqual(f.closed, [b]);
});

test("ArrowLeft/ArrowRight wrap, Home/End move focus and selection, and Delete closes the focused id", async t => {
  const f = fixture(t); const a = await f.add("files", "A"), b = await f.add("terminal", "B"), c = await f.add("processes", "C");
  for (const [from, key, to] of [[c, "ArrowRight", a], [a, "ArrowLeft", c], [c, "Home", a], [a, "End", c], [a, "ArrowRight", b], [c, "ArrowLeft", b]]) {
    const e = await f.key(from, key);
    assert.equal(e.defaultPrevented, true); assert.equal(f.board.activeId.value, to);
    assert.equal(focused, f.tab(to), `${key} focuses the selected tab`);
  }
  const before = f.selected.length;
  assert.equal((await f.key(b, "Escape")).defaultPrevented, false); assert.equal(f.selected.length, before);
  assert.equal((await f.key(b, "Delete")).defaultPrevented, true);
  assert.equal(f.closed.at(-1), b); assert.equal(f.board.panels.value.some(panel => panel.id === b), false);
  assert.equal(f.board.activeId.value, c);
});

test("close buttons and middle click emit the exact panel id; closing the last panel leaves no anonymous launcher", async t => {
  const f = fixture(t); const a = await f.add("files", "Duplicate"), b = await f.add("files", "Duplicate"), c = await f.add("terminal", "Shell");
  click(f.closeButton(b)); await flush();
  assert.deepEqual(f.closed, [b]); assert.equal(f.board.activeId.value, c);
  const ignored = event({ button: 0 }); f.tab(a).props.onAuxclick(ignored); await flush();
  assert.deepEqual(f.closed, [b]);
  const middle = event({ button: 1 }); f.tab(a).props.onAuxclick(middle); await flush();
  assert.equal(middle.defaultPrevented, true); assert.deepEqual(f.closed, [b, a]);
  assert.equal(f.board.activeId.value, c);
  click(f.closeButton(c)); await flush();
  assert.deepEqual(f.closed, [b, a, c]); assert.equal(f.board.activeId.value, "");
  assert.equal(f.tabs().length, 0); assert.equal(f.panels().length, 0);
  assert.equal(all(f.root, node => node.tag === "section" && node.props["aria-label"] === locale.t("chat.dockNewPanel")).length, 0);
});

test("file and terminal tabs expose double-click and F2 label rename without remounting resources", async t => {
  const f = fixture(t); const file = await f.add("files", "文件查看"), terminal = await f.add("terminal", "Shell");
  const original = one(f.root, node => node.props["data-resource"] === file);
  f.tab(file).props.onDblclick(); await flush();
  assert.deepEqual(f.renamed, [file]);
  assert.equal((await f.key(file, "F2")).defaultPrevented, true);
  assert.deepEqual(f.renamed, [file, file]);
  f.tab(terminal).props.onDblclick();
  assert.equal((await f.key(terminal, "F2")).defaultPrevented, true);
  assert.deepEqual(f.renamed, [file, file, terminal, terminal]);
  f.board.rename(file, "工作文件"); f.board.title(file, "ws-random-generated"); await flush();
  assert.equal(text(f.tab(file)), "工作文件");
  assert.equal(one(f.root, node => node.props["data-resource"] === file), original);
  assert.equal(f.mounts.get(file), 1);
  assert.deepEqual(f.unmounted, []);
});

test("drag reorder validates local scope/token/id, preserves active resources, and rejects external or stale drops", async t => {
  const f = fixture(t); const a = await f.add("files", "A"), b = await f.add("terminal", "B"), c = await f.add("processes", "C");
  const original = new Map([a, b, c].map(id => [id, one(f.root, node => node.props["data-resource"] === id)]));
  const data = new Map<string, string>();
  const transfer = { effectAllowed: "", dropEffect: "", setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? "" };
  const row = (id: string) => f.tab(id).parentElement!;
  const drag = (id: string) => row(id).props.onDragstart(event({dataTransfer: transfer}));
  const drop = (id: string) => { const e = event({dataTransfer: transfer}); row(id).props.onDrop(e); return e; };
  drag(a); const over = event({dataTransfer: transfer}); row(c).props.onDragover(over);
  assert.equal(over.defaultPrevented, true); assert.equal(transfer.dropEffect, "move");
  assert.equal(drop(c).defaultPrevented, true); await flush();
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [b, c, a]);
  assert.equal(f.board.activeId.value, c);
  for (const id of [a, b, c]) assert.equal(one(f.root, node => node.props["data-resource"] === id), original.get(id));
  assert.deepEqual(f.unmounted, []);
  const count = f.reordered.length;
  assert.equal(drop(b).defaultPrevented, false, "no local drag means external data cannot reorder");
  drag(a);
  const mime = [...data.keys()][0]!; const valid = data.get(mime)!;
  data.set(mime, JSON.stringify({...JSON.parse(valid), token: "foreign-component"}));
  drop(b); await flush(); assert.equal(f.reordered.length, count);
  drag(a); f.state.scopeKey = "other-owner:other-session"; await flush();
  drop(b); await flush(); assert.equal(f.reordered.length, count, "a scope change retires the drag");
  f.state.scopeKey = `owner:engine:${t.name}`; await flush();
  const move = event({key: "ArrowLeft", altKey: true, shiftKey: true}); f.tab(a).props.onKeydown(move); await flush();
  assert.equal(move.defaultPrevented, true);
  assert.deepEqual(f.board.panels.value.map(panel => panel.id), [b, a, c]);
  assert.equal(f.board.activeId.value, c, "keyboard reorder does not change selection");
});

test("right-click menus use the source tab for all kinds, keep active selection, and emit only three close commands", async t => {
  const f = fixture(t);
  const ids = [];
  for (const kind of ['new', 'files', 'terminal', 'browser', 'subagents', 'processes'] as const) ids.push(await f.add(kind));
  const active = f.board.activeId.value;
  for (const id of ids) {
    const e = await f.contextMenu(id);
    assert.equal(e.defaultPrevented, true); assert.equal(e.propagationStopped, true);
    assert.equal(f.board.activeId.value, active); assert.deepEqual(f.selected, []);
    assert.equal(f.tab(id).props['aria-expanded'], true);
    const menu = one(f.root, node => node.props.role === 'menu');
    assert.equal(menu.props['aria-labelledby'], f.tab(id).props.id);
    assert.deepEqual(all(menu, node => node.props.role === 'menuitem').map(text),
      ['chat.dockCloseCurrent', 'chat.dockCloseRight', 'chat.dockCloseOthers'].map(locale.t));
    click(button(menu, locale.t('chat.dockCloseCurrent'))); await flush();
    assert.deepEqual(f.closeRequests.at(-1), {scopeKey: f.state.scopeKey, scopeEpoch: f.state.scopeEpoch, sourceId: id, mode: 'current'});
    assert.equal(all(f.root, node => node.props.role === 'menu').length, 0);
  }
  for (const mode of ['right', 'others'] as const) {
    await f.contextMenu(ids[1]!);
    click(button(f.root, locale.t(mode === 'right' ? 'chat.dockCloseRight' : 'chat.dockCloseOthers'))); await flush();
    assert.equal(f.closeRequests.at(-1)?.mode, mode); assert.equal(f.closeRequests.at(-1)?.sourceId, ids[1]);
  }
  assert.deepEqual(f.closed, [], 'controlled component commands do not claim resources were closed');
  assert.equal(f.board.panels.value.length, ids.length);
});

test("menu disables absent rights/others, pending commands cannot double-submit, and Escape/outside click clean up", async t => {
  const f = fixture(t), a = await f.add('files');
  await f.contextMenu(a);
  const right = button(f.root, locale.t('chat.dockCloseRight')), others = button(f.root, locale.t('chat.dockCloseOthers'));
  assert.equal(right.props.disabled, true); assert.equal(others.props.disabled, true);
  click(right); click(others); await flush(); assert.deepEqual(f.closeRequests, []);
  const escape = await f.dispatch('keydown', {key: 'Escape'});
  assert.equal(escape.defaultPrevented, true); assert.equal(focused, f.tab(a));
  assert.equal(all(f.root, node => node.props.role === 'menu').length, 0);
  assert.ok([...f.documentHost.listeners.values(), ...f.windowHost.listeners.values()].every(items => !items.length));
  await f.contextMenu(a);
  const current = button(f.root, locale.t('chat.dockCloseCurrent'));
  click(current); click(current); await flush(); assert.equal(f.closeRequests.length, 1);
  f.state.closePending = true; await flush(); await f.contextMenu(a);
  assert.equal(all(f.root, node => node.props.role === 'menu').length, 0);
  f.state.closePending = false; await flush(); await f.contextMenu(a);
  await f.dispatch('mousedown', {target: button(f.root, locale.t('chat.dockCloseCurrent'))});
  assert.equal(all(f.root, node => node.props.role === 'menu').length, 1, 'menu interaction is not an outside click');
  await f.dispatch('mousedown', {target: f.root});
  assert.equal(all(f.root, node => node.props.role === 'menu').length, 0);
});

test("menus stay inside viewport and support Shift-F10 plus enabled-item keyboard navigation", async t => {
  const f = fixture(t), a = await f.add('files'), b = await f.add('terminal');
  await f.contextMenu(a, 999, 699);
  const menu = one(f.root, node => node.props.role === 'menu');
  const rect = menu.getBoundingClientRect();
  assert.equal(menu.props.style.left, `${f.viewport.innerWidth - rect.width}px`);
  assert.equal(menu.props.style.top, `${f.viewport.innerHeight - rect.height}px`);
  await f.dispatch('keydown', {key: 'Escape'});
  const e = event({key: 'F10', shiftKey: true}); f.tab(b).props.onKeydown(e); await flush();
  assert.equal(e.defaultPrevented, true); assert.equal(f.board.activeId.value, b);
  const keyboardMenu = one(f.root, node => node.props.role === 'menu');
  assert.equal(focused, button(keyboardMenu, locale.t('chat.dockCloseCurrent')));
  keyboardMenu.props.onKeydown(event({key: 'ArrowDown'})); await flush();
  assert.equal(focused, button(keyboardMenu, locale.t('chat.dockCloseOthers')), 'disabled right action is skipped');
  keyboardMenu.props.onKeydown(event({key: 'Home'})); assert.equal(focused, button(keyboardMenu, locale.t('chat.dockCloseCurrent')));
  keyboardMenu.props.onKeydown(event({key: 'End'})); assert.equal(focused, button(keyboardMenu, locale.t('chat.dockCloseOthers')));
  assert.equal(f.board.activeId.value, b);
});

test("menu retirement handles scope visits, source conversion/removal, suspension, viewport changes and unmount", async t => {
  const f = fixture(t), a = await f.add('new'), b = await f.add('terminal');
  await f.contextMenu(a);
  const old = button(f.root, locale.t('chat.dockCloseOthers'));
  f.state.scopeKey = 'B'; await flush(); f.state.scopeKey = `owner:engine:${t.name}`; await flush();
  click(old); assert.deepEqual(f.closeRequests, []);
  assert.equal(all(f.root, node => node.props.role === 'menu').length, 0);
  await f.contextMenu(a);
  const sameTick = button(f.root, locale.t('chat.dockCloseOthers'));
  f.state.scopeKey = 'B'; f.state.scopeKey = `owner:engine:${t.name}`; f.state.scopeEpoch += 2;
  await flush(); click(sameTick); assert.deepEqual(f.closeRequests, []);
  assert.equal(all(f.root, node => node.props.role === 'menu').length, 0, 'epoch retires the menu even when batched props only expose the final A');
  await f.contextMenu(a); f.board.open({kind: 'files'}, {replaceId: a}); await flush();
  assert.equal(all(f.root, node => node.props.role === 'menu').length, 0);
  await f.contextMenu(a); f.state.suspended = true; await flush();
  assert.equal(all(f.root, node => node.props.role === 'menu').length, 0);
  f.state.suspended = false; await flush(); await f.contextMenu(a);
  await f.dispatch('resize', {}, f.windowHost);
  assert.equal(all(f.root, node => node.props.role === 'menu').length, 0);
  await f.contextMenu(a); await f.dispatch('scroll');
  assert.equal(all(f.root, node => node.props.role === 'menu').length, 0);
  await f.contextMenu(a); f.board.close(a); await flush();
  assert.equal(all(f.root, node => node.props.role === 'menu').length, 0);
  await f.contextMenu(b); f.unmount(); await flush();
  assert.ok([...f.documentHost.listeners.values(), ...f.windowHost.listeners.values()].every(items => !items.length));
});

test("macOS control/right click cannot activate or drag a source tab; normal left drag still works", async t => {
  const f = fixture(t), a = await f.add('files'), b = await f.add('terminal');
  const row = f.tab(a).parentElement!;
  const transfer = {setData() {}, effectAllowed: ''};
  for (const patch of [{button: 2}, {button: 0, ctrlKey: true}]) {
    row.props.onMousedown(event(patch)); f.tab(a).props.onClick(event(patch));
    const drag = event({dataTransfer: transfer}); row.props.onDragstart(drag);
    assert.equal(drag.defaultPrevented, true); assert.equal(f.board.activeId.value, b);
  }
  row.props.onMousedown(event({button: 0}));
  const drag = event({dataTransfer: transfer}); row.props.onDragstart(drag);
  assert.equal(drag.defaultPrevented, false); assert.equal(transfer.effectAllowed, 'move');
});

test("stable panel instances preserve local drafts across selection, title changes and suspended dock collapse", async t => {
  const f = fixture(t); const a = await f.add("files", "A"), b = await f.add("terminal", "B");
  const probe = (id: string) => one(f.root, node => node.props["data-resource"] === id);
  const firstA = probe(a), firstB = probe(b);
  const draft = one(firstA, node => node.tag === "input"); draft.props.onInput({ target: { value: "unsaved" } }); await flush();
  for (const id of [a, b, a, b]) { click(f.tab(id)); await flush(); }
  f.board.title(a, "Renamed A"); await flush();
  assert.equal(probe(a), firstA); assert.equal(probe(b), firstB);
  assert.deepEqual([...f.mounts.values()], [1, 1]); assert.deepEqual(f.unmounted, []);
  f.state.suspended = true; await flush();
  assert.equal(f.panels().length, 2);
  assert.ok(f.panels().every(panel => panel.props.inert && panel.props["aria-hidden"]));
  assert.equal(probe(a).props["data-observing"], false); assert.equal(probe(b).props["data-observing"], false);
  assert.equal(probe(a), firstA); assert.equal(probe(b), firstB); assert.deepEqual(f.unmounted, []);
  f.state.suspended = false; await flush();
  assert.equal(probe(b).props["data-observing"], true); assert.equal(probe(a).props["data-observing"], false);
  assert.equal(one(probe(a), node => node.tag === "input").props.value, "unsaved");
  click(f.closeButton(a)); await flush();
  assert.deepEqual(f.unmounted, [a]); assert.equal(probe(b), firstB);
});
