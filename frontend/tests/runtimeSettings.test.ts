import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as localeModule from "../src/composables/useLocale";
import * as runtimeSettings from "../src/components/settings/runtimeSettings";
import * as runtimeState from "../src/components/settings/runtimeSettingsState";
import { agentsCache } from "../src/caches/resources";
import { adoptUserScope } from "../src/utils/userScope";
import {
  DEFAULT_MAX_WALL_S, MAX_ITERS_DEFAULT, MAX_ITERS_MAX, MAX_ITERS_MIN,
  RESERVE_RATIO_DEFAULT, RESERVE_RATIO_MIN, RESERVE_RATIO_MAX,
  TOOL_RESULT_LIMIT_DEFAULT, TOOL_RESULT_LIMIT_MIN, TOOL_RESULT_LIMIT_MAX,
  TRIGGER_RATIO_DEFAULT, TRIGGER_RATIO_MAX, TRIGGER_RATIO_MIN,
  WALL_HOURS_DEFAULT, runtimeContextDraft, toolResultLimit, validateToolResultLimit,
  validateContextRatios, validateWallHours, wallHoursToSeconds, wallSecondsToHours,
} from "../src/components/settings/runtimeSettings.ts";

test("默认值符合产品边界，缺省工具上限使用产品2%而非引擎默认值", () => {
  assert.equal(runtimeSettings.PRODUCT_RUNTIME_INITIAL.max_iters, null);
  assert.equal(runtimeSettings.PRODUCT_RUNTIME_INITIAL.max_running_subagents, null);
  assert.equal(runtimeSettings.MAX_RUNNING_SUBAGENTS_INITIAL, 10);
  assert.equal(MAX_ITERS_DEFAULT, 2000);
  assert.ok(MAX_ITERS_DEFAULT >= MAX_ITERS_MIN && MAX_ITERS_DEFAULT <= MAX_ITERS_MAX);
  assert.equal(TOOL_RESULT_LIMIT_DEFAULT, "2%");
  assert.equal(toolResultLimit(runtimeContextDraft().draft), "2%");
  assert.equal(runtimeContextDraft().adjusted, false);
  assert.equal(validateContextRatios(TRIGGER_RATIO_DEFAULT, RESERVE_RATIO_DEFAULT), null);
  assert.equal(DEFAULT_MAX_WALL_S, WALL_HOURS_DEFAULT * 3600);
});

test("滑块端点组合均合法，90%等引擎不支持的值不能保存", () => {
  for (const trigger of [TRIGGER_RATIO_MIN, TRIGGER_RATIO_MAX]) {
    for (const reserve of [RESERVE_RATIO_MIN, RESERVE_RATIO_MAX]) {
      assert.equal(validateContextRatios(trigger, reserve), null);
    }
  }
  for (const trigger of [0.49, 0.9, NaN, Infinity, undefined as unknown as number]) {
    assert.ok(validateContextRatios(trigger, 0.1));
  }
  for (const reserve of [0, 0.04, 0.41, NaN, Infinity, undefined as unknown as number]) {
    assert.ok(validateContextRatios(0.8, reserve));
  }
});

test("已有固定token值与百分比配置按原类型往返，不被误当成字符或小数", () => {
  for (const value of [3000, 20000, "1%", "2%", "5%"]) {
    const { draft, adjusted } = runtimeContextDraft({ trigger_ratio: 0.7, reserve_ratio: 0.2, tool_result_limit: value });
    assert.equal(toolResultLimit(draft), value);
    assert.equal(adjusted, false);
    assert.equal(validateToolResultLimit(draft), null);
  }
});

test("旧值超出新范围时明确标记待确认的调整", () => {
  const config = { trigger_ratio: 0.2, reserve_ratio: 0.5, tool_result_limit: "20%" };
  const { draft, adjusted } = runtimeContextDraft(config);
  assert.equal(adjusted, true);
  assert.equal(draft.trigger_ratio, 0.5);
  assert.equal(draft.reserve_ratio, 0.4);
  assert.equal(toolResultLimit(draft), "5%");
  assert.equal(config.trigger_ratio, 0.2, "不会直接修改服务端来源对象");
  for (const value of [0, -2, NaN, "10", "0.1%", "invalid", 100001]) {
    assert.equal(runtimeContextDraft({ tool_result_limit: value }).adjusted, true);
  }
});

test("旧配置的小数百分比按滑块精度调整并提示，显示和保存保持一致", () => {
  const { draft, adjusted } = runtimeContextDraft({ trigger_ratio: 0.805, reserve_ratio: 0.125 });
  assert.equal(adjusted, true);
  assert.equal(draft.trigger_ratio, 0.81);
  assert.equal(draft.reserve_ratio, 0.13);
});

