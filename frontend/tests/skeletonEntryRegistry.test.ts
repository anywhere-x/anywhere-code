/**
 * 条目生命周期（EntryRegistry）：创建 / 更新 / 挂起 / 销毁。
 *
 * 用一个带日志的假节点（N = FakeNode）驱动，所以"建了几个、画了几次、销毁了几个"
 * 都能直接断言——这是把 DOM 依赖收敛到 NodeOps 的收益：生命周期是纯逻辑，可测。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { EntryRegistry, type NodeOps } from "@anywhere-x/conversation-skeleton";

interface FakeNode {
  key: string;
  children: FakeNode[];
}

interface Entry {
  key: string;
  rev: number;
  text: string;
}

function makeOps(log: string[]): NodeOps<FakeNode> {
  return {
    createHost: (key) => {
      log.push(`create:${key}`);
      return { key, children: [] };
    },
    place: (parent, children) => {
      parent.children = children;
      log.push(`place:${children.map((child) => child.key).join(",")}`);
    },
    detach: (parent, node) => {
      parent.children = parent.children.filter((child) => child !== node);
      log.push(`detach:${node.key}`);
    },
  };
}

test("同 key 只创建一个实例：数据版本变了就地重画", () => {
  const log: string[] = [];
  const rendered: string[] = [];
  const registry = new EntryRegistry<Entry, FakeNode>({
    parent: { key: "root", children: [] },
    ops: makeOps(log),
    render: (entry) => {
      rendered.push(`${entry.key}:${entry.text}`);
      return () => log.push(`dispose:${entry.key}`);
    },
  });

  registry.sync([{ key: "a", rev: 1, text: "半截" }]);
  registry.sync([{ key: "a", rev: 2, text: "完整" }]);

  assert.equal(log.filter((item) => item === "create:a").length, 1);
  assert.deepEqual(rendered, ["a:半截", "a:完整"]);
  assert.equal(registry.size, 1);
});

test("同版本重复提交不重画（批量提交里未变的条目不产生渲染）", () => {
  const rendered: string[] = [];
  const registry = new EntryRegistry<Entry, FakeNode>({
    parent: { key: "root", children: [] },
    ops: makeOps([]),
    render: (entry) => { rendered.push(entry.key); },
  });
  registry.sync([{ key: "a", rev: 1, text: "x" }, { key: "b", rev: 1, text: "y" }]);
  registry.sync([{ key: "a", rev: 1, text: "x" }, { key: "b", rev: 1, text: "y" }]);
  assert.deepEqual(rendered, ["a", "b"]);
});

test("离开列表必销毁：disposer 一定被调用", () => {
  const log: string[] = [];
  const registry = new EntryRegistry<Entry, FakeNode>({
    parent: { key: "root", children: [] },
    ops: makeOps(log),
    render: () => () => log.push("dispose"),
  });
  registry.sync([{ key: "a", rev: 1, text: "x" }]);
  registry.sync([]);
  assert.ok(log.includes("dispose"));
  assert.ok(log.includes("detach:a"));
  assert.equal(registry.size, 0);
});

test("销毁失败不拖垮其它条目的清理", (t) => {
  const log: string[] = [];
  const boom = new Error("boom");
  const expectedMessage = "[skeleton] 条目 bad 销毁失败:";
  const warnings: unknown[][] = [];
  const warn = console.warn.bind(console);
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args);
    if (args.length !== 2 || args[0] !== expectedMessage || args[1] !== boom) warn(...args);
  });
  const registry = new EntryRegistry<Entry, FakeNode>({
    parent: { key: "root", children: [] },
    ops: makeOps(log),
    render: (entry) => (entry.key === "bad" ? () => { throw boom; } : () => {}),
  });
  registry.sync([{ key: "bad", rev: 1, text: "x" }, { key: "ok", rev: 1, text: "y" }]);
  registry.disposeAll();
  assert.deepEqual(warnings, [[expectedMessage, boom]], "only the declared disposer warning is expected");
  assert.equal(warnings[0]?.[1], boom, "the production diagnostic must retain the original Error identity");
  assert.ok(log.includes("detach:bad"));
  assert.ok(log.includes("detach:ok"));
  assert.equal(registry.size, 0);
});

test("收起销毁：只销毁自己管辖的那批，disposer 必调，展开能重建", () => {
  const log: string[] = [];
  const rendered: string[] = [];
  const parent: FakeNode = { key: "root", children: [] };
  const registry = new EntryRegistry<Entry, FakeNode>({
    parent,
    ops: makeOps(log),
    render: (entry) => {
      rendered.push(`${entry.key}:${entry.rev}`);
      return () => log.push(`dispose:${entry.key}`);
    },
  });

  // 共享池场景：a/b 归折叠组，c 属于块外
  registry.sync([{ key: "a", rev: 1, text: "x" }, { key: "b", rev: 1, text: "y" }, { key: "c", rev: 1, text: "z" }]);
  assert.deepEqual(parent.children.map((child) => child.key), ["a", "b", "c"]);

  registry.destroyMany(["a", "b"]);
  assert.deepEqual(log.filter((item) => item.startsWith("dispose:")), ["dispose:a", "dispose:b"]);
  assert.equal(registry.size, 1);                       // 只剩块外的 c
  assert.deepEqual(parent.children.map((child) => child.key), ["c"]);

  // 展开：按数据重建（一次性成本），且不会把块外的 c 重新插进来
  const before = rendered.length;
  registry.sync([{ key: "a", rev: 2, text: "x2" }, { key: "c", rev: 1, text: "z" }], parent, ["a", "b"]);
  assert.deepEqual(rendered.slice(before), ["a:2"]);
  assert.ok(log.includes("detach:a"));
});
