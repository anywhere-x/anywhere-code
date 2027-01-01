import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as userScope from "../src/utils/userScope";
import * as storage from "../src/utils/appStorage";
import * as locale from "../src/composables/useLocale";
import * as channel from "../src/composables/terminalChannel";
import * as size from "../src/composables/terminalSize";
import * as identity from "../src/composables/terminalIdentity";
import * as sessionState from "../src/utils/sessionState";
import * as deviceDisplay from "../src/utils/deviceDisplay";
import * as productDevice from "../src/utils/productDevice";
import * as deviceErrors from "../src/utils/deviceErrorMessage";

// Exercise the real SFC lifecycle and public handle with a small renderer. Only xterm's
// DOM/geometry boundary is replaced; PTY requests, observation and persistence are real.
type Host = { tag: string; text: string; props: Record<string, any>; children: Host[]; parent: Host | null; isConnected: boolean; parentElement: null };
const host = (tag = ""): Host => ({ tag, text: "", props: {}, children: [], parent: null, isConnected: true, parentElement: null });
const teleportHost = host("body");
const renderer = Vue.createRenderer<Host, Host>({
  createElement: host, createText: text => ({ ...host(), text }), createComment: () => host(),
  setText: (node, text) => { node.text = text; }, setElementText: (node, text) => { node.text = text; },
  patchProp: (node, key, _previous, value) => { node.props[key] = value; },
  insert: (node, parent, anchor) => {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, node);
  },
  remove: node => { node.isConnected = false; if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); },
  parentNode: node => node.parent, nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  querySelector: () => teleportHost,
});
function all(node: Host, predicate: (node: Host) => boolean): Host[] {
  return [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => all(child, predicate))];
}
const text = (node: Host): string => node.text + node.children.map(text).join("");
async function flush() { for (let n = 0; n < 12; n++) { await Promise.resolve(); await Vue.nextTick(); } }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
class TerminalStub {
  static instances: TerminalStub[] = [];
  options: Record<string, unknown>;
  output = "";
  disposed = false;
  cols = 100;
  rows = 30;
  constructor(options: Record<string, unknown>) { this.options = options; TerminalStub.instances.push(this); }
  loadAddon() {}
  open() {}
  writeln(value: string) { this.output += value + "\r\n"; }
  write(value: string | Uint8Array) { this.output += typeof value === "string" ? value : new TextDecoder().decode(value); }
  onData() {}
  onResize() {}
  focus() {}
  dispose() { this.disposed = true; }
}
let fetcher: channel.TerminalFetch;
const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const modules: Record<string, unknown> = {
  vue: Vue, "@xterm/xterm": { Terminal: TerminalStub },
  "@xterm/addon-fit": { FitAddon: class { proposeDimensions() { return undefined; } } },
  "@xterm/addon-web-links": { WebLinksAddon: class {} }, "@xterm/xterm/css/xterm.css": {},
  "../../icons/element": { Close: {}, Plus: {} }, "../../api": { authedFetch: (...args: Parameters<channel.TerminalFetch>) => fetcher(...args) },
  "../../composables/useLocale": locale, "../../utils/deviceDisplay": deviceDisplay, "../../utils/deviceErrorMessage": deviceErrors,
  "../../utils/appStorage": storage, "../../utils/sessionState": sessionState, "../../utils/userScope": userScope,
  "../../utils/productDevice": productDevice,
  "../../composables/terminalChannel": channel, "../../composables/terminalSize": size, "../../composables/terminalIdentity": identity,
  "./ChatIcon.vue": { default: Vue.defineComponent({ render: () => Vue.h("span") }) },
  "../common/TailPath.vue": { __esModule: true, default: Vue.defineComponent({ props: ["path"], setup: props => () => Vue.h("span", { title: props.path }, props.path) }) },
  "../common/DeviceTypeIcon.vue": { __esModule: true, default: Vue.defineComponent({ props: ["type"], setup: props => () => Vue.h("svg", { "data-device-type": props.type, "aria-hidden": "true" }) }) },
};
const { descriptor } = parse(readFileSync(new URL("../src/components/chat/TerminalPanel.vue", import.meta.url), "utf8"));
const compiled = transformSync(compileScript(descriptor, { id: "terminal-lifecycle", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });
function loadPanel(): Vue.Component {
  const loaded = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", compiled.code)((name: string) => {
    if (!(name in modules)) throw new Error(`Unexpected module ${name}`);
    return modules[name];
  }, loaded, loaded.exports);
  return loaded.exports.default;
}
const Panel = loadPanel();

