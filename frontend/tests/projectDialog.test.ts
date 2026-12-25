import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as locale from "../src/composables/useLocale";
import * as deviceDisplay from "../src/utils/deviceDisplay";
import * as productDevice from "../src/utils/productDevice";
import * as userScope from "../src/utils/userScope";
import * as projectScope from "../src/services/projectScope";
import { engineDirectory } from "../src/services/engineSelection";
import { createEngineConnectionFixture, installEngineContextFixture } from "./fixtures/engineContext";
import type { ProjectItem, ProjectWorkspace } from "../src/api";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { descriptor } = parse(readFileSync(new URL("../src/components/chat/ProjectDialog.vue", import.meta.url), "utf8"));
const compiled = transformSync(compileScript(descriptor, { id: "project-dialog", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });

type Host = { tag: string; text: string; children: Host[]; parent: Host | null; props: Record<string, any> };
const host = (tag = "", text = ""): Host => ({ tag, text, children: [], parent: null, props: {} });
const renderer = Vue.createRenderer<Host, Host>({
  createElement: host, createText: text => host("", text), createComment: () => host(),
  setText: (node, text) => { node.text = text; }, setElementText: (node, text) => { node.text = text; },
  patchProp: (node, key, _, value) => { node.props[key] = value; },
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
const all = (node: Host): Host[] => [node, ...node.children.flatMap(all)];
const text = (node: Host): string => node.text + node.children.map(text).join("");
function find(root: Host, predicate: (node: Host) => boolean): Host {
  const result = all(root).find(predicate); assert.ok(result, "expected a rendered element"); return result;
}
const button = (root: Host, label: string) => find(root, node => node.tag === "button" && (node.props["aria-label"] === label || text(node) === label));
const input = (root: Host, label: string) => find(root, node => node.tag === "input" && node.props["aria-label"] === label);
const rows = (root: Host) => all(root).filter(node => node.tag === "section" && node.props["aria-label"]);
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const normalize = (value: string) => {
  const path = value.trim().replace(/\\/g, "/");
  return path === "/" || /^[A-Za-z]:\/?$/.test(path) ? path : path.replace(/\/+$/, "");
};
const workspace = (id: string, device_id: string, path: string, name: string, sort_order: number): ProjectWorkspace => ({
  id, project_id: "project", device_id, path, name, sort_order, created_at: "2026-11-01", updated_at: "2026-11-01",
});
const project = (): ProjectItem => ({
  id: "project", title: "Anywhere", sort_order: 1, created_at: "2026-11-01", updated_at: "2026-11-01",
  workspaces: [workspace("one", "local", "/repo/product", "产品", 1), workspace("two", "remote", "/repo/engine", "引擎", 2)],
});
async function flush() { for (let i = 0; i < 20; i++) { await Promise.resolve(); await Vue.nextTick(); } }

// Compile the production SFC; only external UI and network boundaries are substituted.
async function mount(t: test.TestContext, editing = true, initial = project()) {
  const owner = "project-dialog-owner";
  const local = createEngineConnectionFixture(owner);
  const remote = { ...local, connection_id: "dialog-remote", kind: "manual_remote" as const };
  const stop = await installEngineContextFixture(owner, [local, remote]);
  const directory = engineDirectory.value!;
  let database: ProjectItem | null = editing ? copy(initial) : null;
  let sequence = 2;
  let confirmRemoval = true;
  let fail: { operation: string; after: boolean } | null = null;
  let listFailures = 0;
  let refreshFailures = 0;
  let held: { resolve: () => void } | null = null;
  let holdNext = false;
  let holdRefresh = false;
  let heldRefresh: { resolve: () => void } | null = null;
  let mounted = true;
  const calls: { operation: string; id?: string; data?: any }[] = [];
  const saved: [ProjectItem, { primaryChanged: boolean }][] = [];
  const errors: unknown[] = [];
  const picker = { path: "/repo/added", device: "remote" };
  const snapshot = () => {
    assert.ok(database);
    database.workspaces.sort((a, b) => a.sort_order - b.sort_order);
    return copy(database);
  };
  async function write(operation: string, action: () => void, id?: string, data?: any) {
    calls.push({ operation, id, data: copy(data ?? null) });
    if (holdNext) { holdNext = false; await new Promise<void>(resolve => { held = { resolve }; }); }
    if (fail?.operation === operation && !fail.after) { fail = null; throw new Error(`${operation} unavailable`); }
    action();
    if (fail?.operation === operation && fail.after) { fail = null; throw new Error(`${operation} response lost`); }
    return snapshot();
  }
  const api = { projects: {
    list: async (...args: unknown[]) => {
      assert.deepEqual(args, [], "projects are listed without an engine");
      calls.push({ operation: "list" });
      if (listFailures > 0) { listFailures--; throw new Error("list unavailable"); }
      return { items: database ? [snapshot()] : [] };
    },
    create: (data: any) => write("create", () => {
      if (database) return; // The real API can reuse an existing project without adding the requested rows.
      database = { ...project(), title: data.title || data.workspaces[0].path.split("/").at(-1),
        workspaces: data.workspaces.map((row: any, index: number) => workspace(`new-${++sequence}`, row.device_id, normalize(row.path), row.name, index + 1)) };
    }, undefined, data),
    addWorkspace: (projectId: string, data: any) => write("add", () => {
      assert.ok(database);
      assert.equal(projectId, database.id);
      assert.equal(database.workspaces.some(row => row.device_id === data.device_id && normalize(row.path) === normalize(data.path)), false, "a retry must not POST an existing directory");
      database.workspaces.push(workspace(`new-${++sequence}`, data.device_id, normalize(data.path), data.name, Math.max(0, ...database.workspaces.map(row => row.sort_order)) + 1));
    }, undefined, data),
    updateWorkspace: (projectId: string, id: string, data: any) => write("workspace", () => {
      assert.ok(database);
      assert.equal(projectId, database.id);
      const row = database.workspaces.find(row => row.id === id); assert.ok(row);
      assert.equal(data.device_id, undefined, "a stored workspace cannot be rebound to another device");
      const nextPath = normalize(data.path ?? row.path);
      assert.equal(database.workspaces.some(other => other.id !== id && other.device_id === row.device_id && normalize(other.path) === nextPath), false, "workspace path uniqueness is enforced at each request boundary");
      Object.assign(row, data, { path: nextPath });
    }, id, data),
    removeWorkspace: (projectId: string, id: string) => write("removeWorkspace", () => {
      assert.ok(database);
      assert.equal(projectId, database.id);
      assert.ok(database.workspaces.some(row => row.id === id), "a successful deletion is not repeated");
      database.workspaces = database.workspaces.filter(row => row.id !== id);
    }, id),
    update: (projectId: string, data: any) => write("title", () => {
      assert.ok(database); assert.equal(projectId, database.id); Object.assign(database, data);
    }, undefined, data),
  } };
  const store = Vue.reactive({
    currentDeviceId: "local", defaultDeviceId: "local",
    deviceCatalog: [{ device_id: "local", name: "Local", type: "local" }, { device_id: "remote", name: "Remote", type: "http" }, { device_id: "ssh", name: "SSH", type: "ssh" }],
    managedDevices: [],
    standaloneDeviceOptions: [{ device_id: "local" }, { device_id: "remote" }],
    loadProjects: async () => {
      if (holdRefresh) { holdRefresh = false; await new Promise<void>(resolve => { heldRefresh = { resolve }; }); }
      if (refreshFailures > 0) { refreshFailures--; throw new Error("refresh unavailable"); }
      // The real store can swallow an AbortError and resolve after an account change.
    },
    refreshDeviceStatus() {}, getDeviceWorkspace() {}, getDeviceWorkspaceRoot() {},
    removeProject: async (id: string, origin: projectScope.ProjectScopeCapture) => {
      assert.deepEqual(origin.scope, { owner_user_id: owner });
      calls.push({ operation: "removeProject", id });
      if (fail?.operation === "removeProject") { fail = null; throw new Error("remove unavailable"); }
      database = null;
    },
  });
  const empty = Vue.defineComponent({ setup: () => () => null });
  const filePicker = Vue.defineComponent({
    props: ["deviceId", "modelValue", "selectDir", "switchable"], emits: ["switch-device", "confirm", "cancel"],
    setup(props, { emit }) {
      return () => Vue.h("div", { "data-picker": true, "data-device": props.deviceId, "data-path": props.modelValue, "data-switchable": props.switchable }, [
        Vue.h("button", { onClick: () => emit("switch-device", picker.device) }, "picker switch"),
        Vue.h("button", { onClick: () => emit("confirm", picker.path) }, "picker confirm"),
        Vue.h("button", { onClick: () => emit("cancel") }, "picker cancel"),
      ]);
    },
  });
  const modules: Record<string, unknown> = {
    vue: Vue, "../../api": api, "../../stores/app": { useAppStore: () => store },
    "../../utils/userScope": userScope,
    "../../services/projectScope": projectScope,
    "../../icons/element": { Close: empty, Folder: empty, FolderAdd: empty, FolderOpened: empty, Star: empty, StarFilled: empty }, "../../composables/useLocale": locale,
    "../../caches/devices": {
      getDevicePresence: (id: string) => id === "local" ? "enabled" : "online",
      devicePresenceLabelKey: (id: string) => `settings.devices.status.${id === "local" ? "enabled" : "online"}`,
    },
    "../../utils/deviceDisplay": deviceDisplay, "../../utils/productDevice": productDevice, "../common/FilePicker.vue": filePicker,
    "../common/DeviceTypeIcon.vue": Vue.defineComponent({ props: ["type"], setup: props => () => Vue.h("svg", { "data-device-type": props.type }) }),
    "element-plus/es/components/index.mjs": { ElMessageBox: { confirm: async () => { if (!confirmRemoval) throw new Error("cancel"); } } },
  };
  const component = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", compiled.code)((name: string) => {
    if (!(name in modules)) throw new Error(`Unexpected module ${name}`);
    return modules[name];
  }, component, component.exports);
  const props = Vue.reactive({ modelValue: true, project: editing ? copy(initial) : null });
  const app = renderer.createApp({ setup: () => () => Vue.h(component.exports.default, { ...props,
    "onUpdate:modelValue": (visible: boolean) => { props.modelValue = visible; },
    onSaved: (value: ProjectItem, options: { primaryChanged: boolean }) => saved.push([value, options]),
  }) });
  app.config.globalProperties.$t = locale.t;
  app.config.errorHandler = error => errors.push(error);
  app.component("el-dialog", Vue.defineComponent({
    props: ["modelValue", "title"], emits: ["closed"],
    setup(props, { emit, slots }) {
      Vue.watch(() => props.modelValue, value => { if (!value) emit("closed"); });
      return () => props.modelValue ? Vue.h("div", { role: "dialog", "aria-label": props.title }, [slots.default?.(), slots.footer?.()]) : null;
    },
  }));
  app.component("el-input", Vue.defineComponent({
    inheritAttrs: false, props: ["modelValue", "disabled"], emits: ["update:modelValue"],
    setup(props, { attrs, emit }) {
      return () => Vue.h("input", { ...attrs, value: props.modelValue, disabled: props.disabled,
        onInput: (event: { target: { value: string } }) => { if (!props.disabled) emit("update:modelValue", event.target.value); } });
    },
  }));
  app.component("el-button", Vue.defineComponent({
    props: ["disabled", "loading"], emits: ["click"],
    setup(props, { slots, emit }) { return () => Vue.h("button", { disabled: props.disabled || props.loading, onClick: () => {
      if (!props.disabled && !props.loading) emit("click");
    } }, slots.default?.()); },
  }));
  app.component("el-icon", Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h("span", slots.default?.()) }));
  const root = host(); app.mount(root); await flush();
  const unmount = () => { if (mounted) { app.unmount(); mounted = false; } };
  t.after(() => { unmount(); stop(); assert.deepEqual(errors, [], "the real SFC must not raise render or setup errors"); });
  return {
    root, props, calls, saved, picker, unmount,
    allowSsh: (allowed: boolean) => {
      store.standaloneDeviceOptions = [{ device_id: "local" }, { device_id: "remote" }, ...(allowed ? [{ device_id: "ssh" }] : [])];
    },
    changeScope: async () => { t.after(await installEngineContextFixture(`${owner}-next`)); },
    selectRemote: () => directory.select(remote.connection_id),
    holdRefresh: () => { holdRefresh = true; },
    releaseRefresh: () => { assert.ok(heldRefresh); heldRefresh.resolve(); },
    database: () => database,
    setDatabase: (value: ProjectItem | null) => { database = copy(value); },
    fail: (operation: string, after = false) => { fail = { operation, after }; },
    failList: (count = 1) => { listFailures = count; }, failRefresh: () => { refreshFailures = 1; },
    cancelRemoval: () => { confirmRemoval = false; },
    hold: () => { holdNext = true; }, release: () => { assert.ok(held); held.resolve(); },
    async click(label: string) { button(root, label).props.onClick(); await flush(); },
    async edit(label: string, value: string) { input(root, label).props.onInput({ target: { value } }); await flush(); },
  };
}
const key = (name: string, n?: number) => locale.t(`chat.project.${name}`, n === undefined ? undefined : { n });
const primaryButtons = (root: Host) => all(root).filter(node => node.tag === "button" && node.props["aria-label"] === key("setPrimaryWorkspace"));
const primaryMarkers = (root: Host) => all(root).filter(node => node.props.role === "img" && node.props["aria-label"] === key("primaryWorkspace"));

