import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as locale from "../src/composables/useLocale";
import * as deviceDisplay from "../src/utils/deviceDisplay";
import type { ProjectItem, WorkspaceEntry } from "../src/api";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { descriptor } = parse(readFileSync(new URL("../src/components/chat/DeviceWorkspaceBar.vue", import.meta.url), "utf8"));
const compiled = transformSync(compileScript(descriptor, { id: "device-workspace-bar", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });
const workspaces: WorkspaceEntry[] = [
  { id: "one", name: "产品", device_id: "local", path: "/repo/product" },
  { id: "two", name: "引擎", device_id: "remote", path: "/repo/engine" },
  { id: "off", name: "离线目录", device_id: "offline", path: "/repo/offline" },
  { id: "unknown", name: "未知目录", device_id: "unknown", path: "/repo/unknown" },
];
const projects = Vue.ref([
  { id: "project", title: "Anywhere", workspaces },
  { id: "other", title: "Other", workspaces: [workspaces[1]] },
  { id: "empty", title: "Empty", workspaces: [] },
]);
let store: any;
let projectFailure = false, deviceFailure = false;
const localTransport = Vue.ref<"connecting" | "ready" | "error" | undefined>();
let calls: string[] = [];
let projectSelections: Array<{ id: string; preferPrimary?: boolean }> = [];
let saveProject!: (project: ProjectItem, changes?: { primaryChanged: boolean }) => void;
const projectDialog = Vue.defineComponent({
  props: ["modelValue", "project"], emits: ["saved", "update:modelValue"],
  setup(_, { emit }) {
    saveProject = (project, changes) => emit("saved", project, changes);
    return () => null;
  },
});
const filePicker = Vue.defineComponent({ setup: () => () => Vue.h("div", { "data-file-picker": true }) });
const dialog = Vue.defineComponent({ props: ["modelValue"], setup: (props, { slots }) => () =>
  props.modelValue ? Vue.h("div", slots.default?.()) : null,
});
const icons = Object.fromEntries(["ArrowDown", "Check", "Edit", "Folder", "FolderOpened", "Plus"].map(name => [
  name, Vue.defineComponent({ setup: () => () => Vue.h("i", { "data-icon": name }) }),
]));
const catalog = {
  items: projects, loading: Vue.ref(false),
  get: async () => { calls.push("projects"); if (projectFailure) throw new Error("catalog unavailable"); return projects.value; },
};
const modules: Record<string, unknown> = {
  vue: Vue,
  "../../icons/element": icons,
  "../../stores/app": { useAppStore: () => store },
  "../../caches/resources": { projectsCache: catalog, projectCatalogFor: () => catalog },
  "../../services/projectScope": {
    captureProjectScope: () => ({ current: () => true }),
    selectedProjectScopeKey: Vue.ref("fixture-project-scope"),
    sessionProjectScope: () => ({ connection_id: "fixture-engine" }),
  },
  "../../caches/devices": {
    getDevicePresence: (id: string) => id === "local" ? "enabled" : id === "offline" ? "offline" : id === "unknown" ? "unknown" : "online",
    currentEngineDeviceTransport: (id: string) => id === "local" && localTransport.value ? { kind: "websocket", state: localTransport.value } : undefined,
    isEngineDeviceUnavailable: (id: string) => id === "offline" || id === "unknown" || (id === "local" && !!localTransport.value && localTransport.value !== "ready"),
    devicePresenceLabelKey: (id: string) => `settings.devices.status.${id === "local" ? "enabled" : id === "offline" ? "offline" : id === "unknown" ? "unknown" : "online"}`,
    deviceStatusLabelKey: (id: string) => id === "local" && localTransport.value
      ? `settings.devices.status.${localTransport.value === "ready" ? "enabled" : localTransport.value === "connecting" ? "connecting" : "connectionFailed"}`
      : `settings.devices.status.${id === "local" ? "enabled" : id === "offline" ? "offline" : id === "unknown" ? "unknown" : "online"}`,
  },
  "../../utils/userScope": { userScopeVersion: () => 1, onUserScopeReset: () => () => {} },
  "../../composables/useLocale": locale,
  "../../utils/deviceDisplay": deviceDisplay,
  "../common/DeviceTypeIcon.vue": Vue.defineComponent({
    props: ["type"], setup: props => () => Vue.h("svg", { "data-device-type": props.type, "aria-hidden": "true" }),
  }),
  "../common/FilePicker.vue": filePicker,
  "./ProjectDialog.vue": projectDialog,
};
const component = { exports: {} as { default: Vue.Component } };
new Function("require", "module", "exports", compiled.code)((name: string) => {
  if (!(name in modules)) throw new Error(`Unexpected module ${name}`);
  return modules[name];
}, component, component.exports);

type Host = { tag: string; children: Host[]; parent: Host | null; props: Record<string, any>; text: string; focus(): void };
const node = (tag = ""): Host => ({ tag, children: [], parent: null, props: {}, text: "", focus() {} });
const renderer = Vue.createRenderer<Host, Host>({
  createElement: node, createText: text => ({ ...node(), text }), createComment: () => node(),
  setText: (el, value) => { el.text = value; }, setElementText: (el, value) => { el.text = value; },
  patchProp: (el, key, _, value) => { el.props[key] = value; },
  insert: (el, parent, anchor) => {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1);
    el.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, el);
  },
  remove: el => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); },
  parentNode: el => el.parent, nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
});
const text = (host: Host): string => host.text + host.children.map(text).join("");
const all = (host: Host, predicate: (item: Host) => boolean): Host[] => [
  ...(predicate(host) ? [host] : []), ...host.children.flatMap(child => all(child, predicate)),
];
const find = (host: Host, predicate: (item: Host) => boolean): Host => {
  const result = all(host, predicate)[0]; assert.ok(result, "expected a matching rendered element"); return result;
};
const button = (root: Host, label: string) => find(root, item => item.tag === "button" && item.props["aria-label"] === label);
const option = (root: Host, label: string) => find(root, item => item.tag === "button" && item.props["aria-pressed"] !== undefined && text(item).includes(label));
const selected = (item: Host, value: boolean) => {
  assert.equal(item.props["aria-pressed"], value);
  assert.equal(String(item.props.class).split(" ").includes("active"), value, "selection has the same visual and accessible state");
};
const noChecks = (root: Host) => assert.equal(all(root, item => item.props["data-icon"] === "Check").length, 0, "selection uses highlight without checkmarks");
async function flush() { for (let index = 0; index < 5; index++) { await Promise.resolve(); await Vue.nextTick(); } }
// Only the external popover is stubbed: the real SFC owns all labels, selection and emitted events.
let popoverMounts = 0;
const popover = Vue.defineComponent({
  props: ["visible", "disabled"], emits: ["update:visible", "before-enter"],
  setup(props, { slots, emit }) {
    popoverMounts++;
    return () => Vue.h("div", {}, [
      ...(slots.reference?.() ?? []).map(reference => Vue.cloneVNode(reference, { onClick: () => {
        if (props.disabled) return;
        if (!props.visible) emit("before-enter");
        emit("update:visible", !props.visible);
      } })),
      props.visible ? slots.default?.() : null,
    ]);
  },
});
function mount(props: Record<string, unknown> = {}, independent = false, sessionId: string | null = null) {
  calls = []; projectSelections = []; projectFailure = false; deviceFailure = false; popoverMounts = 0;
  store = Vue.reactive({
    currentDeviceId: "local", standaloneDeviceId: "local", currentSessionId: sessionId, currentProjectId: independent ? null : "project",
    currentWorkspace: "/repo/product", currentWorkspaceId: "one", sessionWorkspaces: [...workspaces], isSessionIndependent: independent,
    get hasSessionProject(): boolean { return !!store.currentSessionId && !!store.currentProjectId; },
    get workspaceChoices(): WorkspaceEntry[] {
      return store.hasSessionProject ? projects.value.find(item => item.id === store.currentProjectId)?.workspaces ?? [] : store.sessionWorkspaces;
    },
    nextProjectWorkspace: sessionId && !independent ? workspaces[0] : undefined,
    workspacePending: false,
    deviceCatalog: [
      { device_id: "local", name: "Local", type: "local" }, { device_id: "remote", name: "Remote", type: "http" }, { device_id: "offline", name: "Offline", type: "http" },
    ], managedDevices: [], standaloneDeviceOptions: [ { device_id: "local" }, { device_id: "remote" }, { device_id: "offline" }, { device_id: "unknown" } ],
    refreshDeviceStatus: async () => { calls.push("presence"); },
    loadDevices: async () => { calls.push("devices"); if (deviceFailure) throw new Error("devices unavailable"); },
    canSelectProject: (project: ProjectItem) => store.standaloneDeviceOptions.some((device: { device_id: string }) => device.device_id === project.workspaces[0]?.device_id),
    selectProject: (project: any, options?: { preferPrimary?: boolean }) => {
      if (!store.canSelectProject(project)) return false;
      calls.push(`project:${project.id}`); projectSelections.push({ id: project.id, preferPrimary: options?.preferPrimary });
      store.currentProjectId = project.id; store.isSessionIndependent = false;
      return true;
    },
    rememberProjectPrimary: (project: any) => { calls.push(`primary:${project.id}`); },
    setActiveWorkspace: (id: string) => {
      calls.push(`workspace:${id}`);
      if (store.hasSessionProject) {
        store.nextProjectWorkspace = store.workspaceChoices.find((workspace: WorkspaceEntry) => workspace.id === id);
        store.workspacePending = true;
      } else {
        store.currentWorkspaceId = id;
      }
    },
    selectStandaloneDevice: (id: string) => { calls.push(`device:${id}`); store.standaloneDeviceId = id; store.currentDeviceId = id; store.currentProjectId = null; store.isSessionIndependent = true; },
  });
  const reactiveProps = Vue.reactive(props);
  const bar = Vue.ref<{ openFilePicker(): void } | null>(null);
  const app = renderer.createApp({ setup: () => () => Vue.h(component.exports.default, { ...reactiveProps, ref: bar }) });
  app.config.globalProperties.$t = locale.t;
  app.component("el-popover", popover);
  app.component("el-icon", Vue.defineComponent({ setup: (_, { attrs, slots }) => () => Vue.h("span", attrs, slots.default?.()) }));
  app.component("el-dialog", dialog);
  const root = node(); app.mount(root);
  return { root, app, props: reactiveProps, bar };
}

