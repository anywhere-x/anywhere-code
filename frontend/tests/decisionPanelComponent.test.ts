import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { renderToString } from "@vue/server-renderer";
import * as locale from "../src/composables/useLocale";
import * as copy from "../src/components/chat/decisionCopy";
import * as pendingDeadline from "../src/components/chat/pendingDeadline";
import type { PendingView } from "../src/services/timeline/viewTypes";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { descriptor } = parse(readFileSync(new URL("../src/components/chat/DecisionPanel.vue", import.meta.url), "utf8"));
const compiled = transformSync(compileScript(descriptor, { id: "decision-panel-copy", inlineTemplate: true }).content, { loader: "ts", format: "cjs" });
const modules: Record<string, unknown> = {
  "element-plus/es/components/index.mjs": { ElDialog: Vue.defineComponent({ props: ['modelValue'], setup: (props, { slots }) => () => props.modelValue ? Vue.h('div', { role: 'dialog' }, slots.default?.()) : null }) },
  vue: Vue,
  "./ChatIcon.vue": Vue.defineComponent({ setup: () => () => null }),
  "./toolcards/WaitingHourglass.vue": Vue.defineComponent({ setup: () => () => null }),
  "./decisionCopy": copy,
  "./pendingDeadline": pendingDeadline,
  "../../utils/serverClock": { serverNow: () => 1000000 },
  "../../composables/useLocale": locale,
};
const compiledModule = { exports: {} as { default: Vue.Component } };
new Function("require", "module", "exports", compiled.code)((name: string) => {
  if (!(name in modules)) throw new Error(`Unexpected module: ${name}`);
  return modules[name];
}, compiledModule, compiledModule.exports);

const pending = {
  kind: "approval", blockId: "approval-1", agentId: "main", deadline: null,
  request: {
    toolName: "write", toolTitle: "Write File",
    arguments: { path: "/outside/CCC.txt", content: "RAW_PAYLOAD_MUST_STAY_HIDDEN", internal_option: "RAW_INTERNAL_FLAG" },
    question: { kind: "write", params: { object: "/outside/CCC.txt" } },
    basis: { code: "outside_workspace", params: { path: "/outside/CCC.txt", root: "/workspace" } },
    questionText: "ENGINE_QUESTION_FALLBACK", whyText: "ENGINE_REASON_FALLBACK", escalated: false,
  },
} as PendingView;

async function render(items: PendingView[]) {
  const app = Vue.createSSRApp(compiledModule.exports.default, {
    pending: items, selfAgentId: "main", onAnswer: async () => {},
  });
  app.config.globalProperties.$t = locale.t;
  return renderToString(app);
}

test("裁决面板中英文只呈现操作与原因，不呈现工具参数或内部依据字段", async () => {
  try {
    for (const [language, question, reason, allow, deny] of [
      ["zh-CN", "是否允许写入 /outside/CCC.txt？", "目标路径超出了此设备允许的工作区范围。", "允许", "拒绝"],
      ["en", "Allow writing to /outside/CCC.txt?", "The target path is outside the allowed workspace scope on this device.", "Allow", "Deny"],
    ] as const) {
      locale.setLocale(language);
      const html = await render([pending]);
      for (const expected of [question, reason, allow, deny]) assert.ok(html.includes(expected), `${language}: ${expected}`);
      for (const hidden of ["RAW_PAYLOAD_MUST_STAY_HIDDEN", "RAW_INTERNAL_FLAG", "internal_option", "outside_workspace", "ENGINE_QUESTION_FALLBACK", "ENGINE_REASON_FALLBACK", "chat.decision."]) {
        assert.ok(!html.includes(hidden), `${language}: leaked ${hidden}`);
      }
      assert.equal(html.split("/outside/CCC.txt").length - 1, 1, "destination appears once in the decision question");
      assert.ok(!html.includes("/workspace"), "workspace root path is not exposed");
      assert.ok(!html.includes("Found while") && !html.includes("时发现"), "reason has no tool prefix");
      assert.ok(!html.includes("<pre"), "approval content must not expose raw argument dumps");
    }
  } finally { locale.setLocale("zh-CN"); }
});

