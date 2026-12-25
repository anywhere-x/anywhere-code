import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { absoluteTreeRoot, treeRelativeParts, useFileTree, type TreeNode } from "../src/composables/useFileTree.ts";
import { files } from "../src/api/index.ts";
import { adoptUserScope } from "../src/utils/userScope.ts";
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
const listing = (path: string, name: string) => ({ path, entries: [{ name, type: "file" as const, size: 1 }] });
const directoryListing = (path: string, ...names: string[]) => ({
  path, entries: names.map(name => ({ name, type: "directory" as const, size: 0 })),
});
function setup(t: test.TestContext) {
  t.mock.method(ElMessage, "error", () => {});
  const device = ref("A"), root = ref("/work"), selected = ref<TreeNode | null>(null);
  const tree = useFileTree({ deviceId: () => device.value, panelWorkspace: root, selectedNode: selected });
  t.after(() => tree.dispose());
  return { tree, device, root, selected };
}

test("区分 POSIX、盘符和 UNC 的目录边界，并保留实际节点名称", () => {
  assert.deepEqual(treeRelativeParts("/work/", "/work/文档/目录/"), ["文档", "目录"]);
  assert.deepEqual(treeRelativeParts("/work", "/work/"), []);
  assert.deepEqual(treeRelativeParts("/", "/work/a\\b"), ["work", "a\\b"]);
  assert.equal(treeRelativeParts("", "/work"), null);
  assert.equal(treeRelativeParts("/work", "/work-old/docs"), null);
  assert.equal(treeRelativeParts("/work", "/work/src/../../outside"), null);
  assert.deepEqual(treeRelativeParts("C:\\Work\\", "c:/Work/src/docs/"), ["src", "docs"]);
  assert.deepEqual(treeRelativeParts("\\\\host\\share\\project", "//host/share/project/docs"), ["docs"]);
  assert.equal(treeRelativeParts("C:/Work", "D:/Work/docs"), null);
  assert.equal(treeRelativeParts("//host/share", "//host/share-old/docs"), null);
  assert.equal(absoluteTreeRoot("C:/"), "C:/");
});

test("展开恢复与定位共用祖先读取，精确选中展开并滚动目标，缺失时保留原选择", async t => {
  const gate = deferred<ReturnType<typeof directoryListing>>(), reads: string[] = [];
  t.mock.method(files, "list", async (device: string, path: string) => {
    assert.equal(device, "A");
    reads.push(path);
    if (path === "/work") return directoryListing(path, "src", "sibling");
    if (path === "/work/src") return gate.promise;
    assert.equal(path, "/work/src/docs");
    return listing(path, "entry.txt");
  });
  const { tree, selected } = setup(t);
  const scrolls: [string | undefined, ScrollIntoViewOptions][] = [];
  tree.treeListRef.value = { scrollTop: 0, querySelector: () => ({
    scrollIntoView: (options: ScrollIntoViewOptions) => scrolls.push([selected.value?.path, options]),
  }) } as unknown as HTMLElement;
  await tree.refresh();
  tree.expanded.value["/work/src"] = true;
  const restoring = tree.loadExpandedChildren(tree.treeNodes.value);
  const revealing = tree.locateDir("/work/src/docs");
  assert.deepEqual(reads, ["/work", "/work/src"]);
  assert.equal(selected.value, null);
  gate.resolve(directoryListing("/work/src", "docs"));
  assert.equal(await revealing, true);
  await restoring;
  assert.deepEqual(reads, ["/work", "/work/src", "/work/src/docs"]);
  assert.equal(selected.value?.path, "/work/src/docs");
  assert.equal(tree.expanded.value["/work/src/docs"], true);
  assert.deepEqual(scrolls, [["/work/src/docs", { block: "nearest", inline: "nearest" }]]);
  assert.ok(tree.treeNodes.value.some(node => node.name === "sibling"));
  assert.equal(await tree.locateDir("/work/src/deleted"), false);
  assert.equal(await tree.locateDir("/work-other/docs"), false);
  assert.equal(selected.value?.path, "/work/src/docs");
  assert.equal(await tree.locateDir("/work/"), true);
  assert.equal(selected.value, null);
  assert.equal(tree.expanded.value["/work/src/docs"], true);
  assert.equal(scrolls.length, 1, "根目录没有树行，缺失目录不滚动到近似位置");
});

