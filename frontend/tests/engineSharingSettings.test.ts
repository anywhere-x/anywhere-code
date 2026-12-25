import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as api from "../src/api";
import * as locale from "../src/composables/useLocale";
import * as userScope from "../src/utils/userScope";
import * as engineSelection from "../src/services/engineSelection";
import * as deviceHost from "../src/services/deviceHostSelection";
import * as deviceShare from "../src/components/settings/deviceShare";
import * as errorMessages from "../src/utils/engineErrorMessage";
import * as engineDisplay from "../src/utils/engineDisplay";
import * as appearance from "../src/stores/engineAppearance";
import * as directoryModule from "../src/stores/engineDirectory";
import * as editorModule from "../src/stores/engineConnectionEditor";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { descriptor } = parse(readFileSync(new URL("../src/components/settings/EnginesSettings.vue", import.meta.url), "utf8"));
const compiled = transformSync(compileScript(descriptor, { id: "engine-settings", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });

type Host = { tag: string; children: Host[]; parent: Host | null; props: Record<string, any>; text: string };
const node = (tag = ""): Host => ({ tag, children: [], parent: null, props: {}, text: "" });
const renderer = Vue.createRenderer<Host, Host>({ createElement: node, createText: text => ({ ...node(), text }), createComment: () => node(),
  setText: (el, text) => { el.text = text; }, setElementText: (el, text) => { el.text = text; }, patchProp: (el, key, _, value) => { el.props[key] = value; },
  insert: (el, parent, anchor) => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); el.parent = parent; const at = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(at < 0 ? parent.children.length : at, 0, el); },
  remove: el => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); }, parentNode: el => el.parent, nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null });
const text = (host: Host): string => host.text + host.children.map(text).join("");
const find = (host: Host, predicate: (node: Host) => boolean): Host | undefined => predicate(host) ? host : host.children.map(child => find(child, predicate)).find(Boolean);
const stub = Vue.defineComponent(() => () => null);
const engineIcon = Vue.defineComponent({
  props: { kind: String, color: String },
  setup: (props) => () => Vue.h("svg", { "data-engine-kind": props.kind, color: props.color }),
});
const remote: EngineConnectionDTO = { connection_id: "remote", owner_user_id: "sharing-user", name: "Remote", kind: "manual_remote", endpoint: "https://example.test", product_id: "p", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: false, local_device_allowed: true, created_at: "", updated_at: "" };
const local: EngineConnectionDTO = { ...remote, connection_id: "local", name: "Local", kind: "builtin_local" };
const localSwitch = (root: Host) => find(root, host => host.props.role === "switch");
function assertNoEnginePicker(root: Host) {
  assert.equal(find(root, host => host.tag === "button" && "aria-pressed" in host.props), undefined);
}
const stopButton = (root: Host) => find(root, host => host.tag === "button" && text(host) === "停用");
const stop = (root: Host) => {
  const button = stopButton(root);
  assert.ok(button, "Missing Deactivate button");
  return button.props.onClick();
};
const flush = () => Vue.nextTick();
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