test("readOnly controlledWorkspace复用主目录chip但只渲染span，无popover/caret/button且不请求项目设备", async () => {
  const updates: string[] = [], path = "/Users/fixture/完整目录/a-very-long-child-workspace";
  const mounted = mount({ readOnly: true, controlledWorkspace: true, workspaceBindings: [
    { id: "current", device_id: "remote", path, name: "子代理声明目录名" },
  ], activeWorkspaceId: "current", "onUpdate:workspace": (id: string) => updates.push(id) });
  try {
    await flush();
    const chip = find(mounted.root, item => String(item.props.class).split(/\s+/).includes("dw-directory-chip"));
    assert.equal(chip.tag, "span"); assert.ok(String(chip.props.class).split(/\s+/).includes("is-static"));
    assert.equal(text(chip), "子代理声明目录名"); assert.equal(chip.props.title, path);
    assert.ok(all(chip, item => ["Folder", "FolderOpened"].includes(item.props["data-icon"])).length);
    assert.equal(chip.props.onClick, undefined); assert.equal(chip.props.role, undefined); assert.equal(chip.props.tabindex, undefined);
    assert.equal(chip.props["aria-haspopup"], undefined); assert.equal(chip.props["aria-expanded"], undefined);
    assert.equal(all(mounted.root, item => item.tag === "button" || item.props.role === "dialog" || String(item.props.class).split(/\s+/).includes("dw-caret")).length, 0);
    assert.equal(popoverMounts, 0, "只读不能仅禁用popover，根本不应挂载选择器");
    assert.deepEqual(calls, [], "onMounted readOnly不加载项目、设备或presence");
    store.currentWorkspace = "/parent/changed"; store.currentDeviceId = "local"; store.currentProjectId = "other"; await flush();
    assert.equal(text(chip), "子代理声明目录名"); assert.equal(chip.props.title, path);
    assert.deepEqual(updates, []); assert.deepEqual(calls, []);
  } finally { mounted.app.unmount(); }
});