test("project dialog: compact rows retain accessible editable names, full path titles and independent actions; primary remains a cancelable draft", async t => {
  const h = await mount(t);
  assert.equal(input(h.root, key("nameAria")).props.value, "Anywhere");
  assert.equal(rows(h.root).length, 2);
  for (const [index, row] of rows(h.root).entries()) {
    assert.equal(row.props["aria-label"], key("workspaceNth", index + 1));
    assert.equal(input(row, key("workspaceNameNth", index + 1)).props.value, index === 0 ? "产品" : "引擎");
    assert.ok(all(row).some(node => node.props.title === (index === 0 ? "/repo/product" : "/repo/engine")), "the complete path remains available as a title");
    button(row, key("changeDirectoryNth", index + 1));
    assert.equal(Boolean(button(row, key("removeDirectoryAria", index + 1)).props.disabled), false);
  }
  assert.ok(text(rows(h.root)[0]).includes("Local"));
  assert.equal(all(h.root).filter(node => node.tag === "input" && node.props.type === "checkbox").length, 0);
  assert.equal(primaryMarkers(h.root).length, 1);
  await h.click(key("setPrimaryWorkspace"));
  assert.deepEqual(rows(h.root).map((row, index) => input(row, key("workspaceNameNth", index + 1)).props.value), ["产品", "引擎"], "setting primary never moves the visible rows");
  assert.equal(primaryMarkers(rows(h.root)[0]).length, 0);
  assert.equal(primaryMarkers(rows(h.root)[1]).length, 1, "the chosen workspace gets the primary star in place");
  assert.equal(h.calls.length, 0, "set primary never writes before Save");
  assert.equal(h.props.project?.workspaces[0].id, "one", "the project prop is never mutated");
  await h.edit(key("workspaceNameNth", 1), "临时名称");
  await h.click(locale.t("common.cancel"));
  assert.equal(h.calls.length, 0); assert.deepEqual(h.saved, []);
  h.props.modelValue = true; await flush();
  assert.equal(input(h.root, key("workspaceNameNth", 1)).props.value, "产品");
  assert.equal(primaryButtons(h.root).length, 1);
});

