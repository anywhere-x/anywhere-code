/**
 * 向上汇报行视图模型（SendParentMessage 定制行）：行面「向上汇报 · {title}」，
 * 标题取自工具参数；非本工具返回 null（调用方回退通用工具行）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  isParentSendTool,
  parentSendView,
  toolCallRowView,
} from "../src/components/chat/toolCallView.ts";

test("工具名识别：只认引擎的 SendParentMessage，兄弟通信工具不误判", () => {
  assert.equal(isParentSendTool("SendParentMessage"), true);
  assert.equal(isParentSendTool("sendparentmessage"), true);
  assert.equal(isParentSendTool("SendSubagentMessage"), false);
  assert.equal(isParentSendTool(""), false);
});

test("标题取工具参数 title；正文取 body（引擎 input_schema 的字段名）", () => {
  // 引擎 SendParentMessage 的参数是 {title, body, wake}——曾经这里读 `message`，
  // 那个字段不存在，于是展开后正文恒为空（这条用例当时也跟着写错，所以没抓住）。
  assert.deepEqual(
    parentSendView(
      "SendParentMessage",
      JSON.stringify({ body: "发现一处竞态", title: "发现风险" }),
    ),
    { title: "发现风险", body: "发现一处竞态" },
  );
  // 组装流入中（残缺 JSON）：不解析，标题与正文留空由调用方读结构化字段兜底。
  assert.deepEqual(parentSendView("SendParentMessage", '{"body":"正文","tit'), {
    title: "",
    body: "",
  });
  assert.deepEqual(parentSendView("SendParentMessage", "{}"), { title: "", body: "" });
});

test("非本工具返回 null（回退通用工具行）", () => {
  assert.equal(parentSendView("SendSubagentMessage", JSON.stringify({ title: "x" })), null);
  assert.equal(parentSendView("Read", "{}"), null);
});

test("行首图标：对话气泡（与给子代理发消息同一枚）", () => {
  const row = toolCallRowView({ source: "builtin", status: "done", name: "sendparentmessage" });
  assert.equal(row.headerIcon, "send-message");
});