test("readOnly主目录只显示匹配active ID的受控目录，无name回退basename且不修改父store", async () => {
  const unrelated = { id: "unrelated", device_id: "parent", path: "/parent/unrelated", name: "不可借用的目录" };
  const mounted = mount({ readOnly: true, controlledWorkspace: true, workspaceBindings: [unrelated], activeWorkspaceId: "current" });
  const chip = () => find(mounted.root, item => String(item.props.class).split(/\s+/).includes("dw-directory-chip"));
  const fallback = locale.t("chat.deviceBar.currentDirectoryFallback");
  try {
    const original = { path: store.currentWorkspace, device: store.currentDeviceId, active: store.currentWorkspaceId };
    await flush();
    assert.equal(text(chip()), fallback); assert.equal(chip().props.title, fallback);
    for (const [path, name] of [["/work/child/nested", "nested"], ["/work/中文目录/", "中文目录"], ["C:\\repo\\child", "child"]]) {
      mounted.props.workspaceBindings = [unrelated, { id: "current", device_id: "remote-child", path }]; await flush();
      assert.equal(chip().tag, "span"); assert.equal(text(chip()), name); assert.equal(chip().props.title, path);
    }
    mounted.props.activeWorkspaceId = "missing"; await flush();
    assert.equal(text(chip()), fallback); assert.equal(chip().props.title, fallback);
    assert.deepEqual({ path: store.currentWorkspace, device: store.currentDeviceId, active: store.currentWorkspaceId }, original);
    assert.deepEqual(calls, []); assert.equal(popoverMounts, 0);
  } finally { mounted.app.unmount(); }
});

test("readOnly拒绝openFilePicker，恢复可编辑也不会出现先前跳过的选择请求", async () => {
  const mounted = mount({ readOnly: true });
  const pickers = () => all(mounted.root, item => item.props["data-file-picker"] === true);
  try {
    assert.ok(mounted.bar.value);
    mounted.bar.value.openFilePicker(); await flush();
    assert.equal(pickers().length, 0);
    mounted.props.readOnly = false; await flush();
    assert.equal(pickers().length, 0, "只读时调用不能留下隐藏的待处理请求");
    mounted.bar.value.openFilePicker(); await flush();
    assert.equal(pickers().length, 1, "可编辑模式仍支持由宿主打开选择器");
  } finally { mounted.app.unmount(); }
});

