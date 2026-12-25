import assert from "node:assert/strict";
import test from "node:test";
import * as Vue from "vue";
import { syntaxTree } from "@codemirror/language";
import { createCodeEditorHarness } from "./codeEditorActivityHarness";

interface Host { children: Host[]; parent: Host | null; props: Record<string, unknown> }
const host = (): Host => ({ children: [], parent: null, props: {} });
const renderer = Vue.createRenderer<Host, Host>({
  createElement: host, createText: host, createComment: host,
  setText() {}, setElementText() {}, patchProp: (node, key, _old, value) => { node.props[key] = value; },
  insert(node, parent, anchor) {
    node.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, node);
  },
  remove(node) { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); },
  parentNode: node => node.parent, nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
});

function environment(t: test.TestContext) {
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const animationDescriptor = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  const selection = new Set<() => void>();
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    documentElement: { style: {} },
    addEventListener(name: string, callback: () => void) { if (name === "selectionchange") selection.add(callback); },
    removeEventListener(name: string, callback: () => void) { if (name === "selectionchange") selection.delete(callback); },
  } });
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: (callback: FrameRequestCallback) => { callback(0); return 1; } });
  t.after(() => {
    if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor); else Reflect.deleteProperty(globalThis, "document");
    if (animationDescriptor) Object.defineProperty(globalThis, "requestAnimationFrame", animationDescriptor); else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
  });
  return { selection, emitSelection() { for (const callback of [...selection]) callback(); } };
}

test("三个真实 CodeEditor 仅 active 订阅 selectionchange，切页/折叠保留真实 undo 与滚动", async t => {
  const env = environment(t), harness = createCodeEditorHarness(import.meta.url);
  const editors = [undefined, false, false].map((active, index) => {
    const props = Vue.reactive<Record<string, unknown>>({ modelValue: "original", language: index === 0 ? "py" : "txt", initialScrollTop: 37, ...(active === undefined ? {} : { active }) });
    const emitted: unknown[] = [], errors: unknown[] = [];
    const handle = Vue.ref<{ languageLoadState: string }>();
    const app = renderer.createApp({ setup: () => () => Vue.h(harness.component, { ...props, ref: handle, onSelectionRange: (range: unknown) => emitted.push(range) }) });
    app.config.errorHandler = error => { errors.push(error); };
    app.mount(host());
    return { props, emitted, handle, unmount() { app.unmount(); assert.deepEqual(errors, []); } };
  });
  // Initial parser delivery is now asynchronous and legitimately reconfigures State. Wait on
  // the real controller receipt before measuring state identity across activity changes.
  await Promise.all(editors.map(editor => {
    if (editor.handle.value?.languageLoadState === "ready") return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const stop = Vue.watch(() => editor.handle.value?.languageLoadState, state => {
        if (state === "ready") { stop(); resolve(); }
        else if (state === "reload-required") { stop(); reject(new Error("Real editor parser failed to load")); }
      });
    });
  }));
  assert.equal(syntaxTree(harness.views[0].state).type.name, "Script", "真实 Python lazy parser 安装到同一份 CodeMirror State");
  assert.equal(harness.views.length, 3); assert.equal(env.selection.size, 1, "旧调用默认 active=true");
  const first = harness.views[0];
  first.dispatch({ changes: { from: 0, to: first.state.doc.length, insert: "private draft" }, selection: { anchor: 0, head: 7 } });
  first.scrollDOM.scrollTop = 83;
  const state = first.state;
  env.emitSelection();
  assert.deepEqual(editors[0].emitted, [{ startLine: 1, startCol: 0, endLine: 1, endCol: 7 }]);
  assert.deepEqual(editors[1].emitted, []); assert.deepEqual(editors[2].emitted, []);
  const oldListener = [...env.selection][0];
  editors[0].props.active = false; editors[1].props.active = true; await Vue.nextTick();
  assert.equal(env.selection.size, 1);
  const firstCount = editors[0].emitted.length;
  oldListener(); env.emitSelection();
  assert.equal(editors[0].emitted.length, firstCount, "隐藏前已派发的旧 callback 也不能继续 emit");
  assert.deepEqual(editors[1].emitted, [null]);
  editors[2].unmount(); assert.equal(env.selection.size, 1, "关闭隐藏 editor 不影响当前 listener");
  editors[1].props.active = false; await Vue.nextTick();
  assert.equal(env.selection.size, 0, "折叠或页面隐藏时全部退订");
  assert.equal(first.state, state); assert.equal(first.scrollDOM.scrollTop, 83);
  assert.equal(first.destroyed, false); assert.equal(first.setStateCalls, 0);
  editors[0].props.active = true; await Vue.nextTick();
  assert.equal(env.selection.size, 1); assert.equal(harness.views.length, 3);
  assert.equal(harness.undo(first), true); assert.equal(first.state.doc.toString(), "original");
  assert.equal(harness.redo(first), true); assert.equal(first.state.doc.toString(), "private draft");
  assert.equal(first.scrollDOM.scrollTop, 83); assert.equal(first.setStateCalls, 0);
  editors[0].unmount(); editors[1].unmount();
  assert.equal(env.selection.size, 0); assert.ok(harness.views.every(view => view.destroyed));
});
