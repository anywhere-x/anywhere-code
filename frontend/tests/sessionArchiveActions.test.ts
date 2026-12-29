import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as api from "../src/api";
import * as locale from "../src/composables/useLocale";
import * as scope from "../src/utils/userScope";
import * as engines from "../src/services/engineSelection";
import * as projectScope from "../src/services/projectScope";
import * as results from "../src/utils/batchResults";
import * as consent from "../src/utils/archiveConsent";
import * as resources from "../src/caches/resources";
import * as sessionStatus from "../src/utils/sessionStatus";
import * as activity from "../src/utils/sessionActivity";
import * as devices from "../src/utils/deviceDisplay";
import * as persisted from "../src/utils/persistedSidebar";
import * as metadata from "../src/caches/sessionMetadata";
import * as appearance from "../src/stores/engineAppearance";
import { createEngineConnectionFixture, installEngineContextFixture } from "./fixtures/engineContext";
const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
type Host = { tag: string; text: string; props: Record<string, any>; children: Host[]; parent: Host | null };
const node = (tag = ""): Host => ({ tag, text: "", props: {}, children: [], parent: null });
const renderer = Vue.createRenderer<Host, Host>({ createElement: node, createText: text => ({ ...node(), text }), createComment: () => node(),
  setText: (el, text) => { el.text = text; }, setElementText: (el, text) => { el.text = text; }, patchProp: (el, key, _, value) => { el.props[key] = value; },
  insert: (el, parent, anchor) => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); el.parent = parent; const at = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(at < 0 ? parent.children.length : at, 0, el); },
  remove: el => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); }, parentNode: el => el.parent, nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null });
const text = (host: Host): string => host.text + host.children.map(text).join("");
const find = (host: Host, predicate: (node: Host) => boolean): Host | undefined => predicate(host) ? host : host.children.map(child => find(child, predicate)).find(Boolean);
async function flush() { for (let i = 0; i < 8; i++) { await Promise.resolve(); await Vue.nextTick(); } }
const stub = Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h("span", slots.default?.()) });
function component(path: string, modules: Record<string, unknown>, inline = true) {
  const { descriptor } = parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const output = transformSync(compileScript(descriptor, { id: "session-archive-actions", inlineTemplate: inline }).content, { loader: "ts", format: "cjs" });
  const module = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", output.code)((name: string) => { assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name]; }, module, module.exports);
  return inline ? module.exports.default : { ...module.exports.default, render: () => null };
}
const archivedRow = (id: string): api.SessionItem => ({ id, agent_id: "main", title: id, group_name: null, project_path: null, pinned: 0, archived: 1, created_at: "", updated_at: id === "one" ? "2026-11-10T12:00:00Z" : "2026-11-09T12:00:00Z", binding_state: "bound", connection_id: `engine-${id === "one" ? "A" : "B"}`, product_id: "fixture-product", engine_session_id: "same-engine-session" });
async function archiveMount(options: { confirm?: () => Promise<unknown>; restore?: (ids: string[]) => Promise<unknown>; remove?: (ids: string[]) => Promise<unknown>; load?: typeof metadata.loadSessionMetadata } = {}) {
  const local = { ...createEngineConnectionFixture("archive-actions"), connection_id: "engine-A", name: "Local Engine" };
  const stop = await installEngineContextFixture("archive-actions", [local]);
  const calls: string[][] = [], prompts: string[] = [], messages: string[] = [];
  const transport = { ...api, sessions: { ...api.sessions,
    batchUpdate: async (ids: string[], change: { archived: boolean | number }) => {
      assert.deepEqual(change, { archived: 0 }); calls.push(["restore", ...ids]);
      return options.restore?.(ids) ?? { updated: ids, archived: false, failed: [] };
    },
    batchDelete: async (ids: string[]) => { calls.push(["delete", ...ids]); return options.remove?.(ids) ?? { deleted: ids, missing: [], failed: [], engine_archive_failed: [] }; },
  }, projects: { list: async () => ({ items: [] }) } };
  const comp = component("../src/views/ArchivedSessionsView.vue", { vue: Vue,
    "element-plus/es/components/index.mjs": { ElMessage: { success: (message: string) => messages.push(message), error: (message: string) => messages.push(message) }, ElMessageBox: { confirm: async (message: string) => { prompts.push(message); return options.confirm?.(); } } },
    "../icons/element": { Search: stub, Folder: stub, ArrowRight: stub, ArrowDown: stub, MoreFilled: stub, Delete: stub }, "../api": transport,
    "../caches/sessionMetadata": { ...metadata, loadSessionMetadata: options.load ?? (async () => scope.userScopeOwner() === "archive-actions" ? [archivedRow("one"), archivedRow("two")] : []) },
    "../caches/resources": { projectsCache: { items: Vue.ref([]), get: async () => [] } }, "../utils/sessionActivity": activity,
    "../services/engineSelection": engines, "../utils/userScope": scope,
    "../components/common/EngineRunIcon.vue": component("../src/components/common/EngineRunIcon.vue", { vue: Vue }),
    "../components/common/LegacySessionNotice.vue": component("../src/components/common/LegacySessionNotice.vue", { "../../composables/useLocale": locale, vue: Vue }),
    "../utils/batchResults": results, "../stores/app": { useAppStore: () => ({ loadSessions: async () => {} }) },
    "../stores/engineAppearance": appearance, "../composables/useLocale": locale });
  const app = renderer.createApp(comp);
  app.component("el-input", stub);
  const root = node(); app.mount(root); await flush();
  const findButton = (label: string) => find(root, host => host.tag === "button" && text(host) === label);
  const button = (label: string) => { const found = findButton(label); assert.ok(found, label); return found; };
  const selectAll = () => {
    const label = find(root, host => host.tag === "label" && text(host).trim() === "全选");
    const input = label && find(label, host => host.tag === "input" && host.props.type === "checkbox");
    assert.ok(input); input.props.onChange({ target: { checked: true } });
  };
  return { root, button, findButton, selectAll, calls, prompts, messages, dispose() { app.unmount(); stop(); } };
}

