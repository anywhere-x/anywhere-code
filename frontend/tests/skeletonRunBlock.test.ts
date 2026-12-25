/**
 * runBlock 派生：一条执行卡 + 它之后的条目 = 一个块。
 *
 * 引擎里执行卡只有**一条**（没有 runStart/runEnd 两种节点），所以：
 * 1. 块从执行卡开始，到下一条执行卡之前结束；
 * 2. 卡上 `outcome` 有值就是"已结束"，头尾都来自这同一条；
 * 3. 块外的条目（用户消息）各自成行。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { deriveRows } from "@anywhere-x/conversation-skeleton";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";

const run = (rev = 1, extra: Record<string, unknown> = {}): TimelineNode =>
  ({ kind: "run", key: "r1", runId: "r1", rev, ...extra } as TimelineNode);
const user = (key: string): TimelineNode => ({ kind: "userMessage", key, rev: 1, text: "问" });
const tool = (key: string, runKey = "r1"): TimelineNode =>
  ({ kind: "toolCall", cluster: "process", gate: 2, terminal: true, key, rev: 1, runKey, name: "Read", status: "completed" });

test("块外内容独立成行，执行卡单独成块", () => {
  const rows = deriveRows([user("u1"), run(), tool("c1"), tool("c2")]);
  assert.deepEqual(rows.map((row) => row.kind), ["single", "runBlock"]);
  const block = rows[1];
  assert.equal(block.kind === "runBlock" && block.rows.length, 1);
  assert.equal(block.kind === "runBlock" && block.rows[0].kind, "fold");
});

test("块内条目按合并规则派生：1 个工具不折，2 个才折", () => {
  const one = deriveRows([run(), tool("c1")]);
  assert.equal(one[0].kind === "runBlock" && one[0].rows[0].kind, "single");
  const two = deriveRows([run(), tool("c1"), tool("c2")]);
  assert.equal(two[0].kind === "runBlock" && two[0].rows[0].kind, "fold");
});

test("同一次执行的卡更新（rev 变大）仍是一个块", () => {
  const rows = deriveRows([run(2, { outcome: "completed" }), tool("c1")]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "runBlock");
  assert.equal(rows[0].kind === "runBlock" && rows[0].run.rev, 2);
});

test("两个执行各自成块，互不吞并", () => {
  const rows = deriveRows([
    { kind: "run", key: "r1", runId: "r1", rev: 1 } as TimelineNode,
    tool("c1"),
    { kind: "run", key: "r2", runId: "r2", rev: 1 } as TimelineNode,
    tool("c2", "r2"),
  ]);
  assert.deepEqual(rows.map((row) => row.kind), ["runBlock", "runBlock"]);
  const [first, second] = rows;
  assert.equal(first.kind === "runBlock" && first.run.runId, "r1");
  assert.equal(second.kind === "runBlock" && second.run.runId, "r2");
});