type Options = {
  connection?: Partial<EngineConnectionDTO>;
  confirm?: () => Promise<unknown>;
  beforeLocalDevice?: () => Promise<unknown>;
  beforeDeactivate?: () => Promise<unknown>;
};
async function mount(t: TestContext, options: Options = {}) {
  userScope.adoptUserScope("sharing-user");
  let stored = { ...remote, local_device_allowed: false, ...options.connection };
  const localWrites: Array<[string, { expected_revision: string; allow: boolean }]> = [];
  const deactivations: Array<[string, string]> = [];
  const confirmations: Array<{ message: string; title: string; confirmButtonText: string }> = [];
  const state = directoryModule.createEngineDirectoryState("sharing-user", "window", { list: async () => ({ connections: [local, stored] }) });
  await state.load();
  engineSelection.engineDirectory.value = state;
  function write(id: string, revision: string, patch: Partial<EngineConnectionDTO>) {
    assert.equal(id, stored.connection_id);
    assert.equal(revision, stored.connection_revision);
    stored = { ...stored, ...patch, connection_revision: String(BigInt(revision) + 1n) };
    return stored;
  }
  const select = t.mock.method(api.engineConnections, "select", async () => assert.fail("Settings must not select an engine"));
  const transport = {
    ...api.engineConnections,
    async deactivate(id: string, revision: string) {
      deactivations.push([id, revision]);
      const updated = write(id, revision, { configuration_sharing_allowed: false });
      await options.beforeDeactivate?.();
      return updated;
    },
    async setLocalDevice(id: string, input: { expected_revision: string; allow: boolean }) {
      localWrites.push([id, input]);
      await options.beforeLocalDevice?.();
      return write(id, input.expected_revision, { local_device_allowed: input.allow });
    },
  };
  const modules: Record<string, unknown> = {
    vue: Vue,
    "element-plus/es/components/index.mjs": { ElMessageBox: { confirm: async (message: string, title: string, { confirmButtonText }: { confirmButtonText: string }) => {
      confirmations.push({ message, title, confirmButtonText });
      await options.confirm?.();
    } } },
    "../../api": { engineConnections: transport },
    "../../services/engineSelection": {
      engineDirectory: engineSelection.engineDirectory,
      ensureEngineDirectory: engineSelection.ensureEngineDirectory,
      useLocalDeviceStatuses: () => ({ status: () => ({ state: "connecting" }), restart: () => {}, stop: () => {} }),
      retryDeviceHostConnection: async () => false,
    },
    "../../services/deviceHostSelection": deviceHost, "./deviceShare": deviceShare,
    "../../stores/engineAppearance": appearance,
    "../../stores/engineConnectionEditor": editorModule, "../../stores/engineDirectory": directoryModule,
    "../../utils/engineErrorMessage": errorMessages, "../../utils/engineDisplay": engineDisplay,
    "../../utils/userScope": userScope, "../../composables/useLocale": locale, "./EngineConnectionForm.vue": stub,
    "../../icons/element": { ArrowDown: stub, Engine: stub, Lock: stub }, "../common/EngineRunIcon.vue": engineIcon,
  };
  const component = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", compiled.code)((name: string) => { if (!(name in modules)) throw new Error(`Unexpected module ${name}`); return modules[name]; }, component, component.exports);
  const app = renderer.createApp(component.exports.default);
  app.component("el-button", Vue.defineComponent({ setup: (_, { attrs, slots }) => () => Vue.h("button", attrs, slots.default?.()) }));
  app.component("el-icon", Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h("span", slots.default?.()) }));
  app.component("el-dialog", stub);
  app.component("el-switch", Vue.defineComponent({
    props: { modelValue: Boolean, disabled: Boolean, onChange: Function },
    setup: (props, { attrs }) => () => Vue.h("button", {
      ...attrs, role: "switch", "aria-checked": props.modelValue, disabled: props.disabled,
      onClick: () => { if (!props.disabled) return props.onChange?.(!props.modelValue); },
    }),
  }));
  const root = node(); app.mount(root);
  let mounted = true;
  const unmount = () => { if (mounted) { mounted = false; app.unmount(); } };
  t.after(() => { unmount(); userScope.clearUserScope(); });
  await flush();
  return { root, unmount, select, localWrites, deactivations, confirmations, state };
}

test("the separate local-device switch waits for its receipt and preserves the home draft and sharing authorization", async (t) => {
  const gate = deferred();
  const { root, state, select, localWrites, confirmations } = await mount(t, { beforeLocalDevice: () => gate.promise });
  assert.match(text(root), /Remote/);
  assertNoEnginePicker(root);
  const target = localSwitch(root);
  assert.ok(target);
  assert.match(target.props["aria-label"], /此电脑/);
  assert.equal(target.props["aria-checked"], false);
  const enabling = target.props.onClick();
  await flush();
  assert.deepEqual(localWrites, [["remote", { expected_revision: "1", allow: true }]]);
  assert.deepEqual(confirmations, []);
  assert.equal(target.props.disabled, true);
  assert.equal(target.props["aria-checked"], false);
  gate.release();
  await enabling;
  await flush();
  assert.equal(localSwitch(root)?.props["aria-checked"], true);
  assert.equal(localSwitch(root)?.props.disabled, false);
  const record = state.items.value.find(c => c.connection_id === "remote");
  assert.equal(record?.configuration_sharing_allowed, false);
  assert.equal(record?.connection_revision, "2");
  assert.equal(state.selected.value?.connection_id, "local");
  assert.equal(select.mock.callCount(), 0);
});

