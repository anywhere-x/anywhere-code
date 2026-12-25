import assert from "node:assert/strict";
import test from "node:test";
import type { TimelineItem } from "@anywhere-x/engine-sdk";
import type { MessageItem } from "../src/api";
import { compactionRequestView, isCompactionRequest } from "../src/components/chat/compactionMessage";
import { projectInboxItem, pendingUserNodes } from "@anywhere-x/conversation-data";
import { projectEntries, sessionTimelineEntries } from "./fixtures/chatProjection";
import { chatViewPolicy } from "../src/view/timelinePolicy";
import { userMessageToEditorText } from "../src/components/chat/messageView";
import { parseEditorContent } from "../src/utils/editorParser";

function message(text: string, compactionIntent?: boolean): MessageItem {
  return { message_id: "request", blocks: [{ type: "text", text }], compactionIntent };
}

function delivered(content: string, declaration: Record<string, unknown> = {}) {
  return projectEntries([{
    entry_key: "card:7", kind: "input.received", seq: 7, idx: 0, last_seq: 7,
    rev: 1, run_id: "run-1", step: 0,
    payload: { kind: "user_message", request_id: "request", messages: [{ role: "user", content }], ...declaration },
  } as unknown as TimelineItem], chatViewPolicy)[0];
}

test("压缩请求从 inbox 到消费后历史保留可信类型与稳定身份", () => {
  const inbox = [{
    arrival: 1, kind: "user_message", title: "", content: "保留错误详情", request_id: "request", compaction_intent: true,
  }].map(projectInboxItem);
  const pending = pendingUserNodes(inbox, [])[0];
  const persisted = delivered("保留错误详情", { compaction_intent: true, inbox_arrival: 1 });
  assert.equal(pending.compactionIntent, true);
  assert.equal(persisted.compactionIntent, true);
  assert.ok(persisted.replaces?.includes(pending.key));
  assert.equal(persisted.text, pending.text);
  assert.deepEqual(pendingUserNodes(inbox, [persisted]), []);
  assert.equal(JSON.parse(JSON.stringify(persisted)).compactionIntent, true, "刷新历史仍携带类型");
});

test("新版排队压缩请求和已读输入卡使用同一个气泡身份", () => {
  const inbox = [{
    arrival: 1, kind: "compact", title: "", content: "保留接口约束", request_id: "request",
    received_at: 100, compaction_intent: true,
  }].map(projectInboxItem);
  const [pending] = pendingUserNodes(inbox, []);
  const [committed] = projectEntries(sessionTimelineEntries([{
    item_id: "card:7", kind: "input", seq: 7, idx: 0, rev: 7, run_id: "run-1",
    request_id: "request", compaction_intent: true, received_at: 100, inbox_arrival: 1,
    input: { kind: "message", text: "保留接口约束" },
  }]), chatViewPolicy);
  assert.equal(pending?.unread, true);
  assert.equal(inbox[0].kind, "user_message");
  assert.equal(pending.compactionIntent, true);
  assert.ok(committed.replaces?.includes(pending.key));
  assert.equal(pending.text, committed.text);
  assert.equal(pending.sentAt, committed.sentAt);
  assert.deepEqual(pendingUserNodes(inbox, [committed]), []);
});

test("会话时间线保留已有的压缩请求标签，普通无正文输入仍不显示", () => {
  const nodes = projectEntries(sessionTimelineEntries([
    { item_id: "card:7", kind: "input", seq: 7, idx: 0, rev: 7,
      run_id: "run-1", request_id: "request", compaction_intent: true },
    { item_id: "card:8", kind: "input", seq: 8, idx: 0, rev: 8,
      run_id: "run-1", request_id: "untyped" },
    { item_id: "card:9", kind: "context.compaction", seq: 9, idx: 0, rev: 9,
      run_id: "run-1", request_id: "request", trigger: "manual", outcome: "skipped" },
  ]), chatViewPolicy);
  const pending = pendingUserNodes([{
    arrival: 1, kind: "user_message", requestId: "request", content: "", compactionIntent: true,
  }], [])[0];
  assert.deepEqual(nodes.map(node => node.kind), ["userMessage", "notice"]);
  assert.equal(nodes[0].compactionIntent, true);
  assert.equal(nodes[0].key, "card:7");
  assert.equal(pending.key, "inbox:1");
  assert.equal(nodes[0].text, "");
  assert.equal(nodes[0].sentAt, undefined);
  assert.equal(nodes[1].outcome, "skipped");
});

