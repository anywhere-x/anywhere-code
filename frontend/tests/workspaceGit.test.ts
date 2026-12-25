import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as Vue from "vue";
import * as api from "../src/api/index.ts";
import { useWorkspaceGit, type WorkspaceGitState } from "../src/composables/useWorkspaceGit.ts";
import { t as translate } from "../src/composables/useLocale";
import { workspaceGitBadgeView } from "../src/components/chat/workspaceGitView.ts";
import { adoptUserScope } from "../src/utils/userScope.ts";
import { leaveEngineSession, loadEngineDirectory } from "../src/services/engineSelection.ts";
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function facts(overrides: Partial<api.WorkspaceGitStatus> = {}): api.WorkspaceGitStatus {
  return { device_id: "device-a", path: "/repo", state: "repo", repo_root: "/repo",
    branch: "main", commit: "abc123", detached: false, upstream: "origin/main",
    ahead: 2, behind: 1, changed: 3, reason: "", ...overrides };
}
async function flush() {
  for (let i = 0; i < 8; i++) { await Promise.resolve(); await Vue.nextTick(); }
}
type Host = { tag: string; text: string; props: Record<string, any>; children: Host[]; parent: Host | null };
function node(tag = "", text = ""): Host { return { tag, text, props: {}, children: [], parent: null }; }
const renderer = Vue.createRenderer<Host, Host>({
  createElement: tag => node(tag), createText: text => node("#text", text), createComment: text => node("#comment", text),
  setText: (host, text) => { host.text = text; }, setElementText: (host, text) => { host.text = text; host.children = []; },
  patchProp: (host, key, _old, value) => { host.props[key] = value; },
  insert(host, parent, anchor) {
    if (host.parent) host.parent.children.splice(host.parent.children.indexOf(host), 1);
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, host); host.parent = parent;
  },
  remove(host) { if (host.parent) host.parent.children.splice(host.parent.children.indexOf(host), 1); host.parent = null; },
  parentNode: host => host.parent, nextSibling: host => host.parent?.children[host.parent.children.indexOf(host) + 1] ?? null,
});
function text(host: Host): string { return host.tag === "#comment" ? "" : host.text + host.children.map(text).join(""); }
function findAll(host: Host, tag: string): Host[] {
  return [...(host.tag === tag ? [host] : []), ...host.children.flatMap(child => findAll(child, tag))];
}