test("real archived component confirms permanent deletion, cancel writes nothing and errors retain rows", async () => {
  let mode = "cancel";
  const mounted = await archiveMount({ confirm: async () => { if (mode === "cancel") throw "cancel"; },
    remove: async ids => mode === "malformed" ? {} : { deleted: [ids[0]], missing: [], failed: ids.slice(1).map(id => ({ id, code: "ARCHIVE_DELETE_DISABLED", message: "disabled" })), engine_archive_failed: [] } });
  try {
    assert.match(text(mounted.root), /默认归档 7 天/);
    mounted.selectAll(); await flush();
    await mounted.button("永久删除所选").props.onClick(); await flush();
    assert.deepEqual(mounted.calls, []); assert.match(mounted.prompts[0], /无法恢复；不会删除设备上的文件/);
    assert.ok(text(mounted.root).includes("one") && text(mounted.root).includes("two"));
    mode = "malformed"; await mounted.button("永久删除所选").props.onClick(); await flush();
    assert.match(text(mounted.root), /无法确认操作结果/);
    assert.ok(text(mounted.root).includes("one") && text(mounted.root).includes("two"));
    mode = "partial"; await mounted.button("永久删除所选").props.onClick(); await flush();
    assert.equal(text(mounted.root).includes("one"), false); assert.equal(text(mounted.root).includes("two"), true);
    assert.match(text(mounted.root), /ARCHIVE_DELETE_DISABLED/);
    assert.equal(mounted.button("永久删除所选").props.disabled, false, "failed selected row remains retryable");
  } finally { mounted.dispose(); }
});

