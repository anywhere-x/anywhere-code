/**
 * 平铺节点模型的不变量（含向上翻页的头插）。
 *
 * 1. 完整快照对齐；相同内容保留对象，变化推进展示版本；
 * 2. 业务载荷不透明，投影可完整移除旧字段；
 * 3. 派生分组：连续可折叠且已终态的节点成组，进行中的单独成行；
 * 4. 分页重排保留已有节点身份。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { deriveRows } from "@anywhere-x/conversation-skeleton";
import { ConversationStore } from "@anywhere-x/conversation-skeleton";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";

const run = (rev = 1, extra: Record<string, unknown> = {}): TimelineNode =>
  ({ kind: "run", key: "r1", runId: "r1", rev, ...extra } as TimelineNode);
const user = (key: string, rev = 1): TimelineNode => ({ kind: "userMessage", key, rev, text: "问" });
const think = (key: string, runKey = "r1"): TimelineNode => ({ kind: "thinking", cluster: "process", gate: 3, key, rev: 1, runKey, text: "想" });
const tool = (key: string, terminal = true, runKey = "r1"): TimelineNode =>
  ({ kind: "toolCall", cluster: "process", gate: 2, terminal, key, rev: 1, runKey, name: "Read", status: terminal ? "completed" : "dispatched" });
const answer = (key: string, rev = 1, text = "答"): TimelineNode => ({ kind: "answer", key, rev, text });

test("reconcile：内容相同保留对象，业务载荷变化推进展示 rev，完整替换清旧字段", () => {
  const store = new ConversationStore("c");
  const first = { ...answer("a1", 8, "你"), streaming: true, approvalRequest: { block_id: "b" } };
  assert.equal(store.reconcile([first]), true);
  assert.equal(store.reconcile([{ ...first, rev: 9 }]), false);
  assert.equal(store.state.nodes[0], first);
  store.reconcile([{ ...first, text: "你好" }]);
  assert.equal(store.state.nodes[0].rev, 9);
  assert.equal(store.state.nodes[0].text, "你好");
  store.reconcile([answer("a1", 8, "你好")]);
  assert.equal(store.state.nodes[0].rev, 10);
  assert.equal("streaming" in store.state.nodes[0], false);
  assert.equal("approvalRequest" in store.state.nodes[0], false);
});

test("reconcile：不透明业务卡只按结构字段参与分组", () => {
  const custom = (key: string): TimelineNode => ({ key, kind: "new-business-card", rev: 1,
    cluster: "custom", gate: 2, terminal: true,
    payload: { text: "opaque", name: "opaque", approval: { state: "unknown" } } });
  const rows = deriveRows([custom("a"), custom("b")]);
  assert.equal(rows[0].kind, "fold");
  if (rows[0].kind === "fold") assert.deepEqual(rows[0].items.map((n) => n.key), ["a", "b"]);
});

test("派生：连续终态可折叠节点成组；进行中的单独成行", () => {
  const rows = deriveRows([user("u1"), run(), think("t1"), tool("c1"), tool("c2"), tool("c3", false)]);
  assert.deepEqual(rows.map((row) => row.kind), ["single", "runBlock"]);
  const block = rows[1];
  if (block.kind !== "runBlock") throw new Error("应为 runBlock");
  // t1,c1,c2 成一组；c3 进行中 → 单独一行
  assert.deepEqual(block.rows.map((row) => row.kind), ["fold", "single"]);
});

test("reconcile：翻页和重排不改变已有节点身份", () => {
  const store = new ConversationStore("c");
  const current = [user("u2"), answer("a2")];
  store.reconcile(current);
  store.reconcile([run(), ...current.map((n) => ({ ...n }))]);
  assert.deepEqual(store.state.nodes.map((n) => n.key), ["r1", "u2", "a2"]);
  assert.equal(store.state.nodes[1], current[0]);
  store.reconcile([current[1], run(), current[0]]);
  assert.equal(store.state.nodes[0], current[1]);
});

test("跨页相邻的可折叠条目合并成一组（派生层不认识「页」）", () => {
  const store = new ConversationStore("c");
  store.reconcile([tool("c2"), answer("a2")]);
  store.reconcile([think("t1"), tool("c1"), ...store.state.nodes]);
  const rows = deriveRows(store.state.nodes);
  // 这三条都声明了 runKey=r1 但没有对应的执行卡 → 都是块外节点，按合并规则成组
  assert.deepEqual(rows.map((row) => row.kind), ["fold", "single"]);
});

test("部分移除：删掉的条目从派生结果里消失，其余条目保持原键", () => {
  const store = new ConversationStore("c");
  store.reconcile([user("u1"), run(), think("t1"), tool("c1"), tool("c2"), answer("a1")]);

  // 只删掉一条瞬时条目（live 合成的通知就是这种用法）
  assert.equal(store.reconcile(store.state.nodes.filter((node) => node.key !== "t1")), true);
  const rows = deriveRows(store.state.nodes);
  const keys: string[] = [];
  for (const row of rows) {
    if (row.kind === "runBlock") {
      for (const inner of row.rows) {
        if (inner.kind === "fold") keys.push(...inner.items.map((item) => item.key));
        else keys.push(inner.key);
      }
    } else if (row.kind === "fold") keys.push(...row.items.map((item) => item.key));
    else keys.push(row.key);
  }
  assert.ok(!keys.includes("t1"));
  assert.deepEqual(keys.filter((key) => key !== "u1"), ["c1", "c2", "a1"]);
  // 删不存在的键：不改数据、不通知
  assert.equal(store.reconcile([...store.state.nodes]), false);
});

// ================================================================
// 缩进：过程段的边界
// ================================================================

const userInRun = (key: string, runKey = "r1"): TimelineNode =>
  ({ kind: "userMessage", key, rev: 1, text: "中途插话", runKey });

test("缩进：用户消息是段边界——它后面成不了组的过程行不再缩进", () => {
  const rows = deriveRows([
    run(),
    tool("c1"), tool("c2"),      // 两条终态工具 → 折叠组
    userInRun("u2"),             // 中途插话：过程流在这里断开
    tool("c3"), think("t1"),     // 各自都达不到门槛（工具 1<2、思考 1<3）→ 单独成行
  ]);
  const block = rows[0];
  assert.equal(block.kind, "runBlock");
  if (block.kind !== "runBlock") return;

  assert.deepEqual(block.rows.map((row) => row.kind), ["fold", "single", "single", "single"]);
  const [fold, message, afterTool, afterThink] = block.rows;
  assert.equal(fold.kind, "fold");

  const indentOf = (row: unknown): boolean | undefined => (row as { indent?: boolean }).indent;
  assert.equal(indentOf(message), undefined, "用户消息本身不缩进");
  assert.equal(indentOf(afterTool), undefined, "边界之后的过程行属于新的一段，不得沿用上一组的缩进");
  assert.equal(indentOf(afterThink), undefined, "同上");
});

test("缩进：同一段内（中间没有边界）的过程行仍提前对齐", () => {
  const rows = deriveRows([
    run(),
    tool("c1"), tool("c2"),      // 折叠组
    tool("c3", false),           // 还在跑：不进段，单独成行
  ]);
  const block = rows[0];
  assert.equal(block.kind, "runBlock");
  if (block.kind !== "runBlock") return;

  assert.deepEqual(block.rows.map((row) => row.kind), ["fold", "single"]);
  const [, running] = block.rows;
  assert.equal((running as { indent?: boolean }).indent, true, "同一段内的过程行保持缩进（真收进组时位置不跳）");
});

test("缩进：换了分组类型的进行中行保持独立，从同类型折叠组下接续的行继续对齐", () => {
  const other = { ...tool("other", false), cluster: "another" };
  const block = deriveRows([run(), tool("a"), tool("b"), tool("pending", false), other])[0];
  assert.equal(block.kind, "runBlock");
  if (block.kind !== "runBlock") return;
  const [, pending, unrelated] = block.rows;
  assert.ok(pending.kind === "single" && pending.indent);
  assert.ok(unrelated.kind === "single" && !unrelated.indent);
});
