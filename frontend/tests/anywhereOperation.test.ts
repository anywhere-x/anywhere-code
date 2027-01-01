import assert from "node:assert/strict";
import test from "node:test";
import { questionOf, whyOf } from "../src/components/chat/decisionCopy";
import { anywhereOperation, anywhereOperationTitle } from "../src/components/chat/toolcards/anywherePresentation";
import { appSessionActionView } from "../src/components/chat/toolcards/appSessionAction";
import { setLocale } from "../src/composables/useLocale";
import type { ApprovalRequestView } from "../src/services/timeline/viewTypes";
import { userMessageView } from "../src/view/entryViews";

test("跨会话消息的新旧信封均只显示来源会话", () => {
  for (const agent of ["", "<agent_id>old-agent</agent_id>\n"]) {
    const text = "<anywhere_ai_message>\n<product_session_id>ps_a</product_session_id>\n"
      + agent + "<message><![CDATA[hello]]></message>\n</anywhere_ai_message>";
    const view = userMessageView({
      key: "received", rev: 1, kind: "userMessage", text,
      metadata: { anywhere_source: { kind: "anywhere_code", session_id: "ps_a", agent_id: "old-agent" } },
    });
    assert.deepEqual(view.source, { kind: "anywhere_code", session_id: "ps_a" });
    assert.equal(view.text.text, "hello");
  }
});

/**
 * 产品工具（anywhere-app）的入参固定两个字段：`command` 选命令，`command_args` 是一个对象，放该命令自己的字段。
 * 这里锁定三件事：
 *  - 时间线和审批面板都从 `command_args` 读出命令的字段，输入是对象或 JSON 字符串都一样；
 *  - 字段不在 `command_args` 里的调用（旧的 `args` 名、平铺、`command` 被塞进里层）不会被渲染成
 *    "要创建会话"这类需要用户点确认的动作——后端会拒绝这种调用，界面不能抢先展示一个不存在的动作；
 *  - 模型自己编出来的提问格式不会让卡片变成提问卡以外的样子。
 */

setLocale("zh-CN");

const USE = "anywhere-app.use";
const APPROVAL = "anywhere-app.use_with_approval";
const question = { title: "历史怎么处理", questions: [{ id: "rewrite", title: "要改写吗？", type: "single_select", options: ["改", "不改"] }] };

function approval(toolName: string, args: Record<string, unknown>): ApprovalRequestView {
  return { toolName, toolTitle: "产品操作", arguments: args, question: null, basis: null, questionText: "", whyText: "", escalated: false };
}

test("anywhereOperation reads command and its fields from command_args, as an object or as the engine's JSON string", () => {
  const declared = { command: "send_message", command_args: { product_session_id: "ps_1", message: "hi" } };
  assert.deepEqual(anywhereOperation(USE, { command: "list_models", command_args: {} }), { command: "list_models", args: {} });
  assert.deepEqual(anywhereOperation(USE, declared), { command: "send_message", args: { product_session_id: "ps_1", message: "hi" } });
  assert.deepEqual(anywhereOperation(USE, JSON.stringify(declared)), { command: "send_message", args: { product_session_id: "ps_1", message: "hi" } });
  assert.equal(anywhereOperation("Bash", declared), null, "other tools are not product commands");
});

test("fields outside command_args are not read, so no card claims an action the backend will refuse", () => {
  // The retired `args` name: the command is there, but its fields are not where they are read from.
  const oldArgs = { command: "send_message", args: { product_session_id: "ps_1", message: "hi" } };
  assert.deepEqual(anywhereOperation(USE, oldArgs), { command: "send_message", args: {} });
  assert.equal(appSessionActionView({ name: USE, args: oldArgs, result: null, status: "done" })?.sessionId ?? "", "");
  // The flat shape: the fields sit beside `command`.
  const flat = { command: "send_message", product_session_id: "ps_1", message: "hi" };
  assert.deepEqual(anywhereOperation(USE, flat), { command: "send_message", args: {} });
  // The command nested inside the inner object: there is no top-level command to show.
  for (const nested of [{ command_args: { command: "send_message", message: "hi" } }, { args: { command: "send_message", message: "hi" } }]) {
    assert.equal(anywhereOperation(USE, nested), null);
    assert.equal(anywhereOperationTitle(USE, nested), undefined);
  }
});

test("session messages show the destination and message without configuration controls", () => {
  const view = appSessionActionView({ name: USE, args: { command: "send_message", command_args: {
    product_session_id: "ps_1", message: "hi", model: "ignored", permission: "full_access",
  } }, result: { status: "delivered", session_id: "ps_1" }, status: "done" });
  assert.equal(view?.targetId, "ps_1");
  assert.equal(view?.sessionId, "ps_1");
  assert.equal(view?.message, "hi");
  assert.equal(view?.permission, "");
  assert.equal(view?.model, "");
});

test("the approval panel asks about the command and reads its fields from command_args", () => {
  const create = approval(APPROVAL, { command: "create_session", command_args: { title: "构建排查", model: "m-1:high", message: "看看", project_id: "p-1" } });
  assert.equal(questionOf(create), "是否允许创建会话“构建排查”？");
  assert.match(whyOf(create), /创建会话/);
  const rename = approval(APPROVAL, { command: "rename_session", command_args: { product_session_id: "ps_1", title: "新标题" } });
  assert.equal(questionOf(rename), "是否允许修改会话标题？");
});

test("an approval whose fields are not inside command_args falls back to the generic sentence", () => {
  // `command` is present, so it is a product approval; the title is not inside `command_args` and is not read.
  const beside = approval(APPROVAL, { command: "create_session", title: "构建排查", model: "m-1", message: "x", project_id: "p" });
  assert.equal(questionOf(beside), "是否允许创建会话？");
  const oldArgs = approval(APPROVAL, { command: "create_session", args: { title: "构建排查" } });
  assert.equal(questionOf(oldArgs), "是否允许创建会话？");
  // No top-level command at all: not recognised as a product approval, so the generic decision sentence is shown.
  const hidden = approval(APPROVAL, { command_args: { command: "create_session", title: "构建排查" } });
  assert.equal(questionOf(hidden), questionOf(approval("write", {})));
});

test("a model-invented question format does not change what kind of card it is", () => {
  assert.equal(anywhereOperation(USE, { command: "ask_user_question", command_args: question })?.command, "ask_user_question");
  assert.equal(anywhereOperationTitle(USE, { command: "ask_user_question", command_args: question }),
    anywhereOperationTitle(USE, { command: "ask_user_question", command_args: { title: "t", questions: [] } }));
  // It names ask_user_question, so it is a question card; the backend refuses the call before a panel exists.
  const invented = { title: "历史", question: "怎么处理？", answers: ["改", "不改"], header: "历史", required: true };
  assert.equal(anywhereOperation(USE, { command: "ask_user_question", command_args: invented })?.command, "ask_user_question");
});
