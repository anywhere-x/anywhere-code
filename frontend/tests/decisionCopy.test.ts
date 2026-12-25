import assert from "node:assert/strict";
import test from "node:test";
import { BASIS_CODES, commandOf, questionOf, whyOf } from "../src/components/chat/decisionCopy";
import { setLocale } from "../src/composables/useLocale";
import type { ApprovalRequestView } from "../src/services/timeline/viewTypes";

/**
 * 裁决面板的两句话：引擎只给结构化的一半（问句的 kind + 变量、理由的 code + 变量），
 * 措辞归产品。契约四条：
 *  - 认识的 kind / code 用中文模板，变量按引擎声明的字段插值；
 *  - 变量缺席（引擎本来就没声明）不拼出残句，退化到通用问句 / 不带尾句的理由；
 *  - 不认识的 kind / code 一律用引擎的兜底原文（question_text / why_text），产品不猜；
 *  - 结构化半边整个缺失（旧引擎写的行）同样走兜底原文。
 */

setLocale("zh-CN");

function request(overrides: Partial<ApprovalRequestView> = {}): ApprovalRequestView {
  return {
    toolName: "write",
    toolTitle: "Write File",
    arguments: {},
    question: null,
    basis: null,
    questionText: "",
    whyText: "",
    escalated: false,
    ...overrides,
  };
}

test("命令预览仅限明确命令裁决，保留原命令且不从其他参数推测", () => {
  for (const kind of ["bash", "bash_escape"]) {
    assert.equal(commandOf(request({ question: { kind, params: {} }, arguments: { command: "  echo hi\npwd\n" } })), "  echo hi\npwd\n");
    for (const command of [null, 42, {}, "", "  "]) {
      assert.equal(commandOf(request({ question: { kind, params: {} }, arguments: { command } })), "");
    }
  }
  for (const kind of ["write", "edit", "read", "generic", "future_kind"]) {
    assert.equal(commandOf(request({ question: { kind, params: {} }, arguments: { command: "must not display", content: "hidden" } })), "");
  }
  assert.equal(commandOf(null), "");
  assert.equal(commandOf(request({ arguments: { command: "undeclared" } })), "");
});

// ---------------------------------------------------------------- 问句

test("文件族：按 kind 出中文问句，object 是引擎给的路径", () => {
  const ask = (kind: string, object?: string) => questionOf(request({
    question: { kind, params: object ? { object } : {} },
    questionText: "引擎兜底问句",
  }));
  assert.equal(ask("write", "/w/a.txt"), "是否允许写入 /w/a.txt？");
  assert.equal(ask("edit", "/w/a.txt"), "是否允许编辑 /w/a.txt？");
  assert.equal(ask("read", "/w/a.txt"), "是否允许读取 /w/a.txt？");
});

test("命令族：intent 是模型声明的意图；没有意图就不拼残句，退通用问句", () => {
  assert.equal(
    questionOf(request({ question: { kind: "bash", params: { intent: "列出当前目录" } }, toolTitle: "Run Command" })),
    "是否允许执行命令：列出当前目录？",
  );
  // 没有 intent：通用问句用工具的显示名（引擎 title 过产品表）
  assert.equal(
    questionOf(request({ question: { kind: "bash", params: {} }, toolTitle: "Run Command" })),
    "是否允许执行命令？",
  );
});

test("沙箱外申请：没有意图也要点明「沙箱外」", () => {
  assert.equal(
    questionOf(request({ question: { kind: "bash_escape", params: { intent: "装依赖" } } })),
    "是否允许在沙箱外执行命令：装依赖？",
  );
  assert.equal(
    questionOf(request({ question: { kind: "bash_escape", params: {} } })),
    "是否允许在沙箱外执行这条命令？",
  );
});

test("其余工具：泛型问句用引擎下发的显示名", () => {
  // 引擎 title 在中文表里（TL-02 的 22 个内置工具）
  assert.equal(
    questionOf(request({ question: { kind: "generic", params: { title: "Change Directory" } }, toolTitle: "Change Directory" })),
    "是否允许设置目录？",
  );
  // 表里没有的 title（MCP 自带标题）原样出现在问句里
  assert.equal(
    questionOf(request({ question: { kind: "generic", params: {} }, toolTitle: "create_issue" })),
    "是否允许create_issue？",
  );
});

test("未知 kind / 结构化缺失 / 空 request：都退引擎兜底原文，再退通用问句", () => {
  assert.equal(
    questionOf(request({ question: { kind: "future_kind", params: {} }, questionText: "Allow the new thing?" })),
    "Allow the new thing?",
  );
  assert.equal(questionOf(request({ questionText: "Allow writing to /x?" })), "Allow writing to /x?");
  assert.equal(questionOf(request()), "是否允许执行这次操作？");
  assert.equal(questionOf(null), "是否允许执行这次操作？");
});

// ---------------------------------------------------------------- 理由

