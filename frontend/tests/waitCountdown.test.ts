import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_WAIT_SECONDS,
  formatWaitCountdown,
  waitBudgetSeconds,
  waitCountdownLabel,
  waitDeadlineMs,
  waitRemainingSeconds,
  waitToolCountdownLabel,
} from "../src/components/chat/waitCountdown";

/**
 * 等待卡的倒计时有两条依据：引擎给的绝对期限（首选），入参预算 + 开始时刻（兜底）。
 *
 * 两条都曾经是坏的，而且各自的用例把错的东西钉住了：
 * - 预算读旧引擎的 `wait_seconds`，引擎发的是 `timeout_ms`（毫秒）；
 * - 期限按 ISO 串 `Date.parse`，引擎发的是 epoch 秒（浮点）。
 * 加上卡片入参从来没被赋过 `deadline`，倒计时一次都没显示过。
 */

test("等待预算：读引擎的 timeout_ms（毫秒）并换成秒", () => {
  assert.equal(waitBudgetSeconds(""), DEFAULT_WAIT_SECONDS);
  assert.equal(waitBudgetSeconds(JSON.stringify({ wait_for: "等结果" })), DEFAULT_WAIT_SECONDS);
  assert.equal(waitBudgetSeconds(JSON.stringify({ timeout_ms: 90_000 })), 90);
  assert.equal(waitBudgetSeconds(JSON.stringify({ timeout_ms: 120_000 })), 120);
  // 上限 900 秒（引擎封顶 15 分钟）：超了按上限读，不显示一个不可能的预算
  assert.equal(waitBudgetSeconds(JSON.stringify({ timeout_ms: 1_200_000 })), 900);
  assert.equal(waitBudgetSeconds('{"timeout_ms":'), null);
  assert.equal(waitBudgetSeconds(JSON.stringify({ timeout_ms: 0 })), null);
});

test("期限：引擎的 epoch 秒换成毫秒，ISO 串也能容忍", () => {
  // 实测载荷：wait_request.deadline = 1793424874.1530027（秒）
  assert.equal(waitDeadlineMs(1793424874.1530027), 1793424874.1530027 * 1000);
  assert.equal(
    waitDeadlineMs("2026-10-31T12:00:00.000Z"),
    Date.parse("2026-10-31T12:00:00.000Z"),
  );
  assert.equal(waitDeadlineMs(undefined), undefined);
  assert.equal(waitDeadlineMs(null), undefined);
  assert.equal(waitDeadlineMs(0), undefined);
  assert.equal(waitDeadlineMs(Number.NaN), undefined);
  assert.equal(waitDeadlineMs("不是时间"), undefined);
});

test("倒计时由开始时间戳与同一时钟的现在相减，不为负", () => {
  const start = 1_000_000;
  assert.equal(waitRemainingSeconds(start, 60, start), 60);
  assert.equal(waitRemainingSeconds(start, 60, start + 15_000), 45);
  assert.equal(waitRemainingSeconds(start, 60, start + 90_000), 0);
});

test("倒计时文案使用分:秒，预算用尽为即将超时", () => {
  assert.equal(formatWaitCountdown(272), "剩余 4:32");
  assert.equal(formatWaitCountdown(9), "剩余 0:09");
  assert.equal(formatWaitCountdown(0), "即将超时");
});

test("兜底路径：缺少开始时间或入参未就绪时不展示", () => {
  assert.equal(waitCountdownLabel(JSON.stringify({ timeout_ms: 30_000 }), undefined, Date.now()), "");
  assert.equal(waitCountdownLabel('{"timeout_ms":', 1, Date.now()), "");
  assert.equal(
    waitCountdownLabel(JSON.stringify({ timeout_ms: 30_000 }), 1_000, 1_000 + 5_000),
    "剩余 0:25",
  );
});

test("首选路径：有引擎期限就按期限倒数，不需要开始时刻", () => {
  const now = 1_000_000;
  // 期限比现在晚 92 秒——入参预算（30 秒）不该参与，开始时刻缺失也不影响
  const label = waitToolCountdownLabel(
    JSON.stringify({ timeout_ms: 30_000 }),
    undefined,
    (now + 92_000) / 1000,
    now,
  );
  assert.equal(label, "剩余 1:32");
  // 期限已过：即将超时（不显示负数）
  assert.equal(
    waitToolCountdownLabel(JSON.stringify({ timeout_ms: 30_000 }), undefined, now / 1000 - 5, now),
    "即将超时",
  );
  // 没有期限才回退到"预算 + 开始时刻"
  assert.equal(
    waitToolCountdownLabel(JSON.stringify({ timeout_ms: 30_000 }), now, undefined, now + 5_000),
    "剩余 0:25",
  );
});