test("archive defaults to a flat cross-engine directory and bulk operations use the visible filter", async () => {
  const mounted = await archiveMount();
  try {
    assert.ok(find(mounted.root, host => host.props.title === "此电脑"));
    assert.ok(find(mounted.root, host => host.props.title === "不可用引擎 · engine-B"));
    const picker = find(mounted.root, host => host.tag === "select" && host.props["aria-label"] === "筛选引擎");
    assert.ok(picker);
    assert.match(text(picker), /此电脑/);
    assert.doesNotMatch(text(mounted.root), /Local Engine/);
    assert.equal(mounted.findButton("恢复所选"), undefined);
    assert.equal(mounted.findButton("永久删除所选"), undefined);
    const localCheck = find(mounted.root, host => host.tag === "input" && host.props["aria-label"] === "选择会话：one");
    assert.ok(localCheck);
    localCheck.props.onChange({ target: { checked: true } });
    picker.props.onChange({ target: { value: "engine-B" } });
    await flush();
    assert.equal(find(mounted.root, host => host.props.title === "one"), undefined);
    assert.ok(find(mounted.root, host => host.props.title === "two"));
    assert.equal(mounted.findButton("恢复所选"), undefined, "filtered-out selection cannot be submitted");
    mounted.selectAll(); await flush();
    await mounted.button("恢复所选").props.onClick(); await flush();
    assert.deepEqual(mounted.calls, [["restore", "two"]]);
    const reappearing = find(mounted.root, host => host.props["aria-label"] === "选择会话：one");
    assert.ok(reappearing?.props.checked, "removing the last item in the filter reveals the still-selected local row");
  } finally { mounted.dispose(); }
});

test("archive can show the first page but requires a complete catalog before allowing mutations", async () => {
  let rejectPage!: (error: Error) => void;
  const mounted = await archiveMount({ load: (_archived, publish) => {
    if (rejectPage) return Promise.resolve([archivedRow("one"), archivedRow("two")]);
    publish?.([archivedRow("one")]);
    return new Promise((_, reject) => { rejectPage = reject; });
  } });
  try {
    assert.ok(find(mounted.root, host => host.props.title === "one"));
    assert.equal(find(mounted.root, host => host.props.title === "two"), undefined);
    const groupLabel = find(mounted.root, host => host.tag === "label" && text(host).trim() === "全选");
    const groupCheck = groupLabel && find(groupLabel, host => host.tag === "input");
    const firstCheck = find(mounted.root, host => host.tag === "input" && host.props["aria-label"] === "选择会话：one");
    assert.ok(groupCheck?.props.disabled);
    assert.ok(firstCheck);
    firstCheck.props.onChange({ target: { checked: true } });
    await flush();
    for (const label of ["恢复所选", "恢复", "永久删除所选"]) {
      assert.equal(mounted.button(label).props.disabled, true);
      await mounted.button(label).props.onClick();
    }
    assert.deepEqual(mounted.calls, []);

    rejectPage(new Error("archive page unavailable"));
    await flush();
    assert.match(text(mounted.root), /archive page unavailable/);
    assert.ok(firstCheck.props.checked);
    assert.ok(groupCheck.props.disabled);
    assert.ok(find(mounted.root, host => host.tag === "button" && host.props["aria-label"] === "更多操作 · one")?.props.disabled);
    await mounted.button("恢复所选").props.onClick();
    await mounted.button("永久删除所选").props.onClick();
    assert.deepEqual(mounted.calls, []);
    assert.deepEqual(mounted.prompts, []);

    await mounted.button("重试").props.onClick();
    await flush();
    assert.ok(find(mounted.root, host => host.props.title === "two"));
    assert.equal(groupCheck.props.disabled, false);
    assert.equal(mounted.button("恢复所选").props.disabled, false);
  } finally { mounted.dispose(); }
});

test("real archived component handles partial restore and rejects late deletion after account change", async () => {
  const mounted = await archiveMount({ restore: async () => ({ updated: ["one"], archived: false, failed: [{ id: "two", code: "ENGINE_UNAVAILABLE" }] }) });
  try {
    mounted.selectAll(); await flush();
    await mounted.button("恢复所选").props.onClick(); await flush();
    assert.equal(text(mounted.root).includes("one"), false); assert.equal(text(mounted.root).includes("two"), true);
    assert.match(text(mounted.root), /ENGINE_UNAVAILABLE/);
  } finally { mounted.dispose(); }
  let release!: (value: unknown) => void;
  const late = await archiveMount({
    remove: () => new Promise(resolve => { release = resolve; }),
    load: async () => scope.userScopeOwner() === "archive-actions"
      ? [archivedRow("one"), archivedRow("two")]
      : [{ ...archivedRow("one"), title: "Next account's session" }],
  });
  try {
    late.selectAll(); await flush();
    const pending = late.button("永久删除所选").props.onClick(); await flush();
    assert.equal(late.button("永久删除所选").props.disabled, true);
    scope.adoptUserScope("new-archive-owner");
    release({ deleted: ["one", "two"], missing: [], failed: [], engine_archive_failed: [] });
    await pending; await flush();
    assert.deepEqual(late.messages, [], "late receipt must not notify the next account");
    assert.ok(find(late.root, host => host.props.title === "Next account's session"));
    assert.equal(late.findButton("永久删除所选"), undefined, "account change clears prior selection");
  } finally { late.dispose(); }
});