test("entry 仅选择项目，默认 compact 与锁定项目仍使用原目录菜单", async () => {
  const entry = mount({ variant: "entry" });
  try {
    await flush();
    const project = button(entry.root, locale.t("chat.deviceBar.chooseProjectAria", { name: "Anywhere" }));
    assert.equal(project.props["aria-expanded"], false);
    assert.ok(all(project, item => item.props["data-icon"] === "ArrowDown").length);
    assert.ok(all(project, item => item.props["data-icon"] === "Folder").length);
    assert.equal(all(entry.root, item => item.props["aria-label"] === locale.t("chat.deviceBar.switchDirectoryAria", { name: "产品" })).length, 0);
    project.props.onClick(); await flush();
    assert.equal(text(find(entry.root, item => item.tag === "h3")), locale.t("chat.deviceBar.switchProjectTitle"));
    selected(option(entry.root, "Anywhere"), true); selected(option(entry.root, "Other"), false);
    assert.equal(option(entry.root, "Empty").props.disabled, true); noChecks(entry.root);
    entry.bar.value?.openFilePicker(); await flush();
    assert.ok(find(entry.root, item => item.props["data-file-picker"] === true));
  } finally { entry.app.unmount(); }
  const compact = mount({ lockProject: true }, false, "session");
  try {
    await flush();
    const project = button(compact.root, locale.t("chat.deviceBar.currentProjectAria", { name: "Anywhere" }));
    assert.equal(project.props["aria-haspopup"], undefined);
    assert.equal(all(project, item => item.props["data-icon"] === "ArrowDown").length, 0);
    assert.equal(all(compact.root, item => String(item.props.class).includes("device-workspace-bar--entry")).length, 0);
    assert.equal(all(compact.root, item => String(item.props.class).includes("dw-chip-divider")).length, 1);
    button(compact.root, locale.t("chat.deviceBar.switchDirectoryAria", { name: "产品" })).props.onClick(); await flush();
    assert.equal(all(compact.root, item => item.props["aria-label"] === locale.t("chat.deviceBar.chooseDevice")).length, 0);
    selected(option(compact.root, "产品"), true); selected(option(compact.root, "引擎"), false); noChecks(compact.root);
    assert.equal(option(compact.root, "离线目录").props.disabled, true);
    assert.equal(text(find(compact.root, item => item.tag === "h3")), locale.t("chat.deviceBar.switchWorkspaceTitle"));
    assert.equal(text(compact.root).includes(locale.t("chat.deviceBar.currentDirectory")), false);
    assert.equal(text(compact.root).includes(locale.t("settings.devices.status.enabled")), false);
    assert.ok(all(option(compact.root, "产品"), item => item.props["data-device-type"] === "local").length);
    assert.ok(all(option(compact.root, "引擎"), item => item.props["data-device-type"] === "http").length);
    assert.equal(find(option(compact.root, "引擎"), item => item.props.role === "img").props["aria-label"], locale.t("settings.devices.status.online"));
    assert.ok(String(find(option(compact.root, "未知目录"), item => item.props.role === "img").props.class).includes("dot-unknown"));
    assert.equal(option(compact.root, "未知目录").props.disabled, true);
    option(compact.root, "离线目录").props.onClick(); assert.equal(calls.includes("workspace:off"), false);
    option(compact.root, "引擎").props.onClick(); await flush();
    assert.ok(calls.includes("workspace:two")); assert.equal(calls.some(call => call.startsWith("device:")), false);
  } finally { compact.app.unmount(); }
});

test("controlledWorkspace 共用目录展示、离线守卫和受控选择事件", async () => {
  const updates: string[] = [];
  const mounted = mount({ variant: "entry", controlledWorkspace: true, workspaceBindings: workspaces, activeWorkspaceId: "one", "onUpdate:workspace": (id: string) => updates.push(id) });
  try {
    await flush();
    const trigger = button(mounted.root, locale.t("chat.deviceBar.switchDirectoryAria", { name: "产品" }));
    assert.equal(trigger.props.title, "/repo/product");
    assert.ok(all(trigger, item => item.props["data-icon"] === "FolderOpened").length);
    trigger.props.onClick(); await flush();
    selected(option(mounted.root, "产品"), true); selected(option(mounted.root, "引擎"), false); noChecks(mounted.root);
    assert.equal(option(mounted.root, "离线目录").props.title, "/repo/offline");
    assert.equal(option(mounted.root, "离线目录").props.disabled, true);
    assert.equal(text(find(mounted.root, item => item.tag === "h3")), locale.t("chat.deviceBar.switchWorkspaceTitle"));
    assert.equal(text(mounted.root).includes(locale.t("chat.deviceBar.currentDirectory")), false);
    assert.equal(text(mounted.root).includes(locale.t("settings.devices.status.enabled")), false);
    assert.ok(all(option(mounted.root, "产品"), item => item.props["data-device-type"] === "local").length);
    assert.ok(String(find(option(mounted.root, "产品"), item => item.props.role === "img").props.class).includes("dot-enabled"));
    assert.ok(String(find(option(mounted.root, "离线目录"), item => item.props.role === "img").props.class).includes("dot-offline"));
    assert.equal(find(option(mounted.root, "离线目录"), item => item.props.role === "img").props["aria-label"], locale.t("settings.devices.status.offline"));
    option(mounted.root, "离线目录").props.onClick(); assert.deepEqual(updates, []);
    option(mounted.root, "引擎").props.onClick(); await flush(); assert.deepEqual(updates, ["two"]);
    mounted.props.activeWorkspaceId = "two"; await flush();
    const changed = button(mounted.root, locale.t("chat.deviceBar.switchDirectoryAria", { name: "引擎" }));
    assert.equal(changed.props["aria-expanded"], false); changed.props.onClick(); await flush();
    selected(option(mounted.root, "引擎"), true);
    assert.equal(calls.some(call => /^(device|workspace|project):/.test(call)), false);
  } finally { mounted.app.unmount(); }
});