test("project dialog: save primary, rename and path in place while preserving workspace id and device", async t => {
  const h = await mount(t);
  await h.click(key("setPrimaryWorkspace"));
  await h.edit(key("workspaceNameNth", 2), " Engine renamed ");
  await h.edit(key("nameAria"), " Project renamed ");
  await h.click(key("changeDirectoryNth", 2));
  let picker = find(h.root, node => node.props["data-picker"]);
  assert.equal(picker.props["data-device"], "remote"); assert.equal(picker.props["data-path"], "/repo/engine");
  assert.equal(picker.props["data-switchable"], false);
  h.picker.device = "local"; await h.click("picker switch");
  picker = find(h.root, node => node.props["data-picker"]); assert.equal(picker.props["data-device"], "remote", "even an unexpected picker event cannot rebind a stored workspace");
  h.picker.path = "/repo/renamed/"; await h.click("picker confirm");
  assert.ok(all(rows(h.root)[1]).some(node => node.props.title === "/repo/renamed/")); assert.equal(h.calls.length, 0);
  assert.equal(input(h.root, key("workspaceNameNth", 1)).props.value, "产品", "edits and primary selection leave other rows in place");
  await h.click(locale.t("common.save"));
  assert.equal(h.saved.length, 1); assert.deepEqual(h.saved[0][1], { primaryChanged: true });
  assert.deepEqual(h.saved[0][0].workspaces.map(row => [row.id, row.device_id, row.name, row.path, row.sort_order]), [
    ["two", "remote", "Engine renamed", "/repo/renamed", 1], ["one", "local", "产品", "/repo/product", 2],
  ]);
  assert.equal(h.saved[0][0].title, "Project renamed"); assert.equal(h.props.modelValue, false);
});