test("archive cannot submit a delete confirmed after the initiating account has changed", async () => {
  let confirm!: () => void;
  const mounted = await archiveMount({ confirm: () => new Promise<void>(resolve => { confirm = resolve; }) });
  try {
    mounted.selectAll(); await flush();
    const pending = mounted.button("永久删除所选").props.onClick(); await flush();
    assert.deepEqual(mounted.calls, []);
    scope.adoptUserScope("different-archive-owner");
    confirm(); await pending; await flush();
    assert.deepEqual(mounted.calls, []);
    assert.deepEqual(mounted.messages, []);
    assert.match(text(mounted.root), /暂无归档会话/);
  } finally { mounted.dispose(); }
});

async function sidebarMount(result: unknown, options: {
  confirm?: () => Promise<void>; push?: () => Promise<void>; nextTick?: () => Promise<void>;
  canSelectProject?: (row: api.ProjectItem) => boolean;
  /** Answers each batch request from what it carried, instead of the one fixed `result`; requests are still recorded in `calls`. */
  respond?: (request: { ids: string[]; archived: boolean | number; force?: boolean }) => Promise<unknown>;
  /** What the single-session store update resolves or throws, per call. */
  updateSession?: (id: string, data: { archived: number; force?: boolean }) => Promise<unknown>;
} = {}) {
  const stop = await installEngineContextFixture("archive-sidebar");
  const directory = engines.engineDirectory.value!, connection = directory.items.value[0];
  const previousActive = engines.activeEngineSession.value;
  engines.activeEngineSession.value = { ...archivedRow("two"), archived: 0, connection_id: connection.connection_id, product_id: connection.product_id } as NonNullable<typeof previousActive>;
  const navigations: unknown[] = [], messages: string[] = [], calls: unknown[] = [];
  const notice = node();
  const message = Object.assign((options: { message: Vue.VNode; onClose: () => void }) => {
    renderer.render(options.message, notice);
    return { close() { renderer.render(null, notice); options.onClose(); } };
  }, { success: (value: string) => messages.push(value), error: (value: string) => messages.push(value) });
  const route = Vue.ref({ name: "chat", params: { sessionId: "two" } });
  const store = Vue.reactive({ currentSessionId: "two" as string | null, currentProjectId: "project", managedDevices: [], deviceCatalog: [], loadProjects: async () => {}, updateSession: async (id: string, data: { archived: number; force?: boolean }) => { calls.push(["update", id, data]); return options.updateSession?.(id, data); },
    canSelectProject: options.canSelectProject ?? (() => true),
    selectProject: (row: api.ProjectItem, selection?: { preferPrimary?: boolean }) => { calls.push(["select", row.id, selection?.preferPrimary]); },
    rememberProjectPrimary: (row: api.ProjectItem) => { calls.push(["primary", row.id]); },
  });
  const comp = component("../src/components/sidebar/Sidebar.vue", {
    vue: options.nextTick ? { ...Vue, nextTick: options.nextTick } : Vue,
    "element-plus/es/components/index.mjs": {
      ElMessage: message,
      ElMessageBox: { confirm: options.confirm ?? (async () => {}) },
    },
    "../../services/engineSelection": engines, "../../services/projectScope": projectScope, "../../utils/userScope": scope, "../../utils/batchResults": results, "../../utils/archiveConsent": consent,
    "../../icons/element": { Search: stub, Plus: stub, Folder: stub, FolderAdd: stub, Edit: stub, MoreFilled: stub, FolderRemove: stub, Close: stub, Setting: stub, MagicStick: stub, Monitor: stub, ArrowRight: stub, Delete: stub, SwitchButton: stub, ArrowDown: stub },
    "../../stores/app": { useAppStore: () => store }, "../../stores/auth": { useAuthStore: () => ({ user: null }) },
    "../../router": { router: { currentRoute: route,
      push: async (target: unknown) => {
        navigations.push(target);
        if (options.push) await options.push();
        else { route.value = { name: "home", params: { sessionId: "" } }; store.currentSessionId = null; }
      },
      replace: async (target: unknown) => { navigations.push(target); directory.select(connection.connection_id); },
    }, navigateSettingsTab: () => {} },
    "../../api": { ...api, sessions: { ...api.sessions,
      batchUpdate: async (ids: string[], data: { archived: boolean | number; force?: boolean }) => {
        calls.push([ids, data]);
        return options.respond ? options.respond({ ids, ...data }) : result;
      },
      removeReference: async (input: { id: string }) => { calls.push(input); return { id: input.id, removed_side_chat_ids: [] }; },
    } },
    "../../caches/resources": resources, "../../utils/sessionStatus": sessionStatus,
    "../../utils/sessionActivity": activity, "../../composables/useLocale": locale, "../../utils/deviceDisplay": devices, "../../utils/persistedSidebar": persisted,
    "./SessionSearchDialog.vue": stub, "./SidebarSessionRow.vue": stub, "../chat/ChatIcon.vue": stub, "../chat/ProjectDialog.vue": stub, "../common/DeviceTypeIcon.vue": stub,
    "../chat/ProjectDetailsPopover.vue": stub,
  }, false);
  const app = renderer.createApp(comp); const instance = app.mount(node()) as unknown as { $: { setupState: unknown } };
  const actions = instance.$.setupState as {
    onUngroupedCommand: (cmd: string, rows: api.SessionItem[]) => Promise<void>;
    archiveSession: (row: api.SessionItem) => Promise<void>;
    onProjectCommand: (cmd: string, row: api.ProjectItem) => Promise<void>;
    onProjectSaved: (row: api.ProjectItem, changes?: { primaryChanged: boolean }) => Promise<void>;
    goHomeWithProject: (row: api.ProjectItem) => Promise<void>;
    openAddProject: () => void;
  };
  resources.sessionsCache.set([archivedRow("one"), archivedRow("two")].map(item => ({ ...item, archived: 0 })));
  let mounted = true;
  function unmount() {
    if (!mounted) return;
    mounted = false;
    app.unmount();
  }
  return { actions, store, route, navigations, messages, notice, calls, unmount, dispose() { unmount(); engines.activeEngineSession.value = previousActive; stop(); } };
}