test("工作区范围外的理由不重复目标路径或根目录，其余路径原因保留必要事实", () => {
  assert.equal(
    whyOf(request({ basis: { code: "outside_workspace", params: { axis: "write", path: "/etc/hosts", root: "/w" } } })),
    "目标路径超出了此设备允许的工作区范围。",
  );
  // The destination is already in the question; the reason stays concise with or without a root.
  assert.equal(
    whyOf(request({ basis: { code: "outside_workspace", params: { axis: "read", path: "/etc/hosts", root: "" } } })),
    "目标路径超出了此设备允许的工作区范围。",
  );
  assert.equal(
    whyOf(request({ basis: { code: "deny_listed", params: { axis: "read", path: "~/.ssh" } } })),
    "路径 ~/.ssh 在读取禁止列表内",
  );
  assert.equal(
    whyOf(request({ basis: { code: "credential_dir", params: { path: "~/.aws" } } })),
    "路径 ~/.aws 是凭据目录",
  );
});

test("工具自述与命令沙箱：按 code 出句子，工具名原样带入", () => {
  assert.equal(
    whyOf(request({ basis: { code: "sensitive_path", params: { tool: "write" } } })),
    "write 会写入敏感路径",
  );
  assert.equal(whyOf(request({ basis: { code: "no_sandbox", params: {} } })), "这个设备没有沙箱，受限权限下无法执行命令");
  assert.equal(
    whyOf(request({ basis: { code: "sandbox_escape", params: { reason: "要装系统依赖" } } })),
    "申请在沙箱外执行：要装系统依赖",
  );
});

test("规则：条数是 1 起的人话，用户自己写的理由跟在后面", () => {
  // 引擎给的是 0 起下标
  assert.equal(whyOf(request({ basis: { code: "rule_ask", params: { rule_index: 1 } } })), "系统规则判定需要你的裁决。");
  assert.equal(
    whyOf(request({ basis: { code: "rule_deny", params: { rule_index: 0, reason: "别碰生产库" } } })),
    "第 1 条规则禁止：别碰生产库",
  );
});

test("处置态：无人可批单独成句（原因那一半的变量没跟着走，不拼残句）", () => {
  assert.equal(
    whyOf(request({ basis: { code: "unattended_no_approver", params: { cause: "outside_workspace" } } })),
    "无人值守，没有人能批准这次操作",
  );
  assert.equal(
    whyOf(request({ basis: { code: "human_denied", params: { reason: "手滑点错了" } } })),
    "用户拒绝了这次调用：手滑点错了",
  );
});

test("兜底：未知 code / 结构化缺失时用引擎原文", () => {
  assert.equal(whyOf(request({ basis: { code: "future_code", params: {} }, whyText: "engine says why" })), "engine says why");
  assert.equal(whyOf(request({ whyText: "engine says why" })), "engine says why");
  assert.equal(whyOf(request()), "");
  assert.equal(whyOf(null), "");
});

test("外部工具审批使用原因编号切换中英文", () => {
  const approval = request({
    basis: { code: "external_operation", params: {} },
    whyText: "The external operation requires approval.",
  });
  try {
    setLocale("zh-CN");
    assert.equal(whyOf(approval), "此操作由外部工具发起，需要审批。");
    setLocale("en");
    assert.equal(whyOf(approval), "The external operation requires approval.");
  } finally { setLocale("zh-CN"); }
});

// ---------------------------------------------------------------- 表完整度

/** Every declared question and basis has product copy in both supported languages. */
test("裁决词表在中英文均完整，切换语言时变量原样保留", () => {
  try {
    for (const language of ["zh-CN", "en"] as const) {
      setLocale(language);
      for (const code of BASIS_CODES) {
        const params = BASIS_PARAMS.find(([key]) => key === code)?.[1] ?? {};
        const sentence = whyOf(request({ basis: { code, params } }));
        assert.ok(sentence.length > 0, `${language}/${code}: missing sentence`);
        assert.ok(!sentence.includes("chat.decision."), `${language}/${code}: untranslated key`);
        assert.ok(!/[{}]/.test(sentence), `${language}/${code}: unresolved variable`);
      }
      for (const kind of ["write", "edit", "read", "bash", "bash_escape", "generic"]) {
        const sentence = questionOf(request({ question: { kind, params: { object: "/home/用户/CCC.txt", intent: "install dependencies", title: "Custom Tool" } } }));
        assert.ok(sentence.length > 0);
        assert.ok(!sentence.includes("chat.decision.") && !/[{}]/.test(sentence));
        if (["write", "edit", "read"].includes(kind)) assert.ok(sentence.includes("/home/用户/CCC.txt"));
      }
    }
  } finally { setLocale("zh-CN"); }
});

/** 每个 code 都带上引擎会声明的那几个变量：漏了文案就会露出生 key 或空占位。 */
const BASIS_PARAMS: Array<[string, Record<string, unknown>]> = [
  ["outside_workspace", { axis: "write", path: "/etc/hosts", root: "/w" }],
  ["outside_workspaceNoRoot", { axis: "read", path: "/etc/hosts" }],
  ["allowlisted", { axis: "write", path: "/w/a" }],
  ["deny_listed", { axis: "read", path: "/w/a" }],
  ["credential_dir", { path: "~/.ssh" }],
  ["sensitive_path", { tool: "write" }],
  ["tool_deny", { tool: "write" }],
  ["needs_confirmation", { tool: "write" }],
  ["sandbox_escape", { reason: "要装依赖" }],
  ["rule_allow", { rule_index: 0 }],
  ["rule_deny", { rule_index: 0, reason: "别碰生产库" }],
  ["rule_ask", { rule_index: 2 }],
  ["unattended_no_approver", { cause: "outside_workspace" }],
  ["human_denied", { reason: "手滑" }],
  ["approval_timeout", { reason: "" }],
];