test("project dialog: a deleted workspace path can be reused by a retained workspace", async t => {
  const initial = project();
  initial.workspaces[1] = workspace("two", "local", "/repo/engine", "引擎", 2);
  const h = await mount(t, true, initial);
  await h.click(key("removeDirectoryAria", 2));
  h.picker.path = "/repo/engine";
  await h.click(key("changeDirectoryNth", 1)); await h.click("picker confirm");
  assert.equal(primaryMarkers(h.root).length, 1);
  assert.equal(primaryButtons(h.root).length, 0, "the sole directory is marked as main and cannot be replaced in this list");
  await h.click(locale.t("common.save"));
  assert.equal(h.saved.length, 1, "the final valid workspace set must be saved successfully");
  assert.deepEqual(h.saved[0][0].workspaces.map(row => [row.id, row.device_id, row.path]), [
    ["one", "local", "/repo/engine"],
  ]);
  const removed = h.calls.findIndex(call => call.operation === "removeWorkspace" && call.id === "two");
  const updated = h.calls.findIndex(call => call.operation === "workspace" && call.id === "one");
  assert.ok(removed >= 0 && updated > removed, "release the unique path before updating another row to it");
});

test("project dialog: rename and choosing the original primary do not reset remembered workspace", async t => {
  const h = await mount(t);
  await h.click(key("setPrimaryWorkspace")); await h.click(key("setPrimaryWorkspace"));
  await h.edit(key("workspaceNameNth", 2), "Engine"); await h.click(locale.t("common.save"));
  assert.equal(h.saved.length, 1); assert.deepEqual(h.saved[0][1], { primaryChanged: false });
  assert.equal(h.saved[0][0].workspaces[0].id, "one");
});

test("project dialog: new rows choose devices, cancel is harmless and create uses the draft primary order", async t => {
  const h = await mount(t, false);
  await h.click(key("createAction"));
  assert.ok(text(h.root).includes(key("needOneDirectory"))); assert.equal(h.calls.length, 0);
  await h.click(key("addDirectory")); await h.click("picker cancel"); assert.equal(rows(h.root).length, 0);
  await h.click(key("addDirectory"));
  assert.equal(find(h.root, node => node.props["data-picker"]).props["data-switchable"], true);
  await h.click("picker switch"); await h.click("picker confirm");
  await h.edit(key("workspaceNameNth", 1), "Remote workspace");
  h.picker.path = "/repo/second"; h.picker.device = "local";
  await h.click(key("addDirectory")); await h.click("picker switch"); await h.click("picker confirm");
  await h.click(key("setPrimaryWorkspace")); await h.click(key("createAction"));
  const create = h.calls.find(call => call.operation === "create")!;
  assert.deepEqual(create.data.workspaces.map((row: any) => [row.device_id, row.path]), [["local", "/repo/second"], ["remote", "/repo/added"]]);
  assert.equal(h.saved.length, 1); assert.deepEqual(h.saved[0][1], { primaryChanged: true });
});

