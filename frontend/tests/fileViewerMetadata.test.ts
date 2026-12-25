import assert from "node:assert/strict";
import test from "node:test";
import { acquireInstanceFileTabs } from "../src/composables/useInstanceFileTabs";
import { appStorage } from "../src/utils/appStorage";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import { ensureEngineDirectory, leaveEngineSession } from "../src/services/engineSelection";
import { files } from "../src/api";
import { notifySessionResourcesClosed } from "../src/utils/sessionResourceLifecycle";

function environment(t: test.TestContext, owner: string) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const listeners = new Map<string, Set<unknown>>(), values = new Map<string, string>(), writes: string[] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    addEventListener(name: string, callback: unknown) {
      const callbacks = listeners.get(name) ?? new Set<unknown>();
      callbacks.add(callback); listeners.set(name, callbacks);
    },
    removeEventListener(name: string, callback: unknown) {
      const callbacks = listeners.get(name);
      callbacks?.delete(callback);
      if (!callbacks?.size) listeners.delete(name);
    },
  } });
  adoptUserScope(owner);
  leaveEngineSession(true);
  t.mock.method(appStorage, "getItem", key => values.get(key) ?? null);
  t.mock.method(appStorage, "setItem", (key, value) => { writes.push(key); values.set(key, value); });
  t.mock.method(appStorage, "removeItem", key => { values.delete(key); });
  t.after(() => {
    try {
      clearUserScope();
      assert.equal(listeners.size, 0, "账号清理后所有 window 监听必须解除");
    } finally {
      if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window");
    }
  });
  return { values, writes, listenerCount: (name: string) => listeners.get(name)?.size ?? 0 };
}
function seed(lease: ReturnType<typeof acquireInstanceFileTabs>, path: string, content = "PRIVATE BODY") {
  lease.tabs.files.value.push({ deviceId: "device", path, name: path.split("/").pop()!, content, originalContent: content, loaded: true, category: "editable", scrollTop: 0 });
  lease.tabs.selectFile({ deviceId: "device", path });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test("两个 viewer 独立保存内层 files/active/request identity，恢复仅 metadata 且没有正文 I/O", t => {
  const env = environment(t, "viewer-metadata-owner");
  let reads = 0;
  t.mock.method(files, "read", async () => { reads++; return "unexpected"; });
  const first = acquireInstanceFileTabs("session", "first"), second = acquireInstanceFileTabs("session", "second");
  seed(first, "/one/a.txt"); seed(first, "/one/b.txt");
  seed(second, "/two/a.txt"); seed(second, "/two/b.txt");
  first.lastHandledRequestId.value = "runtime-old:uuid-first";
  second.lastHandledRequestId.value = "runtime-old:uuid-second";
  first.release(); second.release();
  const restoredFirst = acquireInstanceFileTabs("session", "first"), restoredSecond = acquireInstanceFileTabs("session", "second");
  assert.deepEqual(restoredFirst.tabs.files.value.map(file => file.path), ["/one/a.txt", "/one/b.txt"]);
  assert.deepEqual(restoredSecond.tabs.files.value.map(file => file.path), ["/two/a.txt", "/two/b.txt"]);
  assert.equal(restoredFirst.tabs.activeFile()?.path, "/one/b.txt"); assert.equal(restoredSecond.tabs.activeFile()?.path, "/two/b.txt");
  assert.equal(restoredFirst.lastHandledRequestId.value, "runtime-old:uuid-first");
  assert.equal(reads, 0); assert.ok(restoredFirst.tabs.files.value.every(file => !file.loaded && !file.content));
  assert.ok([...env.values.values()].every(value => !value.includes("PRIVATE BODY")));
  const otherSession = acquireInstanceFileTabs("another-session", "first");
  assert.equal(otherSession.tabs.files.value.length, 0);
  restoredFirst.release(true); restoredSecond.release(true); otherSession.release(true);
});

test("canonical metadata 读取失败禁止空状态覆盖，读成功后合并未恢复文件并保留新意图", t => {
  const owner = "viewer-canonical-owner", env = environment(t, owner);
  const key = `anywhere.file-viewer.tabs:${JSON.stringify([owner, null, "session", "viewer"])}`;
  env.values.set(key, JSON.stringify({ tabs: JSON.stringify({ files: [{ deviceId: "device", path: "/old/a.txt" }, { deviceId: "device", path: "/old/b.txt" }], activeLocation: { deviceId: "device", path: "/old/b.txt" } }), lastHandledRequestId: "old-runtime:1" }));
  let fail = true;
  t.mock.method(appStorage, "getItem", storageKey => {
    if (storageKey === key && fail) throw Object.assign(new Error("Desktop canonical storage read failed"), { name: "CanonicalReadError", code: "READ_FAILED" });
    return env.values.get(storageKey) ?? null;
  });
  const viewer = acquireInstanceFileTabs("session", "viewer");
  assert.ok(viewer.metadataError.value);
  seed(viewer, "/new/c.txt"); viewer.lastHandledRequestId.value = "new-runtime:uuid";
  assert.deepEqual(env.writes, [], "显式新开文件也不能误擦 canonical 中尚未恢复的文件");
  assert.equal(viewer.retryMetadataRestore(), false); assert.deepEqual(env.writes, []);
  fail = false;
  assert.equal(viewer.retryMetadataRestore(), true); assert.equal(viewer.metadataError.value, null);
  assert.deepEqual(new Set(viewer.tabs.files.value.map(file => file.path)), new Set(["/old/a.txt", "/old/b.txt", "/new/c.txt"]));
  assert.equal(viewer.tabs.activeFile()?.path, "/new/c.txt"); assert.equal(viewer.lastHandledRequestId.value, "new-runtime:uuid");
  assert.ok(!env.values.get(key)!.includes("PRIVATE BODY"));
  viewer.release(true);
});

test("host 归档按实例 key 清理 mounted 与 detached dirty viewer，迟到读写及 release 均不复活缓存", async t => {
  const env = environment(t, "viewer-resource-owner");
  const mounted = acquireInstanceFileTabs("host", "mounted"), detached = acquireInstanceFileTabs("host", "detached");
  const unrelated = acquireInstanceFileTabs("another-host", "contains-host-name");
  seed(mounted, "/plain/a.txt"); seed(detached, "/plain/b.txt"); seed(unrelated, "/host/same-path.txt");
  mounted.tabs.updateContent({ deviceId: "device", path: "/plain/a.txt" }, "mounted dirty");
  detached.tabs.updateContent({ deviceId: "device", path: "/plain/b.txt" }, "detached dirty");
  detached.release();
  const stat = deferred<{ type: string; size: number }>();
  let reads = 0, saves = 0;
  t.mock.method(files, "stat", async () => stat.promise);
  t.mock.method(files, "read", async () => { reads++; return "late"; });
  t.mock.method(files, "save", async () => { saves++; });
  const pending = mounted.tabs.openFile("device", "/pending.txt");
  const writes = env.writes.length;
  assert.equal(env.listenerCount("beforeunload"), 1, "dirty viewer 必须注册共享卸载保护");
  notifySessionResourcesClosed(["host"]);
  assert.equal(mounted.tabs.files.value.length, 0); assert.equal(detached.tabs.files.value.length, 0);
  assert.equal(unrelated.tabs.files.value.length, 1, "路径包含 host 不能被误当作会话归属");
  assert.equal(env.values.has(mounted.storageNamespace), false); assert.equal(env.values.has(detached.storageNamespace), false);
  assert.equal(env.listenerCount("beforeunload"), 0, "dirty 卸载保护必须同步解除");
  mounted.lastHandledRequestId.value = "late";
  assert.equal(mounted.retryMetadataRestore(), false);
  mounted.tabs.openLazy("device", "/must-not-open.txt");
  await mounted.tabs.saveActive();
  stat.resolve({ type: "file", size: 1 }); await pending;
  assert.equal(reads, 0); assert.equal(saves, 0); assert.equal(env.writes.length, writes);
  const fresh = acquireInstanceFileTabs("host", "mounted");
  assert.equal(fresh.tabs.files.value.length, 0);
  seed(fresh, "/fresh.txt");
  mounted.release(true);
  const shared = acquireInstanceFileTabs("host", "mounted");
  assert.equal(shared.tabs, fresh.tabs, "旧 lease 迟到 release 不能删掉新实例");
  fresh.release(); shared.release(true); unrelated.release(true);
});

test("host 关闭清理不同 engine 下未挂载 dirty 实例，metadata 失败时仍 dispose 且可重试", t => {
  const env = environment(t, "viewer-close-engines");
  const directory = ensureEngineDirectory();
  const connection = (id: string) => ({ owner_user_id: "viewer-close-engines", connection_id: id, product_id: `product-${id}` }) as any;
  directory.selected.value = connection("a");
  const first = acquireInstanceFileTabs("host", "viewer");
  seed(first, "/one.txt"); first.tabs.updateContent({ deviceId: "device", path: "/one.txt" }, "dirty one"); first.release();
  directory.selected.value = connection("b");
  const second = acquireInstanceFileTabs("host", "viewer");
  seed(second, "/two.txt"); second.tabs.updateContent({ deviceId: "device", path: "/two.txt" }, "dirty two"); second.release();
  let fail = true;
  t.mock.method(appStorage, "removeItem", key => { if (key === first.storageNamespace && fail) throw new Error("canonical remove failed"); env.values.delete(key); });
  assert.equal(env.listenerCount("beforeunload"), 1, "不同 engine 的 detached dirty viewer 仍共享卸载保护");
  assert.throws(() => notifySessionResourcesClosed(["host"]), AggregateError);
  assert.equal(first.tabs.files.value.length, 0); assert.equal(second.tabs.files.value.length, 0);
  assert.equal(env.listenerCount("beforeunload"), 0, "metadata 失败也必须同步解除 dirty 卸载保护");
  assert.equal(env.values.has(second.storageNamespace), false, "单一失败不能阻止其余实例清理");
  assert.equal(env.values.has(first.storageNamespace), true);
  const writes = env.writes.length;
  first.lastHandledRequestId.value = "late"; second.lastHandledRequestId.value = "late";
  assert.equal(first.retryMetadataRestore(), false); assert.equal(second.retryMetadataRestore(), false);
  assert.equal(env.writes.length, writes);
  fail = false;
  notifySessionResourcesClosed(["host"]);
  assert.equal(env.values.has(first.storageNamespace), false, "失败重试只保留精准 metadata key，无文件正文缓存");
});

test("engine 切换退休在途读取并阻止旧 viewer 以新连接读取或保存，返回旧 engine 不复活迟到结果", async t => {
  environment(t, "viewer-engine-owner");
  const directory = ensureEngineDirectory();
  const connection = (id: string) => ({ owner_user_id: "viewer-engine-owner", connection_id: id, product_id: `product-${id}` }) as any;
  directory.selected.value = connection("a");
  const first = acquireInstanceFileTabs("session", "viewer");
  seed(first, "/work/draft.txt"); first.tabs.updateContent({ deviceId: "device", path: "/work/draft.txt" }, "keep old engine draft");
  const stat = deferred<{ type: string; size: number }>();
  let stats = 0, reads = 0, saves = 0;
  t.mock.method(files, "stat", async () => { stats++; return stat.promise; });
  t.mock.method(files, "read", async () => { reads++; return "unexpected"; });
  t.mock.method(files, "save", async () => { saves++; });
  const pending = first.tabs.openFile("device", "/work/pending.txt");
  directory.selected.value = connection("b");
  await first.tabs.openFile("device", "/work/should-not-read.txt"); await first.tabs.saveActive();
  assert.equal(stats, 1); assert.equal(saves, 0);
  const second = acquireInstanceFileTabs("session", "viewer"); assert.equal(second.tabs.files.value.length, 0);
  directory.selected.value = connection("a");
  stat.resolve({ type: "file", size: 8 }); await pending;
  assert.equal(reads, 0); assert.equal(first.tabs.files.value.length, 1); assert.equal(first.tabs.activeFile()?.content, "keep old engine draft");
  first.release(true); second.release(true);
});