const sidebarProject = (id = "project"): api.ProjectItem => ({ id, title: id, workspaces: [
  { id: "B", name: "Primary", device_id: "remote", path: "/primary" },
  { id: "A", name: "Previously used", device_id: "local", path: "/manual" },
] }) as api.ProjectItem;

test("real sidebar project saves remember explicit primary edits without rebinding sessions or other home projects", async () => {
  const mounted = await sidebarMount({});
  try {
    const row = sidebarProject();
    await mounted.actions.onProjectCommand("edit", row);
    await mounted.actions.onProjectSaved(row, { primaryChanged: true });
    assert.deepEqual(mounted.calls, [["primary", "project"]]); assert.equal(mounted.store.currentSessionId, "two");
    mounted.calls.length = 0; mounted.store.currentSessionId = null;
    await mounted.actions.onProjectSaved(row, { primaryChanged: false });
    assert.deepEqual(mounted.calls, [["select", "project", false]]);
    mounted.calls.length = 0;
    await mounted.actions.onProjectSaved(row, { primaryChanged: true });
    assert.deepEqual(mounted.calls, [["primary", "project"], ["select", "project", true]]);
    mounted.calls.length = 0;
    const other = sidebarProject("other"); await mounted.actions.onProjectCommand("edit", other);
    await mounted.actions.onProjectSaved(other, { primaryChanged: true });
    assert.deepEqual(mounted.calls, [["primary", "other"]]); assert.deepEqual(mounted.navigations, []);
  } finally { mounted.dispose(); }
});

test("real sidebar neither navigates nor adopts an ineligible SSH project from plus or create", async () => {
  const mounted = await sidebarMount({}, { canSelectProject: row => row.workspaces.every(workspace => workspace.device_id !== "ssh") });
  try {
    const row = sidebarProject();
    row.workspaces.push({ ...row.workspaces[0], id: "ssh-dir", device_id: "ssh" });
    await mounted.actions.goHomeWithProject(row);
    mounted.actions.openAddProject();
    await mounted.actions.onProjectSaved(row);
    assert.deepEqual(mounted.navigations, []);
    assert.deepEqual(mounted.calls, []);
    assert.equal(mounted.store.currentSessionId, "two");
  } finally { mounted.dispose(); }
});