test("a failed local-device update keeps the confirmed switch state and shows an actionable error", async (t) => {
  const { root, state, localWrites, select } = await mount(t, { beforeLocalDevice: async () => { throw Object.assign(new Error("fixture private detail"), { code: "ENGINE_UNAVAILABLE" }); } });
  await localSwitch(root)!.props.onClick();
  await flush();
  const alert = find(root, host => host.props.role === "alert");
  assert.ok(alert);
  assert.match(text(alert), /检查网络和地址/);
  assert.doesNotMatch(text(alert), /fixture private detail/);
  assert.deepEqual(localWrites, [["remote", { expected_revision: "1", allow: true }]]);
  assert.equal(state.selected.value?.connection_id, "local");
  assert.equal(localSwitch(root)?.props["aria-checked"], false);
  assert.equal(localSwitch(root)?.props.disabled, false);
  assert.equal(select.mock.callCount(), 0);
});

test("directory errors offer a retry without exposing an engine picker", async (t) => {
  const { root, state, select } = await mount(t);
  state.error.value = { code: "ENGINE_UNAVAILABLE", retryable: true };
  state.status.value = "error";
  await flush();
  const alert = find(root, host => host.props.role === "alert");
  assert.ok(alert);
  assertNoEnginePicker(root);
  const retry = find(alert, host => host.tag === "button" && text(host) === "重试");
  assert.ok(retry);
  await retry.props.onClick();
  await flush();
  assert.equal(state.status.value, "ready");
  assertNoEnginePicker(root);
  assert.equal(select.mock.callCount(), 0);
});

test("Deactivate confirms the operation, sends the rendered revision and awaits the receipt", async (t) => {
  const confirmation = deferred(), response = deferred(), submitted = deferred();
  const { root, state, select, localWrites, confirmations, deactivations } = await mount(t, {
    connection: { configuration_sharing_allowed: true, local_device_allowed: true }, confirm: () => confirmation.promise,
    beforeDeactivate: () => { submitted.release(); return response.promise; },
  });
  const pending = stop(root);
  assert.deepEqual(deactivations, []);
  assert.equal(confirmations[0].title, "停用");
  assert.equal(confirmations[0].confirmButtonText, "停用");
  assert.match(confirmations[0].message, /不再向这台引擎发送新消息.*运行中的任务保留.*重新选择/);
  confirmation.release(); await submitted.promise; await flush();
  assert.deepEqual(deactivations, [["remote", "1"]]);
  assert.equal(stopButton(root)?.props.disabled, true);
  assert.equal(localSwitch(root)?.props.disabled, true);
  await localSwitch(root)!.props.onClick();
  assert.deepEqual(localWrites, []);
  response.release(); await pending; await flush();
  assert.equal(stopButton(root), undefined);
  assert.equal(localSwitch(root)?.props.disabled, false);
  assert.equal(localSwitch(root)?.props["aria-checked"], true);
  assert.equal(state.items.value.find(c => c.connection_id === "remote")?.configuration_sharing_allowed, false);
  assert.equal(select.mock.callCount(), 0);
});

test("deactivation receipt still updates the current owner directory after leaving settings", async (t) => {
  const response = deferred(), submitted = deferred();
  const { root, unmount, state } = await mount(t, { connection: { configuration_sharing_allowed: true }, beforeDeactivate: () => { submitted.release(); return response.promise; } });
  const pending = stop(root);
  await submitted.promise;
  unmount();
  response.release();
  await pending;
  const record = state.items.value.find(c => c.connection_id === "remote");
  assert.equal(record?.configuration_sharing_allowed, false);
  assert.equal(record?.connection_revision, "2");
});

test("cancelling deactivation retains the currently usable connection", async (t) => {
  const { root, deactivations } = await mount(t, { connection: { configuration_sharing_allowed: true }, confirm: async () => { throw "cancel"; } });
  await stop(root); await flush();
  assert.deepEqual(deactivations, []);
  assert.equal(stopButton(root)?.props.disabled, false);
});

test("an old account's confirmation cannot deactivate a connection", async (t) => {
  const confirmation = deferred();
  const { root, confirmations, deactivations } = await mount(t, { connection: { configuration_sharing_allowed: true }, confirm: () => confirmation.promise });
  const pending = stop(root);
  assert.equal(confirmations.length, 1);
  userScope.adoptUserScope("other-sharing-user");
  confirmation.release();
  await pending;
  assert.deepEqual(deactivations, []);
});

