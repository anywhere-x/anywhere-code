import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as channel from "../src/composables/terminalChannel";
import * as locale from "../src/composables/useLocale";
import * as deviceErrors from "../src/utils/deviceErrorMessage";
import type { ActiveProcessItem } from "../src/api";

// Compile the production SFC and run its real channel. Replace only xterm's DOM boundary.
type Host = { tag: string; text: string; props: Record<string, any>; children: Host[]; parent: Host | null; parentElement: null; isConnected: boolean; style: Record<string, unknown> };
const host = (tag = ""): Host => ({ tag, text: "", props: {}, children: [], parent: null, parentElement: null, isConnected: true, style: {} });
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
  remove(node) { node.isConnected = false; if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); },
  parentNode: node => node.parent, nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
});
const all = (node: Host, match: (node: Host) => boolean): Host[] => [...(match(node) ? [node] : []), ...node.children.flatMap(child => all(child, match))];
const text = (node: Host): string => node.text + node.children.map(text).join("");
async function flush() { for (let n = 0; n < 24; n++) { await Promise.resolve(); await Vue.nextTick(); } }
const frame = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`;
class TerminalStub {
  static instances: TerminalStub[] = [];
  options: Record<string, unknown>; output = ""; disposed = false; cols = 80; rows = 24;
  constructor(options: Record<string, unknown>) { this.options = options; TerminalStub.instances.push(this); }
  loadAddon() {} open() {}
  write(data: string | Uint8Array) { this.output += typeof data === "string" ? data : new TextDecoder().decode(data); }
  dispose() { this.disposed = true; }
}
let fetcher: channel.TerminalFetch;
const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { descriptor } = parse(readFileSync(new URL("../src/components/chat/ProcessOutputView.vue", import.meta.url), "utf8"));
const code = transformSync(compileScript(descriptor, { id: "process-output-regression", inlineTemplate: true }).content, { loader: "ts", format: "cjs" }).code;
const modules: Record<string, unknown> = {
  vue: Vue, "@xterm/xterm": { Terminal: TerminalStub },
  "@xterm/addon-fit": { FitAddon: class { proposeDimensions() { return undefined; } } },
  "@xterm/addon-web-links": { WebLinksAddon: class {} }, "@xterm/xterm/css/xterm.css": {},
  "../../api": { authedFetch: (...args: Parameters<channel.TerminalFetch>) => fetcher(...args) },
  "../../composables/terminalChannel": channel, "../../composables/useLocale": locale, "../../utils/deviceErrorMessage": deviceErrors,
};
const loaded = { exports: {} as { default: Vue.Component } };
new Function("require", "module", "exports", code)((name: string) => {
  if (!(name in modules)) throw new Error(`Unexpected dependency ${name}`);
  return modules[name];
}, loaded, loaded.exports);
const processItem: ActiveProcessItem = { process_id: "shared-process", agent_id: "child-owner", device_id: "remote-device", call_id: " call/设备:original ", description: "task", state: "running", started_at: null, finished_at: null, duration_ms: null };
function fixture(t: test.TestContext) {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => { originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); };
  class Page extends EventTarget {
    documentElement = {}; visibilityState = "visible";
    visibility(value: string) { this.visibilityState = value; this.dispatchEvent(new Event("visibilitychange")); }
  }
  const page = new Page();
  install("document", page); install("getComputedStyle", () => ({ getPropertyValue: () => "" }));
  install("MutationObserver", class { observe() {} disconnect() {} }); install("ResizeObserver", class { observe() {} disconnect() {} });
  install("requestAnimationFrame", () => 1); install("cancelAnimationFrame", () => {});
  TerminalStub.instances = [];
  const calls: Array<{ url: string; body: any; signal: AbortSignal; stream: ReadableStreamDefaultController<Uint8Array> }> = [];
  fetcher = async (url, init) => {
    const call = { url, body: JSON.parse(String(init?.body)), signal: init!.signal!, stream: undefined as unknown as ReadableStreamDefaultController<Uint8Array> };
    calls.push(call);
    // Keep late delivery possible after abort to exercise the production identity fence.
    return new Response(new ReadableStream({ start(controller) { call.stream = controller; } }));
  };
  const props = Vue.reactive({ sessionId: "product-session", process: { ...processItem }, active: true });
  const root = host("root"), errors: unknown[] = [];
  const app = renderer.createApp({ setup: () => () => Vue.h(loaded.exports.default, props) });
  app.config.errorHandler = error => errors.push(error);
  app.mount(root);
  t.after(() => {
    app.unmount();
    for (const call of calls) { try { call.stream.close(); } catch { /* An error frame already cancelled this reader. */ } }
    for (const [key, original] of originals) { if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key); }
    assert.deepEqual(errors, []);
  });
  return { root, props, calls, page,
    push(index: number, ...events: unknown[]) { calls[index].stream.enqueue(new TextEncoder().encode(events.map(frame).join(""))); },
    async click(label: string) { const button = all(root, node => node.tag === "button" && text(node).includes(label))[0]; assert.ok(button, `Missing action ${label}`); button.props.onClick(); await flush(); },
  };
}

for (const data of ["设备🙂", ""]) {
  test(`process output reports byte gaps and preserves unavailable details before explicit offset-zero replay: ${JSON.stringify(data)}`, async t => {
    const f = fixture(t); await flush();
    const base = 16 * 1024 * 1024, next = base + new TextEncoder().encode(data).length;
    f.push(0, { type: "log", data, base_offset: base, next_offset: next }); await flush();
    assert.match(text(f.root), /0.*16777216.*字节/);
    assert.match(TerminalStub.instances[0].output, /16777216/);
    const detail = "File is missing; original stream cannot be resumed. 设备详情";
    f.push(0, { type: "error", code: "PROCESS_LOG_UNAVAILABLE", detail }); await flush();
    assert.equal(f.calls.length, 1);
    assert.ok(text(f.root).includes(detail), "localized wording must not overwrite the producer detail");
    assert.ok(all(f.root, node => node.props.role === "alert").length);
    f.props.active = false; await flush();
    assert.equal(all(f.root, node => node.tag === "button")[0].props.disabled, true);
    f.props.active = true; await flush(); assert.equal(f.calls.length, 1, "visibility does not auto-retry an unavailable log");
    await f.click("从头重新读取");
    assert.equal(TerminalStub.instances[0].disposed, true);
    assert.equal(TerminalStub.instances[1].output, "", "replay clears the old terminal and cursor together");
    assert.deepEqual(f.calls.map(call => call.body), [0, 0].map(offset => ({ session_id: "product-session", agent_id: "child-owner", process_id: "shared-process", call_id: " call/设备:original ", offset })));
    f.push(1, { type: "log", data: "fresh", base_offset: 0, next_offset: 5, mode: "file_snapshot" }, { type: "end", reason: "exited" }); await flush();
    assert.equal(TerminalStub.instances[1].output, "fresh");
    assert.match(text(f.root), /文件快照/);
    assert.equal(text(f.root).includes(detail), false);
  });
}

test("ordinary stream pauses and retries at absolute UTF-8 byte offsets without clearing scrollback", async t => {
  const f = fixture(t); await flush();
  f.push(0, { type: "log", data: "设备🙂", base_offset: 0, next_offset: 10 }); await flush();
  f.page.visibility("hidden"); await flush(); assert.equal(f.calls[0].signal.aborted, true);
  f.page.visibility("visible"); await flush(); assert.equal(f.calls[1].body.offset, 10);
  f.push(0, { type: "log", data: "stale", next_offset: 999 }); f.calls[0].stream.close();
  f.push(1, { type: "error", code: "DEVICE_UNREACHABLE", detail: "Remote device disconnected" }); await flush();
  assert.ok(text(f.root).includes("Remote device disconnected"));
  await f.click("重试");
  assert.deepEqual(f.calls.map(call => call.body.offset), [0, 10, 10]);
  assert.equal(TerminalStub.instances.length, 1);
  f.push(2, { type: "log", data: "续", next_offset: 13 }, { type: "end", reason: "exited" }); await flush();
  assert.equal(TerminalStub.instances[0].output, "设备🙂续");
});

test("file snapshot pause/resume waits for explicit from-zero replay and ignores stale frames after selection changes", async t => {
  const f = fixture(t); await flush();
  f.push(0, { type: "log", data: "snapshot", base_offset: 0, next_offset: 8, mode: "file_snapshot" }); await flush();
  f.props.active = false; await flush(); f.props.active = true; await flush();
  assert.equal(f.calls.length, 1, "physical snapshot offsets cannot cross observation lifetimes");
  await f.click("从头重新读取");
  assert.equal(f.calls[1].body.offset, 0);
  f.props.sessionId = "other-session";
  f.props.process = { ...processItem, call_id: "other-call", device_id: "other-device" };
  await flush();
  assert.equal(f.calls[1].signal.aborted, true);
  f.push(0, { type: "log", data: "stale old snapshot", next_offset: 99, mode: "file_snapshot" });
  f.calls[0].stream.close();
  f.push(1, { type: "error", code: "PROCESS_LOG_UNAVAILABLE", detail: "stale old error" }); await flush();
  f.push(2, { type: "log", data: "current", next_offset: 7 }, { type: "end", reason: "exited" }); await flush();
  assert.equal(TerminalStub.instances.at(-1)!.output, "current");
  assert.equal(text(f.root).includes("stale"), false);
  assert.deepEqual(f.calls[2].body, { session_id: "other-session", agent_id: "child-owner", process_id: "shared-process", call_id: "other-call", offset: 0 });
});