test("定位新目录时刷新祖先保留已展开的兄弟子树", async t => {
  let added = false;
  t.mock.method(files, "list", async (_device: string, path: string) => {
    if (path === "/work") return directoryListing(path, "src");
    if (path === "/work/src") return directoryListing(path, "keep", ...(added ? ["new"] : []));
    return listing(path, "content.txt");
  });
  const { tree, selected } = setup(t);
  assert.equal(await tree.locateDir("/work/src/keep"), true);
  assert.equal(await tree.locateDir("/work/src/new"), false);
  added = true;
  await tree.refresh();
  assert.equal(await tree.locateDir("/work/src/new"), true);
  assert.equal(selected.value?.path, "/work/src/new");
  const previous = tree.treeNodes.value[0].children?.find(node => node.name === "keep");
  assert.deepEqual(previous?.children?.map(node => node.name), ["content.txt"]);
  assert.equal(tree.expanded.value["/work/src/keep"], true);
});

test("轮询报告根目录不可用时保留快照，恢复后才能成功定位根目录", async t => {
  const failure = { code: "DEVICE_UNAVAILABLE", message: "offline" };
  const { tree } = setup(t);
  let offline = true;
  t.mock.method(files, "list", async (_device: string, path: string) => listing(path, "sibling.txt"));
  t.mock.method(files, "batchList", async (_device: string, paths: string[]) => ({
    results: paths.map(path => offline ? { path, error: failure } : listing(path, "recovered.txt")),
  }));
  assert.equal(await tree.locateDir("/work"), true);
  await tree.silentRefreshTree();
  assert.deepEqual(tree.treeError.value, failure);
  assert.equal(tree.treeNodes.value[0]?.name, "sibling.txt");
  assert.equal(await tree.locateDir("/work"), false);
  offline = false;
  await tree.silentRefreshTree();
  assert.equal(tree.treeError.value, null);
  assert.equal(tree.treeNodes.value[0]?.name, "recovered.txt");
  assert.equal(await tree.locateDir("/work"), true);
});

test("较早的轮询回执不会恢复目录定位前的滚动位置", async t => {
  const { tree, selected } = setup(t);
  t.mock.method(files, "list", async (_device: string, path: string) => path === "/work"
    ? directoryListing(path, "docs") : listing(path, "doc.txt"));
  type PollResult = { results: (ReturnType<typeof directoryListing> | ReturnType<typeof listing>)[] };
  const response = deferred<PollResult>();
  t.mock.method(files, "batchList", async (device: string, paths: string[]) => {
    assert.equal(device, "A");
    assert.deepEqual(paths, ["/work", "/work/docs"]);
    return response.promise;
  });
  assert.equal(await tree.locateDir("/work/docs"), true);
  const list = { scrollTop: 0, querySelector: () => ({ scrollIntoView: () => { list.scrollTop = 80; } }) };
  tree.treeListRef.value = list as unknown as HTMLElement;
  const poll = tree.silentRefreshTree();
  assert.equal(await tree.locateDir("/work/docs"), true);
  assert.equal(list.scrollTop, 80);
  response.resolve({ results: [directoryListing("/work", "docs"), listing("/work/docs", "doc.txt")] });
  await poll;
  assert.equal(list.scrollTop, 80);
  assert.equal(selected.value?.path, "/work/docs");
});