function replaceGlobal(t: TestContext, key: "localStorage" | "window", value: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original);
    else Reflect.deleteProperty(globalThis, key);
  });
}
function browserColorStorage(t: TestContext) {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  replaceGlobal(t, "localStorage", storage);
  return { values, storage };
}
function colorTrigger(root: Host, connection: EngineConnectionDTO): Host {
  const card = find(root, host => host.tag === "article" && host.props["aria-label"] === engineDisplay.engineDisplayName(connection));
  assert.ok(card);
  const trigger = find(card, host => host.tag === "button" && "aria-expanded" in host.props);
  assert.ok(trigger);
  return trigger;
}
function swatch(root: Host, id: Exclude<appearance.EngineColorPreference, "auto">): Host {
  const button = find(root, host => host.tag === "button" && host.props["aria-label"] === locale.t(`engines.appearance.colors.${id}`));
  assert.ok(button);
  return button;
}
function autoColorButton(root: Host): Host {
  const button = find(root, host => host.tag === "button" && text(host) === locale.t("engines.appearance.auto"));
  assert.ok(button);
  return button;
}

test("choosing red updates the card and a sidebar-style computed, and a failed reset leaves the saved color selected", async (t) => {
  const { storage, values } = browserColorStorage(t);
  const { root, state, select, localWrites, deactivations } = await mount(t);
  const sidebarColor = Vue.computed(() => appearance.engineIconColor(state.items.value.find(c => c.connection_id === remote.connection_id)));
  const automatic = sidebarColor.value;
  const red = "#c8585c";
  assert.notEqual(automatic, red);
  const trigger = colorTrigger(root, remote);
  const cloud = () => find(trigger, host => host.tag === "svg" && host.props["data-engine-kind"] === "manual_remote");
  const computer = () => find(colorTrigger(root, local), host => host.tag === "svg" && host.props["data-engine-kind"] === "builtin_local");
  const computerColor = computer()?.props.color;
  assert.ok(computerColor);
  assert.equal(cloud()?.props.color, automatic);
  assert.equal(trigger.props["aria-expanded"], false);
  let restoredFocus = false;
  trigger.props.onClick({ currentTarget: { focus: () => { restoredFocus = true; } } });
  await flush();
  assert.equal(trigger.props["aria-expanded"], true);
  assert.equal(autoColorButton(root).props["aria-pressed"], true);
  swatch(root, "red").props.onClick();
  assert.equal(sidebarColor.value, red);
  await flush();
  assert.equal(cloud()?.props.color, red);
  assert.equal(computer()?.props.color, computerColor);
  assert.equal(swatch(root, "red").props["aria-pressed"], true);
  assert.equal(swatch(root, "rose").props["aria-pressed"], false);
  assert.deepEqual([...values.values()], ["red"]);

  const failingWrite = t.mock.method(storage, "setItem", () => { throw new Error("Quota exceeded"); });
  swatch(root, "red").props.onClick();
  await flush();
  const alert = () => find(root, host => host.props.role === "alert");
  assert.equal(text(alert()!), locale.t("engines.appearance.saveFailed"));
  assert.equal(failingWrite.mock.callCount(), 1);
  assert.equal(sidebarColor.value, red);
  assert.equal(swatch(root, "red").props["aria-pressed"], true);
  assert.deepEqual([...values.values()], ["red"]);

  autoColorButton(root).props.onClick();
  await flush();
  assert.equal(text(alert()!), locale.t("engines.appearance.saveFailed"));
  assert.equal(failingWrite.mock.callCount(), 2);
  assert.equal(sidebarColor.value, red);
  assert.equal(swatch(root, "red").props["aria-pressed"], true);
  assert.deepEqual([...values.values()], ["red"]);

  failingWrite.mock.restore();
  autoColorButton(root).props.onClick();
  assert.equal(sidebarColor.value, automatic);
  await flush();
  assert.equal(cloud()?.props.color, automatic);
  assert.equal(autoColorButton(root).props["aria-pressed"], true);
  assert.equal(alert(), undefined);
  assert.deepEqual([...values.values()], ["auto"]);

  // Another window writes red before this renderer receives its next refresh event.
  const [remoteKey] = values.keys();
  values.set(remoteKey, "red");
  assert.equal(sidebarColor.value, automatic);
  autoColorButton(root).props.onClick();
  await flush();
  assert.equal(values.get(remoteKey), "auto");
  assert.equal(sidebarColor.value, automatic);
  assert.equal(alert(), undefined);
  const panel = find(root, host => host.props.id === trigger.props["aria-controls"]);
  assert.ok(panel);
  panel.props.onKeydown({ key: "Escape", stopPropagation() {}, preventDefault() {} });
  await flush();
  assert.equal(trigger.props["aria-expanded"], false);
  assert.equal(restoredFocus, true);

  assert.deepEqual(localWrites, []);
  assert.deepEqual(deactivations, []);
  assert.equal(state.items.value.find(c => c.connection_id === remote.connection_id)?.connection_revision, "1");
  assert.equal(state.selected.value?.connection_id, local.connection_id);
  assert.equal(select.mock.callCount(), 0);
});

