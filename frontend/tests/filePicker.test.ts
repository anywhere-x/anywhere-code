import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as Vue from "vue";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
interface Host { tag: string; text: string; children: Host[]; parent: Host | null; props: Record<string, any>; addEventListener(): void; getRootNode(): { activeElement: null } }
const host = (tag = "", text = ""): Host => ({ tag, text, children: [], parent: null, props: {}, addEventListener() {}, getRootNode: () => ({ activeElement: null }) });
const renderer = Vue.createRenderer<Host, Host>({
  createElement: tag => host(tag), createText: text => host("", text), createComment: () => host(),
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
});
function all(node: Host): Host[] { return [node, ...node.children.flatMap(all)]; }
function text(node: Host): string { return node.text + node.children.map(text).join(""); }
function button(root: Host, label: string) {
  const result = all(root).find(node => node.tag === "button" && text(node).trim() === label);
  assert.ok(result, `Missing button: ${label}; available: ${all(root).filter(node => node.tag === "button").map(text).join(", ")}`);
  return result;
}
async function flush() { for (let i = 0; i < 20; i++) { await Promise.resolve(); await Vue.nextTick(); } }
const slots = Vue.defineComponent({ setup: (_, { slots, expose }) => {
  expose({ handleOpen() {}, handleClose() {} });
  return () => Vue.h("div", Object.values(slots).flatMap(slot => slot?.() || []));
} });
const empty = Vue.defineComponent({ setup: () => () => Vue.h("i") });
type Listing = { path: string; entries: { name: string; type: string }[] };
async function mount(t: test.TestContext, selectDir = true, columns = false, browser = { os: "linux", home: "/work" }) {
  const pending: { device: string; path: string; resolve: (value: Listing) => void; reject: (error: Error) => void }[] = [];
  const storage = new Map<string, string>(columns ? [["anywhere.file-picker.view", "columns"]] : []);
  const unavailable = Vue.ref(false);
  const modules: Record<string, unknown> = {
    "../../api": { files: {
      browserRoots: async () => ({ os: browser.os, user_home: browser.home, roots: [{ name: "work", path: browser.home }], locations: [] }),
      list: (device: string, path: string) => new Promise<Listing>((resolve, reject) => pending.push({ device, path, resolve, reject })),
    } },
    "../../utils/appStorage": { appStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } },
    "../../caches/devices": { getDevicePresence: () => "online", isDeviceUnavailable: () => unavailable.value,
      devicePresenceLabelKey: () => "online", listPickerDevices: () => [], refreshDeviceStatus: async () => {} },
    "../../composables/useLocale": { useLocale: () => ({ t: (key: string) => key }) },
    "../../utils/deviceDisplay": { deviceDisplayName: () => "fixture" },
    "../../utils/fileReadError": { dirLoadErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)) },
    "../../composables/useCopyFeedback": { useCopyFeedback: () => ({ copy: async () => true }) },
    "./DeviceTypeIcon.vue": empty, "./SplitPane.vue": slots,
    "element-plus/es/components/index.mjs": { ElMessage: { error() {}, success() {} }, ElMessageBox: {} },
  };
  const source = readFileSync(new URL("../src/components/common/FilePicker.vue", import.meta.url), "utf8");
  const { descriptor } = parse(source);
  const script = compileScript(descriptor, { id: "file-picker", inlineTemplate: true }).content;
  const code = transformSync(script, { loader: "ts", format: "cjs" }).code;
  const module = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", code)((name: string) => {
    // This renderer exercises component state and events; native input behavior is covered in the browser suite.
    if (name === "vue") return { ...Vue, vModelText: {
      created: (node: Host, binding: { value: string }) => { node.props.value = binding.value; },
      beforeUpdate: (node: Host, binding: { value: string }) => { node.props.value = binding.value; },
    } };
    if (name.endsWith("/icons/element")) return new Proxy({}, { get: () => empty });
    if (name in modules) return modules[name];
    throw new Error(`Unexpected dependency: ${name}`);
  }, module, module.exports);
  const root = host("root"), confirmed: [string, boolean][] = [];
  const props = Vue.reactive({ deviceId: "local", selectDir });
  const app = renderer.createApp({ setup: () => () => Vue.h(module.exports.default, { ...props,
    onConfirm: (path: string, isDir: boolean) => confirmed.push([path, isDir]),
  }) });
  const errors: unknown[] = [];
  app.config.errorHandler = error => { errors.push(error); };
  for (const name of ["el-icon", "el-dropdown", "el-dropdown-menu", "el-dropdown-item"]) app.component(name, slots);
  app.mount(root);
  t.after(() => { app.unmount(); assert.deepEqual(errors, []); });
  await flush();
  async function finish(index: number, path = pending[index].path, entries: Listing["entries"] = []) {
    pending[index].resolve({ path, entries }); await flush();
  }
  await finish(0, browser.home, [{ name: "src", type: "directory" }, { name: "file.txt", type: "file" }]);
  const confirm = () => all(root).find(node => node.tag === "button" && /^common\.filePicker\.(useThisDir|selectThisDir|selectThisFile)$/.test(text(node)))!;
  const input = () => all(root).find(node => node.tag === "input")!;
  const edit = async (value: string) => { input().props["onUpdate:modelValue"](value); input().props.onInput(); await flush(); };
  const click = async (label: string, detail = 1) => { void button(root, label).props.onClick({ detail }); await flush(); };
  return { root, props, pending, confirmed, unavailable, finish, confirm, input, edit, click };
}

