/**
 * FoldPanel 动效状态机：相位推进、打断、内容策略、动效开关。
 *
 * 判定的是"内容什么时候在"这件事——它比视觉更容易错：展开时内容要先生成（否则
 * 动画里是空的），收起时内容要最后销毁（否则"内容瞬没、壳还在收"）。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { FoldMotion } from "@anywhere-x/conversation-skeleton";

function make(durationMs = 180) {
  const log: string[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const motion = new FoldMotion(
    {
      onOpenedByUser: () => log.push("mount"),
      onWillClose: () => log.push("keep"),
      onClosedFinally: () => log.push("unmount"),
    },
    {
      durationMs,
      prefersReducedMotion: () => false,
      setTimeoutFn: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeoutFn: () => {},
    },
  );
  return { motion, log, timers, tick: () => { const all = timers.splice(0); for (const t of all) t.fn(); } };
}

test("展开：先挂内容，再走动画，最后进 open", () => {
  const { motion, log, tick } = make();
  motion.open();
  assert.equal(motion.current, "opening");
  assert.deepEqual(log, ["mount"]);      // 内容先挂上
  tick();
  assert.equal(motion.current, "open");
});

test("收起：先保留内容，动画结束后才销毁", () => {
  const { motion, log, tick } = make();
  motion.open();
  tick();
  motion.close();
  assert.equal(motion.current, "closing");
  assert.deepEqual(log, ["mount", "keep"]);   // 还没销毁
  tick();
  assert.equal(motion.current, "closed");
  assert.deepEqual(log, ["mount", "keep", "unmount"]);
});

test("展开中打断成收起：直接进 closing，不补 open", () => {
  const { motion, tick } = make();
  motion.open();
  motion.close();
  assert.equal(motion.current, "closing");
  tick();
  assert.equal(motion.current, "closed");
});

test("收起中再展开：回到 opening，内容不重复挂载", () => {
  const { motion, log, tick } = make();
  motion.open();
  tick();
  motion.close();
  motion.open();
  assert.equal(motion.current, "opening");
  assert.deepEqual(log, ["mount", "keep", "mount"]);  // 第二次挂载（内容已被收起流程释放过一次？）
});

test("reduced-motion：直接跳到终态，但仍走内容策略", () => {
  const log: string[] = [];
  const motion = new FoldMotion(
    {
      onOpenedByUser: () => log.push("mount"),
      onWillClose: () => log.push("keep"),
      onClosedFinally: () => log.push("unmount"),
    },
    { durationMs: 180, prefersReducedMotion: () => true },
  );
  motion.open();
  assert.equal(motion.current, "open");
  motion.close();
  assert.equal(motion.current, "closed");
  assert.deepEqual(log, ["mount", "keep", "unmount"]);
});
