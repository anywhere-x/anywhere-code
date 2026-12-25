import assert from "node:assert/strict";
import test from "node:test";
import { watch } from "vue";
import { createFileTabs, useFileTabs, type OpenFile } from "../src/composables/useFileTabs.ts";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope.ts";
import { files as fileApi } from "../src/api/index.ts";
const loc = (path: string, deviceId = "local") => ({ deviceId, path });
function stub(path: string, deviceId = "local", content = ""): OpenFile {
  return { ...loc(path, deviceId), name: path, content, originalContent: content,
    category: "editable", loaded: true, scrollTop: 0 };
}
function seed(tabs: ReturnType<typeof createFileTabs>, paths: string[], active: string) {
  tabs.files.value = paths.map((path) => stub(path)); tabs.selectFile(loc(active));
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
test("关闭当前文件激活右侧邻居，全部关闭清空激活身份", () => {
  const tabs = createFileTabs(); seed(tabs, ["a", "b", "c"], "b");
  tabs.closeFile(loc("b"));
  assert.deepEqual(tabs.files.value.map((f) => f.path), ["a", "c"]);
  assert.equal(tabs.activeFile()?.path, "c"); tabs.closeAll();
  assert.equal(tabs.files.value.length, 0); assert.equal(tabs.activeFile(), null);
  assert.equal(tabs.activePath.value, "");
});
test("关闭其他/左侧/右侧文件保持激活身份", () => {
  const tabs = createFileTabs(); seed(tabs, ["a", "b", "c", "d"], "c");
  tabs.closeLeft(loc("c")); assert.deepEqual(tabs.files.value.map((f) => f.path), ["c", "d"]);
  tabs.closeRight(loc("c")); assert.deepEqual(tabs.files.value.map((f) => f.path), ["c"]);
  seed(tabs, ["a", "b", "c"], "a"); tabs.closeOthers(loc("b"));
  assert.deepEqual(tabs.files.value.map((f) => f.path), ["b"]); assert.equal(tabs.activeFile()?.path, "b");
});
test("二进制分类不标dirty", () => {
  const tabs = createFileTabs(); const f = stub("blob.bin"); f.category = "binary"; f.content = "abc";
  tabs.files.value = [f]; assert.equal(tabs.isDirty(f), false);
});
test("双设备同路径：选择/编辑/dirty/关闭均用设备身份", async () => {
  const tabs = createFileTabs(); const path = "/work/config.txt";
  tabs.files.value = [stub(path, "local", "LOCAL"), stub(path, "remote", "REMOTE")];
  await tabs.openFile("remote", path); tabs.updateContent(loc(path, "remote"), "REMOTE EDIT");
  assert.equal(tabs.files.value[0].content, "LOCAL"); assert.equal(tabs.files.value[1].content, "REMOTE EDIT");
  assert.equal(tabs.isDirty(loc(path)), false); assert.equal(tabs.isDirty(loc(path, "remote")), true);
  tabs.selectFile(loc(path)); assert.equal(tabs.activeFile()?.deviceId, "local");
  assert.equal(tabs.files.value[1].content, "REMOTE EDIT"); tabs.selectFile(loc(path, "remote"));
  assert.equal(tabs.activeFile()?.deviceId, "remote"); tabs.closeFile(loc(path));
  assert.equal(tabs.activeFile()?.deviceId, "remote"); tabs.closeFile(loc(path, "remote")); assert.equal(tabs.activeFile(), null);
});
test("同路径批量关闭边界和关闭后的邻居均保持设备", () => {
  for (const action of ["closeOthers", "closeLeft", "closeRight"] as const) {
    const tabs = createFileTabs(); tabs.files.value = [stub("same"), stub("same", "remote"), stub("last", "third")];
    tabs.selectFile(loc("same")); tabs[action](loc("same", "remote"));
    assert.ok(tabs.files.value.some((f) => f.deviceId === "remote"));
    if (action !== "closeRight") assert.equal(tabs.activeFile()?.deviceId, "remote");
  }
  const tabs = createFileTabs(); tabs.files.value = [stub("same"), stub("same", "remote")];
  tabs.selectFile(loc("same", "remote")); tabs.closeFile(loc("same", "remote"));
  assert.equal(tabs.activeFile()?.deviceId, "local");
});
test("保存FIRST期间编辑SECOND，只确认上传快照；切走保留草稿，二次真上传SECOND", async (t) => {
  const started = deferred(), gate = deferred(); const uploads: Array<{deviceId: string; content: string}> = [];
  t.mock.method(fileApi, "save", async (location: {deviceId: string}, content: string) => {
    uploads.push({ ...location, content }); if (uploads.length === 1) { started.resolve(); await gate.promise; }
  });
  const tabs = createFileTabs(); tabs.files.value = [stub("same", "local", "LOCAL"), stub("same", "remote", "DISK")];
  tabs.selectFile(loc("same", "remote")); tabs.updateContent(loc("same", "remote"), "FIRST");
  const pending = tabs.saveActive(); await started.promise; tabs.updateContent(loc("same", "remote"), "SECOND");
  gate.resolve(); await pending;
  assert.equal(tabs.files.value[1].originalContent, "FIRST"); assert.equal(tabs.isDirty(loc("same", "remote")), true);
  tabs.selectFile(loc("same")); assert.equal(tabs.files.value[1].content, "SECOND");
  tabs.selectFile(loc("same", "remote")); await tabs.saveActive();
  assert.deepEqual(uploads.map((f) => [f.deviceId, f.content]), [["remote", "FIRST"], ["remote", "SECOND"]]);
  assert.equal(tabs.isDirty(loc("same", "remote")), false);
});
test("并发保存按调用快照串行，晚响应不污染其他设备和重开标签", async (t) => {
  const started = deferred(), gate = deferred(); const uploads: string[] = [];
  t.mock.method(fileApi, "save", async (_location: unknown, content: string) => {
    uploads.push(content); if (uploads.length === 1) { started.resolve(); await gate.promise; }
  });
  const tabs = createFileTabs(); tabs.files.value = [stub("same", "local", "DISK"), stub("same", "remote", "REMOTE")];
  tabs.selectFile(loc("same")); tabs.updateContent(loc("same"), "FIRST"); const first = tabs.saveActive(); await started.promise;
  tabs.updateContent(loc("same"), "SECOND"); const second = tabs.saveActive(); tabs.selectFile(loc("same", "remote"));
  gate.resolve(); await Promise.all([first, second]); assert.deepEqual(uploads, ["FIRST", "SECOND"]);
  assert.equal(tabs.files.value[0].originalContent, "SECOND"); assert.equal(tabs.activeFile()?.content, "REMOTE");
  tabs.selectFile(loc("same")); tabs.updateContent(loc("same"), "THIRD"); const oldSave = tabs.saveActive();
  tabs.closeFile(loc("same")); tabs.files.value.push(stub("same", "local", "REOPENED")); await oldSave;
  assert.equal(tabs.files.value.at(-1)?.originalContent, "REOPENED");
});
test("保存期间撤回到旧磁盘内容，切走不能卸载仍可能成为草稿的正文", async (t) => {
  const started = deferred(), gate = deferred(); t.mock.method(fileApi, "save", async () => { started.resolve(); await gate.promise; });
  const tabs = createFileTabs(); tabs.files.value = [stub("a", "local", "DISK"), stub("b")];
  tabs.selectFile(loc("a")); tabs.updateContent(loc("a"), "FIRST"); const pending = tabs.saveActive(); await started.promise;
  tabs.updateContent(loc("a"), "DISK"); tabs.selectFile(loc("b")); gate.resolve(); await pending;
  assert.equal(tabs.files.value[0].content, "DISK"); assert.equal(tabs.isDirty(loc("a")), true);
});

test("账号reset同步清标签；新账号同位置保存不等旧账号，旧排队保存不发出", { timeout: 5000 }, async (t) => {
  adoptUserScope("filetabs-a");
  const started = deferred(), gate = deferred(); const uploads: string[] = [];
  t.mock.method(fileApi, "save", async (_loc: unknown, content: string) => {
    uploads.push(content); if (content === "A FIRST") { started.resolve(); await gate.promise; }
  });
  const tabs = useFileTabs(); tabs.files.value = [stub("same", "local", "DISK")];
  tabs.selectFile(loc("same")); tabs.updateContent(loc("same"), "A FIRST"); const first = tabs.saveActive(); await started.promise;
  tabs.updateContent(loc("same"), "A SECOND"); const second = tabs.saveActive();
  adoptUserScope("filetabs-b"); assert.equal(tabs.files.value.length, 0); assert.equal(tabs.activeFile(), null);
  tabs.files.value = [stub("same", "local", "B DISK")]; tabs.selectFile(loc("same"));
  tabs.updateContent(loc("same"), "B EDIT"); await tabs.saveActive();
  assert.deepEqual(uploads, ["A FIRST", "B EDIT"]);
  gate.resolve(); await Promise.all([first, second]);
  assert.equal(tabs.activeFile()?.originalContent, "B EDIT"); assert.equal(tabs.activeFile()?.content, "B EDIT");
  clearUserScope();
});
test("reset时未完成打开请求不能重新插入旧标签", async (t) => {
  const started = deferred(), gate = deferred();
  t.mock.method(fileApi, "stat", async () => ({ size: 1 }));
  t.mock.method(fileApi, "read", async () => { started.resolve(); await gate.promise; return "OLD CONTENT"; });
  t.mock.method(globalThis, "fetch", async () => new Response("text"));
  const tabs = createFileTabs(); const opening = tabs.openFile("local", "/old.txt"); await started.promise;
  tabs.closeAll(); gate.resolve(); await opening;
  assert.equal(tabs.files.value.length, 0); assert.equal(tabs.activeFile(), null);
});
test("保存失败不确认正文，后续保存仍提交新快照", async (t) => {
  const started = deferred(), gate = deferred(); const uploads: string[] = [];
  t.mock.method(fileApi, "save", async (_loc: unknown, content: string) => {
    uploads.push(content); if (content === "FIRST") { started.resolve(); await gate.promise; throw new Error("offline"); }
  });
  const tabs = createFileTabs(); tabs.files.value = [stub("a", "local", "DISK")]; tabs.selectFile(loc("a"));
  tabs.updateContent(loc("a"), "FIRST"); const first = tabs.saveActive(); const failed = assert.rejects(first, /offline/);
  await started.promise; tabs.updateContent(loc("a"), "SECOND"); const second = tabs.saveActive();
  gate.resolve(); await failed; await second;
  assert.deepEqual(uploads, ["FIRST", "SECOND"]); assert.equal(tabs.activeFile()?.originalContent, "SECOND");
  assert.equal(tabs.isDirty(loc("a")), false);
});
test("聚焦读盘的晚响应不能覆盖读取期间的新编辑", async (t) => {
  const started = deferred(), gate = deferred();
  t.mock.method(fileApi, "stat", async () => ({ size: 1 }));
  t.mock.method(fileApi, "read", async () => { started.resolve(); await gate.promise; return "STALE DISK"; });
  const tabs = createFileTabs(); tabs.files.value = [stub("a", "local", "DISK")]; tabs.selectFile(loc("a"));
  const reload = tabs.reloadActive(); await started.promise; tabs.updateContent(loc("a"), "NEW EDIT"); gate.resolve(); await reload;
  assert.equal(tabs.activeFile()?.content, "NEW EDIT"); assert.equal(tabs.activeFile()?.originalContent, "DISK");
  assert.equal(tabs.isDirty(loc("a")), true);
});
test("独立实例账号reset退役所有旧保存，不能借新账号发送排队正文", async (t) => {
  adoptUserScope("independent-a");
  const started = deferred(), gate = deferred(); const uploads: string[] = [];
  t.mock.method(fileApi, "save", async (_location: unknown, content: string) => {
    uploads.push(content); if (content === "A FIRST") { started.resolve(); await gate.promise; }
  });
  const tabs = createFileTabs(); tabs.files.value = [stub("same", "local", "DISK")];
  tabs.selectFile(loc("same")); tabs.updateContent(loc("same"), "A FIRST"); const first = tabs.saveActive(); await started.promise;
  tabs.updateContent(loc("same"), "A SECOND"); const second = tabs.saveActive();
  adoptUserScope("independent-b");
  assert.equal(tabs.files.value.length, 0, "独立面板也必须同步清正文");
  gate.resolve(); await Promise.all([first, second]);
  assert.deepEqual(uploads, ["A FIRST"]); assert.equal(tabs.activeFile(), null);
});
test("dispose清空独立实例，排队保存和未完成打开不能在卸载后继续", async (t) => {
  const started = deferred(), gate = deferred(); const uploads: string[] = [];
  t.mock.method(fileApi, "save", async (_location: unknown, content: string) => {
    uploads.push(content); started.resolve(); await gate.promise;
  });
  const tabs = createFileTabs(); tabs.files.value = [stub("same", "local", "DISK")]; tabs.selectFile(loc("same"));
  tabs.updateContent(loc("same"), "FIRST"); const first = tabs.saveActive(); await started.promise;
  tabs.updateContent(loc("same"), "SECOND"); const second = tabs.saveActive();
  tabs.dispose(); assert.equal(tabs.files.value.length, 0); gate.resolve(); await Promise.all([first, second]);
  assert.deepEqual(uploads, ["FIRST"]); tabs.openLazy("local", "after-dispose"); assert.equal(tabs.files.value.length, 0);
});
test("聚焦stat晚报超大不能覆盖期间新编辑分类或清除dirty", async (t) => {
  const started = deferred(), gate = deferred(); let reads = 0;
  t.mock.method(fileApi, "stat", async () => { started.resolve(); await gate.promise; return { size: 100 * 1024 * 1024 }; });
  t.mock.method(fileApi, "read", async () => { reads++; return "DISK"; });
  const tabs = createFileTabs(); tabs.files.value = [stub("a", "local", "DISK")]; tabs.selectFile(loc("a"));
  const reload = tabs.reloadActive(); await started.promise; tabs.updateContent(loc("a"), "NEW UNSAVED EDIT"); gate.resolve(); await reload;
  assert.equal(tabs.activeFile()?.category, "editable"); assert.equal(tabs.activeFile()?.content, "NEW UNSAVED EDIT");
  assert.equal(tabs.isDirty(loc("a")), true); assert.equal(reads, 0);
});

test("独立实例dispose注销账号监听，不在后续账号变化时写回状态", (t) => {
  const tabs = createFileTabs(); let changes = 0;
  const stop = watch(tabs.files, () => { changes++; }, { flush: "sync" }); t.after(stop);
  tabs.dispose(); const disposedChanges = changes;
  adoptUserScope("after-dispose"); assert.equal(changes, disposedChanges);
});
test("独立实例stat等候期间切账号，不能接着以新账号嗅探或读取", async (t) => {
  adoptUserScope("open-a"); const started = deferred(), gate = deferred(); let fetches = 0, reads = 0;
  t.mock.method(fileApi, "stat", async () => { started.resolve(); await gate.promise; return { size: 1 }; });
  t.mock.method(globalThis, "fetch", async () => { fetches++; return new Response("text"); });
  t.mock.method(fileApi, "read", async () => { reads++; return "OLD CONTENT"; });
  const tabs = createFileTabs(); t.after(() => tabs.dispose());
  const opening = tabs.openFile("local", "/old.txt"); await started.promise;
  adoptUserScope("open-b"); gate.resolve(); await opening;
  assert.equal(fetches, 0); assert.equal(reads, 0); assert.equal(tabs.files.value.length, 0);
});
test("独立实例读取等候期间dispose，晚正文不能复活标签", async (t) => {
  const started = deferred(), gate = deferred();
  t.mock.method(fileApi, "stat", async () => ({ size: 1 }));
  t.mock.method(globalThis, "fetch", async () => new Response("text"));
  t.mock.method(fileApi, "read", async () => { started.resolve(); await gate.promise; return "OLD CONTENT"; });
  const tabs = createFileTabs(); const opening = tabs.openFile("local", "/old.txt"); await started.promise;
  tabs.dispose(); gate.resolve(); await opening;
  assert.equal(tabs.files.value.length, 0); assert.equal(tabs.activeFile(), null);
});
test("首次读文件失败必须拒绝打开，不能编辑或覆盖原文件；明确重试后可编辑", async (t) => {
  let fails = true, saves = 0;
  t.mock.method(fileApi, "stat", async () => ({ size: 4 }));
  t.mock.method(globalThis, "fetch", async () => new Response("text"));
  t.mock.method(fileApi, "read", async () => { if (fails) throw new Error("fixture offline"); return "REAL DISK"; });
  t.mock.method(fileApi, "save", async () => { saves++; });
  const tabs = createFileTabs(); t.after(() => tabs.dispose());
  await assert.rejects(tabs.openFile("local", "/existing.txt"), /fixture offline/);
  assert.equal(tabs.activeFile(), null); assert.equal(tabs.files.value.length, 0);
  tabs.updateContent(loc("/existing.txt"), "replacement"); await tabs.saveActive(); assert.equal(saves, 0);
  fails = false; await tabs.openFile("local", "/existing.txt");
  assert.equal(tabs.activeFile()?.content, "REAL DISK");
  tabs.updateContent(loc("/existing.txt"), "edited"); await tabs.saveActive(); assert.equal(saves, 1);
});
test("懒加载失败保留unloaded并拒绝编辑保存，重新打开成功才解除保护", async (t) => {
  let fails = true, saves = 0;
  t.mock.method(fileApi, "stat", async () => ({ size: 4 }));
  t.mock.method(globalThis, "fetch", async () => new Response("text"));
  t.mock.method(fileApi, "read", async () => { if (fails) throw new Error("read offline"); return "DISK"; });
  t.mock.method(fileApi, "save", async () => { saves++; });
  const tabs = createFileTabs(); t.after(() => tabs.dispose()); tabs.openLazy("local", "/lazy.txt");
  await assert.rejects(tabs.openFile("local", "/lazy.txt"), /read offline/);
  assert.equal(tabs.files.value[0].loaded, false);
  tabs.selectFile(loc("/lazy.txt")); tabs.updateContent(loc("/lazy.txt"), "replacement"); await tabs.saveActive();
  assert.equal(saves, 0); assert.equal(tabs.files.value[0].content, "");
  fails = false; await tabs.openFile("local", "/lazy.txt"); assert.equal(tabs.activeFile()?.content, "DISK");
  assert.equal(tabs.activeFile()?.loadError, undefined);
});
test("已加载文件刷新读取失败抛错误并保留正文与基线", async (t) => {
  t.mock.method(fileApi, "stat", async () => ({ size: 4 }));
  t.mock.method(fileApi, "read", async () => { throw new Error("reload offline"); });
  const tabs = createFileTabs(); t.after(() => tabs.dispose()); tabs.files.value = [stub("a", "local", "DISK")]; tabs.selectFile(loc("a"));
  await assert.rejects(tabs.reloadActive(), /reload offline/);
  assert.equal(tabs.activeFile()?.content, "DISK"); assert.equal(tabs.activeFile()?.originalContent, "DISK");
});
