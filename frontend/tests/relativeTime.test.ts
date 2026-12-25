/**相对时间文案：分档边界、非法输入、时钟漂移（未来时刻）。 */

import assert from "node:assert/strict";
import test from "node:test";

import { formatDuration, formatElapsed, formatRelativeTime } from "../src/utils/relativeTime.ts";

const NOW = Date.parse("2026-10-01T12:00:00.000Z");

function ago(ms: number): string {
  return new Date(NOW - ms).toISOString();
}

test("分档：刚刚 / 分钟 / 小时 / 昨天 / 日期", () => {
  assert.equal(formatRelativeTime(ago(0), NOW), "刚刚");
  assert.equal(formatRelativeTime(ago(59_000), NOW), "刚刚");
  assert.equal(formatRelativeTime(ago(60_000), NOW), "1分钟前");
  assert.equal(formatRelativeTime(ago(59 * 60_000), NOW), "59分钟前");
  assert.equal(formatRelativeTime(ago(3_600_000), NOW), "1小时前");
  assert.equal(formatRelativeTime(ago(23 * 3_600_000), NOW), "23小时前");
  assert.equal(formatRelativeTime(ago(25 * 3_600_000), NOW), "昨天");
  assert.equal(formatRelativeTime(ago(72 * 3_600_000), NOW), new Date(NOW - 72 * 3_600_000)
    .toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" }));
});

test("非法/空输入返回空串（列表按「无时间可显示」处理）", () => {
  assert.equal(formatRelativeTime("", NOW), "");
  assert.equal(formatRelativeTime("   ", NOW), "");
  assert.equal(formatRelativeTime("not-a-time", NOW), "");
});

test("未来时刻（时钟漂移）按刚刚处理，不显示负时长", () => {
  assert.equal(formatRelativeTime(new Date(NOW + 5 * 60_000).toISOString(), NOW), "刚刚");
});

test("时长：秒 / 分秒 / 小时分，不足 1 秒按 1 秒", () => {
  assert.equal(formatDuration(0), "1秒");
  assert.equal(formatDuration(12_000), "12秒");
  assert.equal(formatDuration(60_000), "1分钟");
  assert.equal(formatDuration(200_000), "3分20秒");
  assert.equal(formatDuration(3_900_000), "1小时5分");
  assert.equal(formatDuration(7_200_000), "2小时");
  assert.equal(formatDuration(-1), "");
  assert.equal(formatDuration(Number.NaN), "");
});

test("区间时长：缺结束时刻按「至今」算，时刻不可解析返回空串", () => {
  const start = new Date(NOW - 90_000).toISOString();
  assert.equal(formatElapsed(start, new Date(NOW - 30_000).toISOString()), "1分钟");
  // 进行中行：无完成时刻，按注入的 now 算「已跑」。
  assert.equal(formatElapsed(start, undefined, NOW), "1分30秒");
  assert.equal(formatElapsed("not-a-time", new Date(NOW).toISOString()), "");
  assert.equal(formatElapsed(start, "not-a-time"), "");
  assert.equal(formatElapsed("", new Date(NOW).toISOString()), "");
});