test("standalone 设备入口是可聚焦按钮，展开状态、选中高亮与离线守卫保持一致", async () => {
  const updates: string[] = [];
  const mounted = mount({ "onUpdate:device": (id: string) => updates.push(id) }, true);
  try {
    await flush();
    const project = button(mounted.root, locale.t("chat.deviceBar.chooseProjectAria", { name: `Local · ${locale.t("chat.deviceBar.standaloneWorkspace")}` }));
    project.props.onClick(); await flush();
    selected(button(mounted.root, `Local · ${locale.t("chat.deviceBar.standaloneWorkspace")}`), true);
    const device = button(mounted.root, locale.t("chat.deviceBar.chooseDeviceAria", { name: "Local" }));
    assert.equal(device.props.type, "button"); assert.equal(device.props.tabindex, undefined);
    assert.equal(device.props["aria-haspopup"], "dialog"); assert.equal(device.props["aria-expanded"], false);
    assert.ok(all(device, item => String(item.props.class).includes("dw-status-dot")).length);
    assert.ok(all(device, item => item.props["data-icon"] === "ArrowDown").length);
    device.props.onClick(); await flush(); assert.equal(device.props["aria-expanded"], true);
    const chooser = find(mounted.root, item => item.props.role === "dialog" && item.props["aria-label"] === locale.t("chat.deviceBar.chooseDevice"));
    selected(option(chooser, "Local"), true); selected(option(chooser, "Remote"), false); noChecks(mounted.root);
    assert.equal(text(chooser).includes(locale.t("chat.deviceBar.chooseDevice")), false);
    assert.equal(text(chooser).includes(locale.t("settings.devices.status.enabled")), false);
    assert.ok(all(option(chooser, "Local"), item => item.props["data-device-type"] === "local").length);
    assert.equal(find(option(chooser, "Local"), item => item.props.role === "img").props["aria-label"], locale.t("settings.devices.status.enabled"));
    assert.equal(option(chooser, "Offline").props.disabled, true);
    assert.match(text(option(chooser, "Offline")), new RegExp(locale.t("settings.devices.status.offline")));
    option(chooser, "Offline").props.onClick(); assert.deepEqual(updates, []);
    device.props.onKeydown({ key: "Escape", stopPropagation() {}, preventDefault() {} }); await flush();
    assert.equal(device.props["aria-expanded"], false);
    device.props.onClick(); await flush();
    option(find(mounted.root, item => item.props.role === "dialog" && item.props["aria-label"] === locale.t("chat.deviceBar.chooseDevice")), "Remote").props.onClick();
    await flush(); assert.deepEqual(updates, ["remote"]); assert.equal(store.isSessionIndependent, true);
    assert.equal(project.props["aria-expanded"], false);
  } finally { mounted.app.unmount(); }
});