test("普通命令和沙箱外执行均显示实际命令及本地化原因，隐藏其他参数", async () => {
  try {
    for (const language of ["zh-CN", "en"] as const) {
      locale.setLocale(language);
      for (const escalated of [false, true]) {
        const command = "printf '<hello>'\npwd";
        const item = {
          ...pending,
          request: {
            ...pending.request!,
            arguments: { command, timeout_ms: 12345, sandbox_escape_reason: "RAW_PARAMETER", internal_option: "RAW_INTERNAL_FLAG" },
            question: { kind: escalated ? "bash_escape" : "bash", params: { intent: "inspect workspace" } },
            basis: escalated ? { code: "sandbox_escape", params: { reason: "needs host access" } } : { code: "rule_ask", params: { rule_index: 0 } },
            escalated,
          },
        } as PendingView;
        const html = await render([item]);
        assert.ok(html.includes("printf &#39;&lt;hello&gt;&#39; pwd"), "command preview is escaped and normalized onto one line");
        assert.ok(html.includes(language === "en" ? 'aria-label="View full command"' : 'aria-label="查看完整命令"'));
        assert.ok(!html.includes('<pre'), "full command is not expanded before opening its dialog");
        assert.ok(!html.includes('decision-escalated'), "no duplicate outside-sandbox badge");
        assert.ok(html.includes(copy.questionOf(item.request)));
        assert.ok(html.includes(copy.whyOf(item.request)));
        if (escalated) {
          assert.ok(html.includes(language === "en" ? "outside the sandbox" : "沙箱外"));
          assert.ok(html.includes("needs host access"));
        }
        for (const hidden of ["timeout_ms", "12345", "RAW_PARAMETER", "RAW_INTERNAL_FLAG"]) assert.ok(!html.includes(hidden));
      }
    }
  } finally { locale.setLocale("zh-CN"); }
});

test("MCP通用裁决中英文说明系统规则需要裁决，不泄露内部判定过程或参数", async () => {
  try {
    for (const language of ["zh-CN", "en"] as const) {
      locale.setLocale(language);
      for (const code of ["no_decision", "rule_ask", "needs_confirmation"]) {
        const item = { ...pending, request: { ...pending.request!, toolName: "mcp__issues__create", toolTitle: "Create issue", question: { kind: "generic", params: { title: "Create issue" } }, basis: { code, params: { rule_index: 17 } } } } as PendingView;
        const html = await render([item]);
        assert.ok(html.includes("Create issue"));
        assert.ok(html.includes(language === "en" ? "System rules require your decision." : "系统规则判定需要你的裁决。"));
        for (const hidden of ["没有任何规则或来源", "No rule or source", "18", "RAW_PAYLOAD_MUST_STAY_HIDDEN"]) assert.ok(!html.includes(hidden));
      }
    }
  } finally { locale.setLocale("zh-CN"); }
});

test("未知裁决保留引擎说明，无请求时仍有本地化问句，不从参数猜测内容", async () => {
  try {
    for (const language of ["zh-CN", "en"] as const) {
      locale.setLocale(language);
      const future = {
        ...pending,
        request: {
          ...pending.request!, question: { kind: "future_kind", params: {} }, basis: { code: "future_code", params: {} },
          questionText: "Custom declared action?", whyText: "Custom declared reason.",
        },
      } as PendingView;
      const html = await render([future]);
      assert.ok(html.includes("Custom declared action?"));
      assert.ok(html.includes("Custom declared reason."));
      assert.ok(!html.includes("RAW_PAYLOAD_MUST_STAY_HIDDEN"));
      const empty = await render([{ ...pending, request: null }]);
      assert.ok(empty.includes(language === "en" ? "Allow this action?" : "是否允许执行这次操作？"));
    }
  } finally { locale.setLocale("zh-CN"); }
});