test("project dialog: picker gates SSH by view but keeps the already chosen project reference", async t => {
  const h = await mount(t, false);
  h.picker.device = "ssh";
  await h.click(key("addDirectory"));
  await h.click("picker switch");
  assert.equal(find(h.root, node => node.props["data-picker"]).props["data-device"], "local");
  h.allowSsh(true); await flush();
  await h.click("picker switch");
  assert.equal(find(h.root, node => node.props["data-picker"]).props["data-device"], "ssh");
  await h.click("picker confirm");
  h.allowSsh(false); await flush();
  await h.click(key("createAction"));
  assert.deepEqual(h.saved[0][0].workspaces.map(row => [row.device_id, row.path]), [["ssh", h.picker.path]]);
});

test("project dialog: unnamed existing and newly picked workspaces use an editable basename value", async t => {
  const initial = project(); initial.workspaces[0].name = "";
  const existing = await mount(t, true, initial);
  assert.equal(input(existing.root, key("workspaceNameNth", 1)).props.value, "product", "an unnamed saved workspace has actual editable text, not only a placeholder");
  assert.equal(existing.props.project?.workspaces[0].name, "", "deriving a display name never mutates the project prop");
  existing.picker.path = "/repo/product-moved";
  await existing.click(key("changeDirectoryNth", 1)); await existing.click("picker confirm");
  assert.equal(input(existing.root, key("workspaceNameNth", 1)).props.value, "product", "changing directory preserves the current name draft");
  await existing.edit(key("workspaceNameNth", 1), "可编辑名称");
  await existing.click(locale.t("common.save"));
  assert.equal(existing.saved[0][0].workspaces[0].name, "可编辑名称");
  const created = await mount(t, false);
  await created.click(key("addDirectory")); await created.click("picker confirm");
  assert.equal(input(created.root, key("workspaceNameNth", 1)).props.value, "added", "a newly picked workspace also has an actual basename value");
  await created.click(key("createAction"));
  assert.equal(created.calls.find(call => call.operation === "create")?.data.workspaces[0].name, "added");
  assert.equal(created.saved[0][0].workspaces[0].name, "added");
});

test("project dialog: duplicate normalized directory is rejected without writing", async t => {
  const h = await mount(t);
  await h.click(key("addDirectory")); h.picker.device = "local"; h.picker.path = "/repo/product/";
  await h.click("picker switch"); await h.click("picker confirm"); await h.click(locale.t("common.save"));
  assert.equal(h.calls.length, 0); assert.ok(text(h.root).includes(key("directoryDuplicated", 3)));
});

test("project dialog: successful add with lost response reconciles before retry and never posts twice", async t => {
  const h = await mount(t);
  await h.click(key("addDirectory")); await h.click("picker switch"); await h.click("picker confirm");
  await h.click(key("setPrimaryWorkspace")); // Mark the existing second row primary without moving the new draft.
  h.fail("add", true); await h.click(locale.t("common.save"));
  assert.ok(text(h.root).includes("add response lost")); assert.equal(h.saved.length, 0);
  assert.equal(h.props.modelValue, true); assert.equal(rows(h.root).length, 3);
  await h.click(locale.t("common.save"));
  assert.equal(h.calls.filter(call => call.operation === "add").length, 1);
  assert.equal(h.saved.length, 1); assert.equal(h.saved[0][0].workspaces.length, 3);
});

test("project dialog: a new primary is assigned its returned id, all sort orders save, and partial PATCH failure is retryable", async t => {
  const h = await mount(t);
  await h.click(key("addDirectory")); await h.click("picker switch"); await h.click("picker confirm");
  primaryButtons(h.root)[1].props.onClick(); await flush();
  h.fail("workspace"); await h.click(locale.t("common.save"));
  assert.ok(text(h.root).includes("workspace unavailable")); assert.equal(h.saved.length, 0);
  assert.deepEqual(rows(h.root).map((row, index) => input(row, key("workspaceNameNth", index + 1)).props.value), ["产品", "引擎", "added"], "retry leaves the newly primary row in its original position");
  assert.equal(primaryMarkers(rows(h.root)[2]).length, 1);
  await h.click(locale.t("common.save"));
  assert.equal(h.calls.filter(call => call.operation === "add").length, 1);
  assert.deepEqual(h.saved[0][0].workspaces.map(row => [row.path, row.sort_order]), [["/repo/added", 1], ["/repo/product", 2], ["/repo/engine", 3]]);
  assert.deepEqual(h.saved[0][1], { primaryChanged: true });
});