test("本机设备保留原标签和图标，通道状态只以连接状态显示并控制可用性，不暴露传输方式", async () => {
  const mounted = mount({}, true);
  try {
    await flush();
    button(mounted.root, locale.t("chat.deviceBar.chooseProjectAria", { name: `Local · ${locale.t("chat.deviceBar.standaloneWorkspace")}` })).props.onClick();
    await flush();
    button(mounted.root, locale.t("chat.deviceBar.chooseDeviceAria", { name: "Local" })).props.onClick();
    await flush();
    const chooser = find(mounted.root, item => item.props.role === "dialog" && item.props["aria-label"] === locale.t("chat.deviceBar.chooseDevice"));
    for (const state of ["connecting", "ready", "error", undefined] as const) {
      localTransport.value = state;
      await flush();
      const local = option(chooser, "Local"), remote = option(chooser, "Remote");
      assert.ok(all(local, item => item.props["data-device-type"] === "local").length);
      assert.equal(local.props.disabled, state !== undefined && state !== "ready");
      assert.equal(remote.props.disabled, false);
      assert.doesNotMatch(text(mounted.root), /WebSocket/);
      const dot = find(local, item => item.props.role === "img");
      const detail = all(local, item => String(item.props.class).split(/\s+/).includes("dw-option-detail"))[0];
      // A ready device is plain: no status line at all, and the dot reads as the ordinary enabled state.
      assert.equal(dot.props["aria-label"], locale.t(state === "connecting" ? "settings.devices.status.connecting"
        : state === "error" ? "settings.devices.status.connectionFailed" : "settings.devices.status.enabled"));
      if (state && state !== "ready") assert.equal(text(detail), locale.t(`settings.devices.status.${state === "connecting" ? "connecting" : "connectionFailed"}`));
      else assert.equal(detail, undefined, "a usable device carries no status line");
    }
    const projectChip = button(mounted.root, locale.t("chat.deviceBar.chooseProjectAria", { name: `Local · ${locale.t("chat.deviceBar.standaloneWorkspace")}` }));
    localTransport.value = "ready"; await flush();
    assert.doesNotMatch(text(projectChip), /WebSocket/);
  } finally { localTransport.value = undefined; mounted.app.unmount(); }
});

test("无项目选择保留原生按钮，设备入口不触发选择且离线状态拒绝选择", async () => {
  const updates: string[] = [];
  const mounted = mount({ "onUpdate:device": (id: string) => updates.push(id) });
  try {
    await flush();
    button(mounted.root, locale.t("chat.deviceBar.chooseProjectAria", { name: "Anywhere" })).props.onClick(); await flush();
    const device = button(mounted.root, locale.t("chat.deviceBar.chooseDeviceAria", { name: "Local" }));
    device.props.onClick(); await flush();
    assert.deepEqual(updates, []); assert.equal(store.currentProjectId, "project");
    const choice = button(mounted.root, `Local · ${locale.t("chat.deviceBar.standaloneWorkspace")}`);
    assert.equal(choice.tag, "button"); assert.equal(choice.props.type, "button");
    choice.props.onClick(); await flush();
    assert.deepEqual(updates, ["local"]); assert.equal(store.currentProjectId, null);
    button(mounted.root, locale.t("chat.deviceBar.chooseProjectAria", { name: `Local · ${locale.t("chat.deviceBar.standaloneWorkspace")}` })).props.onClick(); await flush();
    store.standaloneDeviceId = "offline"; await flush();
    const offline = button(mounted.root, `Offline · ${locale.t("chat.deviceBar.standaloneWorkspace")}`);
    assert.equal(offline.props.disabled, true);
    offline.props.onClick(); await flush(); assert.deepEqual(updates, ["local"], "disabled selection cannot change the binding");
  } finally { mounted.app.unmount(); }
});

test("长设备名下设备选择和无项目仍为各自命名的独立按钮", async () => {
  const updates: string[] = [];
  const mounted = mount({ "onUpdate:device": (id: string) => updates.push(id) }, true);
  try {
    const name = "A very long remote workstation name with spaces";
    store.deviceCatalog[0].name = name;
    await flush();
    button(mounted.root, locale.t("chat.deviceBar.chooseProjectAria", { name: `${name} · ${locale.t("chat.deviceBar.standaloneWorkspace")}` })).props.onClick(); await flush();
    const chooser = button(mounted.root, locale.t("chat.deviceBar.chooseDeviceAria", { name }));
    const standalone = button(mounted.root, `${name} · ${locale.t("chat.deviceBar.standaloneWorkspace")}`);
    assert.notEqual(chooser, standalone);
    assert.equal(text(chooser), name);
    assert.equal(text(standalone), locale.t("chat.deviceBar.standaloneWorkspace"));
    chooser.props.onClick(); await flush();
    assert.deepEqual(updates, []); assert.equal(chooser.props["aria-expanded"], true);
    standalone.props.onClick(); await flush();
    assert.deepEqual(updates, ["local"]);
    assert.equal(store.isSessionIndependent, true);
  } finally { mounted.app.unmount(); }
});

test("两种目录来源均按设备、目录名、完整路径顺序展示，不预先缩短路径", async () => {
  const path = "/Users/fixture/Projects/Anywhere/a-very-long-workspace-path";
  const workspace = { id: "long", name: "长目录名称", device_id: "remote", path };
  for (const controlledWorkspace of [false, true]) {
    const mounted = mount({ controlledWorkspace, workspaceBindings: [workspace], activeWorkspaceId: "long" });
    try {
      if (!controlledWorkspace) {
        store.sessionWorkspaces = [workspace]; store.currentWorkspaceId = "long"; store.currentWorkspace = path;
      }
      await flush();
      button(mounted.root, locale.t("chat.deviceBar.switchDirectoryAria", { name: "长目录名称" })).props.onClick(); await flush();
      const row = option(mounted.root, "长目录名称");
      assert.equal(text(row), `Remote长目录名称${path}`);
      assert.equal(row.props.title, path);
      const pathLabel = find(row, item => item.tag === "span" && text(item) === path);
      assert.equal(pathLabel.props.title, path);
      assert.equal(pathLabel.props.dir, "rtl");
      assert.ok(pathLabel.children.some(child => child.props.dir === "ltr" && text(child) === path));
      assert.equal(find(row, item => item.props.role === "img").props["aria-label"], locale.t("settings.devices.status.online"));
      selected(row, true); noChecks(mounted.root);
    } finally { mounted.app.unmount(); }
  }
});

