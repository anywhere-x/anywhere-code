import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import * as api from "../src/api";
import * as locale from "../src/composables/useLocale";
import * as engineSelection from "../src/services/engineSelection";
import * as engineAppearance from "../src/stores/engineAppearance";
import * as directoryModule from "../src/stores/engineDirectory";
import * as engineDisplay from "../src/utils/engineDisplay";
import * as engineErrors from "../src/utils/engineErrorMessage";
import { appStorage } from "../src/utils/appStorage";
import * as userScope from "../src/utils/userScope";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { descriptor } = parse(readFileSync(new URL("../src/components/chat/EnginePicker.vue", import.meta.url), "utf8"));
const compiled = transformSync(compileScript(descriptor, { id: "home-engine-picker", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });

type Host = {
  tag: string; children: Host[]; parent: Host | null; props: Record<string, any>; text: string;
  focused: boolean; focus(): void; querySelector(selector: string): Host | null;
};
const node = (tag = ""): Host => ({
  tag, children: [], parent: null, props: {}, text: "", focused: false,
  focus() { this.focused = true; },
  querySelector(selector) {
    assert.equal(selector, "button:not([disabled])");
    return find(this, item => item.tag === "button" && !item.props.disabled) ?? null;
  },
});
const renderer = Vue.createRenderer<Host, Host>({
  createElement: node, createText: text => ({ ...node(), text }), createComment: () => node(),
  setText: (el, value) => { el.text = value; }, setElementText: (el, value) => { el.text = value; },
  patchProp: (el, key, _, value) => { el.props[key] = value; },
  insert: (el, parent, anchor) => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); el.parent = parent; const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, el); },
  remove: el => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); }, parentNode: el => el.parent,
  nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
});
const text = (host: Host): string => host.text + host.children.map(text).join("");
const find = (host: Host, predicate: (node: Host) => boolean): Host | undefined => predicate(host) ? host : host.children.map(child => find(child, predicate)).find(Boolean);
const button = (root: Host, label: string) => find(root, item => item.tag === "button" && text(item).includes(label));
const card = (root: Host) => find(root, item => item.tag === "button" && item.props["aria-haspopup"] === "dialog")!;
const menu = (root: Host) => find(root, item => item.props.role === "dialog");
const option = (root: Host, name: string) => find(root, item => item.tag === "button" && "aria-pressed" in item.props && text(item).includes(name));
const stub = Vue.defineComponent(() => () => null);

const popoverStub = Vue.defineComponent({
  props: { visible: Boolean },
  setup(props, { slots }) {
    return () => Vue.h("div", [
      ...(slots.reference?.() ?? []),
      ...(props.visible ? slots.default?.() ?? [] : []),
    ]);
  },
});

const builtin: EngineConnectionDTO = { connection_id: "local", owner_user_id: "picker-owner", name: "本地", kind: "builtin_local", endpoint: "http://127.0.0.1", product_id: "p", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: true, created_at: "", updated_at: "" };
const remote: EngineConnectionDTO = { ...builtin, connection_id: "remote", name: "Remote A", kind: "manual_remote", endpoint: "https://remote.invalid", configuration_sharing_allowed: false };
const disabled: EngineConnectionDTO = { ...remote, connection_id: "offline", name: "Offline engine", state: "disabled" };
const unconfigured: EngineConnectionDTO = { ...remote, connection_id: "unconfigured", name: "Unconfigured engine", credential_configured: false };

async function mount(t: TestContext, connections = [builtin, remote, disabled, unconfigured]) {
  const preferences = new Map<string, string>();
  t.mock.method(appStorage, "getItem", (key: string) => preferences.get(key) ?? null);
  t.mock.method(appStorage, "setItem", (key: string, value: string) => { preferences.set(key, value); });
  userScope.adoptUserScope(builtin.owner_user_id);
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/", name: "home", component: stub },
    { path: "/settings/engines", name: "settings-engines", component: stub },
  ] });
  await router.push({ name: "home", hash: "#draft" });
  t.mock.method(api.engineConnections, "list", async () => ({ connections }));
  await engineSelection.loadEngineDirectory();
  engineSelection.leaveEngineSession(true);
  const errors: string[] = [];
  const modules: Record<string, unknown> = {
    vue: Vue, "../../composables/useLocale": locale,
    "../../utils/engineDisplay": engineDisplay, "../../utils/engineErrorMessage": engineErrors,
    "../../utils/userScope": userScope, "../../services/engineSelection": engineSelection,
    "../../stores/engineAppearance": engineAppearance, "../../stores/engineDirectory": directoryModule, "../../router": { router },
    "../common/EngineRunIcon.vue": stub, "../../icons/element": { ArrowDown: stub },
    "element-plus/es/components/index.mjs": { ElMessage: { error: (message: string) => errors.push(message) } },
  };
  const component = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", compiled.code)((name: string) => { if (!(name in modules)) throw new Error(`Unexpected module ${name}`); return modules[name]; }, component, component.exports);
  const app = renderer.createApp(component.exports.default);
  app.config.globalProperties.$t = locale.t;
  app.component("el-popover", popoverStub);
  app.component("el-icon", stub);
  const root = node();
  app.mount(root);
  t.after(() => { app.unmount(); userScope.clearUserScope(); });
  return { root, router, errors };
}

