import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as Vue from "vue";
import { renderToString } from "@vue/server-renderer";
import * as locale from "../src/composables/useLocale";
import { skillPreviewTarget } from "../src/components/common/resourcePreview";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const source = readFileSync(new URL("../src/components/common/ResourcePreviewDialog.vue", import.meta.url), "utf8");
const { descriptor } = parse(source);
const script = compileScript(descriptor, { id: "resource-preview-test", inlineTemplate: true });
const code = transformSync(script.content, { loader: "ts", format: "cjs" }).code;
let fileBrowserProps: Record<string, unknown>[] = [];
const panel = Vue.defineComponent({
  inheritAttrs: false,
  setup(_props, { attrs }) {
    fileBrowserProps.push({ ...attrs });
    return () => Vue.h("div", "FILE_BROWSER");
  },
});
const module = { exports: {} as { default: Vue.Component } };
new Function("require", "module", "exports", code)((name: string) => {
  if (name === "vue") return Vue;
  if (name === "../workspace/FileBrowserPanel.vue") return panel;
  if (name === "../../stores/app") return { useAppStore: () => ({ currentDeviceId: "unrelated-current-device", resolvedTheme: "dark" }) };
  if (name === "../../composables/useLocale") return locale;
  throw new Error(`Unexpected module: ${name}`);
}, module, module.exports);
const dialog = module.exports.default;

async function render(props: Record<string, unknown>) {
  fileBrowserProps = [];
  const app = Vue.createSSRApp({ render: () => Vue.h(dialog, props) });
  app.component("el-dialog", Vue.defineComponent({
    setup(_props, { slots }) { return () => Vue.h("section", slots.default?.()); },
  }));
  app.component("el-button", Vue.defineComponent({
    setup(_props, { slots }) { return () => Vue.h("button", slots.default?.()); },
  }));
  return renderToString(app);
}

test("通用资源预览仅在打开且有成功 target 时创建唯一 FileBrowserPanel", async () => {
  const target = skillPreviewTarget({
    name: "skill", location: { deviceId: "remote", path: "/actual/path" }, editable: false,
  });
  await render({ visible: false, target });
  assert.equal(fileBrowserProps.length, 0);
  assert.match(await render({ visible: true, loading: true, target }), /Loading|加载/);
  assert.equal(fileBrowserProps.length, 0);
  assert.match(await render({ visible: true, error: "offline", target }), /offline/);
  assert.equal(fileBrowserProps.length, 0);
  assert.match(await render({ visible: true, target }), /FILE_BROWSER/);
  assert.equal(fileBrowserProps.length, 1);
  assert.equal(fileBrowserProps[0]["device-id"], "remote");
  assert.equal(fileBrowserProps[0]["root-path"], "/actual/path");
  assert.equal(fileBrowserProps[0].readonly, true);
  assert.equal(fileBrowserProps[0].active, true);
  assert.equal(fileBrowserProps[0]["initial-file"], "SKILL.md");
});

test("通用弹窗接受其它资源的初始文件与布局 key，不写死技能契约", async () => {
  await render({ visible: true, target: {
    name: "resource", location: { deviceId: "host", path: "/resource" }, readonly: false,
    initialFile: "README.md", splitStorageKey: "other-resource-layout",
  } });
  assert.equal(fileBrowserProps[0]["initial-file"], "README.md");
  assert.equal(fileBrowserProps[0]["split-storage-key"], "other-resource-layout");
  assert.equal(fileBrowserProps[0].readonly, false);
});