test("首页保存当前项目只在显式主目录修改时优先主目录；编辑其他项目只记默认值", async () => {
  const updates: string[] = [];
  const mounted = mount({ "onUpdate:project": (id: string) => updates.push(id) });
  try {
    store.currentSessionId = null; await flush();
    const project = projects.value[0] as ProjectItem;
    button(mounted.root, locale.t("chat.deviceBar.chooseProjectAria", { name: "Anywhere" })).props.onClick(); await flush();
    button(mounted.root, locale.t("chat.deviceBar.editProjectAria", { name: "Anywhere" })).props.onClick(); await flush();
    saveProject({ ...project, title: "Renamed" }, { primaryChanged: false }); await flush();
    assert.deepEqual(projectSelections, [{ id: "project", preferPrimary: false }]);
    assert.equal(calls.some(call => call.startsWith("primary:")), false);
    saveProject(project, { primaryChanged: true }); await flush();
    assert.deepEqual(projectSelections.at(-1), { id: "project", preferPrimary: true });
    assert.deepEqual(updates, ["project", "project"]);
    button(mounted.root, locale.t("chat.deviceBar.chooseProjectAria", { name: "Anywhere" })).props.onClick(); await flush();
    button(mounted.root, locale.t("chat.deviceBar.editProjectAria", { name: "Other" })).props.onClick(); await flush();
    const count = projectSelections.length;
    saveProject(projects.value[1] as ProjectItem, { primaryChanged: true }); await flush();
    assert.equal(projectSelections.length, count); assert.ok(calls.includes("primary:other"));
    assert.equal(store.currentProjectId, "project");
  } finally { mounted.app.unmount(); }
});

test("首页拒绝主目录不可用的项目，次目录在线也不会兜底，仍可进入编辑", async () => {
  const updates: string[] = [];
  const mounted = mount({ variant: "entry", "onUpdate:project": (id: string) => updates.push(id) });
  const original = projects.value;
  const incompatible = { ...original[1], workspaces: [{ ...workspaces[1], id: "ssh-workspace", device_id: "ssh" }, workspaces[1]] };
  const offline = { ...original[1], id: "offline-main", title: "Offline main", workspaces: [workspaces[2], workspaces[1]] };
  const ready = { ...original[1], id: "ready-main", title: "Ready main", workspaces: [workspaces[1], workspaces[2]] };
  try {
    projects.value = [original[0], incompatible, offline, ready];
    await flush();
    button(mounted.root, locale.t("chat.deviceBar.chooseProjectAria", { name: "Anywhere" })).props.onClick(); await flush();
    for (const label of ["Other", "Offline main"]) {
      const row = option(mounted.root, label);
      assert.equal(row.props.disabled, true);
      assert.ok(text(row).includes(locale.t("chat.deviceBar.primaryDirectoryUnavailable")));
      button(mounted.root, locale.t("chat.deviceBar.editProjectAria", { name: label }));
      row.props.onClick(); await flush();
      assert.deepEqual(updates, []);
    }
    const readyRow = option(mounted.root, "Ready main");
    assert.equal(readyRow.props.disabled, false);
    readyRow.props.onClick(); await flush();
    assert.deepEqual(updates, ["ready-main"]);
    assert.equal(store.currentProjectId, "ready-main");
  } finally { mounted.app.unmount(); projects.value = original; }
});

test("已有会话项目保存绝不覆盖绑定，目录重命名仅从缓存同步显示", async () => {
  const updates: string[] = [];
  const mounted = mount({ "onUpdate:project": (id: string) => updates.push(id) }, false, "session");
  const original = projects.value;
  try {
    await flush();
    button(mounted.root, locale.t("chat.deviceBar.chooseProjectAria", { name: "Anywhere" })).props.onClick(); await flush();
    button(mounted.root, locale.t("chat.deviceBar.editProjectAria", { name: "Anywhere" })).props.onClick(); await flush();
    const before = JSON.stringify({ sessionId: store.currentSessionId, projectId: store.currentProjectId,
      workspaces: store.sessionWorkspaces, active: store.currentWorkspaceId, path: store.currentWorkspace, device: store.currentDeviceId });
    const updated = { ...original[0], workspaces: original[0].workspaces.map(workspace => ({ ...workspace, name: `${workspace.name} renamed` })) };
    projects.value = [updated, ...original.slice(1)];
    saveProject(updated as ProjectItem, { primaryChanged: true }); await flush();
    assert.deepEqual(projectSelections, []); assert.deepEqual(updates, []); assert.ok(calls.includes("primary:project"));
    assert.equal(JSON.stringify({ sessionId: store.currentSessionId, projectId: store.currentProjectId,
      workspaces: store.sessionWorkspaces, active: store.currentWorkspaceId, path: store.currentWorkspace, device: store.currentDeviceId }), before);
    assert.ok(button(mounted.root, locale.t("chat.deviceBar.switchDirectoryAria", { name: "产品 renamed" })));
    saveProject(updated as ProjectItem, { primaryChanged: false }); await flush(); assert.deepEqual(projectSelections, []);
  } finally { mounted.app.unmount(); projects.value = original; }
});