async function openMenu(root: Host, detail = 1) {
  const trigger = card(root);
  assert.equal(trigger.props.disabled, false);
  trigger.props.onClick({ detail });
  await Vue.nextTick();
}

function pressKey(host: Host, key: string) {
  const handlers = host.props.onKeydown;
  assert.ok(handlers);
  const event = { key, preventDefault() {}, stopPropagation() {} };
  for (const handler of Array.isArray(handlers) ? handlers : [handlers]) handler(event);
}

test("the home chip identifies the draft engine and opens a labelled menu of usable engines", async (t) => {
  const { root } = await mount(t);
  assert.match(card(root).props["aria-label"], /切换引擎.*本地/);
  assert.equal(card(root).props["aria-expanded"], false);
  assert.equal(menu(root), undefined);
  await openMenu(root);
  assert.equal(card(root).props["aria-expanded"], true);
  assert.equal(menu(root)?.props["aria-label"], "选择Harness运行位置");
  assert.equal(find(menu(root)!, item => item.tag === "h3")?.text, "选择Harness运行位置");
  const localOption = option(root, "本地");
  assert.ok(localOption);
  assert.equal(localOption.props["aria-pressed"], true);
  assert.match(text(localOption), /在当前电脑上运行/);
  assert.equal(option(root, "Remote A")?.props["aria-pressed"], false);
  assert.equal(option(root, "Offline engine"), undefined);
  assert.equal(option(root, "Unconfigured engine"), undefined);
});

test("keyboard opening focuses an available option and Escape closes the menu and returns focus", async (t) => {
  const { root } = await mount(t);
  pressKey(card(root), "ArrowDown");
  await Vue.nextTick();
  assert.equal(card(root).props["aria-expanded"], true);
  assert.equal(option(root, "本地")?.focused, true);
  pressKey(menu(root)!, "Escape");
  await Vue.nextTick();
  assert.equal(menu(root), undefined);
  assert.equal(card(root).props["aria-expanded"], false);
  assert.equal(card(root).focused, true);
});

test("a pick closes the menu and displays the new draft engine only after its validation receipt", async (t) => {
  const { root, router } = await mount(t);
  let confirm!: (value: EngineConnectionDTO) => void;
  const request = t.mock.method(api.engineConnections, "select", () => new Promise<EngineConnectionDTO>(resolve => { confirm = resolve; }));
  const route = router.currentRoute.value;
  await openMenu(root);
  await option(root, "本地")!.props.onClick();
  assert.equal(request.mock.callCount(), 0);
  await openMenu(root, 0);
  assert.equal(option(root, "本地")?.focused, true);
  const pending = option(root, "Remote A")!.props.onClick({ detail: 0 });
  await Vue.nextTick();
  assert.equal(menu(root), undefined);
  assert.equal(card(root).props["aria-expanded"], false);
  assert.equal(card(root).props.disabled, true);
  assert.match(text(card(root)), /本地/);
  assert.deepEqual(request.mock.calls.map(call => call.arguments), [["remote", { expected_revision: "1" }]]);

  confirm({ ...remote, configuration_sharing_allowed: true, connection_revision: "2" });
  await pending;
  await Vue.nextTick();
  assert.equal(card(root).props.disabled, false);
  assert.match(text(card(root)), /Remote A/);
  assert.equal(router.currentRoute.value, route);
  await openMenu(root);
  assert.equal(option(root, "Remote A")?.props["aria-pressed"], true);
});

test("failed validation preserves the home draft and reports safe, actionable feedback", async (t) => {
  const { root, router, errors } = await mount(t);
  const route = router.currentRoute.value;
  const select = t.mock.method(api.engineConnections, "select", async () => {
    throw Object.assign(new Error("fixture private detail"), { code: "ENGINE_UNAVAILABLE" });
  });
  await openMenu(root);
  await option(root, "Remote A")!.props.onClick();
  await Vue.nextTick();
  assert.equal(select.mock.callCount(), 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /检查网络和地址/);
  assert.doesNotMatch(errors[0], /fixture private detail/);
  assert.match(text(card(root)), /本地/);
  assert.equal(card(root).props.disabled, false);
  assert.equal(router.currentRoute.value, route);
});

test("the empty menu offers engine management", async (t) => {
  const { root, router } = await mount(t, [disabled, unconfigured]);
  assert.match(text(card(root)), /选择Harness运行位置/);
  await openMenu(root);
  assert.match(text(menu(root)!), /没有可用的引擎连接/);
  const completed = new Promise<void>(resolve => router.afterEach(() => resolve()));
  button(root, "管理引擎")!.props.onClick();
  await completed;
  assert.equal(menu(root), undefined);
  assert.equal(router.currentRoute.value.name, "settings-engines");
});