test("stored colors are fenced by both account and connection and validated before becoming CSS", (t) => {
  const { values } = browserColorStorage(t);
  t.after(userScope.clearUserScope);
  const otherAccount = { ...remote, owner_user_id: "other-appearance-user" };
  const otherConnection = { ...remote, connection_id: "another-remote" };
  userScope.adoptUserScope(remote.owner_user_id);
  const sidebarColor = Vue.computed(() => appearance.engineIconColor(remote));
  const otherSidebarColor = Vue.computed(() => appearance.engineIconColor(otherAccount));
  const automatic = sidebarColor.value;
  const otherAutomatic = appearance.engineIconColor(otherConnection);
  assert.equal(appearance.engineIconColor(), undefined);
  assert.equal(appearance.engineIconColor(null), undefined);
  assert.equal(otherSidebarColor.value, undefined);
  assert.ok(appearance.engineIconPalette.some(option => option.color === automatic));
  const renamed = { ...remote, name: "Renamed", connection_revision: "2" };
  assert.equal(appearance.engineIconColor(renamed), automatic);

  const option = appearance.engineIconPalette.find(item => item.color !== automatic)!;
  assert.equal(appearance.setEngineColorPreference(remote, option.id), true);
  assert.equal(sidebarColor.value, option.color);
  assert.equal(appearance.engineIconColor(otherConnection), otherAutomatic);
  const [key] = values.keys();

  userScope.adoptUserScope(otherAccount.owner_user_id);
  assert.equal(sidebarColor.value, undefined);
  assert.equal(otherSidebarColor.value, automatic);
  assert.equal(appearance.engineColorPreference(otherAccount), "auto");
  assert.equal(appearance.setEngineColorPreference(remote, "auto"), false);
  assert.equal(values.get(key), option.id);
  const otherOption = appearance.engineIconPalette.find(item => item.id !== option.id)!;
  assert.equal(appearance.setEngineColorPreference(otherAccount, otherOption.id), true);
  assert.equal(values.size, 2);

  userScope.clearUserScope();
  assert.equal(otherSidebarColor.value, undefined);
  assert.equal(appearance.setEngineColorPreference(remote, "auto"), false);
  userScope.adoptUserScope(remote.owner_user_id);
  assert.equal(sidebarColor.value, option.color);
  assert.equal(otherSidebarColor.value, undefined);
  values.set(key, "url(https://example.test/color)");
  userScope.clearUserScope();
  userScope.adoptUserScope(remote.owner_user_id);
  assert.equal(sidebarColor.value, automatic);
  assert.equal(appearance.engineColorPreference(remote), "auto");
  assert.equal(appearance.setEngineColorPreference(remote, "__proto__" as appearance.EngineColorPreference), false);
});