test("project dialog: deleting original primary persists replacement first and retry never repeats successful removal", async t => {
  const h = await mount(t);
  await h.click(key("removeDirectoryAria", 1));
  assert.equal(Boolean(button(h.root, key("removeDirectoryAria", 1)).props.disabled), false, "the remaining workspace is still removable");
  assert.equal(primaryButtons(h.root).length, 0);
  assert.equal(primaryMarkers(h.root).length, 1, "the remaining directory is the new main directory");
  h.failRefresh(); await h.click(locale.t("common.save"));
  assert.ok(text(h.root).includes("refresh unavailable")); assert.equal(h.saved.length, 0);
  const updateIndex = h.calls.findIndex(call => call.operation === "workspace");
  const removeIndex = h.calls.findIndex(call => call.operation === "removeWorkspace");
  assert.ok(updateIndex >= 0 && updateIndex < removeIndex, "replacement primary is saved before deleting the original");
  await h.click(locale.t("common.save"));
  assert.equal(h.calls.filter(call => call.operation === "removeWorkspace").length, 1);
  assert.deepEqual(h.saved[0][1], { primaryChanged: true });
});

test("project dialog: a single directory is marked as main, can be removed, and can be added back after reopening", async t => {
  const initial = project(); initial.workspaces = [initial.workspaces[0]];
  const h = await mount(t, true, initial);
  assert.equal(rows(h.root).length, 1);
  assert.equal(primaryButtons(h.root).length, 0);
  assert.equal(primaryMarkers(h.root).length, 1);
  assert.equal(Boolean(button(h.root, key("removeDirectoryAria", 1)).props.disabled), false);
  await h.click(key("removeDirectoryAria", 1));
  assert.equal(rows(h.root).length, 0);
  assert.equal(h.calls.length, 0, "removing the last workspace is a draft until Save");
  await h.click(locale.t("common.save"));
  assert.equal(h.saved.length, 1);
  assert.deepEqual(h.saved[0][0].workspaces, []);
  assert.deepEqual(h.saved[0][1], { primaryChanged: true });
  assert.equal(h.calls.filter(call => call.operation === "removeWorkspace").length, 1);
  assert.equal(h.calls.filter(call => call.operation === "removeProject").length, 0, "an empty project remains stored");
  assert.equal(h.props.modelValue, false);
  h.props.project = copy(h.saved[0][0]); h.props.modelValue = true; await flush();
  assert.equal(input(h.root, key("nameAria")).props.value, "Anywhere");
  assert.equal(rows(h.root).length, 0, "reopening reflects the saved empty directory list");
  assert.ok(!text(h.root).includes(key("needOneDirectory")), "empty is valid when editing");
  await h.click(locale.t("common.save"));
  assert.equal(h.saved.length, 2, "saving an already-empty existing project remains valid");
  h.props.project = copy(h.saved[1][0]); h.props.modelValue = true; await flush();
  await h.click(key("addDirectory")); await h.click("picker switch"); await h.click("picker confirm");
  assert.equal(rows(h.root).length, 1);
  assert.equal(primaryButtons(h.root).length, 0);
  assert.equal(primaryMarkers(h.root).length, 1);
  await h.edit(key("workspaceNameNth", 1), "恢复目录");
  await h.click(locale.t("common.save"));
  assert.equal(h.saved.length, 3);
  assert.deepEqual(h.saved[2][0].workspaces.map(row => [row.device_id, row.path, row.name, row.sort_order]), [["remote", "/repo/added", "恢复目录", 1]]);
  assert.deepEqual(h.saved[2][1], { primaryChanged: true });
  assert.equal(h.calls.filter(call => call.operation === "create").length, 0, "adding back never recreates the existing project");
});

test("project dialog: list read failure or missing result never reports stale props as saved", async t => {
  const h = await mount(t);
  await h.edit(key("workspaceNameNth", 1), "Draft name");
  h.failList(); await h.click(locale.t("common.save"));
  assert.equal(h.saved.length, 0); assert.ok(text(h.root).includes("list unavailable"));
  assert.equal(input(h.root, key("workspaceNameNth", 1)).props.value, "Draft name");
  h.setDatabase(null); await h.click(locale.t("common.save"));
  assert.equal(h.saved.length, 0); assert.ok(text(h.root).includes(key("saveUnconfirmed")));
});

test("project dialog: failed create response is reconciled; cache refresh retry never creates another project", async t => {
  const h = await mount(t, false);
  await h.click(key("addDirectory")); await h.click("picker confirm");
  h.fail("create", true); await h.click(key("createAction"));
  assert.equal(h.saved.length, 0); assert.ok(text(h.root).includes("create response lost"));
  h.failRefresh(); await h.click(key("createAction"));
  assert.equal(h.saved.length, 0); await h.click(key("createAction"));
  assert.equal(h.calls.filter(call => call.operation === "create").length, 1); assert.equal(h.saved.length, 1);
});