test("定位在途时重命名替换了目标行，旧响应不能选中已移除的目录", async t => {
  const pending = deferred<ReturnType<typeof listing>>();
  let renamed = false;
  t.mock.method(files, "list", async (_device: string, path: string) => {
    if (path === "/work") return directoryListing(path, "src");
    if (path === "/work/src") return directoryListing(path, renamed ? "new-name" : "docs");
    return pending.promise;
  });
  const { tree, selected } = setup(t);
  await tree.refresh();
  await tree.toggleExpand(tree.treeNodes.value[0]);
  const reveal = tree.locateDir("/work/src/docs");
  renamed = true;
  await tree.refreshSubtree("/work/src");
  pending.resolve(listing("/work/src/docs", "late.txt"));
  assert.equal(await reveal, false);
  assert.equal(selected.value, null);
  assert.equal(tree.expanded.value["/work/src/docs"], undefined);
  assert.equal(tree.treeNodes.value[0]?.children?.[0]?.name, "new-name");
});
test("旧设备根刷新晚到不能覆盖当前设备的目录", async (t) => {
  const gate = deferred<ReturnType<typeof listing>>();
  t.mock.method(files, "list", async (device: string, path: string) => device === "A" ? gate.promise : listing(path, "B.txt"));
  const { tree, device } = setup(t); const old = tree.refresh(); device.value = "B"; await tree.refresh();
  gate.resolve(listing("/work", "A-private.txt")); await old;
  assert.deepEqual(tree.treeNodes.value.map((n) => n.name), ["B.txt"]);
});
test("同目录较旧刷新不能覆盖较新刷新", async (t) => {
  const gate = deferred<ReturnType<typeof listing>>(); let calls = 0;
  t.mock.method(files, "list", async (_device: string, path: string) => ++calls === 1 ? gate.promise : listing(path, "new.txt"));
  const { tree } = setup(t); const old = tree.refresh(); await tree.refresh(); gate.resolve(listing("/work", "old.txt")); await old;
  assert.deepEqual(tree.treeNodes.value.map((n) => n.name), ["new.txt"]);
});
test("不同子目录合法并行刷新都保留结果", async (t) => {
  const a = deferred<ReturnType<typeof listing>>(), b = deferred<ReturnType<typeof listing>>();
  t.mock.method(files, "list", async (_device: string, path: string) => path.endsWith("/a") ? a.promise : b.promise);
  const { tree } = setup(t); tree.treeNodes.value = ["a", "b"].map((name) => ({ name, path: `/work/${name}`, type: "directory", depth: 0 }));
  const first = tree.refreshSubtree("/work/a"), second = tree.refreshSubtree("/work/b");
  b.resolve(listing("/work/b", "b.txt")); a.resolve(listing("/work/a", "a.txt")); await Promise.all([first, second]);
  assert.deepEqual(tree.treeNodes.value.map((n) => n.children?.[0]?.name), ["a.txt", "b.txt"]);
});
test("账号reset和dispose后旧树读取不能复活", async (t) => {
  adoptUserScope("tree-owner-a"); const gate = deferred<ReturnType<typeof listing>>();
  t.mock.method(files, "list", async () => gate.promise);
  const { tree } = setup(t); const old = tree.refresh(); adoptUserScope("tree-owner-b"); tree.dispose();
  gate.resolve(listing("/work", "A-private.txt")); await old; assert.equal(tree.treeNodes.value.length, 0);
});

test("设备身份未知时不发出目录读取", async (t) => {
  const calls: string[] = [];
  t.mock.method(files, "list", async (device: string, path: string) => { calls.push(device); return listing(path, "unexpected.txt"); });
  t.mock.method(files, "batchList", async (device: string) => { calls.push(`batch:${device}`); return { results: [] }; });
  const { tree, device } = setup(t);
  device.value = "";
  await tree.refresh();
  await tree.silentRefreshTree();
  assert.deepEqual(calls, []);
  assert.deepEqual(tree.treeNodes.value, []);
});