test("切换模式保留各自草稿，固定值和百分比都验证整数与上下界", () => {
  const { draft } = runtimeContextDraft({ tool_result_limit: 12500 });
  draft.tool_result_mode = "percent";
  draft.tool_result_percent = 4;
  assert.equal(toolResultLimit(draft), "4%");
  for (const value of [0, 6, 11, 1.5, NaN]) {
    draft.tool_result_percent = value;
    assert.ok(validateToolResultLimit(draft));
  }
  draft.tool_result_mode = "tokens";
  assert.equal(toolResultLimit(draft), 12500);
  for (const value of [TOOL_RESULT_LIMIT_MIN, TOOL_RESULT_LIMIT_MAX]) {
    draft.tool_result_tokens = value;
    assert.equal(validateToolResultLimit(draft), null);
  }
  for (const value of [499, 100001, 500.5, NaN, undefined as unknown as number]) {
    draft.tool_result_tokens = value;
    assert.ok(validateToolResultLimit(draft));
  }
});

test("运行时长小时与秒互转并保留非整数小时", () => {
  assert.equal(wallHoursToSeconds(24), 86400);
  assert.equal(wallHoursToSeconds(0.5), 1800);
  assert.equal(wallSecondsToHours(86400), 24);
  assert.equal(wallSecondsToHours(1800), 0.5);
  assert.equal(wallSecondsToHours(wallHoursToSeconds(1.25)), 1.25);
  for (const value of [undefined, 0, -1, NaN]) {
    assert.equal(wallHoursToSeconds(value), DEFAULT_MAX_WALL_S);
    assert.equal(wallSecondsToHours(value), WALL_HOURS_DEFAULT);
  }
});

test("运行时长拒绝空值、非有限值与越界", () => {
  assert.equal(validateWallHours(24), null);
  assert.equal(validateWallHours(0.5), null);
  for (const value of [0, -3, 10000, NaN, undefined as unknown as number]) {
    assert.ok(validateWallHours(value));
  }
});

type Host = { tag: string; children: Host[]; parent: Host | null; props: Record<string, any>; text: string; style: Record<string, string>; querySelector: () => null };
const host = (tag = ""): Host => ({ tag, children: [], parent: null, props: {}, text: "", style: {}, querySelector: () => null });
function findAll(node: Host, predicate: (node: Host) => boolean): Host[] {
  return [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => findAll(child, predicate))];
}
const renderer = Vue.createRenderer<Host, Host>({
  createElement: host, createText: value => ({ ...host(), text: value }), createComment: () => host(),
  setText: (node, value) => { node.text = value; }, setElementText: (node, value) => { node.text = value; },
  patchProp: (node, key, _, value) => { node.props[key] = value; },
  insert: (node, parent, anchor) => {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(index < 0 ? parent.children.length : index, 0, node);
  },
  remove: node => { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); },
  parentNode: node => node.parent, nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
});

