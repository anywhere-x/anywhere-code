import assert from "node:assert/strict";
import test from "node:test";

import {
  computeThinkElapsedMs,
  formatThinkSeconds,
  resolveThinkElapsedMs,
  thinkTimerText,
} from "../src/composables/useThinkTimer.ts";

// 设计契约：思考耗时计算——无起点（startedAt 缺失）返回 null（老数据，
// 不判短暂思考、不显示计时）；流式读 now 实时增长；终态读 endedAt。
test("computeThinkElapsedMs 三态：无起点/流式/终态", () => {
  assert.equal(computeThinkElapsedMs({ streaming: false, startedAt: 0 }, 5000), null);
  assert.equal(computeThinkElapsedMs({ streaming: true, startedAt: 1000 }, 1500), 500);
  assert.equal(computeThinkElapsedMs({ streaming: true, startedAt: 1000 }, 9800), 8800);
  assert.equal(
    computeThinkElapsedMs({ streaming: false, startedAt: 1000, endedAt: 1800 }, 99999),
    800,
  );
  // 终态缺 endedAt 回落 now（与既有 thinkElapsed 语义一致）。
  assert.equal(computeThinkElapsedMs({ streaming: false, startedAt: 1000 }, 1400), 400);
});

test("formatThinkSeconds 分钟形态与负值兜底", () => {
  assert.equal(formatThinkSeconds(0), "0s");
  assert.equal(formatThinkSeconds(1500), "2s");
  assert.equal(formatThinkSeconds(62000), "1m2s");
  assert.equal(formatThinkSeconds(-100), "0s");
});

// 计时器文案：任何状态（短暂/深入/流式）都显示，最低 1 秒——「短暂思考」旁边挂「0s」
// 看起来是坏的；无可测起点（老数据）才不显示。
test("thinkTimerText 全状态显示、1 秒下限、无起点为空", () => {
  assert.equal(thinkTimerText(0), "1s");
  assert.equal(thinkTimerText(300), "1s");
  assert.equal(thinkTimerText(999), "1s");
  assert.equal(thinkTimerText(1500), "2s");
  assert.equal(thinkTimerText(62000), "1m2s");
  assert.equal(thinkTimerText(null), "");
  assert.equal(thinkTimerText(undefined), "");
});

// 终态思考耗时优先事件事实（reasoning_ms → 卡 duration_ms），
// 时间戳推断只作缺省回落——事实与推断值不一致时以事实为准。
test("resolveThinkElapsedMs 终态优先事实、流式忽略事实、缺省回落推断", () => {
  assert.equal(
    resolveThinkElapsedMs(
      { streaming: false, startedAt: 1000, endedAt: 1800, durationMs: 5230 },
      99999,
    ),
    5230,
  );
  // 流式：事实尚未落账（model 未完成），仍读实时时钟。
  assert.equal(
    resolveThinkElapsedMs({ streaming: true, startedAt: 1000, durationMs: 5230 }, 1500),
    500,
  );
  // 无事实（老卡/未记录 0）回落时间戳推断。
  assert.equal(
    resolveThinkElapsedMs({ streaming: false, startedAt: 1000, endedAt: 1800 }, 99999),
    800,
  );
  assert.equal(
    resolveThinkElapsedMs({ streaming: false, startedAt: 1000, endedAt: 1800, durationMs: 0 }, 99999),
    800,
  );
});