test("三个独立树用 enabled 隔离同设备不同目录，退场拒绝根与递归迟到结果", async t => {
  const enabled = [ref(true), ref(false), ref(false)];
  const calls: string[] = [];
  let batches = 0;
  t.mock.method(files, "batchList", async () => { batches++; return { results: [] }; });
  const rootGate = deferred<{ path: string; entries: { name: string; type: "directory"; size: number }[] }>();
  const childGate = deferred<{ path: string; entries: { name: string; type: "directory"; size: number }[] }>();
  const trees = enabled.map((active, i) => useFileTree({ deviceId: () => "same-device", panelWorkspace: ref(`/root/${i}`), selectedNode: ref(null), enabled: () => active.value }));
  t.after(() => trees.forEach(tree => tree.dispose()));
  t.mock.method(files, "list", async (_device: string, path: string) => {
    calls.push(path);
    if (path === "/root/0") return rootGate.promise;
    if (path === "/root/1/dir") return childGate.promise;
    return { path, entries: [{ name: "dir", type: "directory" as const, size: 0 }] };
  });
  const oldRoot = trees[0].refresh();
  await Promise.all([trees[1].refresh(), trees[2].refresh(), trees[1].silentRefreshTree()]);
  assert.deepEqual(calls, ["/root/0"]);
  enabled[0].value = false; enabled[1].value = true;
  rootGate.resolve({ path: "/root/0", entries: [{ name: "private", type: "directory", size: 0 }] }); await oldRoot;
  assert.deepEqual(trees[0].treeNodes.value, []);
  await trees[1].refresh();
  trees[1].expanded.value = { "/root/1/dir": true, "/root/1/dir/deeper": true };
  const recursive = trees[1].loadExpandedChildren(trees[1].treeNodes.value);
  await trees[1].silentRefreshTree();
  assert.equal(batches, 0, "递归展开仍在读取时，后台刷新不得启动另一条目录读取链");
  enabled[1].value = false; enabled[2].value = true;
  childGate.resolve({ path: "/root/1/dir", entries: [{ name: "deeper", type: "directory", size: 0 }] }); await recursive;
  assert.equal(trees[1].treeNodes.value[0].loaded, undefined);
  assert.ok(!calls.includes("/root/1/dir/deeper"), "退场后不能继续递归目录请求");
  trees[1].dispose(); await trees[2].refresh();
  assert.equal(trees[2].treeNodes.value[0].path, "/root/2/dir");
});

test("资源目录打开后轮询文件变更，关闭停轮询，重开读取最新目录", async (t) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const timers = new Map<number, () => void>();
  let nextTimer = 0, batchReads = 0, filename = "initial.txt";
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    setInterval(callback: () => void) { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearInterval(id: number) { timers.delete(id); },
  } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  t.mock.method(files, "list", async (_device: string, path: string) => listing(path, filename));
  t.mock.method(files, "batchList", async (_device: string, paths: string[]) => {
    batchReads++;
    return { results: paths.map(path => listing(path, filename)) };
  });
  const first = setup(t).tree;
  await first.refresh();
  first.startPolling();
  assert.equal(timers.size, 1);
  filename = "added-while-open.txt";
  for (const callback of timers.values()) callback();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.deepEqual(first.treeNodes.value.map(node => node.name), [filename]);
  assert.equal(batchReads, 1);
  first.dispose();
  assert.equal(timers.size, 0);
  filename = "changed-while-closed.txt";
  const reopened = setup(t).tree;
  await reopened.refresh();
  reopened.startPolling();
  assert.deepEqual(reopened.treeNodes.value.map(node => node.name), [filename]);
  assert.equal(timers.size, 1);
  reopened.dispose();
  assert.equal(timers.size, 0);
});

