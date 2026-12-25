import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as display from "../src/utils/subagentDisplay";
import * as testLocale from "../src/composables/useLocale";
import { subagentsCache } from "../src/caches/resources";
import { useInheritedSubagentContext } from "../src/components/chat/inheritedSubagentContext";
import type { InheritedSubagentView } from "../src/services/timeline/viewTypes";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { descriptor } = parse(readFileSync(new URL("../src/components/chat/InheritedSubagentRow.vue", import.meta.url), "utf8"));
const compiled = transformSync(compileScript(descriptor, { id: "inherited-row-test", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });
const modules: Record<string, unknown> = {
  vue: Vue,
  "../common/AgentAvatar.vue": Vue.defineComponent({ setup: () => () => Vue.h("i") }),
  "../../caches/resources": { subagentsCache },
  "../../utils/subagentDisplay": display,
};
const compiledModule = { exports: {} as { default: Vue.Component } };
new Function("require", "module", "exports", compiled.code)((name: string) => {
  if (!(name in modules)) throw new Error(`Unexpected module: ${name}`);
  return modules[name];
}, compiledModule, compiledModule.exports);

type Host = { children: Host[]; parent: Host | null; props: Record<string, any>; text: string };
const node = (): Host => ({ children: [], parent: null, props: {}, text: "" });
const renderer = Vue.createRenderer<Host, Host>({
  createElement: node, createText: text => ({ ...node(), text }), createComment: node,
  setText: (element, text) => { element.text = text; }, setElementText: (element, text) => { element.text = text; },
  patchProp: (element, key, _before, value) => { element.props[key] = value; },
  insert: (element, parent, anchor) => {
    if (element.parent) element.parent.children.splice(element.parent.children.indexOf(element), 1);
    element.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, element);
  },
  remove: element => { if (element.parent) element.parent.children.splice(element.parent.children.indexOf(element), 1); },
  parentNode: element => element.parent,
  nextSibling: element => element.parent?.children[element.parent.children.indexOf(element) + 1] ?? null,
});
const textOf = (element: Host): string => element.text + element.children.map(textOf).join("");
const labelsOf = (element: Host): string[] => element.props.class === "inherited-subagent-label"
  ? [textOf(element)] : element.children.flatMap(labelsOf);
const sourceActionsOf = (element: Host): string[] => element.props.class === "inherited-subagent-action"
  ? [textOf(element)] : element.children.flatMap(sourceActionsOf);
const reference = (name: string, agentId = name): InheritedSubagentView => ({ sourceSessionId: "engine-source", agentId, name, taskTitle: `Task ${name}` });

for (const failure of [false, true]) test(`real inherited SFC shows visible localized labels, shared catalogue updates and fallback (failed=${failure})`, async () => {
  const previous = subagentsCache.items.value, originalGet = subagentsCache.get;
  let calls = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  subagentsCache.set([]);
  subagentsCache.get = async () => {
    calls++;
    await gate;
    if (failure) throw new Error("definition catalogue unavailable");
    subagentsCache.set([{ name: "reader", state_key: "product/reader", label: "自建阅读者", source: "local", enabled: false }] as never);
    return subagentsCache.items.value;
  };
  const refs = Vue.shallowRef<InheritedSubagentView[]>([]);
  const Parent = Vue.defineComponent({ setup() {
    useInheritedSubagentContext(refs, Vue.shallowRef([]), () => {});
    return () => Vue.h("section", refs.value.map(ref => Vue.h(compiledModule.exports.default, {
      key: ref.agentId, reference: ref, ...(ref.agentId === "explore" ? { showSourceAction: true } : {}),
    })));
  } });
  const app = renderer.createApp(Parent);
  app.config.globalProperties.$t = testLocale.t;
  const root = node();
  try {
    testLocale.setLocale("zh-CN"); app.mount(root);
    assert.equal(calls, 0, "no refs means no catalogue warm-up");
    refs.value = [reference("explore"), reference("generalPurpose"), reference("code-reviewer"), reference("reader", "one"), reference("reader", "two")];
    await Vue.nextTick();
    assert.equal(calls, 1, "one owner request for all historical rows");
    assert.deepEqual(labelsOf(root), ["探索者", "执行者", "审查者", "reader", "reader"]);
    assert.deepEqual(sourceActionsOf(root), ["在原会话打开"], "only the explicit dispatch row displays source action text");
    assert.match(textOf(root), /Task explore/);
    release(); await gate; await Promise.resolve(); await Vue.nextTick();
    const reader = failure ? "reader" : "自建阅读者";
    assert.deepEqual(labelsOf(root), ["探索者", "执行者", "审查者", reader, reader]);
    testLocale.setLocale("en"); await Vue.nextTick();
    assert.deepEqual(labelsOf(root), ["Explorer", "Executor", "Reviewer", reader, reader]);
    assert.match(textOf(root), /Task explore/);
    assert.deepEqual(sourceActionsOf(root), ["Open in original chat"]);
    refs.value = [...refs.value]; await Vue.nextTick();
    assert.equal(calls, 1, "snapshot refresh cannot create per-row or source observation requests");
  } finally {
    release(); app.unmount(); subagentsCache.get = originalGet; subagentsCache.set(previous); testLocale.setLocale("zh-CN");
  }
});