test("browser storage events reread the changed appearance key and clear refreshes loaded colors", (t) => {
  const { values, storage } = browserColorStorage(t);
  const target = Object.assign(new EventTarget(), { localStorage: storage });
  replaceGlobal(t, "window", target);
  t.after(userScope.clearUserScope);
  userScope.adoptUserScope(remote.owner_user_id);
  const remoteColor = Vue.computed(() => appearance.engineIconColor(remote));
  const localColor = Vue.computed(() => appearance.engineIconColor(local));
  const remoteAutomatic = remoteColor.value;
  const localAutomatic = localColor.value;
  assert.equal(appearance.setEngineColorPreference(remote, "blue"), true);
  assert.equal(appearance.setEngineColorPreference(local, "blue"), true);
  const [remoteKey, localKey] = values.keys();
  const blue = "#4279d5";
  assert.equal(remoteColor.value, blue);
  assert.equal(localColor.value, blue);

  const reads = t.mock.method(storage, "getItem");
  values.set(remoteKey, "red");
  values.set(localKey, "rose");
  function dispatchStorage(key: string | null, storageArea: object = storage) {
    target.dispatchEvent(Object.assign(new Event("storage"), { key, storageArea, newValue: "green" }));
  }
  dispatchStorage("app.locale");
  dispatchStorage(remoteKey, {});
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(remoteColor.value, blue);
  dispatchStorage(remoteKey);
  assert.deepEqual(reads.mock.calls.map(call => call.arguments), [[remoteKey]]);
  assert.equal(remoteColor.value, "#c8585c");
  assert.equal(localColor.value, blue);

  values.clear();
  dispatchStorage(null);
  assert.deepEqual(new Set(reads.mock.calls.slice(1).map(call => call.arguments[0])), new Set([remoteKey, localKey]));
  assert.equal(remoteColor.value, remoteAutomatic);
  assert.equal(localColor.value, localAutomatic);
});

test("desktop canonical failures are visible and refocus refreshes the active account's loaded colors", async (t) => {
  const { values: browser } = browserColorStorage(t);
  const desktop = new Map<string, string>();
  const readKeys: string[] = [];
  let readFailed = true;
  let writeFailed = true;
  const target = Object.assign(new EventTarget(), { anywhereDesktop: {
    storageGet: () => assert.fail("Expected a canonical read receipt"),
    storageRead: (key: string) => {
      readKeys.push(key);
      return readFailed ? { status: "failed", code: "READ_FAILED" } : { status: "read", value: desktop.get(key) ?? null };
    },
    storageSet: (key: string, value: string) => {
      if (writeFailed) return { status: "failed", code: "WRITE_FAILED" };
      desktop.set(key, value);
      return { status: "persisted" };
    },
    storageRemove: () => assert.fail("Expected a durable preference write"),
  } });
  replaceGlobal(t, "window", target);
  const { root } = await mount(t);
  const automatic = appearance.engineIconColor(remote);
  const option = appearance.engineIconPalette.find(item => item.color !== automatic)!;
  colorTrigger(root, remote).props.onClick({ currentTarget: null });
  await flush();
  const alert = () => find(root, host => host.props.role === "alert");
  assert.equal(text(alert()!), locale.t("engines.appearance.readFailed"));
  assert.equal(autoColorButton(root).props["aria-pressed"], false);
  swatch(root, option.id).props.onClick();
  await flush();
  assert.equal(text(alert()!), locale.t("engines.appearance.saveFailed"));
  assert.equal(appearance.engineIconColor(remote), automatic);
  assert.equal(browser.size, 0);
  assert.equal(desktop.size, 0);

  readFailed = false;
  writeFailed = false;
  swatch(root, option.id).props.onClick();
  await flush();
  assert.equal(alert(), undefined);
  assert.equal(browser.size, 0);
  assert.deepEqual([...desktop.values()], [option.id]);
  userScope.clearUserScope();
  userScope.adoptUserScope(remote.owner_user_id);
  const sidebarColor = Vue.computed(() => appearance.engineIconColor(remote));
  assert.equal(sidebarColor.value, option.color);

  const [remoteKey] = desktop.keys();
  desktop.set(remoteKey, "red");
  readFailed = true;
  readKeys.length = 0;
  target.dispatchEvent(new Event("focus"));
  assert.deepEqual(readKeys, [remoteKey]);
  assert.equal(sidebarColor.value, option.color);

  readFailed = false;
  readKeys.length = 0;
  target.dispatchEvent(new Event("focus"));
  assert.deepEqual(readKeys, [remoteKey]);
  assert.equal(sidebarColor.value, "#c8585c");
  assert.equal(browser.size, 0);

  userScope.adoptUserScope("other-appearance-user");
  readKeys.length = 0;
  target.dispatchEvent(new Event("focus"));
  assert.deepEqual(readKeys, []);
  assert.equal(sidebarColor.value, undefined);
});
