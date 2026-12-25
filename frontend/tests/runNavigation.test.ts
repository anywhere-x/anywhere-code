import assert from "node:assert/strict";
import { test } from "node:test";
import { runNavigationItems } from "../src/components/chat/runNavigation";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";

const coreItems = (nodes: readonly TimelineNode[]) => runNavigationItems(nodes).map(({ key, targetKey, title, status }) => ({ key, targetKey, title, status }));

const node = (key: string, kind: string, extra: Record<string, unknown> = {}): TimelineNode => ({ key, kind, rev: 1, ...extra });
const run = (key: string, extra: Record<string, unknown> = {}) => node(key, "run", { runId: key, terminal: true, ...extra });

test("run navigation associates the trigger by committed entry identity, independent of row adjacency", () => {
  const input = node("trigger", "userMessage", { requestId: "request-1", text: "  第一行\n 第二行  " });
  const nodes = [run("round", { triggerEntryKey: "trigger", trigger: { kind: "user_message", requestId: "request-1" } }), node("other", "userMessage", { requestId: "other-request", text: "其他输入" }), input];
  const before = JSON.stringify(nodes);
  assert.deepEqual(coreItems(nodes), [{ key: "round", targetKey: "trigger", title: "第一行 第二行", status: "completed" }]);
  assert.equal(JSON.stringify(nodes), before, "projection must not mutate source facts");
});

test("interjections and unconsumed user input do not create extra run markers", () => {
  const nodes = [
    node("initial", "userMessage", { requestId: "request", text: "起始问题" }),
    run("round", { terminal: false, triggerEntryKey: "initial", trigger: { kind: "user_message", requestId: "request" } }),
    node("interjection", "userMessage", { runKey: "round", requestId: "interrupt", text: "补充要求" }),
    node("queued", "userMessage", { requestId: "queued", text: "尚未处理的输入" }),
    node("answer", "answer", { runKey: "round", text: "回答" }),
  ];
  assert.deepEqual(coreItems(nodes), [{ key: "round", targetKey: "initial", title: "起始问题", status: "running" }]);
  assert.deepEqual(runNavigationItems(nodes.filter(n => n.kind !== "run")), []);
});

test("non-user runs and missing trigger inputs retain their own navigation target", () => {
  assert.deepEqual(coreItems([
    run("wake", { title: "  子代理\n唤起  ", trigger: { kind: "subagent" } }),
    run("missing", { title: "触发输入尚未加载", trigger: { kind: "user_message", requestId: "absent" } }),
    run("empty"),
  ]), [
    { key: "wake", targetKey: "wake", title: "子代理 唤起", status: "completed" },
    { key: "missing", targetKey: "missing", title: "触发输入尚未加载", status: "completed" },
    { key: "empty", targetKey: "empty", title: "", status: "completed" },
  ]);
});

test("preview uses the pinned final result and preserves trigger, timing and stop reason facts", () => {
  const [item] = runNavigationItems([
    node("question", "userMessage", { requestId: "req", text: "用户问题\n第二行" }),
    run("round", { triggerEntryKey: "question", trigger: { kind: "user_message", requestId: "req" }, startedAt: 100, endedAt: 300, stopReason: { kind: "interrupted", text: "已停止" } }),
    node("commentary", "answer", { runKey: "round", text: "中途过程说明" }),
    node("final", "answer", { runKey: "round", pin: true, text: "最终结果\n完整内容" }),
    node("other-final", "answer", { runKey: "another", pin: true, text: "其他轮次结果" }),
  ]);
  assert.equal(item.question, "用户问题\n第二行");
  assert.equal(item.response, "最终结果\n完整内容");
  assert.equal(item.triggerKind, "user_message");
  assert.equal(item.startedAt, 100);
  assert.equal(item.endedAt, 300);
  assert.equal(item.stopReason, "已停止");
  assert.equal(runNavigationItems([run("no-final"), node("comment", "answer", { runKey: "no-final", text: "仍在处理" })])[0].response, "");
});

test("run state comes from terminal and outcome facts, and preserves run order", () => {
  assert.deepEqual(runNavigationItems([
    run("running", { terminal: false, outcome: "failed" }),
    run("failed", { outcome: "failed" }),
    run("interrupted", { outcome: "interrupted" }),
    run("completed", { outcome: "completed" }),
  ]).map(({ key, status }) => [key, status]), [
    ["running", "running"], ["failed", "failed"], ["interrupted", "interrupted"], ["completed", "completed"],
  ]);
  assert.deepEqual(runNavigationItems([]), []);
});