test("project dialog: create reusing an existing project adds missing draft rows and preserves undisplayed directories", async t => {
  const h = await mount(t, false);
  h.setDatabase(project());
  h.picker.path = "/repo/product";
  await h.click(key("addDirectory")); await h.click("picker confirm");
  h.picker.path = "/repo/new";
  await h.click(key("addDirectory")); await h.click("picker confirm");
  await h.click(key("createAction"));
  assert.equal(h.saved.length, 1);
  assert.ok(h.saved[0][0].workspaces.some(row => row.path === "/repo/new"));
  assert.ok(h.saved[0][0].workspaces.some(row => row.id === "two"));
  assert.equal(h.calls.filter(call => call.operation === "removeWorkspace").length, 0);
});

test("project dialog: busy disables edits, picker, primary, removal and cancel until failed save recovers", async t => {
  const h = await mount(t);
  await h.edit(key("workspaceNameNth", 1), "Name");
  h.hold(); h.fail("workspace");
  button(h.root, locale.t("common.save")).props.onClick(); await flush();
  for (const element of all(h.root).filter(node => node.tag === "input" || node.tag === "button")) {
    assert.equal(Boolean(element.props.disabled), true, `${element.tag} ${text(element)} is locked while saving`);
  }
  button(h.root, key("setPrimaryWorkspace")).props.onClick();
  button(h.root, key("changeDirectoryNth", 1)).props.onClick();
  button(h.root, key("removeDirectoryAria", 1)).props.onClick();
  assert.equal(rows(h.root).length, 2); assert.equal(all(h.root).some(node => node.props["data-picker"]), false);
  h.release(); await flush();
  assert.equal(Boolean(button(h.root, locale.t("common.cancel")).props.disabled), false);
  assert.ok(text(h.root).includes("workspace unavailable"));
  await h.click(locale.t("common.save")); assert.equal(h.saved.length, 1);
});

test("project dialog: remove project cancellation, failure and retry preserve expected dialog state", async t => {
  const canceled = await mount(t);
  canceled.cancelRemoval(); await canceled.click(key("removeProject"));
  assert.equal(canceled.calls.length, 0); assert.equal(canceled.props.modelValue, true);
  const h = await mount(t);
  h.fail("removeProject"); await h.click(key("removeProject"));
  assert.ok(text(h.root).includes("remove unavailable")); assert.equal(h.props.modelValue, true);
  await h.click(key("removeProject")); assert.equal(h.props.modelValue, false); assert.equal(h.database(), null);
});

test("project dialog: English accessible names retain the same compact workflow", async t => {
  locale.setLocale("en");
  t.after(() => locale.setLocale("zh-CN"));
  const h = await mount(t);
  assert.equal(input(h.root, "Project name").props.value, "Anywhere");
  assert.equal(input(h.root, "Workspace name 1").props.value, "产品");
  assert.equal(rows(h.root)[0].props["aria-label"], "Workspace 1");
  button(h.root, "Change directory 1"); button(h.root, "Set as main directory");
  await h.edit("Workspace name 1", "Renamed workspace");
  assert.equal(input(h.root, "Workspace name 1").props.value, "Renamed workspace");
});

test("project dialog: create reusing a non-first workspace assigns the complete retained set unique order", async t => {
  const h = await mount(t, false);
  h.setDatabase(project()); h.picker.path = "/repo/engine";
  await h.click(key("addDirectory")); await h.click("picker switch"); await h.click("picker confirm");
  await h.click(key("createAction"));
  assert.equal(h.saved.length, 1);
  assert.deepEqual(h.saved[0][0].workspaces.map(row => [row.id, row.sort_order]), [["two", 1], ["one", 2]]);
  assert.deepEqual(h.saved[0][1], { primaryChanged: true }, "a reused project must prefer the newly chosen primary over old remembered selection");
});

test("project dialog: lost add ACK followed by deleting its draft cleans up that sent intent only", async t => {
  const h = await mount(t);
  await h.click(key("addDirectory")); await h.click("picker switch"); await h.click("picker confirm");
  h.fail("add", true); await h.click(locale.t("common.save"));
  await h.click(key("removeDirectoryAria", 3));
  h.database()!.workspaces.push(workspace("concurrent", "remote", "/repo/concurrent", "Someone else's addition", 4));
  await h.click(locale.t("common.save"));
  assert.equal(h.saved.length, 1);
  assert.equal(h.saved[0][0].workspaces.some(row => row.path === "/repo/added"), false);
  assert.ok(h.saved[0][0].workspaces.some(row => row.id === "concurrent"), "unrelated concurrent additions are preserved");
  assert.equal(h.calls.filter(call => call.operation === "add").length, 1);
  assert.equal(h.calls.filter(call => call.operation === "removeWorkspace").length, 1);
});

test("project dialog: lost add ACK then changing its directory updates the recovered stable id", async t => {
  const h = await mount(t);
  await h.click(key("addDirectory")); await h.click("picker switch"); await h.click("picker confirm");
  h.fail("add", true); await h.click(locale.t("common.save"));
  const addedId = h.database()!.workspaces.find(row => row.path === "/repo/added")!.id;
  h.picker.path = "/repo/changed";
  await h.click(key("changeDirectoryNth", 3)); await h.click("picker confirm");
  await h.click(locale.t("common.save"));
  assert.equal(h.saved.length, 1);
  assert.equal(h.saved[0][0].workspaces.find(row => row.id === addedId)?.path, "/repo/changed");
  assert.equal(h.saved[0][0].workspaces.some(row => row.path === "/repo/added"), false);
  assert.equal(h.calls.filter(call => call.operation === "add").length, 1);
});