type Row = { terminal_id: string; session_id: string; label: string; device_id: string; owner?: string | null };
type Handle = { beforeClose(): Promise<boolean> };
type Workspace = { id: string; name?: string; device_id: string; path: string };
type PanelState = { id: string; sessionId: string; instanceId: string; flat: boolean; active: boolean; visible: boolean; workspaces: Workspace[]; workspacesLoading: boolean; workspacesError: string };
function fixture(options: { customOpenLabels?: boolean } = {}) {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => { originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); };
  const values = new Map<string, string>();
  install("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) });
  install("window", {}); // No desktop canonical bridge or real profile is reachable from this fixture.
  install("document", { documentElement: {}, addEventListener() {}, removeEventListener() {} });
  install("getComputedStyle", () => ({ getPropertyValue: () => "" }));
  install("MutationObserver", class { observe() {} disconnect() {} });
  install("ResizeObserver", class { observe() {} disconnect() {} });
  install("requestAnimationFrame", () => 1); install("cancelAnimationFrame", () => {});
  install("HTMLInputElement", class {});
  userScope.adoptUserScope("terminal-owner");
  TerminalStub.instances = [];
  const records = new Map<string, Row>();
  const persistedRows = new Map<string, Row>(); // Closed rows still count, matching the server table.
  const calls: Array<{ path: string; body: any; signal?: AbortSignal | null }> = [];
  let serial = 0, failOpen = false, failClose = false, failList = false;
  let openGate: ReturnType<typeof deferred<void>> | undefined;
  let closeGate: ReturnType<typeof deferred<void>> | undefined;
  fetcher = async (url, init) => {
    const path = new URL(url, "http://fixture").pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body, signal: init?.signal });
    if (path === "/api/terminals/list") {
      if (failList) return Response.json({ error: "offline", code: "DEVICE_UNREACHABLE" }, { status: 503 });
      const sessionId = new URL(url, "http://fixture").searchParams.get("session_id");
      return Response.json({ terminals: [...records.values()].filter(row => row.session_id === sessionId && (row.owner === undefined || row.owner === userScope.userScopeOwner())) });
    }
    if (path === "/api/terminals/open") {
      if (failOpen) return Response.json({ error: "open rejected", code: "DEVICE_UNAVAILABLE" }, { status: 503 });
      const owner = userScope.userScopeOwner();
      const number = [...persistedRows.values()].filter(row => row.owner === owner && row.session_id === body.session_id).length + 1;
      const row = { ...body, owner, terminal_id: `t${++serial}`,
        label: options.customOpenLabels ? `Shell ${serial}` : body.label || (body.default_label_prefix ? `${body.default_label_prefix} ${number}` : null) };
      records.set(row.terminal_id, row); persistedRows.set(row.terminal_id, row);
      await openGate?.promise;
      return Response.json(row);
    }
    if (path === "/api/terminals/rename") {
      const row = records.get(body.terminal_id);
      if (row) row.label = body.label;
      return Response.json({ terminal_id: body.terminal_id, label: body.label });
    }
    if (path === "/api/terminals/close") {
      await closeGate?.promise;
      if (failClose) return Response.json({ error: "close rejected", code: "FORBIDDEN" }, { status: 403 });
      if (!records.delete(body.terminal_id)) return Response.json({ error: "gone", code: "TERMINAL_NOT_FOUND" }, { status: 404 });
      return Response.json({ state: "closed" });
    }
    if (path === "/api/terminals/output") {
      const output = `shell ${body.terminal_id}\r\n`;
      return new Response(new ReadableStream({ start(controller) {
        if (body.offset === 0) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ event: "output", data_base64: btoa(output), next_offset: output.length })}\n\n`));
        init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
      } }));
    }
    return Response.json({ accepted: true });
  };
  const states = Vue.reactive<PanelState[]>([]);
  const handles = new Map<string, Handle>();
  const titles = new Map<string, string[]>();
  const currentPanel = Vue.shallowRef(Panel);
  const app = renderer.createApp({ setup: () => () => Vue.h("main", states.filter(state => state.visible).map(state => Vue.h("section", { "data-instance": state.id }, [Vue.h(currentPanel.value, {
    key: state.id, ...state, workspace: "/unrelated-active-cwd", workspaceDeviceId: "unrelated-device", devices: [
      { device_id: "local", name: "本机", type: "local", enabled: true },
      { device_id: "remote", name: "远端设备", type: "http", enabled: true },
      { device_id: "retired", name: "旧 SSH 设备", type: "ssh", enabled: true },
    ],
    ref: (value: unknown) => { if (value) handles.set(state.id, value as Handle); else handles.delete(state.id); },
    onTitleChange: (title: string) => { titles.set(state.id, [...titles.get(state.id) || [], title]); },
  })]))) });
  app.config.globalProperties.$t = locale.t;
  app.component("el-dialog", Vue.defineComponent({ props: ["modelValue"], setup: (props, { slots }) => () => props.modelValue ? Vue.h("dialog", [slots.default?.(), slots.footer?.()]) : null }));
  app.component("el-button", Vue.defineComponent({ setup: (_, { attrs, slots }) => () => Vue.h("button", attrs, slots.default?.()) }));
  for (const tag of ["el-select", "el-option", "el-icon"]) app.component(tag, Vue.defineComponent({ setup: (_, { attrs, slots }) => () => Vue.h("span", attrs, slots.default?.()) }));
  const root = host(); app.mount(root);
  const section = (id: string) => all(root, node => node.props["data-instance"] === id)[0];
  const count = (id: string, role: string) => all(section(id), node => node.props.role === role).length;
  const add = async (id: string, patch: Partial<PanelState> = {}) => {
    const state = { id, instanceId: `scope:${id}`, sessionId: "session", flat: true, active: true, visible: true,
      workspaces: [{ id: "work-a", name: "工作目录 A", device_id: "local", path: "/project/a" }, { id: "work-b", name: "工作目录 B", device_id: "remote", path: "/project/b" }],
      workspacesLoading: false, workspacesError: "", ...patch };
    states.push(state); await flush(); return states.at(-1)!;
  };
  const startCreate = async (id: string, name = "工作目录 A") => {
    const option = all(section(id), node => node.tag === "button" && text(node).includes(name))[0];
    assert.ok(option, "the authoritative workspace is directly selectable");
    const result = option.props.onClick();
    await flush(); return { done: result as Promise<void> };
  };
  return { records, calls, states, handles, titles, add, section, count, startCreate, values,
    async create(id: string) { const task = await startCreate(id); await task.done; await flush(); },
    async reload() {
      const visible = states.filter(state => state.visible);
      for (const state of visible) state.visible = false;
      await flush();
      currentPanel.value = loadPanel();
      for (const state of visible) state.visible = true;
      await flush();
    },
    failOpen(value: boolean) { failOpen = value; }, failClose(value: boolean) { failClose = value; }, failList(value: boolean) { failList = value; },
    gateOpen() { openGate = deferred<void>(); return openGate; }, gateClose() { closeGate = deferred<void>(); return closeGate; },
    dispose() { app.unmount(); userScope.clearUserScope(); for (const [key, original] of originals) { if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key); } },
  };
}

test("empty flat panels use a generic title until actual PTYs receive server numbers", async () => {
  const f = fixture();
  try {
    await f.add("a"); await f.add("b");
    assert.deepEqual(["a", "b"].map(id => f.titles.get(id)?.at(-1)), ["终端", "终端"]);
    assert.equal(f.calls.some(call => call.path.endsWith("/open")), false, "empty panels do not allocate PTYs or numbers");
    const gate = f.gateOpen();
    const opening = await Promise.all([f.startCreate("a"), f.startCreate("b")]);
    assert.deepEqual(["a", "b"].map(id => f.titles.get(id)?.at(-1)), ["终端", "终端"], "pending creation still has no confirmed terminal title");
    gate.resolve(); await Promise.all(opening.map(task => task.done)); await flush();
    assert.deepEqual(["a", "b"].map(id => f.titles.get(id)?.at(-1)), ["终端 1", "终端 2"]);
  } finally { f.dispose(); }
});

test("three flat panels receive sequential server labels without submitting per-panel default numbers", async () => {
  const f = fixture();
  try {
    for (const id of ["a", "b", "c"]) { await f.add(id); await f.create(id); }
    assert.deepEqual([...f.records.values()].map(row => row.label), ["终端 1", "终端 2", "终端 3"]);
    assert.deepEqual(["a", "b", "c"].map(id => f.titles.get(id)?.at(-1)), ["终端 1", "终端 2", "终端 3"]);
    const opened = f.calls.filter(call => call.path.endsWith("/open"));
    assert.ok(opened.every(call => !Object.hasOwn(call.body, "label") && call.body.default_label_prefix === "终端"));
  } finally { f.dispose(); }
});

test("parallel flat opens keep distinct server labels and deduplicate a repeated instance action", async () => {
  const f = fixture();
  try {
    for (const id of ["a", "b", "c"]) await f.add(id);
    const gate = f.gateOpen();
    const opening = await Promise.all(["a", "b", "c"].map(id => f.startCreate(id)));
    const duplicate = await f.startCreate("a");
    assert.equal(f.calls.filter(call => call.path.endsWith("/open")).length, 3);
    assert.deepEqual([...f.records.values()].map(row => row.label), ["终端 1", "终端 2", "终端 3"]);
    gate.resolve(); await Promise.all([...opening.map(task => task.done), duplicate.done]); await flush();
    assert.deepEqual(["a", "b", "c"].map(id => f.titles.get(id)?.at(-1)), ["终端 1", "终端 2", "终端 3"]);
  } finally { f.dispose(); }
});

test("fresh component registries restore exact labels and custom names, then continue after closed terminals", async () => {
  const f = fixture();
  try {
    for (const id of ["a", "b", "c"]) { await f.add(id); await f.create(id); }
    f.records.get("t2")!.label = "部署日志";
    assert.equal(await f.handles.get("a")!.beforeClose(), true);
    await f.reload();
    assert.equal(f.titles.get("b")?.at(-1), "部署日志");
    assert.equal(f.titles.get("c")?.at(-1), "终端 3");
    assert.equal(f.calls.filter(call => call.path.endsWith("/open")).length, 3, "restoring never opens or renumbers a PTY");
    await f.add("d"); await f.create("d");
    assert.equal(f.titles.get("d")?.at(-1), "终端 4");
    await f.reload();
    assert.deepEqual(["b", "c", "d"].map(id => f.titles.get(id)?.at(-1)), ["部署日志", "终端 3", "终端 4"]);
  } finally { f.dispose(); }
});

test("default numbering is isolated by account and session and creation failure can retry without a duplicate", async () => {
  const f = fixture();
  try {
    await f.add("a"); await f.create("a");
    await f.add("b", { sessionId: "other-session" }); await f.create("b");
    assert.deepEqual(["a", "b"].map(id => f.titles.get(id)?.at(-1)), ["终端 1", "终端 1"]);
    userScope.adoptUserScope("other-terminal-owner"); await flush();
    await f.add("c"); await f.create("c");
    assert.equal(f.titles.get("c")?.at(-1), "终端 1");
    await f.add("d"); f.failOpen(true); await f.create("d");
    assert.equal(text(all(f.section("d"), node => node.props.role === "alert")[0]), locale.t("device.error.unreachable"));
    f.failOpen(false); await f.create("d");
    assert.equal(f.titles.get("d")?.at(-1), "终端 2");
    assert.equal(f.records.size, 4);
  } finally { f.dispose(); }
});

test("flat terminals release inactive surfaces, replay the same PTY and close only the requested instance", async () => {
  const f = fixture({ customOpenLabels: true });
  try {
    const a = await f.add("a"); await f.create("a");
    const b = await f.add("b");
    assert.equal(f.count("b", "tab"), 0);
    assert.equal(TerminalStub.instances.length, 1, "a new instance never adopts the session's existing PTY");
    await f.create("b");
    assert.equal(f.count("a", "tablist") + f.count("b", "tablist"), 0);
    assert.deepEqual([...f.records.keys()], ["t1", "t2"]);
    assert.equal(f.titles.get("a")?.at(-1), "Shell 1");
    assert.equal(f.titles.get("b")?.at(-1), "Shell 2");
    a.active = false; b.active = false; await flush();
    assert.ok(TerminalStub.instances.every(surface => surface.disposed), "background tabs release their xterm instances");
    const checkpoint = f.calls.length;
    a.active = true; await flush();
    assert.deepEqual(f.calls.slice(checkpoint).filter(call => call.path.endsWith("/output")).map(call => call.body), [{ terminal_id: "t1", offset: 0, follow: true }]);
    assert.equal(f.calls.some(call => call.path.endsWith("/close")), false);
    const gate = f.gateClose();
    const first = f.handles.get("a")!.beforeClose(), duplicate = f.handles.get("a")!.beforeClose();
    await flush();
    assert.equal(f.calls.filter(call => call.path.endsWith("/close")).length, 1);
    gate.resolve();
    assert.deepEqual(await Promise.all([first, duplicate]), [true, true]);
    assert.deepEqual([...f.records.keys()], ["t2"]);
    const bindings = JSON.parse(f.values.get("terminal.instances.terminal-owner")!);
    assert.deepEqual(Object.values(bindings).map((tab: any) => tab.terminalId), ["t2"], "closing A removes only A's persisted binding");
    assert.ok(TerminalStub.instances.every(surface => surface.disposed));
  } finally { f.dispose(); }
});

test("flat identity survives remount, session/instance switches and backend metadata restoration", async () => {
  const f = fixture();
  try {
    const a = await f.add("a"); await f.create("a");
    a.visible = false; await flush();
    assert.equal(TerminalStub.instances[0].disposed, true);
    f.records.get("t1")!.label = "Restored shell";
    a.visible = true; await flush();
    assert.equal(f.titles.get("a")?.at(-1), "Restored shell");
    assert.ok(TerminalStub.instances.at(-1)?.output.includes("shell t1"));
    a.sessionId = "other"; await flush(); await f.create("a");
    assert.deepEqual([...f.records.keys()], ["t1", "t2"]);
    a.sessionId = "session"; await flush();
    assert.ok(TerminalStub.instances.at(-1)?.output.includes("shell t1"));
    a.instanceId = "scope:new-panel"; await flush();
    assert.ok(text(f.section("a")).includes("工作目录 A"));
    a.instanceId = "scope:a"; await flush();
    assert.equal(f.titles.get("a")?.at(-1), "Restored shell");
    assert.equal(f.calls.filter(call => call.path.endsWith("/open")).length, 2);
    assert.equal(f.calls.filter(call => call.path.endsWith("/close")).length, 0);
  } finally { f.dispose(); }
});

test("reloading after a Local restart clears stale bindings and allows closing without touching another shell", async () => {
  const f = fixture();
  try {
    await f.add("a"); await f.create("a");
    await f.add("b"); await f.create("b");
    f.records.delete("t1");
    f.calls.length = 0;
    await f.reload();
    assert.ok(text(f.section("a")).includes("工作目录 A"));
    assert.equal(await f.handles.get("a")!.beforeClose(), true);
    assert.equal(f.calls.some(call => call.body?.terminal_id === "t1" || call.path.endsWith("/close")), false);
    assert.deepEqual([...f.records.keys()], ["t2"]);
    f.calls.length = 0;
    await f.reload();
    assert.equal(f.calls.filter(call => call.path.endsWith("/list")).length, 1);
  } finally { f.dispose(); }
});

test("failed close preserves its PTY and returns false; retry and exact missing terminals permit closing", async () => {
  const f = fixture();
  try {
    const a = await f.add("a"); await f.create("a");
    f.failClose(true);
    assert.equal(await f.handles.get("a")!.beforeClose(), false); await flush();
    assert.equal(f.records.has("t1"), true);
    assert.ok(text(f.section("a")).includes("close rejected"));
    assert.equal(TerminalStub.instances[0].disposed, false);
    f.failClose(false);
    assert.equal(await f.handles.get("a")!.beforeClose(), true);
    a.visible = false; await flush(); a.visible = true; await flush();
    await f.create("a"); f.records.delete("t2");
    assert.equal(await f.handles.get("a")!.beforeClose(), true);
  } finally { f.dispose(); }
});

test("close waits for creation and never leaks the just-created PTY", async () => {
  const f = fixture();
  try {
    await f.add("a");
    const gate = f.gateOpen(); const opening = await f.startCreate("a");
    const closing = f.handles.get("a")!.beforeClose();
    await flush(); assert.equal(f.calls.some(call => call.path.endsWith("/close")), false);
    gate.resolve(); await opening.done;
    assert.equal(await closing, true);
    assert.equal(f.records.size, 0);
    assert.deepEqual(f.calls.filter(call => call.path.endsWith("/close")).map(call => call.body), [{ terminal_id: "t1" }]);
  } finally { f.dispose(); }
});

test("an in-flight creation survives unmount and is restored by the same instance without a second open", async () => {
  const f = fixture();
  try {
    const a = await f.add("a"); const gate = f.gateOpen(); const opening = await f.startCreate("a");
    a.visible = false; await flush(); a.visible = true; await flush();
    gate.resolve(); await opening.done; await flush();
    assert.ok(TerminalStub.instances.at(-1)?.output.includes("shell t1"));
    assert.equal(f.calls.filter(call => call.path.endsWith("/open")).length, 1);
    assert.equal(await f.handles.get("a")!.beforeClose(), true);
    assert.equal(f.records.size, 0);
  } finally { f.dispose(); }
});

test("transient list failure keeps the owned PTY closable; a missing binding never adopts other PTYs", async () => {
  const f = fixture();
  try {
    const a = await f.add("a"); await f.create("a");
    await f.add("b"); await f.create("b");
    a.visible = false; await flush(); f.failList(true); a.visible = true; await flush();
    assert.equal(await f.handles.get("a")!.beforeClose(), true);
    assert.deepEqual([...f.records.keys()], ["t2"]);
    f.failList(false); a.visible = false; await flush(); a.visible = true; await flush();
    assert.equal(f.titles.get("a")?.at(-1), "终端");
    assert.equal(f.calls.filter(call => call.path.endsWith("/open")).length, 2);
  } finally { f.dispose(); }
});

test("account switches clear bindings, cancel old observation and reject late resource responses", async () => {
  const f = fixture();
  try {
    const a = await f.add("a"); await f.create("a");
    const b = await f.add("b"); const gate = f.gateOpen(); const opening = await f.startCreate("b");
    a.visible = false; await flush();
    userScope.adoptUserScope("different-owner"); await flush();
    assert.deepEqual(JSON.parse(f.values.get("terminal.instances.terminal-owner")!), {}, "reset discards mounted and unmounted bindings from the previous owner");
    gate.resolve(); await opening.done; await flush();
    assert.ok(TerminalStub.instances.every(term => term.disposed));
    a.visible = true; await flush();
    assert.equal(TerminalStub.instances.length, 1, "the new owner never restores the old owner's PTYs");
    b.visible = false; await flush();
    userScope.adoptUserScope("terminal-owner"); await flush();
    a.visible = false; await flush(); a.visible = true; b.visible = true; await flush();
    assert.equal(TerminalStub.instances.length, 1, "switching back does not resurrect discarded bindings");
    assert.equal(f.calls.some(call => call.path.endsWith("/close")), false);
  } finally { f.dispose(); }
});

test("flat creation selects the exact workspace and its device without a second action or active-cwd fallback", async () => {
  const f = fixture();
  try {
    await f.add("a");
    assert.equal(all(f.section("a"), node => node.tag === "dialog").length, 0);
    assert.equal(all(f.section("a"), node => node.tag === "button" && text(node) === "新建终端").length, 0);
    assert.ok(text(f.section("a")).includes("/project/a"));
    assert.ok(text(f.section("a")).includes("/project/b"));
    assert.ok(text(f.section("a")).includes("远端设备"));
    const deviceIcons = all(f.section("a"), node => node.tag === "svg" && node.props["data-device-type"]);
    assert.deepEqual(deviceIcons.map(node => node.props["data-device-type"]), ["local", "http"], "device badges use the declared device types");
    assert.ok(deviceIcons.every(node => node.props["aria-hidden"] === "true"), "the device name supplies accessible text");
    const request = await f.startCreate("a", "工作目录 B"); await request.done;
    const opened = f.calls.filter(call => call.path.endsWith("/open"));
    assert.equal(opened.length, 1);
    assert.deepEqual(opened[0].body, { device_id: "remote", cwd: "/project/b", cols: 100, rows: 30, session_id: "session", default_label_prefix: "终端" });
    assert.equal(await f.handles.get("a")!.beforeClose(), true);
  } finally { f.dispose(); }
});

test("工作目录标题只显示短名，完整路径独立保留且创建仍使用原始 cwd", async () => {
  const f = fixture();
  try {
    const choices = [
      { id: "posix", name: "/Users/fixture/projects/anywhere/", path: "/Users/fixture/projects/anywhere/", title: "anywhere" },
      { id: "windows", path: "C:\\Users\\fixture\\projects\\engine\\", title: "engine" },
      { id: "named", name: "服务端开发", path: "/very/long/project/backend", title: "服务端开发" },
      { id: "unnamed", name: "  ", path: "/work/frontend/", title: "frontend" },
      { id: "root", path: "/", title: "/" },
    ];
    await f.add("a", { workspaces: choices.map(choice => ({ ...choice, device_id: "local" })) });
    const rows = all(f.section("a"), node => node.tag === "button" && all(node, child => child.tag === "strong").length > 0);
    assert.equal(rows.length, choices.length);
    for (const [index, choice] of choices.entries()) {
      const title = all(rows[index], node => node.tag === "strong")[0];
      const path = all(rows[index], node => node.tag === "code")[0];
      assert.equal(text(title), choice.title);
      assert.equal(text(path), choice.path);
      assert.equal(path.props.title, choice.path, "ellipsis retains the complete path on hover");
    }
    await rows[0].props.onClick(); await flush();
    assert.equal(f.calls.find(call => call.path.endsWith("/open"))?.body.cwd, choices[0].path);
  } finally { f.dispose(); }
});

test("terminal creation excludes a saved SSH workspace while keeping the HTTPS choice", async () => {
  const f = fixture();
  try {
    await f.add("a", { workspaces: [
      { id: "old", name: "旧 SSH 目录", device_id: "retired", path: "/project/old" },
      { id: "new", name: "HTTPS 目录", device_id: "remote", path: "/project/new" },
    ] });
    assert.ok(!text(f.section("a")).includes("旧 SSH 目录"));
    const request = await f.startCreate("a", "HTTPS 目录");
    await request.done;
    const opens = f.calls.filter(call => call.path === "/api/terminals/open");
    assert.equal(opens.length, 1);
    assert.equal(opens[0].body.device_id, "remote");
    assert.equal(opens[0].body.cwd, "/project/new");
  } finally { f.dispose(); }
});

test("workspace source loading, errors, no-project bindings and an empty list never guess a cwd or open a PTY", async () => {
  const f = fixture();
  try {
    const a = await f.add("a", { workspacesLoading: true });
    assert.equal(all(f.section("a"), node => node.tag === "button" && text(node).includes("工作目录")).length, 0);
    a.workspacesLoading = false; a.workspacesError = "workspace source unavailable"; await flush();
    assert.ok(text(f.section("a")).includes("workspace source unavailable"));
    assert.equal(all(f.section("a"), node => node.tag === "button" && text(node) === "重试").length, 1);
    a.workspacesError = ""; a.workspaces = []; await flush();
    assert.equal(all(f.section("a"), node => node.tag === "button").length, 0);
    assert.equal(f.calls.some(call => call.path.endsWith("/open")), false);
    a.workspaces = [{ id: "standalone", name: "会话已绑定目录", path: "/session/bound", device_id: "remote" }]; await flush();
    assert.ok(!text(f.section("a")).includes("/project/a"));
    const request = await f.startCreate("a", "会话已绑定目录"); await request.done;
    assert.equal(f.calls.find(call => call.path.endsWith("/open"))?.body.cwd, "/session/bound");
  } finally { f.dispose(); }
});

test("a stale directory row cannot retarget creation across session, instance, catalog or account changes", async () => {
  const f = fixture();
  try {
    const a = await f.add("a");
    const action = () => all(f.section("a"), node => node.tag === "button" && text(node).includes("工作目录 B"))[0].props.onClick;
    let stale = action(); a.sessionId = "different-session"; await flush(); await stale(); await flush();
    assert.equal(f.calls.some(call => call.path.endsWith("/open")), false);
    stale = action(); a.instanceId = "different-instance"; await flush(); await stale(); await flush();
    assert.equal(f.calls.some(call => call.path.endsWith("/open")), false);
    stale = action(); a.workspaces = [{ id: "work-c", name: "Only allowed directory", path: "/new-project", device_id: "local" }]; await flush(); await stale(); await flush();
    assert.equal(f.calls.some(call => call.path.endsWith("/open")), false);
    a.workspaces = [{ id: "work-b", name: "工作目录 B", path: "/project/b", device_id: "remote" }]; await flush();
    stale = action(); userScope.adoptUserScope("new-workspace-owner"); await flush(); await stale(); await flush();
    assert.equal(f.calls.some(call => call.path.endsWith("/open")), false);
    const current = await f.startCreate("a", "工作目录 B"); await current.done;
    assert.equal(f.calls.filter(call => call.path.endsWith("/open")).length, 1, "a current authorized row still creates normally");
  } finally { f.dispose(); }
});

test("legacy creation keeps its device chooser and omits explicit cwd", async () => {
  const f = fixture();
  try {
    await f.add("legacy", { flat: false, workspaces: [] });
    assert.equal(f.titles.get("legacy")?.at(-1), "终端 1", "legacy empty titles retain their existing default");
    all(f.section("legacy"), node => node.tag === "button" && text(node) === "新建终端")[0].props.onClick(); await flush();
    const dialog = all(f.section("legacy"), node => node.tag === "dialog")[0];
    assert.ok(dialog, "legacy mode retains the device picker");
    await all(dialog, node => node.tag === "button" && text(node) === "新建终端")[0].props.onClick(); await flush();
    assert.deepEqual(f.calls.find(call => call.path.endsWith("/open"))?.body, { device_id: "local", cols: 100, rows: 30, session_id: "session", label: "终端 1" });
    assert.equal(f.count("legacy", "tab"), 1);
  } finally { f.dispose(); }
});

test("default mode still restores all session PTYs and exposes inner tabs", async () => {
  const f = fixture();
  try {
    f.records.set("old-a", { terminal_id: "old-a", session_id: "session", label: "Existing A", device_id: "local" });
    f.records.set("old-b", { terminal_id: "old-b", session_id: "session", label: "Existing B", device_id: "local" });
    await f.add("legacy", { flat: false });
    assert.equal(f.count("legacy", "tablist"), 1);
    assert.equal(f.count("legacy", "tab"), 2);
    assert.equal(f.calls.filter(call => call.path.endsWith("/open")).length, 0);
  } finally { f.dispose(); }
});
