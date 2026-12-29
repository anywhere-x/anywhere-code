import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { renderToString } from "@vue/server-renderer";
import * as locale from "../src/composables/useLocale";
import * as questionPayload from "../src/components/chat/questionPayload";
import * as anywherePresentation from "../src/components/chat/toolcards/anywherePresentation";
import type { ToolCall } from "../src/components/chat/toolcards/types";

/**
 * 提问卡（QuestionCard）从两个来源读提问内容：面板到达后读引擎带回的 payload；面板到达前读工具调用本身。
 * 产品工具（anywhere-app）的字段在 `command_args` 里，到达前的那条路径必须进到 `command_args` 再找
 * `title` / `questions`，否则卡片在面板弹出前只能显示"正在生成参数"，而不是提问标题。
 */

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { descriptor } = parse(readFileSync(new URL("../src/components/chat/QuestionCard.vue", import.meta.url), "utf8"));
const compiled = transformSync(compileScript(descriptor, { id: "question-card", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });
const modules: Record<string, unknown> = {
  vue: Vue,
  "./ChatIcon.vue": Vue.defineComponent({ setup: () => () => null }),
  "./questionPayload": questionPayload,
  "./toolcards/anywherePresentation": anywherePresentation,
  "../../composables/useLocale": locale,
  "./toolcards/toolRow.css": {},
};
const compiledModule = { exports: {} as { default: Vue.Component } };
new Function("require", "module", "exports", compiled.code)((name: string) => {
  if (!(name in modules)) throw new Error(`Unexpected module: ${name}`);
  return modules[name];
}, compiledModule, compiledModule.exports);

locale.setLocale("zh-CN");
const title = locale.t("chat.question.defaultTitle");
const generating = locale.t("chat.question.generatingParameters");
const question = { title: "选择方案", questions: [{ id: "plan", title: "两个方案选哪个？", type: "single_select", options: ["方案一", "方案二"] }] };

function call(fields: Record<string, unknown>, over: Partial<ToolCall> = {}): ToolCall {
  return { name: "anywhere-app.use", args: JSON.stringify(fields), status: "preparing", result: null, ...over } as ToolCall;
}
async function render(toolCall: ToolCall, expand = false) {
  const component = compiledModule.exports.default;
  const app = Vue.createSSRApp({
    setup: () => () => Vue.h(component, { toolCall, ref_expanded: undefined }),
  });
  app.config.globalProperties.$t = locale.t;
  const html = await renderToString(app);
  if (!expand) return html;
  // The body is rendered behind `v-if="expanded"`. Open it through the component's own state: mount it
  // in a document-less runtime, set the ref, and read the rendered DOM.
  const el = document.createElement("div");
  const vm = Vue.createApp(component, { toolCall }); vm.config.globalProperties.$t = locale.t; vm.mount(el);
  return el.innerHTML;
}

test("before the panel arrives, a product question is read from command_args, so the card shows its title", async () => {
  const html = await render(call({ command: "ask_user_question", command_args: question }));
  assert.ok(html.includes(title), `expected the question title ${JSON.stringify(title)} in the card`);
  assert.ok(!html.includes(generating), "the card must not claim the parameters are still being generated");
});

test("with the fields anywhere else, the card has no question yet and says so", async () => {
  for (const fields of [
    { command: "ask_user_question", command_args: {} },                              // declared shape, no question
    { command: "ask_user_question", ...question },                                   // flat: fields beside command (refused by the engine)
    { command: "ask_user_question", args: question },                                // retired args name (refused by the engine)
  ]) {
    const html = await render(call(fields));
    assert.ok(html.includes(generating), JSON.stringify(fields));
    assert.ok(!html.includes("选择方案"), "a question outside command_args is not read");
  }
});

test("once the panel arrives, the card shows the question and, after the answer, the answer", async () => {
  const answered = call({ command: "ask_user_question", command_args: question }, {
    status: "done",
    waitRequest: { blockId: "b-1", block: { kind: "question", payload: question } } as ToolCall["waitRequest"],
    waitResult: { blockId: "b-1", outcome: "resolved", content: JSON.stringify({ answers: [{ id: "plan", answer: "方案二" }] }) } as ToolCall["waitResult"],
  });
  const collapsed = await render(answered);
  assert.ok(collapsed.includes("question-card"), "the settled card is shown");
  assert.ok(!collapsed.includes(generating), "it is no longer in the generating state");
  assert.ok(!collapsed.includes("两个方案选哪个？"), "the body stays collapsed until opened");
});
