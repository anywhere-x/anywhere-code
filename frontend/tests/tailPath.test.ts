import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";

const require = createRequire(import.meta.url);
const { parse, compileScript, compileStyle } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { descriptor } = parse(readFileSync(new URL("../src/components/common/TailPath.vue", import.meta.url), "utf8"));
const compiled = transformSync(compileScript(descriptor, { id: "tail-path-contract", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });
const loaded = { exports: {} as { default: Vue.Component & { props: Vue.ComponentObjectPropsOptions } } };
new Function("require", "module", "exports", compiled.code)((name: string) => {
  assert.equal(name, "vue");
  return Vue;
}, loaded, loaded.exports);
const TailPath = loaded.exports.default;

type Host = { tag: string; text: string; props: Record<string, unknown>; children: Host[]; parent: Host | null };
const host = (tag = ""): Host => ({ tag, text: "", props: {}, children: [], parent: null });
const renderer = Vue.createRenderer<Host, Host>({
  createElement: host, createText: text => ({ ...host(), text }), createComment: () => host(),
  setText: (node, text) => { node.text = text; }, setElementText: (node, text) => { node.text = text; },
  patchProp: (node, key, _old, value) => { node.props[key] = value; },
  insert: (node, parent, anchor) => {
    node.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, node);
  },
  remove: node => { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); },
  parentNode: node => node.parent, nextSibling: () => null,
});
const text = (node: Host): string => node.text + node.children.map(text).join("");

// This renderer verifies text/attributes and CSS contracts, not browser clipping geometry.
test("TailPath 真实 SFC 保留 POSIX、Windows、Unicode 和空白原文及完整 title", async () => {
  const paths = [
    "/Users/shared/same-prefix/project-a/src/report.ts",
    "/Users/shared/same-prefix/project-b/src/summary.ts",
    "C:\\Users\\shared\\same-prefix\\project-a\\报告 final.ts",
    "\\\\server\\shared\\同目录\\مرحبا\\末尾文件.txt",
    "/tmp/<img onerror=alert(1)>/a & b.txt",
    "/tmp/line\nbreak\tfile.txt",
    "",
  ];
  const state = Vue.reactive({ path: paths[0] });
  const root = host("root");
  const app = renderer.createApp({ setup: () => () => Vue.h(TailPath, { path: state.path, "aria-label": "完整文件路径", style: { flex: "1 1 0", minWidth: "0" } }) });
  app.mount(root);
  try {
    for (const path of paths) {
      state.path = path;
      await Vue.nextTick();
      const outer = root.children[0];
      assert.equal(text(outer), path, "选择/复制使用完整原文顺序");
      assert.equal(outer.props.title, path);
      assert.equal(outer.props["aria-label"], "完整文件路径");
      assert.deepEqual(outer.props.style, { flex: "1 1 0", minWidth: "0" });
      const inner = outer.children[0];
      assert.equal(inner.props.dir, "ltr");
      assert.equal(inner.text, path, "内容作为纯文本渲染");
      assert.equal(inner.children.length, 0);
    }
  } finally { app.unmount(); }
  assert.deepEqual(TailPath.props.path, { type: String, required: true });
});

test("TailPath 编译样式采用 RTL 单行裁剪与 LTR isolate 原文", () => {
  const style = compileStyle({ source: descriptor.styles[0].content, filename: "TailPath.vue", id: "tail-path-contract", scoped: true });
  assert.deepEqual(style.errors, []);
  const rules = new Map<string, Map<string, string>>();
  for (const rule of style.code.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    rules.set(rule[1].replace(/\/\*[\s\S]*?\*\//g, "").trim(), new Map(rule[2].split(";").filter(value => value.includes(":")).map(value => {
      const separator = value.indexOf(":");
      return [value.slice(0, separator).trim(), value.slice(separator + 1).trim()];
    })));
  }
  const outer = [...rules].find(([selector]) => selector.startsWith(".tail-path["))?.[1];
  const inner = [...rules].find(([selector]) => selector.startsWith(".tail-path-text["))?.[1];
  assert.ok(outer);
  assert.ok(inner);
  for (const [property, value] of Object.entries({ display: "block", "box-sizing": "border-box", "min-width": "0", "max-width": "100%", overflow: "hidden", "white-space": "nowrap", "text-overflow": "ellipsis", "text-align": "left", direction: "rtl" })) assert.equal(outer.get(property), value, property);
  for (const [property, value] of Object.entries({ display: "inline-block", direction: "ltr", "unicode-bidi": "isolate" })) assert.equal(inner.get(property), value, property);
});
