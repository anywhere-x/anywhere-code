/**
 * 离场节奏：**驻留时间随"后面内容量"变化，动效速度固定**。
 *
 * 这是用户明确区分过的两件事，测试逐条锁住：
 * 1. duration 恒定（不随内容量/批次大小变化）；
 * 2. 后面空 → 驻留久；后面多 → 驻留趋 0（避免堆积）；
 * 3. 批次内按视觉距离依次离场，**相邻两张的淡出必须重叠**（不许排队）；
 * 4. 单条离场整段有上限——超过就会明显"停住再塌"。
 *
 * 注意：这里刻意**不写死毫秒数**（除了护栏上限），只锁相对关系。
 * 具体数值是手感参数，会随观感调；写死的话每次调参都要改测试，
 * 测试就从"保护行为"退化成"阻止迭代"。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { exitDwellFor, planExitTimings } from "@anywhere-x/conversation-skeleton";

test("驻留时长：后面越空越久，后面越多越短", () => {
  const series = [0, 1, 2, 3, 4, 99].map((n) => exitDwellFor(n));
  assert.ok(series[0] > 0, "后面空了仍要留一点驻留，否则内容像凭空消失");
  for (let i = 1; i < series.length; i++) {
    assert.ok(series[i] <= series[i - 1], `第 ${i} 项比前一项更久：${series.join(",")}`);
  }
  assert.equal(exitDwellFor(99), 0, "后面内容堆满时应立即让位");
});

test("驻留上限是手感护栏：既不能停太久，也不能短到看不清", () => {
  const maxDwell = exitDwellFor(0);
  assert.ok(maxDwell >= 80, `驻留上限 ${maxDwell}ms 太短，状态变化来不及被看见`);
  assert.ok(maxDwell <= 200, `驻留上限 ${maxDwell}ms 太长，会先停住再走（拖沓感就来自这里）`);
});

test("duration 固定：不随后面内容量或批次大小变化", () => {
  const single = planExitTimings([{ key: "a" }], { remainingAfter: 0 });
  const many = planExitTimings(Array.from({ length: 8 }, (_, i) => ({ key: `k${i}` })), { remainingAfter: 8 });
  assert.equal(new Set(many.map((t) => t.durationMs)).size, 1);
  assert.equal(single[0].durationMs, many[0].durationMs);
});

test("离场时长可被宿主覆盖（产品侧的节奏旋钮）", () => {
  const timings = planExitTimings([{ key: "a" }], { remainingAfter: 0, durationMs: 60 });
  assert.ok(timings.every((t) => t.durationMs === 60));
});

test("单张且后面空了：整段驻留都用满才淡出", () => {
  const [timing] = planExitTimings([{ key: "a" }], { remainingAfter: 0 });
  assert.equal(timing.delayMs, exitDwellFor(0));
});

test("后面涌入很多内容：立即让位（驻留 0）", () => {
  const timings = planExitTimings(Array.from({ length: 4 }, (_, i) => ({ key: `k${i}` })), { remainingAfter: 6 });
  assert.ok(timings.every((t) => t.delayMs === 0));
});

test("批次内近的先走，且相邻两张的淡出必须重叠（不排队）", () => {
  const timings = planExitTimings(
    [
      { key: "far", distance: 300 },
      { key: "near", distance: 20 },
      { key: "mid", distance: 120 },
    ],
    { remainingAfter: 0 },
  );
  const byKey = Object.fromEntries(timings.map((t) => [t.key, t]));
  assert.ok(byKey.near.delayMs < byKey.mid.delayMs);
  assert.ok(byKey.mid.delayMs < byKey.far.delayMs);

  const ordered = timings.slice().sort((a, b) => a.delayMs - b.delayMs);
  for (let i = 1; i < ordered.length; i++) {
    const gap = ordered[i].delayMs - ordered[i - 1].delayMs;
    assert.ok(
      gap <= ordered[i].durationMs * 0.6 + 1,   // +1 容差：delay 取整
      `第 ${i} 张晚 ${gap}ms 才起步（淡出只有 ${ordered[i].durationMs}ms），两条几乎串行`,
    );
  }
  assert.ok(byKey.far.delayMs <= exitDwellFor(0), "批次内的起步不该超出驻留窗口");
});

test("单批总时长有上限：一条内容 300ms 内彻底消失", () => {
  const [single] = planExitTimings([{ key: "a" }], { remainingAfter: 0 });
  const total = single.delayMs + single.durationMs;
  assert.ok(total <= 300, `单条离场耗时 ${total}ms，超过 300ms 就会明显觉得每条都停太久`);
});
