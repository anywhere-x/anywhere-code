import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as testLocale from "../src/composables/useLocale";
import * as userScope from "../src/utils/userScope";
import * as engineConnections from "../src/utils/engineConnections";
import * as errorMessage from "../src/utils/engineErrorMessage";
import { createEngineConnectionEditor } from "../src/stores/engineConnectionEditor";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";
const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const modules: Record<string, unknown> = {
  vue: Vue,
  "../../utils/userScope": userScope,
  "../../composables/useLocale": testLocale,
  "../../utils/engineErrorMessage": errorMessage,
  "../../utils/engineConnections": engineConnections,
};
const { descriptor } = parse(readFileSync(new URL("../src/components/settings/EngineConnectionForm.vue", import.meta.url), "utf8"));
const compiled = transformSync(compileScript(descriptor, { id: "engine-form", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });
const component = { exports: {} as { default: Vue.Component } };
new Function("require", "module", "exports", compiled.code)((name: string) => { if (!(name in modules)) throw new Error(`Unexpected module ${name}`); return modules[name]; }, component, component.exports);
type Host = {
  tagName: string; children: Host[]; parent: Host | null; props: Record<string, any>;
  text: string; value: string; type: string; focus: () => void;
};
const node = (tag = ""): Host => ({
  tagName: tag.toUpperCase(), children: [], parent: null, props: {}, text: "", value: "", type: "",
  focus() { this.props.focused = true; },
});
const renderer = Vue.createRenderer<Host, Host>({
  createElement: tag => node(tag), createText: text => ({ ...node(), text }), createComment: () => node(),
  setText: (el, value) => { el.text = value; }, setElementText: (el, value) => { el.text = value; },
  patchProp: (el, key, _, value) => {
    el.props[key] = value;
    if (key === "type") el.type = value;
    if (key === "value") el.value = value;
  },
  insert: (el, parent, anchor) => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); el.parent = parent; const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, el); },
  remove: el => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); },
  parentNode: el => el.parent, nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
});
const text = (host: Host): string => host.text + host.children.map(text).join("");
const find = (host: Host, predicate: (node: Host) => boolean): Host | undefined => predicate(host) ? host : host.children.map(child => find(child, predicate)).find(Boolean);
const all = (host: Host, predicate: (node: Host) => boolean): Host[] => [...(predicate(host) ? [host] : []), ...host.children.flatMap(child => all(child, predicate))];
const connection: EngineConnectionDTO = { connection_id: "remote", owner_user_id: "u", name: "Remote", kind: "manual_remote", endpoint: "https://example.test", deployment_id: "d", product_id: "p", connection_revision: "3", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: false, created_at: "", updated_at: "" };
async function flush() { for (let i = 0; i < 3; i++) { await Promise.resolve(); await Vue.nextTick(); } }
function mount(editor: ReturnType<typeof createEngineConnectionEditor>, listeners: { onSaved?: (saved: EngineConnectionDTO) => void } = {}) {
  const root = node();
  const globals = globalThis as Record<string, unknown>;
  const previousDocument = globals.document;
  globals.document = { getElementById: (id: string) => find(root, item => item.props.id === id) };
  const app = renderer.createApp(component.exports.default, { editor, ...listeners });
  // Native-facing component doubles for editor wiring. The browser suite covers the real Element Plus DOM and styling.
  app.component("el-form", Vue.defineComponent({ setup: (_, { attrs, slots }) => () => Vue.h("form", attrs, slots.default?.()) }));
  app.component("el-form-item", Vue.defineComponent({
    props: ["label", "for"],
    setup: (props, { slots }) => () => Vue.h("div", [Vue.h("label", { for: props.for }, props.label), slots.default?.()]),
  }));
  app.component("el-input", Vue.defineComponent({
    props: ["type", "modelValue"],
    emits: ["update:modelValue"],
    setup: (props, { attrs, emit }) => () => Vue.h(props.type === "textarea" ? "textarea" : "input", {
      ...attrs, type: props.type, value: props.modelValue,
      onInput: (value: string) => emit("update:modelValue", value),
    }),
  }));
  app.component("el-checkbox", Vue.defineComponent({
    props: ["modelValue"],
    setup: (props, { slots }) => () => Vue.h("label", [Vue.h("input", { type: "checkbox", checked: props.modelValue }), slots.default?.()]),
  }));
  app.component("el-button", Vue.defineComponent({ setup: (_, { attrs, slots }) => () => Vue.h("button", attrs, slots.default?.()) }));
  const unmount = app.unmount;
  app.unmount = () => {
    try { unmount(); } finally {
      if (previousDocument === undefined) delete globals.document;
      else globals.document = previousDocument;
    }
  };
  app.mount(root);
  return { root, app };
}

