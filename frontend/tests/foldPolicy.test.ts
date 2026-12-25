import { chatViewPolicy } from "../src/view/timelinePolicy.ts";
/**
 * 折叠分组的归属：**由节点自己声明的 `cluster` 决定，骨架与组件都不认工具名**。
 *
 * 派遣、续发、向上汇报和两种子代理来信共享一个类型和计数类别。
 * 普通工具与后台进程结局仍属工作过程，进行中的工具卡保持可见。
 */

import assert from "node:assert/strict";
import test from "node:test";

import type { TimelineItem } from "@anywhere-x/engine-sdk";
import { projectEntries } from "./fixtures/chatProjection";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";

function entry(partial: Partial<TimelineItem> & Pick<TimelineItem, "kind">): TimelineItem {
  return {
    seq: 1,
    idx: 0,
    entry_key: "card:1",
    last_seq: 1,
    rev: 1,
    run_id: "r-1",
    step: 1,
    payload: {},
    ...partial,
  };
}

function only(nodes: TimelineNode[], kind: string): TimelineNode {
  const hit = nodes.find((node) => node.kind === kind);
  assert.ok(hit, `没有 ${kind} 节点`);
  return hit as TimelineNode;
}

function assertSubagentCluster(node: TimelineNode): void {
  assert.equal(node.cluster, "subagent");
  assert.equal(node.gateKey, "subagent");
  assert.equal(node.gate, 2);
}

test("向上汇报卡声明子代理交互类型，进行中保持可见", () => {
  const nodes = projectEntries([entry({
    kind: "tool.dispatched",
    payload: { call_id: "c1", name: "SendParentMessage", arguments: { title: "进度", body: "做了一半" } },
  })], chatViewPolicy);
  const card = only(nodes, "toolCall");
  assertSubagentCluster(card);
  assert.equal(card.terminal, false);
});

test("续发指令卡声明子代理交互类型，进行中保持可见", () => {
  const nodes = projectEntries([entry({
    kind: "tool.dispatched",
    payload: { call_id: "c2", name: "SendSubagentMessage", arguments: { task_title: "再查一次" } },
  })], chatViewPolicy);
  const card = only(nodes, "toolCall");
  assertSubagentCluster(card);
  assert.equal(card.terminal, false);
});

test("子代理调度卡声明子代理交互类型，进行中保持可见", () => {
  const nodes = projectEntries([entry({
    kind: "tool.dispatched",
    payload: { call_id: "c4", name: "DispatchSubagent", arguments: { name: "explore", task: "探索工程" } },
  })], chatViewPolicy);
  const card = only(nodes, "toolCall");
  assertSubagentCluster(card);
  assert.equal(card.terminal, false);
});

test("普通工具卡照旧进折叠组（同一门槛）", () => {
  const nodes = projectEntries([entry({
    kind: "tool.dispatched",
    payload: { call_id: "c3", name: "Bash", arguments: { command: "date" } },
  })], chatViewPolicy);
  const card = only(nodes, "toolCall");
  assert.equal(card.cluster, "process");
  assert.equal((card as { gate?: unknown }).gate, 2);
});

test("子代理送来的最终答复与中途汇报计入同一类型", () => {
  for (const kind of ["subagent_result", "subagent_message"]) {
    const nodes = projectEntries([entry({
      kind: "inbox.message",
      entry_key: `card:${kind}`,
      payload: { kind, source: "inbox", title: "数数任务", content: "做完了" },
    })], chatViewPolicy);
    const card = only(nodes, "notice");
    assert.equal((card as { noticeKind?: string }).noticeKind, `inbox.${kind}`);
    assertSubagentCluster(card);
  }
});

test("后台进程结局：进折叠组，与工具卡同族同门槛", () => {
  const nodes = projectEntries([entry({
    kind: "inbox.message",
    payload: { kind: "background_process", source: "inbox", title: "进程 lp-1 正常退出", content: "退出码 0" },
  })], chatViewPolicy);
  const card = only(nodes, "notice");
  assert.equal((card as { noticeKind?: string }).noticeKind, "inbox.background_process");
  assert.equal(card.cluster, "process");
  assert.equal((card as { gate?: unknown }).gate, 2);
});

test("被机器投递唤起的那一轮：按条目键把那一条提到卡外", () => {
  // 唤起这一轮的消息自己也带身份（进邮箱的每一条都有，IB-02/SV-08），
  // 所以"提谁"仍然只看 id——不靠位置猜、也不把同批的其他消息一起提出来。
  const nodes = projectEntries([
    entry({
      kind: "run", entry_key: "run:r-2", run_id: "r-2", seq: 62,
      payload: { title: "总结", trigger_entry_key: "card:63", trigger: { kind: "subagent_result", request_id: "d-9" } },
    }),
    entry({
      kind: "inbox.message", entry_key: "card:63", run_id: "r-2", seq: 63,
      payload: { kind: "subagent_result", source: "inbox", title: "探索完成", content: "结论…", request_id: "d-9" },
    }),
    entry({
      kind: "input.received", entry_key: "card:64", run_id: "r-2", seq: 64,
      payload: { kind: "user_message", messages: [{ role: "user", content: "接着说" }], request_id: "e22a" },
    }),
  ], chatViewPolicy);
  const runAt = nodes.findIndex((node) => node.kind === "run");
  const inboxAt = nodes.findIndex((node) => node.kind === "notice");
  const userAt = nodes.findIndex((node) => node.kind === "userMessage");
  assert.equal(inboxAt, runAt - 1, "唤起消息在卡外、紧贴卡前");
  assert.equal((nodes[inboxAt] as { runKey?: string }).runKey, undefined);
  // 同批读入的其它消息留在卡内（顺序不动）
  assert.ok(userAt > runAt, "用户消息留在执行块内");
  assert.equal((nodes[userAt] as { runKey?: string }).runKey, "r-2");
});
