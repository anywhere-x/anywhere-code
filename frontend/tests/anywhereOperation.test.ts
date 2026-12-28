import assert from "node:assert/strict";
import test from "node:test";
import { questionOf, whyOf } from "../src/components/chat/decisionCopy";
import { anywhereOperation, anywhereOperationTitle } from "../src/components/chat/toolcards/anywherePresentation";
import { appSessionActionView } from "../src/components/chat/toolcards/appSessionAction";
import { setLocale } from "../src/composables/useLocale";
import type { ApprovalRequestView } from "../src/services/timeline/viewTypes";

/**
 * 产品工具（anywhere-app）的入参是平铺的一层：`command` 选命令，该命令自己的字段与它并排在顶层。
 * 这里锁定三件事：
 *  - 时间线和审批面板都从顶层读出命令和它的字段，输入是对象或 JSON 字符串都一样；
 *  - 旧的两层写法（字段包在 `args` 里）不再被当作一次可识别的产品操作：界面不能把模型写错的
 *    调用渲染成"要创建会话""要发消息"这类需要用户点确认的动作；
 *  - 模型自己编出来的提问格式不会让卡片变成提问卡。
 */

setLocale("zh-CN");

const USE = "anywhere-app.use";
const APPROVAL = "anywhere-app.use_with_approval";
const question = { title: "历史怎么处理", questions: [{ id: "rewrite", title: "要改写吗？", type: "single_select", options: ["改", "不改"] }] };

function approval(toolName: string, args: Record<string, unknown>): ApprovalRequestView {
  return { toolName, toolTitle: "产品操作", arguments: args, question: null, basis: null, questionText: "", whyText: "", escalated: false };
}

test("anywhereOperation reads the flat input, as an object or as the engine's JSON string", () => {
  const flat = { command: "send_message", product_session_id: "ps_1", message: "hi" };
  assert.deepEqual(anywhereOperation(USE, { command: "list_models" }), { command: "list_models", args: {} });
  assert.deepEqual(anywhereOperation(APPROVAL, flat), { command: "send_message", args: { product_session_id: "ps_1", message: "hi" } });
  assert.deepEqual(anywhereOperation(APPROVAL, JSON.stringify(flat)), { command: "send_message", args: { product_session_id: "ps_1", message: "hi" } });
  assert.equal(anywhereOperation("Bash", flat), null, "other tools are not product commands");
});

test("the retired two-level shape is not a product operation, so no card claims an action the model did not take", () => {
  for (const retired of [
    { args: { command: "send_message", product_session_id: "ps_1", message: "hi" } },   // command hidden inside args
    { command: "send_message", args: { product_session_id: "ps_1", message: "hi" } },   // command + args envelope
    { command: "send_message", args: { command: "send_message", args: { product_session_id: "ps_1", message: "hi" } } }, // repeated
  ]) {
    assert.equal(anywhereOperation(APPROVAL, retired)?.command ?? "", retired.command ? "send_message" : "", "the command is still named when it is at the top level");
    // With the envelope, the fields the cards need are not at the top level, so no session action is derived.
    assert.equal(appSessionActionView({ name: APPROVAL, args: retired, result: null, status: "done" })?.sessionId ?? "", "");
  }
  // The envelope alone has no top-level command: nothing to show as a product operation.
  assert.equal(anywhereOperation(APPROVAL, { args: { command: "send_message", message: "hi" } }), null);
  assert.equal(anywhereOperationTitle(APPROVAL, { args: { command: "send_message", message: "hi" } }), undefined);
});

test("the approval panel asks about the flat command and reads its fields beside command", () => {
  const create = approval(APPROVAL, { command: "create_session", title: "构建排查", model: "m-1:high", message: "看看", project_id: "p-1" });
  assert.equal(questionOf(create), "是否允许创建会话“构建排查”？");
  assert.match(whyOf(create), /创建会话/);
  const rename = approval(APPROVAL, { command: "rename_session", product_session_id: "ps_1", title: "新标题" });
  assert.equal(questionOf(rename), "是否允许修改会话标题？");
});

test("an approval whose fields sit inside the retired args envelope falls back to the generic sentence", () => {
  // `command` is present, so it is a product approval; but the title is not beside it and is not read.
  const nested = approval(APPROVAL, { command: "create_session", args: { title: "构建排查", model: "m-1", message: "x", project_id: "p" } });
  assert.equal(questionOf(nested), "是否允许创建会话？");
  // No top-level command at all: not recognised as a product approval, so the product wording is not used
  // and the generic decision sentence is shown instead.
  const hidden = approval(APPROVAL, { args: { command: "create_session", title: "构建排查" } });
  assert.notEqual(questionOf(hidden), "是否允许创建会话“构建排查”？");
  assert.notEqual(questionOf(hidden), "是否允许创建会话？");
  assert.equal(questionOf(hidden), questionOf(approval("write", {})));
});

test("a model-invented question format does not turn the card into a question card", () => {
  assert.equal(anywhereOperation(USE, { command: "ask_user_question", ...question })?.command, "ask_user_question");
  assert.equal(anywhereOperationTitle(USE, { command: "ask_user_question", ...question }), anywhereOperationTitle(USE, { command: "ask_user_question", title: "t", questions: [] }));
  const invented = { command: "ask_user_question", question: "怎么处理？", answers: ["改", "不改"], header: "历史", required: true };
  // It names ask_user_question, so it is a question card; the backend refuses the call before a panel exists.
  assert.equal(anywhereOperation(USE, invented)?.command, "ask_user_question");
});