test("会话时间线保留引擎投影的压缩附言和首次入箱时间", () => {
  const nodes = projectEntries(sessionTimelineEntries([{
    item_id: "card:7", kind: "input", seq: 7, idx: 0, rev: 7, run_id: "run-1",
    request_id: "request", compaction_intent: true, received_at: 100, inbox_arrival: 1,
    input: { kind: "message", text: "保留接口约束" },
  }]), chatViewPolicy);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].compactionIntent, true);
  assert.equal(nodes[0].text, "保留接口约束");
  assert.equal(nodes[0].sentAt, 100);
});

test("正文、metadata 与宽松真值不能冒充压缩类型", () => {
  for (const content of ["压缩上下文", "/compact", "@cmd[compact]", "Compact the context"]) {
    const ordinary = delivered(content, { metadata: { compactionIntent: true } });
    assert.equal(ordinary.compactionIntent, false);
    assert.equal(isCompactionRequest(message(content)), false);
    assert.equal(userMessageToEditorText(message(content)), content);
  }
  assert.equal(delivered("instruction", { compaction_intent: "true" }).compactionIntent, false);
  assert.equal(isCompactionRequest({ compactionIntent: 1 } as never), false);
  const pending = pendingUserNodes([{
    arrival: 1, kind: "user_message", requestId: "request", content: "/compact", metadata: { compactionIntent: true },
  }], [])[0];
  assert.equal(pending.compactionIntent, false);
});

test("历史压缩卡保留用户正文，即使正好等于旧客户端生成的英文", () => {
  const original = message("Compact the context", true);
  const attachment = { type: "file" as const, path: "/tmp/notes.md", filename: "notes.md" };
  original.blocks.push(attachment);
  assert.match(compactionRequestView(original).markdown, /^Compact the context/);
  assert.deepEqual(original.blocks, [{ type: "text", text: "Compact the context" }, attachment]);
  for (const instruction of ["保留错误详情", "压缩上下文", "/compact 保留约束", "Compact the context\nKeep the API constraints", "**保留接口约束** @skill[review]"]) {
    const msg = message(instruction, true);
    assert.equal(compactionRequestView(msg).markdown, instruction);
    assert.deepEqual(compactionRequestView(msg).commands, []);
  }
});

test("压缩消息恢复命令 token，解析重发仍为压缩且 instruction 原样往返", () => {
  for (const instruction of ["保留接口约束", "**保留约束**\n第二段 @skill[review]", "/compact 保留错误", "压缩上下文"]) {
    const msg = message(instruction, true);
    const restored = userMessageToEditorText(msg);
    assert.equal(restored, `@cmd[compact] ${instruction}`);
    const parsed = parseEditorContent(restored);
    assert.equal(parsed.command?.kind, "compact");
    assert.equal(parsed.bodyText, instruction);
    assert.equal(compactionRequestView(msg).markdown, instruction, "恢复用的 token 不进入显示正文");
    const roundTrip = message(parsed.bodyText, true);
    assert.equal(userMessageToEditorText(roundTrip), restored, "消费后再次编辑不丢失或累加 token");
  }
});

test("空正文压缩恢复为只有命令的草稿，普通消息不附加命令", () => {
  const restored = userMessageToEditorText(message("", true));
  assert.equal(restored, "@cmd[compact]");
  assert.equal(parseEditorContent(restored).command?.kind, "compact");
  assert.equal(parseEditorContent(restored).bodyText, "");
  assert.equal(compactionRequestView(message("", true)).markdown, "");
  for (const content of ["保留接口约束", "Compact the context", "压缩上下文"]) {
    assert.equal(userMessageToEditorText(message(content)), content);
    assert.equal(parseEditorContent(userMessageToEditorText(message(content))).command, null);
  }
});

test("无额外正文的可信压缩请求仍产生占位，普通空消息保持过滤", () => {
  const base = { arrival: 1, kind: "user_message", requestId: "request", content: "" };
  assert.equal(pendingUserNodes([{ ...base, compactionIntent: true }], []).length, 1);
  assert.deepEqual(pendingUserNodes([base], []), []);
});