function environment(t: test.TestContext) {
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  Object.assign(window, {
    setInterval(callback: () => void) { timers.set(++nextTimer, callback); return nextTimer; },
    clearInterval(id: number) { timers.delete(id); },
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  Object.defineProperty(globalThis, "document", { configurable: true, value: document });
  const apps: ReturnType<typeof renderer.createApp>[] = [];
  t.after(() => {
    apps.forEach(app => app.unmount());
    if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow); else Reflect.deleteProperty(globalThis, "window");
    if (oldDocument) Object.defineProperty(globalThis, "document", oldDocument); else Reflect.deleteProperty(globalThis, "document");
  });
  function mount(component: Vue.Component) {
    const app = renderer.createApp(component);
    app.config.globalProperties.$t = translate;
    apps.push(app);
    const root = node("root"); app.mount(root);
    return { root, unmount() { app.unmount(); apps.splice(apps.indexOf(app), 1); } };
  }
  function setup(load: NonNullable<Parameters<typeof useWorkspaceGit>[0]["load"]>) {
    const deviceId = Vue.ref("device-a"), path = Vue.ref("/repo"), enabled = Vue.ref(true), busy = Vue.ref(false);
    let git!: WorkspaceGitState;
    const mounted = mount(Vue.defineComponent({ setup() {
      git = useWorkspaceGit({ deviceId, path, enabled, busy, load }); return () => null;
    } }));
    return { ...mounted, git, deviceId, path, enabled, busy };
  }
  return { window, document, timers, mount, setup };
}

test("同身份轮询、运行完成、唤醒和手动刷新保留事实，并合并在途读取", async t => {
  const env = environment(t);
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  const requests: ReturnType<typeof deferred<api.WorkspaceGitStatus>>[] = [];
  const { git, busy } = env.setup(async () => {
    const request = deferred<api.WorkspaceGitStatus>(); requests.push(request); return request.promise;
  });
  requests[0].resolve(facts()); await flush();
  for (const trigger of [
    () => { for (const tick of env.timers.values()) tick(); },
    async () => { busy.value = true; await Vue.nextTick(); busy.value = false; },
    () => { now += 3000; env.window.dispatchEvent(new Event("focus")); env.document.dispatchEvent(new Event("visibilitychange")); },
    () => git.refresh(),
  ]) {
    const confirmed = git.status.value;
    const count = requests.length;
    await trigger(); await flush();
    assert.equal(requests.length, count + 1);
    assert.equal(git.status.value, confirmed);
    assert.equal(git.loading.value, true);
    git.refresh(); env.window.dispatchEvent(new Event("focus"));
    assert.equal(requests.length, count + 1, "相同身份的并发触发只读一次");
    requests.at(-1)!.resolve(facts()); await flush();
    assert.equal(git.loading.value, false);
  }
  env.document.visibilityState = "hidden";
  const count = requests.length;
  for (const tick of env.timers.values()) tick();
  now += 3000; env.window.dispatchEvent(new Event("focus"));
  assert.equal(requests.length, count, "后台不轮询也不响应 focus");
});

test("同目录暂停和恢复不清除事实，暂停前迟到结果不能写回", async t => {
  const env = environment(t);
  const requests: ReturnType<typeof deferred<api.WorkspaceGitStatus>>[] = [];
  const state = env.setup(async () => {
    const request = deferred<api.WorkspaceGitStatus>(); requests.push(request); return request.promise;
  });
  requests[0].resolve(facts()); await flush();
  state.git.refresh();
  state.enabled.value = false;
  assert.equal(state.git.status.value?.branch, "main");
  assert.equal(state.git.loading.value, false);
  state.git.refresh(); await flush(); assert.equal(requests.length, 2);
  state.enabled.value = true; await flush(); assert.equal(requests.length, 3);
  requests[1].resolve(facts({ branch: "stale" })); await flush();
  assert.equal(state.git.status.value?.branch, "main");
  assert.equal(state.git.loading.value, true, "旧 finally 不清掉新读取状态");
  requests[2].resolve(facts({ branch: "current" })); await flush();
  assert.equal(state.git.status.value?.branch, "current");
});

test("真实目录和设备变化立即移除旧事实，A→B→A 的迟到 success/error/finally 均隔离", async t => {
  const env = environment(t);
  const requests: { device: string; path: string; gate: ReturnType<typeof deferred<api.WorkspaceGitStatus>> }[] = [];
  const state = env.setup(async (device, path) => {
    const gate = deferred<api.WorkspaceGitStatus>(); requests.push({ device, path, gate }); return gate.promise;
  });
  requests[0].gate.resolve(facts()); await flush();
  state.git.refresh();
  state.path.value = "/other";
  assert.equal(state.git.status.value, null, "不等 Vue 下一轮更新便清除旧目录");
  await flush();
  state.path.value = "/repo"; await flush();
  requests[1].gate.resolve(facts({ branch: "old-a" }));
  requests[2].gate.reject(new Error("old-b offline")); await flush();
  assert.equal(state.git.status.value, null);
  assert.equal(state.git.loading.value, true);
  requests[3].gate.resolve(facts({ branch: "new-a" })); await flush();
  assert.equal(state.git.status.value?.branch, "new-a");
  state.deviceId.value = "device-b";
  assert.equal(state.git.status.value, null); await flush();
  assert.deepEqual(requests.at(-1) && [requests.at(-1)!.device, requests.at(-1)!.path], ["device-b", "/repo"]);
  state.deviceId.value = ""; await flush();
  const count = requests.length;
  requests.at(-1)!.gate.resolve(facts({ device_id: "device-b" })); await flush();
  state.git.refresh(); assert.equal(requests.length, count); assert.equal(state.git.status.value, null);
});

test("未启用或设备目录未知时不读取，也不保留此前仓库", async t => {
  const env = environment(t); let calls = 0;
  const state = env.setup(async () => { calls++; return facts(); });
  await flush();
  state.enabled.value = false; state.path.value = ""; await flush();
  assert.equal(state.git.status.value, null);
  state.git.refresh(); for (const tick of env.timers.values()) tick();
  assert.equal(calls, 1);
  state.path.value = "/repo"; await flush(); state.git.refresh();
  assert.equal(calls, 1, "已知目录但暂停时也不读取");
  state.enabled.value = true; state.deviceId.value = ""; await flush();
  state.git.refresh(); assert.equal(calls, 1);
  state.deviceId.value = "device-a"; await flush();
  assert.equal(calls, 2); assert.equal(state.git.status.value?.branch, "main");
});

test("规范化相同目录不刷新；批量更新 device/path 只请求最终身份", async t => {
  const env = environment(t); const calls: string[][] = [];
  const state = env.setup(async (device, path) => { calls.push([device, path]); return facts({ device_id: device, path }); });
  await flush(); const confirmed = state.git.status.value;
  state.path.value = " /repo  "; await flush();
  assert.equal(calls.length, 1); assert.equal(state.git.status.value, confirmed);
  state.deviceId.value = "device-b"; state.path.value = "/new"; await flush();
  assert.deepEqual(calls, [["device-a", "/repo"], ["device-b", "/new"]]);
});

test("读取失败和 unavailable 不冒充成功，not_repo 移除徽标，恢复后使用真实读数", async t => {
  const env = environment(t); t.mock.method(console, "error", () => {});
  let next: api.WorkspaceGitStatus | Error = new Error("offline");
  const state = env.setup(async () => { if (next instanceof Error) throw next; return next; });
  await flush(); assert.equal(state.git.status.value, null); assert.equal(state.git.loading.value, false);
  next = facts({ state: "unavailable", reason: "device offline" }); state.git.refresh(); await flush();
  assert.equal(state.git.status.value?.state, "unavailable", "保留设备返回的不可用事实，界面才能展示真实原因");
  assert.equal(state.git.status.value?.reason, "device offline");
  next = facts({ changed: null }); state.git.refresh(); await flush();
  const confirmed = state.git.status.value;
  next = new Error("disconnected"); state.git.refresh(); await flush();
  assert.equal(state.git.status.value, confirmed); assert.equal(state.git.loading.value, false);
  next = facts({ state: "unavailable", reason: "device offline" }); state.git.refresh(); await flush();
  assert.equal(state.git.status.value, confirmed); assert.equal(state.git.loading.value, false);
  assert.equal(state.git.status.value?.changed, null, "失败不伪造干净工作树");
  next = facts({ state: "not_repo" }); state.git.refresh(); await flush();
  assert.equal(state.git.status.value?.state, "not_repo");
  assert.equal(workspaceGitBadgeView(state.git.status.value), null);
  next = facts({ branch: "recovered", changed: 7 }); state.git.refresh(); await flush();
  assert.equal(state.git.status.value?.branch, "recovered"); assert.equal(state.git.status.value?.changed, 7);
});

test("账号切换清除事实，旧读取与卸载后的响应不得恢复；卸载释放轮询与监听", async t => {
  const env = environment(t);
  adoptUserScope("git-owner-a");
  const requests: ReturnType<typeof deferred<api.WorkspaceGitStatus>>[] = [];
  const state = env.setup(async () => { const gate = deferred<api.WorkspaceGitStatus>(); requests.push(gate); return gate.promise; });
  requests[0].resolve(facts()); await flush();
  state.git.refresh(); adoptUserScope("git-owner-b");
  assert.equal(state.git.status.value, null);
  state.git.refresh();
  requests[1].resolve(facts({ branch: "private-a" })); await flush();
  assert.equal(state.git.status.value, null); assert.equal(state.git.loading.value, true);
  state.unmount(); assert.equal(env.timers.size, 0);
  requests[2].resolve(facts({ branch: "late-b" })); await flush();
  assert.equal(state.git.status.value, null); assert.equal(state.git.loading.value, false);
  env.window.dispatchEvent(new Event("focus")); env.document.dispatchEvent(new Event("visibilitychange"));
  state.git.refresh(); assert.equal(requests.length, 3);
});

test("相同 device/path 的引擎切换也清除事实并围住旧连接响应", async t => {
  const env = environment(t);
  adoptUserScope("git-engine-owner");
  const first = createEngineConnectionFixture("git-engine-owner");
  const second = { ...first, connection_id: "second-engine", product_id: "second-product" };
  t.mock.method(api.engineConnections, "list", async () => ({ connections: [first, second] }));
  const directory = await loadEngineDirectory();
  directory.select(first.connection_id);
  leaveEngineSession(true);
  t.after(() => leaveEngineSession());
  const requests: ReturnType<typeof deferred<api.WorkspaceGitStatus>>[] = [];
  const state = env.setup(async () => { const gate = deferred<api.WorkspaceGitStatus>(); requests.push(gate); return gate.promise; });
  requests[0].resolve(facts()); await flush();
  state.git.refresh();
  directory.select(second.connection_id);
  assert.equal(state.git.status.value, null);
  await flush();
  assert.equal(requests.length, 3, "切换引擎后同一设备和目录也立即请求");
  requests[1].resolve(facts({ branch: "old-engine" })); await flush();
  assert.equal(state.git.status.value, null); assert.equal(state.git.loading.value, true);
  requests[2].resolve(facts({ branch: "new-engine" })); await flush();
  assert.equal(state.git.status.value?.branch, "new-engine");
});

function component(file: string, imports: Record<string, unknown> = {}): Vue.Component {
  const { descriptor } = parse(readFileSync(new URL('../src/components/' + file, import.meta.url), 'utf8'));
  const compiled = transformSync(compileScript(descriptor, { id: 'workspace-git-test', inlineTemplate: true }).content,
    { loader: 'ts', format: 'cjs' });
  const modules: Record<string, unknown> = { vue: Vue, ...imports };
  const module = { exports: {} as { default: Vue.Component } };
  new Function('require', 'module', 'exports', compiled.code)((name: string) => {
    assert.ok(name in modules, 'Unexpected import ' + name); return modules[name];
  }, module, module.exports);
  return module.exports.default;
}

function mountDirectory(env: ReturnType<typeof environment>, props: { path: string; busy: boolean }) {
  const icon = { __esModule: true, default: Vue.defineComponent({ setup: () => () => Vue.h('svg') }) };
  const Directory = component('chat/ProjectDirectoryGit.vue', {
    './ChatIcon.vue': icon, '../common/DeviceTypeIcon.vue': icon,
    '../common/TailPath.vue': { __esModule: true, default: component('common/TailPath.vue') },
    '../../composables/useLocale': { t: translate }, '../../composables/useWorkspaceGit': { useWorkspaceGit },
    './workspaceGitView': { workspaceGitBadgeView },
  });
  return env.mount(Vue.defineComponent({ setup: () => () => Vue.h(Directory, {
    directory: { id: 'workspace', device_id: 'device-a', path: props.path, name: 'Project' },
    deviceName: 'Device', devicePresence: 'online', deviceStatus: 'online', primary: true, busy: props.busy,
  }) }));
}

test('项目目录保留 POSIX、Windows 和 Unicode 路径原文、完整 title 与 LTR 隔离语义', async t => {
  const env = environment(t);
  const branch = 'feature/very-long-branch-without-spaces/项目-α/repo-final';
  t.mock.method(api.git, 'status', async (_, path) => facts({ repo_root: path, branch, upstream: 'origin/' + branch }));
  const props = Vue.reactive({ path: '', busy: false });
  const mounted = mountDirectory(env, props);
  for (const root of ['/Users/example/very-long-parent/workspaces/project/repo-final',
    'C:\\Users\\example\\very-long-parent\\workspaces\\project\\repo-final', '/用户/项目-α/документы/仓库-final']) {
    props.path = root; await flush();
    const spans = findAll(mounted.root, 'span');
    assert.ok(spans.some(span => text(span) === branch && String(span.props.title).includes('origin/' + branch)));
    const path = spans.find(span => span.props.title === root)!;
    assert.ok(path);
    assert.equal(text(path), root);
    assert.ok(path.children.some(child => child.props.dir === 'ltr' && text(child) === root));
  }
});

test('项目目录刷新时保留上一次分支，原位更新，切换目录立即清除', async t => {
  const env = environment(t);
  let next = deferred<api.WorkspaceGitStatus>();
  t.mock.method(api.git, 'status', async () => next.promise);
  const props = Vue.reactive({ path: '/repo', busy: true });
  const mounted = mountDirectory(env, props);
  const branch = () => findAll(mounted.root, 'span').find(span => span.props.title?.includes('origin/main'));
  assert.equal(branch(), undefined);
  next.resolve(facts()); await flush();
  const initial = branch(); assert.ok(initial); assert.match(text(initial), /main/);
  next = deferred<api.WorkspaceGitStatus>(); props.busy = false; await flush();
  assert.equal(branch(), initial);
  next.resolve(facts({ branch: 'next', changed: 8 })); await flush();
  assert.equal(branch(), initial); assert.match(text(initial), /next/);
  next = deferred<api.WorkspaceGitStatus>(); props.path = '/other'; await flush();
  assert.equal(branch(), undefined);
});