test("form exposes four labelled fields, preserves an existing key and tests without submitting a replacement", async () => {
  const calls: unknown[] = [];
  const verified = { deployment_id: "d", product_id: "p", product_auth_version: "1", product_key_version: "1", engine_api_version: "1", identity_schema_revision: "1" as const };
  const editor = createEngineConnectionEditor({ create: async () => connection, edit: async () => connection, test: async () => verified, testStored: async (...input) => { calls.push(input); return verified; } });
  editor.open(connection); const { root, app } = mount(editor);
  try {
    const fields = all(root, item => ["INPUT", "TEXTAREA"].includes(item.tagName) && item.type !== "checkbox");
    assert.equal(fields.length, 4);
    for (const field of fields) assert.ok(find(root, item => item.tagName === "LABEL" && item.props.for === field.props.id), "every field has a visible associated label");
    const key = find(root, item => item.props.name === "engine-private-key")!;
    assert.equal(key.value, ""); assert.equal(key.props.disabled, true); assert.match(text(root), /替换已有密钥/);
    find(root, item => item.tagName === "BUTTON" && text(item) === "测试连接")!.props.onClick(); await flush();
    assert.deepEqual(calls, [["remote", { expected_revision: "3", name: "Remote", endpoint: "https://example.test" }]]);
    assert.ok(find(root, item => item.props.role === "status" && text(item) === "连接验证通过"));
    key.value = "fixture-only-secret"; editor.draft.value!.privateKeyPEM = key.value;
    find(root, item => item.tagName === "BUTTON" && text(item) === "取消")!.props.onClick(); await flush();
    assert.equal(editor.draft.value, null);
  } finally { app.unmount(); }
});
test("test and submit locate missing fields without sending the draft", async () => {
  let requests = 0;
  const unexpected = async (): Promise<never> => { requests++; throw new Error("unexpected request"); };
  const editor = createEngineConnectionEditor({ create: unexpected, edit: unexpected, test: unexpected, testStored: unexpected });
  const draft = editor.open();
  const { root, app } = mount(editor);
  try {
    const form = find(root, item => item.tagName === "FORM")!;
    assert.equal(form.props.novalidate, "");
    const testButton = find(root, item => item.tagName === "BUTTON" && text(item) === "测试连接")!;
    const missingField = async (name: string, label: string, submit: () => void) => {
      submit(); await flush();
      const input = find(root, item => item.props.name === name)!;
      const alert = find(root, item => item.props.role === "alert")!;
      assert.equal(text(alert), `请输入${label}。`);
      assert.equal(input.props["aria-invalid"], true);
      assert.ok(input.props["aria-describedby"].split(" ").includes(alert.props.id));
      assert.equal(input.props.focused, true);
      assert.equal(requests, 0);
    };
    const addButton = find(root, item => item.tagName === "BUTTON" && text(item) === "添加")!;
    const submit = () => addButton.props.onClick();
    draft.name = "  ";
    await missingField("engine-name", "名称", () => testButton.props.onClick());
    draft.name = "Remote";
    await missingField("engine-endpoint", "连接地址", submit);
    draft.endpoint = "https://example.test";
    await missingField("engine-product", "产品编号", () => testButton.props.onClick());
    draft.productId = "p";
    await missingField("engine-private-key", "产品认证私钥", submit);
  } finally { app.unmount(); }
});

test("only the Add button registers the connection and applies the server receipt", async () => {
  let finish!: (value: EngineConnectionDTO) => void;
  const pending = new Promise<EngineConnectionDTO>((resolve) => { finish = resolve; });
  const verified = { product_id: "p", product_auth_version: "1", product_key_version: "1", engine_api_version: "1" };
  const editor = createEngineConnectionEditor({ create: () => pending, edit: () => pending, test: async () => verified, testStored: async () => verified });
  const draft = editor.open();
  Object.assign(draft, { name: "Remote", endpoint: "https://example.test", productId: "p", privateKeyPEM: "fixture-key" });
  const accepted: EngineConnectionDTO[] = [];
  const { root, app } = mount(editor, { onSaved: (saved: EngineConnectionDTO) => accepted.push(saved) });
  try {
    find(root, item => item.tagName === "FORM")!.props.onSubmit({ preventDefault() {} });
    await flush();
    assert.equal(editor.busy.value, null, "an implicit form submit must not register a remote connection");
    const add = find(root, item => item.tagName === "BUTTON" && text(item) === "添加")!;
    assert.equal(add.props["native-type"], "button");
    assert.doesNotMatch(text(root), /授权/);
    const notice = find(root, item => item.props.id === add.props["aria-describedby"])!;
    assert.match(text(notice), /消息、附件及模型密钥、设备凭据、环境变量.*解密敏感值/);
    assert.doesNotMatch(text(notice), /截取或篡改/);
    draft.endpoint = "h\tttp://example.test";
    await flush();
    assert.match(text(notice), /HTTP.*截取或篡改/);
    add.props.onClick();
    await flush();
    assert.equal(find(root, item => item.props.name === "engine-private-key")!.props.disabled, true);
    assert.ok(find(root, item => item.props.role === "status" && text(item) === "正在保存…"));
    finish(connection);
    await flush();
    assert.deepEqual(accepted, [connection]);
    assert.equal(draft.privateKeyPEM, "");
  } finally { app.unmount(); }
});

test("form displays classified failure, never upstream secret text, and account teardown wipes the live draft", async () => {
  const transport = async () => { throw { code: "ENGINE_IDENTITY_UNSUPPORTED", message: "fixture-only-secret" }; };
  const editor = createEngineConnectionEditor({ create: transport, edit: transport, test: transport, testStored: transport });
  const draft = editor.open(connection); draft.replaceKey = true; draft.privateKeyPEM = "fixture-only-secret";
  const { root, app } = mount(editor);
  try {
    find(root, item => item.tagName === "BUTTON" && text(item) === "测试连接")!.props.onClick(); await flush();
    assert.match(text(find(root, item => item.props.role === "alert")!), /尚不支持所需的身份协议/);
    assert.equal(text(root).includes("fixture-only-secret"), false);
    userScope.adoptUserScope("new-engine-form-user"); await flush(); assert.equal(draft.privateKeyPEM, ""); assert.equal(editor.draft.value, null);
  } finally { app.unmount(); }
});