test("轮询遇到设备级错误退出 4 秒节奏并显示设备不可用，恢复后回到 4 秒；普通错误保留快照并照常轮询", async (t) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const timers = new Map<number, { callback: () => void; interval: number }>();
  let nextTimer = 0;
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    setInterval(callback: () => void, interval: number) { const id = ++nextTimer; timers.set(id, { callback, interval }); return id; },
    clearInterval(id: number) { timers.delete(id); },
  } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  t.mock.method(files, "list", async (_device: string, path: string) => listing(path, "snapshot.txt"));
  let batchReads = 0, failure: { code: string; message: string } | null = null;
  t.mock.method(files, "batchList", async (_device: string, paths: string[]) => {
    batchReads++;
    return { results: paths.map(path => failure ? { path, error: failure } : listing(path, "snapshot.txt")) };
  });
  const tick = async () => { for (const timer of timers.values()) timer.callback(); for (let i = 0; i < 8; i++) await Promise.resolve(); };
  const { tree } = setup(t);
  await tree.refresh();
  tree.startPolling();
  assert.deepEqual([...timers.values()].map(timer => timer.interval), [4000]);

  // 普通目录错误：保留旧树，节奏不变，不把一次瞬时失败升级成设备离线。
  failure = { code: "PERMISSION_DENIED", message: "denied" };
  await tick();
  assert.deepEqual([...timers.values()].map(timer => timer.interval), [4000], "非设备级错误不改变轮询节奏");
  assert.deepEqual(tree.treeNodes.value.map(node => node.name), ["snapshot.txt"]);

  // 设备级错误（DEVICE_NOT_AVAILABLE 及同族）：保留旧树、报告设备不可用、退出 4 秒节奏。
  for (const code of ["DEVICE_NOT_AVAILABLE", "DEVICE_UNAVAILABLE", "SSH_DEVICE_DISCONNECTED", "ENGINE_UNAVAILABLE"]) {
    failure = { code, message: "device gone" };
    await tick();
    assert.notEqual([...timers.values()][0]?.interval, 4000, `${code}: 设备级错误后不再是 4 秒轮询`);
    assert.equal((tree.treeError.value as { code: string } | null)?.code, code);
    assert.deepEqual(tree.treeNodes.value.map(node => node.name), ["snapshot.txt"], `${code}: 保留旧树`);
  }
  assert.deepEqual([...timers.values()].map(timer => timer.interval), [30_000], "退避为慢速探测，而不是彻底停止");

  // 设备恢复：下一次探测成功即清错并回到 4 秒。
  failure = null;
  await tick();
  assert.equal(tree.treeError.value, null);
  assert.deepEqual(tree.treeNodes.value.map(node => node.name), ["snapshot.txt"]);
  assert.deepEqual([...timers.values()].map(timer => timer.interval), [4000], "恢复后回到 4 秒");
  tree.dispose();
  assert.equal(timers.size, 0);
});

test("整批目录读取因设备级原因被拒时同样退出 4 秒节奏", async (t) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const timers = new Map<number, { callback: () => void; interval: number }>();
  let nextTimer = 0;
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    setInterval(callback: () => void, interval: number) { const id = ++nextTimer; timers.set(id, { callback, interval }); return id; },
    clearInterval(id: number) { timers.delete(id); },
  } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  t.mock.method(files, "list", async (_device: string, path: string) => listing(path, "snapshot.txt"));
  let reject = false;
  t.mock.method(files, "batchList", async () => {
    if (reject) throw Object.assign(new Error("device offline"), { code: "DEVICE_NOT_AVAILABLE" });
    return { results: [{ path: "/work", entries: [{ name: "snapshot.txt", type: "file" as const, size: 1 }] }] };
  });
  const { tree } = setup(t);
  await tree.refresh();
  tree.startPolling();
  assert.deepEqual([...timers.values()].map(timer => timer.interval), [4000]);
  reject = true;
  for (const timer of timers.values()) timer.callback();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.deepEqual([...timers.values()].map(timer => timer.interval), [30_000], "整批被设备级拒绝后退避为慢速探测");
  assert.equal((tree.treeError.value as { code: string } | null)?.code, "DEVICE_NOT_AVAILABLE");
  assert.deepEqual(tree.treeNodes.value.map(node => node.name), ["snapshot.txt"]);
  tree.dispose();
});