test("real sidebar creation carries explicit primary preference through home reset; ordinary project plus keeps remembered selection", async () => {
  const mounted = await sidebarMount({});
  try {
    mounted.actions.openAddProject();
    await mounted.actions.onProjectSaved(sidebarProject(), { primaryChanged: true });
    assert.deepEqual(mounted.navigations, [{ name: "home" }]);
    assert.deepEqual(mounted.calls, [["primary", "project"], ["select", "project", true]]);
    mounted.calls.length = 0;
    await mounted.actions.goHomeWithProject(sidebarProject());
    assert.deepEqual(mounted.calls, [["select", "project", undefined]]);
  } finally { mounted.dispose(); }
});

test("real sidebar old home navigation cannot select after an owner change, a new session, a later navigation or unmount", async () => {
  for (const change of ["owner", "session", "superseded", "unmount"] as const) {
    const releases: Array<() => void> = [];
    const mounted = await sidebarMount({}, { push: () => new Promise(resolve => releases.push(resolve)) });
    let disposed = false;
    try {
      const pending = mounted.actions.goHomeWithProject(sidebarProject());
      mounted.route.value = { name: "home", params: { sessionId: "" } }; mounted.store.currentSessionId = null;
      if (change === "owner") scope.adoptUserScope("sidebar-next-owner");
      if (change === "session") { mounted.store.currentSessionId = "new-session"; mounted.route.value = { name: "chat", params: { sessionId: "new-session" } }; }
      if (change === "unmount") { mounted.dispose(); disposed = true; }
      let latest: Promise<void> | undefined;
      if (change === "superseded") latest = mounted.actions.goHomeWithProject(sidebarProject("latest"));
      releases[0](); await pending;
      assert.deepEqual(mounted.calls, [], change);
      if (latest) { releases[1](); await latest; assert.deepEqual(mounted.calls, [["select", "latest", undefined]]); }
    } finally { if (!disposed) mounted.dispose(); }
  }
});

test("real sidebar rechecks the session after nextTick before applying the project", async () => {
  let release!: () => void;
  const mounted = await sidebarMount({}, { nextTick: () => new Promise(resolve => { release = resolve; }) });
  try {
    const pending = mounted.actions.goHomeWithProject(sidebarProject()); await flush();
    mounted.store.currentSessionId = "new-session";
    mounted.route.value = { name: "chat", params: { sessionId: "new-session" } };
    release(); await pending;
    assert.deepEqual(mounted.calls, []);
  } finally { mounted.dispose(); }
});

test("real sidebar batch archive removes successful IDs only, preserves failed current route without an error popup", async () => {
  const mounted = await sidebarMount({ updated: ["one"], archived: true, failed: [{ id: "two", code: "ENGINE_UNAVAILABLE" }] });
  try {
    await mounted.actions.onUngroupedCommand("archive-all", [archivedRow("one"), archivedRow("two")]);
    assert.deepEqual(resources.sessionsCache.items.value.map(item => item.id), ["two"]);
    assert.equal(mounted.store.currentSessionId, "two"); assert.deepEqual(mounted.navigations, []);
    assert.deepEqual(mounted.messages, []);
    assert.match(text(mounted.notice), /已归档的聊天撤销/);
    await find(mounted.notice, host => host.tag === "button" && text(host) === "撤销")!.props.onClick();
    assert.deepEqual(mounted.calls.at(-1), [["one"], { archived: 0 }]);
  } finally { mounted.dispose(); }
  const success = await sidebarMount({ updated: ["one", "two"], archived: true, failed: [] });
  try {
    await success.actions.onUngroupedCommand("archive-all", [archivedRow("one"), archivedRow("two")]);
    assert.deepEqual(success.navigations, [{ name: "home" }]); assert.equal(success.store.currentSessionId, null);
  } finally { success.dispose(); }
  const partialCurrent = await sidebarMount({ updated: ["two"], archived: true, failed: [{ id: "one", code: "ENGINE_UNAVAILABLE" }] });
  try {
    await partialCurrent.actions.onUngroupedCommand("archive-all", [archivedRow("one"), archivedRow("two")]);
    assert.deepEqual(partialCurrent.navigations, [{ name: "home" }]);
    assert.deepEqual(resources.sessionsCache.items.value.map(item => item.id), ["one"]);
    assert.deepEqual(partialCurrent.messages, []);
    assert.match(text(partialCurrent.notice), /已归档的聊天撤销/);
  } finally { partialCurrent.dispose(); }
});