test("file picker: one directory activation loads content before confirmation", async t => {
  const h = await mount(t);
  await h.click("src");
  assert.equal(h.pending.at(-1)?.path, "/work/src");
  assert.equal(h.confirm().props.disabled, true);
  all(h.root).find(node => node.props.role === "region")!.props.onContextmenu({ clientX: 1, clientY: 1, preventDefault() {} });
  await flush();
  assert.equal(h.confirm().props.disabled, true, "a context menu cannot cancel the pending request or unlock confirmation");
  await h.finish(1);
  assert.equal(h.input().props.value, "/work/src");
  assert.equal(h.confirm().props.disabled, false, "an empty directory remains usable");
  assert.deepEqual(h.confirmed, []);
  h.confirm().props.onClick();
  assert.deepEqual(h.confirmed, [["/work/src", true]]);
});

test("file picker: draft, failure and context menus cannot unlock an old directory", async t => {
  const h = await mount(t);
  await h.edit("/new-draft");
  assert.equal(h.confirm().props.disabled, true, "a typed path must not confirm the previous selection");
  h.input().props.onKeydown({ key: "Enter", preventDefault() {} }); await flush();
  h.pending[1].reject(new Error("permission denied")); await flush();
  assert.equal(h.confirm().props.disabled, true);
  const area = all(h.root).find(node => node.props.role === "region")!;
  area.props.onContextmenu({ clientX: 1, clientY: 1, preventDefault() {} }); await flush();
  assert.equal(h.confirm().props.disabled, true, "right click must not clear the failure");
  await h.click("common.filePicker.reload");
  await h.finish(2, "/canonical");
  assert.equal(h.input().props.value, "/canonical");
  h.confirm().props.onClick();
  assert.deepEqual(h.confirmed, [["/canonical", true]]);
});

test("file picker: right click in an earlier column preserves current directory", async t => {
  const h = await mount(t, true, true);
  await h.click("src"); await h.finish(1, "/work/src", [{ name: "child", type: "directory" }]);
  all(h.root).find(node => node.tag === "button" && text(node) === "src" && node.props.onContextmenu)!.props.onContextmenu({ clientX: 1, clientY: 1, preventDefault() {}, stopPropagation() {} });
  await flush();
  assert.equal(h.input().props.value, "/work/src");
  h.confirm().props.onClick();
  assert.deepEqual(h.confirmed, [["/work/src", true]]);
});