test("project dialog: lost create ACK then changing first path recovers the original project and workspace", async t => {
  const h = await mount(t, false);
  await h.click(key("addDirectory")); await h.click("picker confirm");
  h.fail("create", true); await h.click(key("createAction"));
  const createdId = h.database()!.workspaces[0].id;
  h.picker.path = "/repo/changed";
  await h.click(key("changeDirectoryNth", 1)); await h.click("picker confirm");
  await h.click(key("createAction"));
  assert.equal(h.saved.length, 1);
  assert.deepEqual(h.saved[0][0].workspaces.map(row => [row.id, row.path]), [[createdId, "/repo/changed"]]);
  assert.equal(h.calls.filter(call => call.operation === "create").length, 1);
});

test("project dialog: account switch during cache refresh that swallows abort cannot emit stale saved or close the new dialog", async t => {
  const h = await mount(t);
  await h.edit(key("workspaceNameNth", 1), "Old account draft");
  h.holdRefresh(); button(h.root, locale.t("common.save")).props.onClick(); await flush();
  assert.ok(h.calls.some(call => call.operation === "list"), "authoritative final read completed before cache refresh");
  h.changeScope(); await flush();
  h.props.project = { ...project(), id: "new-account-project", title: "New account" };
  h.props.modelValue = true; await flush();
  h.releaseRefresh(); await flush();
  assert.equal(h.saved.length, 0); assert.equal(h.props.modelValue, true);
  assert.equal(input(h.root, key("nameAria")).props.value, "New account");
  assert.equal(Boolean(button(h.root, locale.t("common.cancel")).props.disabled), false);
});

test("project dialog: an old request finally cannot unlock a newer save after close and reopen", async t => {
  const h = await mount(t);
  await h.edit(key("workspaceNameNth", 1), "First draft");
  h.holdRefresh(); button(h.root, locale.t("common.save")).props.onClick(); await flush();
  h.props.modelValue = false; await flush(); h.props.modelValue = true; await flush();
  await h.edit(key("workspaceNameNth", 1), "Second draft");
  h.hold(); button(h.root, locale.t("common.save")).props.onClick(); await flush();
  h.releaseRefresh(); await flush();
  assert.equal(h.saved.length, 0);
  assert.equal(button(h.root, locale.t("common.cancel")).props.disabled, true, "stale finally leaves the active operation busy");
  h.release(); await flush();
  assert.equal(h.saved.length, 1); assert.equal(h.saved[0][0].workspaces[0].name, "Second draft");
});

test("switching engines keeps the shared project editor, its mixed directories and the in-flight save", async t => {
  const h = await mount(t);
  await h.edit(key("workspaceNameNth", 1), "Draft name");
  await h.click(key("setPrimaryWorkspace"));
  h.hold(); button(h.root, locale.t("common.save")).props.onClick(); await flush();
  assert.equal(h.calls.filter(call => call.operation === "workspace").length, 1);
  h.selectRemote(); await flush();
  assert.equal(h.props.modelValue, true);
  assert.equal(input(h.root, key("workspaceNameNth", 1)).props.value, "Draft name");
  assert.equal(rows(h.root).length, 2);
  h.release(); await flush();
  assert.equal(h.saved.length, 1);
  assert.deepEqual(h.saved[0][0].workspaces.map(row => [row.device_id, row.name]), [["remote", "引擎"], ["local", "Draft name"]]);
  assert.equal(h.props.modelValue, false);
});

for (const boundary of ["scope", "close-reopen", "project", "unmount"] as const) {
  test(`project dialog: ${boundary} during a pending mutation stops all later writes and stale events`, async t => {
    const h = await mount(t);
    await h.click(key("setPrimaryWorkspace"));
    h.hold(); button(h.root, locale.t("common.save")).props.onClick(); await flush();
    assert.equal(h.calls.filter(call => call.operation === "workspace").length, 1);
    if (boundary === "scope") h.changeScope();
    if (boundary === "close-reopen") { h.props.modelValue = false; await flush(); h.props.modelValue = true; }
    if (boundary === "project") h.props.project = { ...project(), id: "other-project", title: "Other" };
    if (boundary === "unmount") h.unmount();
    await flush(); h.release(); await flush();
    assert.equal(h.calls.filter(call => call.operation === "workspace").length, 1, "no second PATCH is dispatched under the new identity");
    assert.equal(h.calls.filter(call => call.operation === "list").length, 0);
    assert.equal(h.saved.length, 0);
    if (boundary === "close-reopen" || boundary === "project") {
      assert.equal(h.props.modelValue, true);
      assert.equal(input(h.root, key("workspaceNameNth", 1)).props.value, "产品");
      assert.equal(Boolean(button(h.root, locale.t("common.cancel")).props.disabled), false);
    }
  });
}
