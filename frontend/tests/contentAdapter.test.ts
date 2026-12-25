import assert from "node:assert/strict";
import test from "node:test";
import { attachmentBlocksOf, fileBlocksOf, imageAttachmentsOf, toShellView, toFileView, toToolCallView } from "../src/view/contentAdapter.ts";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";

const tool = (extra: Record<string, unknown>): TimelineNode => ({ key: "tool:1", kind: "toolCall", rev: 1, ...extra });
const request = { block_id: "approval-1", reason: { reason: "需要权限" } };

test("product question payload and answer survive the historical tool adapter", () => {
  const waitRequest = { block_id: "engine-block", block: { kind: "question", payload: {
    question: "发布到哪里？", options: ["staging", "prod"],
  } } };
  const waitResult = { outcome: "resolved", result: { content: "prod" } };
  const card = toToolCallView(tool({ name: "anywhere.ask_user_question", status: "completed", waitRequest, waitResult }));
  assert.deepEqual(card.waitRequest, waitRequest);
  assert.deepEqual(card.waitResult, waitResult);
});

test("shell streaming arguments retain partial command and purpose with approval props", () => {
  const shell = toShellView(tool({ name: "Bash", arguments: '{"description":"检查目录","command":"ls /tm', status: "awaitingApproval", approvalRequest: request }));
  assert.equal(shell.command, "ls /tm");
  assert.equal(shell.purpose, "检查目录");
  assert.equal(shell.status, "blocked");
  assert.deepEqual(shell.approval, { blockId: "approval-1", reason: "需要权限" });
});

test("approval is derived from pending request/result pair for all tool card forms", () => {
  const pending = tool({ name: "Edit", status: "awaitingApproval", arguments: { path: "a.ts" }, approvalRequest: request });
  for (const adapt of [toShellView, toFileView, toToolCallView]) {
    assert.deepEqual(adapt(pending).approval, { blockId: "approval-1", reason: "需要权限" });
    assert.equal(adapt({ ...pending, approvalResult: { outcome: "approved" } }).approval, null);
  }
  assert.equal(toShellView(tool({ approvalRequest: { reason: "bad" } })).approval, null);
});

test("tool result, arguments and authoritative wait deadline reach the existing component contract", () => {
  const card = toToolCallView(tool({ callId: "call-1", name: "WaitMailbox", status: "completed", arguments: { timeout_ms: 30 }, result: "arrived", waitRequest: { deadline: 1234 } }));
  assert.equal(card.id, "call-1");
  assert.equal(card.args, '{"timeout_ms":30}');
  assert.equal(card.deadline, 1234);
  assert.equal(card.result, "arrived");
  assert.equal(card.status, "done");
});

test("attachments keep path and device identity and skip unrenderable entries", () => {
  assert.deepEqual(fileBlocksOf([{ filename: "a.txt", location: { deviceId: "remote", path: "/a.txt" } }, { filename: "missing" }]), [
    { type: "file", path: "/a.txt", filename: "a.txt", location: { deviceId: "remote", path: "/a.txt" } },
  ]);
});

test("image attachments are split from file blocks and normalized for the gallery", () => {
  // 图片附件不进 file 芯片（走气泡上方缩略图画廊），字段名宽容归一。
  const attachments = [
    { device_id: "local", path: "/media/1-a.png", mime_type: "image/png", filename: "a.png", size: 9 },
    { filename: "b.txt", location: { deviceId: "remote", path: "/b.txt" } },
    { mime_type: "image/jpeg", filename: "broken.jpg" },            // 缺路径：两边都丢弃
    { device_id: "local", path: "/media/2-c.png", mime_type: "image/png" },  // 缺文件名：画廊兜底
  ];
  assert.deepEqual(fileBlocksOf(attachments), [
    { type: "file", path: "/b.txt", filename: "b.txt", location: { deviceId: "remote", path: "/b.txt" } },
  ]);
  assert.deepEqual(imageAttachmentsOf(attachments), [
    { deviceId: "local", path: "/media/1-a.png", name: "a.png" },
    { deviceId: "local", path: "/media/2-c.png", name: "图片" },
  ]);
});


test("完整复制保留图片和文件原始顺序，画廊展示仍从正文分离图片", () => {
  const attachments = [
    { device_id: "remote", path: "/tmp/a.png", filename: "a.png", mime_type: "image/png" },
    { device_id: "remote", path: "/tmp/b.txt", filename: "b.txt", mime_type: "text/plain" },
    { device_id: "remote", path: "/tmp/c.png", filename: "c.png", mime_type: "image/png" },
  ];
  const blocks = attachmentBlocksOf(attachments);
  assert.deepEqual(blocks.map((block) => block.path), ["/tmp/a.png", "/tmp/b.txt", "/tmp/c.png"]);
  assert.deepEqual(blocks.map((block) => block.mime_type), ["image/png", "text/plain", "image/png"]);
  assert.deepEqual(fileBlocksOf(attachments).map((block) => block.path), ["/tmp/b.txt"]);
});