test("file picker: attachment directory confirmation uses the successfully resolved path", async t => {
  const h = await mount(t, false);
  await h.edit("/alias");
  assert.equal(h.confirm().props.disabled, true);
  h.input().props.onKeydown({ key: "Enter", preventDefault() {} }); await flush();
  await h.finish(1, "/canonical");
  assert.equal(h.input().props.value, "/canonical");
  h.confirm().props.onClick();
  assert.deepEqual(h.confirmed, [["/canonical", true]]);
});

test("file picker: newer drafts and device changes survive late directory results", async t => {
  const h = await mount(t);
  await h.click("src"); await h.edit("/newer"); await h.finish(1);
  assert.equal(h.input().props.value, "/newer");
  assert.equal(h.confirm().props.disabled, true);
  h.input().props.onKeydown({ key: "Enter", preventDefault() {} }); await flush();
  h.props.deviceId = "remote"; await flush();
  await h.finish(3, "/remote"); await h.finish(2, "/stale");
  assert.equal(h.input().props.value, "/remote");
  h.unavailable.value = true; await flush();
  assert.equal(h.confirm().props.disabled, true);
  h.unavailable.value = false; await flush();
  h.confirm().props.onClick();
  assert.deepEqual(h.confirmed, [["/remote", true]]);
});

test("file picker: a directory double click cannot activate its replacement file", async t => {
  const h = await mount(t, false);
  await h.click("src"); await h.finish(1, "/work/src", [{ name: "file.txt", type: "file" }]);
  await h.click("file.txt", 2);
  button(h.root, "file.txt").props.onDblclick({ detail: 2 }); await flush();
  assert.deepEqual(h.confirmed, []);
  await h.click("file.txt");
  button(h.root, "file.txt").props.onDblclick({ detail: 2 }); await flush();
  assert.deepEqual(h.confirmed, [["/work/src/file.txt", false]]);
});
test("file picker: Windows drive paths omit the namespace prefix when browsing and confirming", async t => {
  const h = await mount(t, true, false, { os: "windows", home: String.raw`\\?\C:\work` });
  assert.equal(h.pending[0].path, String.raw`C:\work`);
  assert.equal(h.input().props.value, String.raw`C:\work`);
  await h.click("src");
  assert.equal(h.pending[1].path, String.raw`C:\work\src`);
  await h.finish(1, "?/C:/work/src");
  assert.equal(h.input().props.value, "C:/work/src");
  h.confirm().props.onClick();
  assert.deepEqual(h.confirmed, [["C:/work/src", true]]);
});

test("file picker: Windows shared paths retain the server and share when browsing and confirming", async t => {
  const sharedRoot = String.raw`\\server\share`;
  const h = await mount(t, true, false, { os: "windows", home: String.raw`\\?\UNC\server\share\work` });
  assert.equal(h.pending[0].path, `${sharedRoot}\\work`);
  assert.equal(h.input().props.value, `${sharedRoot}\\work`);
  await h.click("src");
  assert.equal(h.pending[1].path, `${sharedRoot}\\work\\src`);
  await h.finish(1, "//?/UNC/server/share/work/src");
  assert.equal(h.input().props.value, `${sharedRoot}\\work\\src`);

  const up = all(h.root).find(node => node.tag === "button" && node.props.title === "common.filePicker.goUp")!;
  assert.equal(up.props.disabled, false);
  up.props.onClick(); await flush();
  assert.equal(h.pending[2].path, `${sharedRoot}\\work`);
  await h.finish(2);
  const share = all(h.root).find(node => node.tag === "button" && node.props["aria-label"] === sharedRoot)!;
  share.props.onClick(); await flush();
  assert.equal(h.pending[3].path, sharedRoot);
  await h.finish(3, "//server/share");
  assert.equal(up.props.disabled, true);
  h.confirm().props.onClick();
  assert.deepEqual(h.confirmed, [[sharedRoot, true]]);
});