test("offline batch confirmation removes only offered rows and cannot cross accounts", async () => {
  for (const switchAccount of [false, true]) {
    let prompts = 0;
    const mounted = await sidebarMount({ updated: [], archived: true, failed: [
      // The engine always states what blocks an archive (SK-07): here an item waiting for the user's answer.
      { id: "one", code: "ARCHIVE_BLOCKED", details: { activity: "idle", pending_block_count: 1, queued_input_count: 0 } },
      { id: "two", code: "ENGINE_UNAVAILABLE", removal_confirmation_id: "attempt" },
    ] }, { confirm: async () => { if (++prompts === 2 && switchAccount) scope.adoptUserScope("changed-owner"); } });
    try {
      await mounted.actions.onUngroupedCommand("archive-all", [archivedRow("one"), archivedRow("two")]);
      assert.equal(prompts, 2);
      assert.deepEqual(mounted.calls.slice(1), switchAccount ? [] : [{ id: "two", removal_confirmation_id: "attempt" }]);
      if (!switchAccount) {
        assert.deepEqual(resources.sessionsCache.items.value.map(item => item.id), ["one"]);
        assert.deepEqual(mounted.navigations, [{ name: "home" }]);
        assert.equal(engines.activeEngineSession.value, null);
        assert.equal(text(mounted.notice), "");
      }
    } finally { mounted.dispose(); }
  }
});

test("sidebar group archive confirmation outlives the flyout but not the initiating account", async () => {
  const rows = [archivedRow("one"), archivedRow("two")];
  for (const accountChanges of [false, true]) {
    let confirm!: () => void;
    const mounted = await sidebarMount({ updated: ["one", "two"], archived: true, failed: [] }, {
      confirm: () => new Promise(resolve => { confirm = resolve; }),
    });
    try {
      const pending = mounted.actions.onUngroupedCommand("archive-all", rows);
      mounted.unmount();
      if (accountChanges) scope.adoptUserScope("next-archive-owner");
      assert.deepEqual(mounted.calls, [], "no request before confirming");
      confirm();
      await pending;
      if (accountChanges) {
        assert.deepEqual(mounted.calls, []);
        assert.deepEqual(mounted.messages, []);
        assert.deepEqual(mounted.navigations, []);
      } else {
        assert.deepEqual(mounted.calls, [[["one", "two"], { archived: 1 }]]);
        assert.deepEqual(resources.sessionsCache.items.value, []);
        assert.deepEqual(mounted.navigations, [{ name: "home" }]);
        assert.match(text(mounted.notice), /已归档 2 个会话撤销/);
      }
    } finally { mounted.dispose(); }
  }
});