test("引擎的审批原因编号在中文表里都有句子（不会露出生 key）", () => {
  const known = new Set(BASIS_PARAMS.map(([code]) => code));
  // 带变量的 code 都在上面给了变量；纯固定句的 code 不需要
  for (const code of BASIS_CODES) {
    if (known.has(code)) continue;
    assert.ok(!["outside_workspace", "allowlisted", "deny_listed", "credential_dir", "sensitive_path", "tool_deny", "needs_confirmation", "sandbox_escape", "rule_allow", "rule_deny", "rule_ask"].includes(code), `${code} 缺变量夹具`);
  }
  for (const [code, params] of BASIS_PARAMS) {
    const sentence = whyOf(request({ basis: { code: code === "outside_workspaceNoRoot" ? "outside_workspace" : code, params } }));
    assert.ok(sentence.length > 0, `${code} 没有文案`);
    assert.ok(!sentence.includes("chat.decision."), `${code} 的文案漏了，露出 key：${sentence}`);
    assert.ok(!sentence.includes("  "), `${code} 的文案有空占位：${sentence}`);
  }
});

test("七个问句模板在中文表里都在（不会露出生 key）", () => {
  const asks = [
    questionOf(request({ question: { kind: "write", params: { object: "/w/a" } } })),
    questionOf(request({ question: { kind: "edit", params: { object: "/w/a" } } })),
    questionOf(request({ question: { kind: "read", params: { object: "/w/a" } } })),
    questionOf(request({ question: { kind: "bash", params: { intent: "列出目录" } } })),
    questionOf(request({ question: { kind: "bash_escape", params: { intent: "装依赖" } } })),
    questionOf(request({ question: { kind: "bash_escape", params: {} } })),
    questionOf(request({ question: { kind: "generic", params: { title: "Change Directory" } } })),
  ];
  for (const ask of asks) {
    assert.ok(ask.length > 0);
    assert.ok(!ask.includes("chat.decision."), `问句文案漏了，露出 key：${ask}`);
    assert.ok(!ask.includes("{"), `问句有空占位：${ask}`);
  }
});

test('补丁审批明确操作和目标；参数不全时只说类别，不猜动作也不把半截路径当作目标', () => {
  const ask = (input: string) => questionOf(request({ toolName: 'apply_patch', toolTitle: 'Apply Patch',
    question: { kind: 'generic', params: { title: 'Apply Patch' } }, arguments: { input } }));
  assert.equal(ask('*** Begin Patch\n*** Delete File: dir/file.txt\n*** End Patch'), '是否允许删除 dir/file.txt？');
  assert.equal(ask('*** Begin Patch\n*** Update File: a.js\n@@\n+private\n*** End Patch'), '是否允许编辑 a.js？');
  assert.equal(ask('*** Begin Patch\n*** Add File: b.ts\n+private\n*** End Patch'), '是否允许创建或覆盖 b.ts？');
  // A half-received patch names no target and its action is not read off the truncated text.
  assert.equal(ask('*** Begin Patch\n*** Delete File: partial'), '是否允许文件编辑？');
});

test('批量审批列出所有目标，包括移动来源和去向，不显示文件正文', () => {
  const input = '*** Begin Patch\n*** Update File: old.ts\n*** Move to: src/new.ts\n@@\n+private\n*** Delete File: x\n*** End Patch';
  const copy = questionOf(request({ toolName: 'apply_patch', question: { kind: 'generic', params: {} }, arguments: { input } }));
  assert.match(copy, /old.ts.*src\/new.ts.*覆盖/);
  assert.match(copy, /整份补丁.*不回滚/);
  assert.match(copy, /删除.*x/);
  assert.doesNotMatch(copy, /private|apply_patch/);
});


test('Codex 宽松标记和 EOF 包装使用同一批审批，不把更新正文中的文件头当作操作', () => {
  const input = "<<'EOF'\n *** Begin Patch  \n  *** Add File: src/a b.ts  \n+private\n*** Update File: src/c.ts\n@@\n *** Delete File: literal\n+private\n *** End Patch \nEOF";
  const ask = () => questionOf(request({ toolName: 'apply_patch', question: { kind: 'generic', params: {} }, arguments: { input } }));
  assert.match(ask(), /创建或覆盖 src\/a b.ts？/);
  assert.match(ask(), /编辑 src\/c.ts？/);
  assert.doesNotMatch(ask(), /private|literal|EOF/);
  try {
    setLocale('en');
    assert.match(ask(), /overwriting src\/a b.ts/);
    assert.match(ask(), /not rolled back/);
  } finally { setLocale('zh-CN'); }
});
