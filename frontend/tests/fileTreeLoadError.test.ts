import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { useFileTree } from "../src/composables/useFileTree.ts";
import { files } from "../src/api/index.ts";
import { dirLoadErrorMessage, isDeviceLevelLoadError } from "../src/utils/fileReadError.ts";
import { setLocale } from "../src/composables/useLocale.ts";

const deviceUnavailable = () => Object.assign(new Error("Device does not exist, is disabled, or the current user may not use it"), {
  code: "DEVICE_NOT_AVAILABLE", status: 400, retryable: false,
});

const listing = (path: string, name: string) => ({ path, entries: [{ name, type: "file" as const, size: 1 }] });

function setup(t: test.TestContext) {
  // Directory load failures are rendered in place; a global toast here fails the suite.
  t.mock.method(ElMessage, "error", () => { throw new Error("directory load failures must not raise a global toast"); });
  const device = ref("A"), root = ref("/work");
  const tree = useFileTree({ deviceId: () => device.value, panelWorkspace: root, selectedNode: ref(null) });
  t.after(() => tree.dispose());
  return { tree, device, root };
}

test("根目录加载失败进入 treeError 状态且不弹全局 toast", async (t) => {
  const { tree } = setup(t);
  t.mock.method(files, "list", async () => { throw deviceUnavailable(); });
  await tree.refresh();
  assert.ok(tree.treeError.value instanceof Error);
  assert.equal((tree.treeError.value as { code?: string }).code, "DEVICE_NOT_AVAILABLE");
  assert.deepEqual(tree.treeNodes.value, []);
  assert.equal(tree.treeLoading.value, false);
});

test("失败后成功的刷新清除 treeError", async (t) => {
  const { tree } = setup(t);
  let fail = true;
  t.mock.method(files, "list", async (_device: string, path: string) => {
    if (fail) throw deviceUnavailable();
    return listing(path, "back.txt");
  });
  await tree.refresh();
  assert.ok(tree.treeError.value);
  fail = false;
  await tree.refresh();
  assert.equal(tree.treeError.value, null);
  assert.deepEqual(tree.treeNodes.value.map((n) => n.name), ["back.txt"]);
});

test("设备切换清除上一台设备的错误态", async (t) => {
  const { tree, device } = setup(t);
  t.mock.method(files, "list", async (target: string, path: string) => {
    if (target === "A") throw deviceUnavailable();
    return listing(path, "B.txt");
  });
  await tree.refresh();
  assert.ok(tree.treeError.value);
  device.value = "B";
  await tree.refresh();
  assert.equal(tree.treeError.value, null);
});

test("请求被取代的取消类失败不产生错误态", async (t) => {
  const { tree, device } = setup(t);
  const gate = t.mock.method(files, "list", async (_device: string, path: string) => listing(path, "B.txt"));
  const stale = tree.refresh();
  device.value = "B";
  await tree.refresh();
  await stale;
  assert.equal(tree.treeError.value, null);
  assert.equal(gate.mock.callCount(), 2);
});

test("目录加载错误按生产者错误码分类展示", () => {
  const cases = [
    ["DEVICE_NOT_AVAILABLE", "设备当前不可用，请检查设备连接后重试", "The device is unavailable. Check the device connection and retry"],
    ["DEVICE_UNAVAILABLE", "设备当前不可用，请检查设备连接后重试", "The device is unavailable. Check the device connection and retry"],
    ["DEVICE_PROTOCOL_INCOMPATIBLE", "设备 Runtime 的协议版本不兼容。请更新 Runtime，或检查所选引擎的版本。", "The device Runtime uses an incompatible protocol. Update the Runtime or check the selected engine's version."],
    ["PATH_NOT_FOUND", "目录不存在或已被删除", "The folder does not exist or has been deleted"],
  ] as const;
  try {
    for (const [code, zh, en] of cases) {
      const error = Object.assign(new Error("Device does not exist, is disabled, or the current user may not use it"), { code });
      setLocale("zh-CN");
      assert.equal(dirLoadErrorMessage(error), zh);
      setLocale("en");
      assert.equal(dirLoadErrorMessage(error), en);
      assert.equal(error.message, "Device does not exist, is disabled, or the current user may not use it");
    }
  } finally { setLocale("zh-CN"); }
});

test("设备级错误判定与未知错误回退", () => {
  assert.equal(isDeviceLevelLoadError(deviceUnavailable()), true);
  assert.equal(isDeviceLevelLoadError(Object.assign(new Error("engine hop broken"), { code: "ENGINE_UNAVAILABLE" })), true);
  assert.equal(isDeviceLevelLoadError(Object.assign(new Error("gone"), { code: "PATH_NOT_FOUND" })), false);
  assert.equal(isDeviceLevelLoadError(new Error("PATH_NOT_FOUND")), false);
  assert.equal(dirLoadErrorMessage(new Error("PATH_NOT_FOUND")), "PATH_NOT_FOUND");
  assert.equal(dirLoadErrorMessage("legacy detail"), "legacy detail");
});