test("real sidebar batch archive asks once before stopping running sessions, and retries only the confirmed ones with the wind-down", async () => {
  const running = { activity: "running", pending_block_count: 0, queued_input_count: 0 };
  // Declined: the archive-all confirmation is agreed, the first request only checked, and the stop-and-archive
  // question is answered with cancel, so nothing else is sent.
  const declined = await sidebarMount(undefined, {
    respond: async () => ({ updated: [], archived: true, failed: [{ id: "one", code: "ARCHIVE_BLOCKED", details: running }] }),
    confirm: async (message: unknown) => { if (String(message).includes("正在运行")) throw "cancel"; },
  });
  try {
    await declined.actions.onUngroupedCommand("archive-all", [archivedRow("one")]);
    assert.deepEqual(declined.calls, [[["one"], { archived: 1 }]]);
    assert.deepEqual(resources.sessionsCache.items.value.map(item => item.id), ["one", "two"]);
    assert.deepEqual(declined.navigations, []); assert.deepEqual(declined.messages, []);
  } finally { declined.dispose(); }
  // Confirmed: the quiet session archived on the check, the refused one is sent again alone with the wind-down.
  const stopQuestions: string[] = [];
  const confirmed = await sidebarMount(undefined, {
    confirm: async (message: unknown) => { if (String(message).includes("正在运行")) stopQuestions.push(String(message)); },
    respond: async request => request.force
      ? { updated: request.ids, archived: true, failed: [] }
      : { updated: ["two"], archived: true, failed: [{ id: "one", code: "ARCHIVE_BLOCKED", details: running }] },
  });
  try {
    await confirmed.actions.onUngroupedCommand("archive-all", [archivedRow("one"), archivedRow("two")]);
    assert.deepEqual(confirmed.calls, [[["one", "two"], { archived: 1 }], [["one"], { archived: 1, force: true }]]);
    assert.deepEqual(resources.sessionsCache.items.value.map(item => item.id), []);
    assert.deepEqual(stopQuestions.length, 1); assert.match(stopQuestions[0], /1 个会话正在运行/);
  } finally { confirmed.dispose(); }
  // A session that only waits for the user's answer is not a running task: it is kept and not asked about.
  const waiting = { activity: "idle", pending_block_count: 1, queued_input_count: 0 };
  const stopQuestionsWhileIdle: string[] = [];
  const idle = await sidebarMount(undefined, {
    respond: async () => ({ updated: [], archived: true, failed: [{ id: "one", code: "ARCHIVE_BLOCKED", details: waiting }] }),
    confirm: async (message: unknown) => { if (String(message).includes("正在运行")) stopQuestionsWhileIdle.push(String(message)); },
  });
  try {
    await idle.actions.onUngroupedCommand("archive-all", [archivedRow("one")]);
    assert.deepEqual(stopQuestionsWhileIdle, [], "a session waiting for an answer is not asked about as a running task");
    assert.deepEqual(idle.calls, [[["one"], { archived: 1 }]]);
    assert.deepEqual(resources.sessionsCache.items.value.map(item => item.id), ["one", "two"]);
  } finally { idle.dispose(); }
});

test("real sidebar single-session archive asks once and retries with the confirmed wind-down", async () => {
  const running = { activity: "running", pending_block_count: 1, queued_input_count: 2 };
  const blocked = Object.assign(new api.ApiError("The session still has work", "ARCHIVE_BLOCKED", false, 400), { details: running });
  const receipt = { id: "one", updated: true, archived: true, engine_archived: true };
  const updates: unknown[] = [];
  // Declined: one check, one question answered with cancel, and the wind-down is never sent.
  const declined = await sidebarMount(undefined, {
    confirm: async () => { throw "cancel"; },
    updateSession: async (_id, data) => { updates.push(data); if (data.force !== true) throw blocked; return receipt; },
  });
  try {
    await declined.actions.archiveSession(archivedRow("one"));
    assert.deepEqual(updates, [{ archived: 1 }]);
    assert.deepEqual(declined.navigations, []); assert.deepEqual(declined.messages, []);
  } finally { declined.dispose(); }
  // Confirmed: the question names what the engine said is pending, then the wind-down archives the session.
  updates.length = 0;
  const questions: string[] = [];
  const confirmed = await sidebarMount(undefined, {
    confirm: async (...args: unknown[]) => { questions.push(String(args[0])); },
    updateSession: async (_id, data) => { updates.push(data); if (data.force !== true) throw blocked; return receipt; },
  });
  try {
    await confirmed.actions.archiveSession(archivedRow("one"));
    assert.deepEqual(updates, [{ archived: 1 }, { archived: 1, force: true }]);
    assert.equal(questions.length, 1);
    assert.match(questions[0], /正在运行/); assert.match(questions[0], /1/); assert.match(questions[0], /2/);
  } finally { confirmed.dispose(); }
  // An idle session archives on the first request without any question.
  updates.length = 0;
  const quiet = await sidebarMount(undefined, {
    confirm: async () => { assert.fail("an idle session is archived without a question"); },
    updateSession: async (_id, data) => { updates.push(data); return receipt; },
  });
  try {
    await quiet.actions.archiveSession(archivedRow("one"));
    assert.deepEqual(updates, [{ archived: 1 }]);
  } finally { quiet.dispose(); }
});