// Compile the actual settings component; the host replaces only Element Plus and DOM.
const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { descriptor } = parse(readFileSync(new URL("../src/components/settings/RuntimeSettings.vue", import.meta.url), "utf8"));
const compiled = transformSync(compileScript(descriptor, { id: "runtime-settings-test", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });
const modules: Record<string, unknown> = {
  vue: Vue, "../../composables/useLocale": localeModule, "./runtimeSettings": runtimeSettings,
  "./runtimeSettingsState": runtimeState, "../../icons/element": { QuestionFilled: () => null },
  "../chat/ChatIcon.vue": { default: () => null },
};
const componentModule = { exports: {} as { default: Vue.Component } };
new Function("require", "module", "exports", compiled.code)((name: string) => {
  assert.ok(name in modules, `Unexpected module: ${name}`);
  return modules[name];
}, componentModule, componentModule.exports);

test("运行限制一体控件在中英文显示不限或数字，切换保留最近值并保存null，失败恢复已确认状态", async () => {
  const originalFetch = globalThis.fetch;
  const writes: Array<{ limit_config: Record<string, unknown> }> = [];
  let fail = false;
  globalThis.fetch = async (_url, init) => {
    writes.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(fail ? { error: "offline" } : {}), { status: fail ? 503 : 200, headers: { "Content-Type": "application/json" } });
  };
  adoptUserScope("runtime-integrated-control-test");
  agentsCache.set([{ agent_id: "default", name: "Default", description: "", system_prompt: "", tool_ids: null, is_default: 1, context_config: {}, limit_config: { max_iters: 750, max_wall_s: 43200, max_running_subagents: 3 }, created_at: "", updated_at: "" }]);
  const state = runtimeState.useRuntimeSettingsState();
  const app = renderer.createApp(componentModule.exports.default);
  for (const name of ["el-form", "el-tooltip", "el-radio-group", "el-radio-button"]) {
    app.component(name, Vue.defineComponent({ setup: (_, { attrs, slots }) => () => Vue.h("div", attrs, slots.default?.()) }));
  }
  app.component("el-alert", Vue.defineComponent({ setup: () => () => null }));
  app.component("el-slider", Vue.defineComponent({ setup: () => () => Vue.h("div") }));
  app.component("el-input-number", Vue.defineComponent({
    props: ["modelValue", "disabled"], emits: ["change"],
    setup: (props, { attrs, emit }) => () => Vue.h("input", { ...attrs, role: "spinbutton", value: props.modelValue, disabled: props.disabled, onChange: (value: number) => emit("change", value) }),
  }));
  const root = host();
  const flush = async () => { for (let i = 0; i < 8; i++) { await Promise.resolve(); await Vue.nextTick(); } };
  try {
    app.mount(root);
    assert.equal(writes.length, 0, "reading effective settings never writes");
    for (const language of ["zh-CN", "en"] as const) {
      localeModule.setLocale(language); await flush();
      const switches = findAll(root, node => node.props.role === "switch");
      assert.equal(switches.length, 3);
      for (const [index, field, expected] of [[0, "max_running_subagents", 3], [1, "max_iters", 750], [2, "max_wall_s", 43200]] as const) {
        const control = switches[index];
        const group = control.parent!;
        assert.equal(group.props.role, "group");
        assert.ok(control.props["aria-label"]);
        const input = findAll(group, node => node.props.role === "spinbutton")[0];
        assert.notEqual(input.style.display, "none");
        await control.props.onClick(); await flush();
        assert.equal(control.props["aria-checked"], false);
        assert.equal(writes.at(-1)!.limit_config[field], null);
        assert.equal(input.style.display, "none");
        assert.equal(input.props.disabled, true);
        assert.ok(findAll(group, node => node.text === localeModule.t("settings.runtime.unlimited")).length);
        await control.props.onClick(); await flush();
        assert.equal(control.props["aria-checked"], true);
        assert.equal(input.props.disabled, false);
        assert.notEqual(input.style.display, "none");
        assert.equal(writes.at(-1)!.limit_config[field], expected);
        assert.equal(findAll(group, node => node.props.role === "spinbutton")[0], input);
      }
    }
    for (const [index, field, edited, initial] of [[0, "max_running_subagents", 4, 10], [1, "max_iters", 900, 2000]] as const) {
      const control = findAll(root, node => node.props.role === "switch")[index];
      const input = findAll(control.parent!, node => node.props.role === "spinbutton")[0];
      for (const empty of [undefined, null]) {
        input.props.onChange(empty); await flush();
        assert.equal(writes.at(-1)!.limit_config[field], initial, "clearing an enabled editor saves its first-enable value");
        assert.equal(input.props.value, initial);
      }
      input.props.onChange(edited); await flush();
      assert.equal(writes.at(-1)!.limit_config[field], edited);
      await control.props.onClick(); await flush();
      const count = writes.length;
      input.props.onChange(initial); await flush();
      assert.equal(writes.length, count, "disabled input changes cannot re-enable the limit");
      await control.props.onClick(); await flush();
      assert.equal(writes.at(-1)!.limit_config[field], edited, "re-enabling restores the edited value");
      fail = true;
      input.props.onChange(edited + 1); await flush();
      assert.equal(input.props.value, edited, "failed numeric edit restores the confirmed value");
      await control.props.onClick(); await flush();
      assert.equal(state.saveState.value, "error");
      assert.equal(control.props["aria-checked"], true, "failed disabling restores the confirmed enabled state");
      assert.notEqual(input.style.display, "none");
      fail = false;
    }
    agentsCache.set([{ ...agentsCache.items.value[0], limit_config: {} }]); await flush();
    const count = writes.length;
    for (const language of ["zh-CN", "en"] as const) {
      localeModule.setLocale(language); await flush();
      for (const [index, field, initial] of [[0, "max_running_subagents", 10], [1, "max_iters", 2000]] as const) {
        const control = findAll(root, node => node.props.role === "switch")[index];
        const group = control.parent!;
        assert.equal(control.props["aria-checked"], false);
        assert.ok(findAll(group, node => node.text === localeModule.t("settings.runtime.unlimited")).length);
        assert.equal(findAll(group, node => node.props.role === "spinbutton")[0].style.display, "none");
        const remembered = state.budgetDisplay.value[field];
        await control.props.onClick(); await flush();
        assert.equal(writes.at(-1)!.limit_config[field], remembered, "cache refresh preserves the account-scoped display draft");
        await state.restoreDefaults(); await flush();
        assert.equal(writes.at(-1)!.limit_config[field], null);
        const input = findAll(group, node => node.props.role === "spinbutton")[0];
        assert.equal(input.props.value, initial, "reset restores the disabled editor's display draft");
        await control.props.onClick(); await flush();
        assert.equal(writes.at(-1)!.limit_config[field], initial);
        await control.props.onClick(); await flush();
      }
    }
    assert.ok(writes.length > count);
  } finally {
    app.unmount(); globalThis.fetch = originalFetch; localeModule.setLocale("zh-CN");
  }
});
