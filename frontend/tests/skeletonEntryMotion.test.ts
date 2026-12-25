/**
 * 条目入场/离场：骨架负责"什么时候标记、什么时候真正移除"。
 *
 * 两条不能让步的规则：
 * 1. 新建条目先 `entering`、再 `idle`（同一帧改两次等于没有动效）；
 * 2. 移除条目先 `leaving`、**等 exitMs 之后**才调 disposer 并摘节点——
 *    CSS 拦不住节点删除，延迟必须由骨架负责。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { EntryRegistry, type NodeOps } from "@anywhere-x/conversation-skeleton";

interface FakeNode { key: string; dataset: Record<string, string>; children: FakeNode[] }
interface Entry { key: string; rev: number }

function makeOps(log: string[]): NodeOps<FakeNode> {
  return {
    createHost: (key) => { log.push(`create:${key}`); return { key, dataset: {}, children: [] }; },
    place: (parent, children) => { parent.children = children; },
    detach: (_p, node) => { log.push(`detach:${node.key}`); },
    move: (from, to, node) => {
      log.push(`move:${node.key}`);
      from.children = from.children.filter((child) => child !== node);
      to.children.push(node);
    },
  };
}

function fakeScheduler(): { set: (fn: () => void, ms: number) => unknown; clear: () => void; run: (ms?: number) => void } {
  const queue: Array<{ fn: () => void; ms: number }> = [];
  return {
    set: (fn, ms) => { queue.push({ fn, ms }); return queue.length; },
    clear: () => {},
    run: (ms = Number.POSITIVE_INFINITY) => {
      const due = queue.filter((item) => item.ms <= ms);
      for (const item of due) { queue.splice(queue.indexOf(item), 1); item.fn(); }
    },
  };
}

test("入场：写入 entering（由宿主 CSS 播一次，不翻回 idle）", () => {
  const log: string[] = [];
  const scheduler = fakeScheduler();
  const registry = new EntryRegistry<Entry, FakeNode>({
    parent: { key: "root", dataset: {}, children: [] },
    ops: makeOps(log),
    render: () => {},
    motion: { enterMs: 120, exitMs: 90 },
    scheduler,
  });
  registry.sync([{ key: "a", rev: 1 }]);
  const host = [...registryHosts(registry)][0];
  assert.equal(host.dataset.hvState, "entering");
  scheduler.run(0);
  assert.equal(host.dataset.hvState, "entering");   // 不翻转，避免同帧把动画吞掉
});

test("离场：leaving 之后等 exitMs 才销毁并摘节点", () => {
  const log: string[] = [];
  const scheduler = fakeScheduler();
  const registry = new EntryRegistry<Entry, FakeNode>({
    parent: { key: "root", dataset: {}, children: [] },
    ops: makeOps(log),
    render: () => () => log.push("dispose"),
    motion: { exitMs: 90 },
    scheduler,
  });
  registry.sync([{ key: "a", rev: 1 }]);
  scheduler.run(0);
  const host = [...registryHosts(registry)][0];

  registry.sync([]);                       // 移出列表
  assert.equal(host.dataset.hvState, "leaving");
  assert.ok(!log.includes("dispose"));     // 还没销毁
  assert.ok(!log.includes("detach:a"));

  scheduler.run(90);                       // 动效结束
  assert.ok(log.includes("dispose"));
  assert.ok(log.includes("detach:a"));
  assert.equal(registry.size, 0);
});

test("跨槽搬家：不销毁、不重建，节点换父节点", () => {
  const log: string[] = [];
  const scheduler = fakeScheduler();
  const registry = new EntryRegistry<Entry, FakeNode>({
    parent: { key: "root", dataset: {}, children: [] },
    ops: makeOps(log),
    render: () => () => log.push("dispose"),
    motion: { exitMs: 90 },
    scheduler,
  });
  registry.sync([{ key: "a", rev: 1 }]);
  const target: FakeNode = { key: "group", dataset: {}, children: [] };
  assert.equal(registry.move("a", target), true);
  assert.ok(log.includes("move:a"));
  assert.equal(target.children.length, 1);
  assert.equal(log.filter((item) => item.startsWith("create")).length, 1);  // 没重建
  assert.ok(!log.includes("dispose"));
});

/** 取 registry 内部宿主节点（仅测试用）。 */
function registryHosts(registry: unknown): FakeNode[] {
  const mounted = (registry as { mounted: Map<string, { host: FakeNode }> }).mounted;
  return [...mounted.values()].map((item) => item.host);
}
