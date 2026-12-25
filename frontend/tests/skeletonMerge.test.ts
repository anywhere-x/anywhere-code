/**
 * 合并规则：骨架**不认识类别**，只比较条目自己声明的 cluster / gate / terminal。
 *
 * 用例里故意用假类别名（"alpha"/"beta"/"gamma"），证明分组行为不依赖任何领域词汇：
 * 把 kind 换成什么名字，结果都一样。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { deriveRows } from "@anywhere-x/conversation-skeleton";
import { DEFAULT_GATE, isFoldable, isTerminal, shouldFold } from "@anywhere-x/conversation-skeleton";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";

/** 造一个"过程类"条目：声明合并族与门槛。 */
const proc = (key: string, kind: string, gate: number, terminal = true): TimelineNode =>
  ({ key, rev: 1, runKey: "r1", kind, cluster: `cluster:${kind}`, gate, terminal });

/** 造一个"正文类"条目：不声明 cluster → 永不合并。 */
const body = (key: string, kind: string): TimelineNode => ({ key, rev: 1, runKey: "r1", kind });

test("骨架只认条目声明的字段：没声明 cluster 就永不合并", () => {
  assert.equal(isFoldable(body("a", "whatever")), false);
  assert.equal(isFoldable(proc("c", "alpha", 2)), true);
  assert.equal(DEFAULT_GATE, 2);
});

test("终态缺省为 true；只有显式 false 才算进行中", () => {
  assert.equal(isTerminal({ key: "x", rev: 1, kind: "k" } as TimelineNode), true);
  assert.equal(isTerminal(proc("c", "alpha", 2, false)), false);
});

test("门槛来自条目：alpha 两次就折", () => {
  assert.equal(shouldFold([proc("a1", "alpha", 2), proc("a2", "alpha", 2)]), true);
  assert.equal(shouldFold([proc("a1", "alpha", 2)]), false);
});

test("门槛来自条目：beta 要三次才折", () => {
  assert.equal(shouldFold([proc("b1", "beta", 3), proc("b2", "beta", 3)]), false);
  assert.equal(shouldFold([proc("b1", "beta", 3), proc("b2", "beta", 3), proc("b3", "beta", 3)]), true);
});

test("不同族不加总：alpha 1 + beta 2 → 各自都不够，不折", () => {
  assert.equal(shouldFold([proc("a1", "alpha", 2), proc("b1", "beta", 3), proc("b2", "beta", 3)]), false);
});

test("非终态不折", () => {
  assert.equal(shouldFold([proc("a1", "alpha", 2), proc("a2", "alpha", 2, false)]), false);
});

test("派生：正文条目是边界，换族切段", () => {
  const rows = deriveRows([
    body("h", "runHead"),
    proc("a1", "alpha", 2),
    proc("a2", "alpha", 2),
    body("ans", "answer"),
    proc("b1", "beta", 3),
    proc("b2", "beta", 3),
    proc("b3", "beta", 3),
  ]);
  assert.deepEqual(rows.map((row) => row.kind), ["single", "fold", "single", "fold"]);
  const first = rows[1];
  assert.equal(first.kind === "fold" && first.items.map((item) => item.key).join(","), "a1,a2");
});

test("换族即切段：alpha 与 beta 相邻也不会合并成一组", () => {
  const rows = deriveRows([
    proc("a1", "alpha", 2),
    proc("b1", "beta", 3),
    proc("b2", "beta", 3),
    proc("b3", "beta", 3),
  ]);
  // alpha 只有 1 条（不折）→ single；beta 3 条 → fold
  assert.deepEqual(rows.map((row) => row.kind), ["single", "fold"]);
});

test("adjacent nodes join the first type at the start and the preceding type between groups", () => {
  const neutral = (key: string) => ({ ...proc(key, "neutral", 3), clusterAffinity: "adjacent" as const });
  const a = (key: string) => ({ ...proc(key, "card", 2), cluster: "alpha", gateKey: "interaction" });
  const b = (key: string) => ({ ...proc(key, "notice", 2), cluster: "beta" });
  const rows = deriveRows([
    neutral("leading"), a("a1"), { ...a("a2"), kind: "result" }, neutral("between"),
    b("b1"), b("b2"), neutral("trailing"),
  ]);
  assert.deepEqual(rows.map(row => row.kind === "fold" && [row.cluster, ...row.items.map(item => item.key)]), [
    ["alpha", "leading", "a1", "a2", "between"], ["beta", "b1", "b2", "trailing"],
  ]);
  assert.deepEqual(deriveRows([a("only"), neutral("note")]).map(row => row.kind), ["single", "single"]);
  assert.equal(shouldFold([a("a1"), { ...a("a2"), cluster: "beta" }]), false, "counting keys never bridge cluster boundaries");
  assert.equal(deriveRows([neutral("n1"), neutral("n2"), neutral("n3")])[0].kind, "fold");
});