test("项目会话点选立即回显目录和设备，失效后显示已应用目录", async () => {
  const mounted = mount({ lockProject: true, hideProject: true }, false, "session");
  const original = projects.value;
  const moved = { ...workspaces[0], name: "迁移后的产品目录", path: "/repo/moved" };
  const added = { id: "new", name: "新增目录", device_id: "remote", path: "/repo/new" };
  const trigger = (name = "产品") => button(mounted.root, locale.t("chat.deviceBar.switchDirectoryAria", { name }));
  try {
    projects.value = [{ ...original[0], workspaces: [moved, added] }, ...original.slice(1)];
    store.nextProjectWorkspace = undefined;
    await flush();
    assert.equal(trigger().props.title, "Local · /repo/product");
    trigger().props.onClick(); await flush();
    selected(option(mounted.root, moved.name), false);
    selected(option(mounted.root, added.name), false);
    assert.doesNotMatch(text(mounted.root), /\/repo\/engine/, "旧引擎清单不能为项目下拉补充候选");
    option(mounted.root, moved.name).props.onClick(); await flush();
    assert.ok(calls.includes("workspace:one"), "同 ID 不同路径也可显式重新选择");
    assert.equal(text(trigger(moved.name)), moved.name);
    assert.equal(trigger(moved.name).props.title, "Local · /repo/moved");
    trigger(moved.name).props.onClick(); await flush();
    selected(option(mounted.root, moved.name), true);
    selected(option(mounted.root, added.name), false);
    option(mounted.root, added.name).props.onClick(); await flush();
    assert.equal(text(trigger(added.name)), added.name);
    assert.equal(trigger(added.name).props.title, "Remote · /repo/new");
    find(trigger(added.name), item => item.props.title === `Remote · ${locale.t("settings.devices.status.online")}`);
    assert.equal(all(mounted.root, item => item.props.role === "status" || item.props.role === "alert").length, 0, "点选后不渲染额外提示");

    projects.value = [{ ...original[0], workspaces: [] }, ...original.slice(1)];
    store.nextProjectWorkspace = undefined;
    trigger(added.name).props.onClick(); await flush();
    assert.equal(trigger().props.title, "Local · /repo/product");
    assert.equal(all(mounted.root, item => item.props.role === "status" || item.props.role === "alert").length, 0, "不渲染任何常驻提示元素");
    assert.equal(all(mounted.root, item => item.tag === "button" && item.props["aria-pressed"] !== undefined).length, 0);
  } finally { mounted.app.unmount(); projects.value = original; }
});

test("loading 禁止打开入口，设备/项目加载失败仍可重试", async () => {
  const loading = mount({ loading: true, controlledWorkspace: true, workspaceBindings: workspaces, activeWorkspaceId: "one" });
  try {
    const trigger = button(loading.root, locale.t("chat.deviceBar.switchDirectoryAria", { name: "产品" }));
    assert.equal(trigger.props.disabled, true); trigger.props.onClick(); await flush(); assert.equal(trigger.props["aria-expanded"], false);
  } finally { loading.app.unmount(); }
  const failed = mount({}, true);
  try {
    await flush(); projectFailure = true; deviceFailure = true;
    button(failed.root, locale.t("chat.deviceBar.chooseProjectAria", { name: `Local · ${locale.t("chat.deviceBar.standaloneWorkspace")}` })).props.onClick(); await flush();
    let alerts = all(failed.root, item => item.props.role === "alert"); assert.equal(alerts.length, 1);
    projectFailure = false; find(alerts[0], item => item.tag === "button" && text(item) === locale.t("common.retry")).props.onClick(); await flush();
    assert.equal(all(failed.root, item => item.props.role === "alert").length, 0);
    button(failed.root, locale.t("chat.deviceBar.chooseDeviceAria", { name: "Local" })).props.onClick(); await flush();
    alerts = all(failed.root, item => item.props.role === "alert"); assert.equal(alerts.length, 1);
    deviceFailure = false; find(alerts[0], item => item.tag === "button" && text(item) === locale.t("common.retry")).props.onClick(); await flush();
    assert.equal(all(failed.root, item => item.props.role === "alert").length, 0);
  } finally { failed.app.unmount(); }
});
