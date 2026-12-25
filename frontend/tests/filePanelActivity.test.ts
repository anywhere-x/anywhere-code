import assert from "node:assert/strict";
import test from "node:test";
import { files } from "../src/api/index.ts";
import { createFileTabs } from "../src/composables/useFileTabs.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function setup(t: test.TestContext) {
  const tabs = createFileTabs();
  tabs.files.value.push({ deviceId: "device", path: "/work/doc.txt", name: "doc.txt", content: "original", originalContent: "original", loaded: true, category: "editable", scrollTop: 42 });
  tabs.selectFile({ deviceId: "device", path: "/work/doc.txt" });
  t.after(() => tabs.dispose());
  return tabs;
}

test("自动正文刷新在 stat 期间离开当前页，迟到后不继续读取正文", async t => {
  const tabs = setup(t);
  const stat = deferred<{ type: string; size: number }>();
  let active = true, reads = 0;
  t.mock.method(files, "stat", async () => stat.promise);
  t.mock.method(files, "read", async () => { reads++; return "background disk"; });
  const refresh = tabs.reloadActive({ isCurrent: () => active });
  active = false;
  stat.resolve({ type: "file", size: 10 }); await refresh;
  assert.equal(reads, 0);
  assert.equal(tabs.activeFile()?.content, "original");
});

test("自动正文读取晚到时旧活动代次失效，返回重新读取最新正文且保留滚动", async t => {
  const tabs = setup(t);
  const response = deferred<string>(), started = deferred<void>();
  let epoch = 0, reads = 0;
  t.mock.method(files, "stat", async () => ({ type: "file", size: 10 }));
  t.mock.method(files, "read", async () => {
    if (++reads === 1) { started.resolve(); return response.promise; }
    return "latest disk";
  });
  const refresh = tabs.reloadActive({ isCurrent: () => epoch === 0 });
  await started.promise;
  epoch++; // Leave and return before the old disk response arrives.
  response.resolve("stale disk"); await refresh;
  assert.equal(tabs.activeFile()?.content, "original");
  await tabs.reloadActive({ isCurrent: () => epoch === 1 });
  assert.equal(tabs.activeFile()?.content, "latest disk");
  assert.equal(tabs.activeFile()?.scrollTop, 42);
});

test("隐藏不取消显式保存，也不清空其间继续编辑的草稿", async t => {
  const tabs = setup(t);
  const saved = deferred<unknown>();
  t.mock.method(files, "save", async () => saved.promise);
  tabs.updateContent({ deviceId: "device", path: "/work/doc.txt" }, "first draft");
  const saving = tabs.saveActive();
  tabs.updateContent({ deviceId: "device", path: "/work/doc.txt" }, "second draft while hidden");
  await tabs.reloadActive({ isCurrent: () => false });
  saved.resolve(undefined); await saving;
  assert.equal(tabs.activeFile()?.originalContent, "first draft");
  assert.equal(tabs.activeFile()?.content, "second draft while hidden");
  assert.equal(tabs.isDirty({ deviceId: "device", path: "/work/doc.txt" }), true);
});
