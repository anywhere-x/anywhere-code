import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus/es/components/index.mjs";
import { useFileTreeActions } from "../src/composables/useFileTreeActions.ts";
import { files } from "../src/api/index.ts";
import { adoptUserScope } from "../src/utils/userScope.ts";
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
function setup(t: test.TestContext) {
  const device = ref("A"), root = ref("/work"), selected = ref(null); const refreshed: string[] = [], success: string[] = [], errors: string[] = [];
  t.mock.method(ElMessage, "success", (text: string) => { success.push(text); });
  t.mock.method(ElMessage, "error", (text: string) => { errors.push(text); });
  const actions = useFileTreeActions({ readonly: () => false, deviceId: () => device.value, panelWorkspace: root, selectedNode: selected, refreshSubtree: async (path) => { refreshed.push(path); } });
  t.after(() => actions.dispose());
  actions.onTreeContextmenu({ clientX: 1, clientY: 1 } as MouseEvent, { type: "file", name: "sensitive.txt", path: "/work/sensitive.txt", depth: 0 });
  return { actions, device, root, success, errors, refreshed };
}
test("确认删除期间切设备不会把A文件删到B，且不刷新新树", async (t) => {
  const gate = deferred<string>(); t.mock.method(ElMessageBox, "confirm", () => gate.promise);
  const calls: unknown[] = []; t.mock.method(files, "remove", async (location: unknown) => { calls.push(location); });
  const { actions, device, refreshed } = setup(t); const deleting = actions.ctxDelete(); device.value = "B"; gate.resolve("confirm"); await deleting;
  assert.deepEqual(calls, []); assert.deepEqual(refreshed, []);
});
test("重命名prompt期间账号变化不借新账号提交", async (t) => {
  adoptUserScope("tree-a"); const gate = deferred<{ value: string }>(); t.mock.method(ElMessageBox, "prompt", () => gate.promise);
  const calls: unknown[] = []; t.mock.method(files, "move", async (...args: unknown[]) => { calls.push(args); });
  const { actions, success } = setup(t); const renaming = actions.ctxRename(); adoptUserScope("tree-b"); gate.resolve({ value: "new.txt" }); await renaming;
  assert.deepEqual(calls, []); assert.deepEqual(success, []);
});
test("新建文件/目录prompt期间切设备取消，正常创建仍使用捕获位置", async (t) => {
  for (const action of ["ctxNewFile", "ctxNewDir"] as const) {
    const gate = deferred<{ value: string }>(); t.mock.method(ElMessageBox, "prompt", () => gate.promise);
    const calls: unknown[] = [];
    t.mock.method(files, "save", async (...args: unknown[]) => { calls.push(args); });
    t.mock.method(files, "mkdir", async (...args: unknown[]) => { calls.push(args); });
    const { actions, device, refreshed } = setup(t); t.after(() => actions.dispose());
    const pending = actions[action](); device.value = "B"; gate.resolve({ value: "new" }); await pending;
    assert.deepEqual(calls, []); assert.deepEqual(refreshed, []);
  }
});
test("捕获节点数据不受prompt期间原节点对象变化影响", async (t) => {
  const gate = deferred<{ value: string }>(); t.mock.method(ElMessageBox, "prompt", () => gate.promise);
  const calls: unknown[] = []; t.mock.method(files, "move", async (...args: unknown[]) => { calls.push(args); });
  const { actions } = setup(t); t.after(() => actions.dispose()); const renaming = actions.ctxRename();
  actions.ctxMenu.node!.path = "/other/mutated.txt"; gate.resolve({ value: "new.txt" }); await renaming;
  assert.deepEqual(calls, [[{ deviceId: "A", path: "/work/sensitive.txt" }, "/work/new.txt"]]);
});
test("上传File保持原字节，不调用text；file chooser跨设备或账号变化后取消", async (t) => {
  const input = { type: "", files: [new File([new Uint8Array([0x89,0,0xff])], "raw.png")], click() {}, onchange: null as null | (() => Promise<void>) };
  t.mock.method(input.files[0], "text", async () => { throw new Error("must not decode"); });
  const before = globalThis.document; Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => input } });
  t.after(() => { if (before === undefined) delete (globalThis as { document?: Document }).document; else Object.defineProperty(globalThis, "document", { configurable: true, value: before }); });
  const calls: Array<{ location: unknown; file: Blob }> = [];
  t.mock.method(files, "upload", async (location: unknown, file: Blob) => { calls.push({ location, file }); });
  const { actions, device } = setup(t); t.after(() => actions.dispose());
  await actions.ctxUpload(); await input.onchange!();
  assert.equal(calls.length, 1); assert.equal(calls[0].file, input.files[0]); assert.deepEqual(calls[0].location, { deviceId: "A", path: "/work/raw.png" });
  await actions.ctxUpload(); device.value = "B"; await input.onchange!(); assert.equal(calls.length, 1);
  actions.onTreeContextmenu({ clientX: 1, clientY: 1 } as MouseEvent, null);
  await actions.ctxUpload(); adoptUserScope("chooser-next-owner"); await input.onchange!(); assert.equal(calls.length, 1);
});
test("已发上传成功时若切设备，不刷新新树、不提示旧成功", async (t) => {
  const gate = deferred(); const input = { type: "", files: [new File(["bytes"], "a.bin")], click() {}, onchange: null as null | (() => Promise<void>) };
  const before = globalThis.document; Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => input } });
  t.after(() => { if (before === undefined) delete (globalThis as { document?: Document }).document; else Object.defineProperty(globalThis, "document", { configurable: true, value: before }); });
  const targets: unknown[] = []; t.mock.method(files, "upload", async (location: unknown) => { targets.push(location); await gate.promise; });
  const { actions, device, refreshed, success } = setup(t); t.after(() => actions.dispose());
  await actions.ctxUpload(); const pending = input.onchange!(); device.value = "B"; gate.resolve(); await pending;
  assert.deepEqual(targets, [{ deviceId: "A", path: "/work/a.bin" }]); assert.deepEqual(refreshed, []); assert.deepEqual(success, []);
});
test("卸载独立面板后旧确认不得提交，API失败只显示失败", async (t) => {
  const gate = deferred<string>(); t.mock.method(ElMessageBox, "confirm", () => gate.promise);
  const calls: unknown[] = []; t.mock.method(files, "remove", async (location: unknown) => { calls.push(location); throw new Error("fixture denied"); });
  const first = setup(t); const pending = first.actions.ctxDelete(); first.actions.dispose(); gate.resolve("confirm"); await pending; assert.deepEqual(calls, []);
  const second = setup(t); t.after(() => second.actions.dispose()); await second.actions.ctxDelete();
  assert.equal(calls.length, 1); assert.deepEqual(second.success, []); assert.match(second.errors[0], /fixture denied/);
});
