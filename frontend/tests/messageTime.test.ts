import assert from "node:assert/strict";
import test from "node:test";
import { clockLabel, runFootView } from "../src/view/panelViews";
import { setLocale } from "../src/composables/useLocale";
import { projectInboxItem, pendingUserNodes } from "@anywhere-x/conversation-data";
import { projectEntries } from "./fixtures/chatProjection";
import { chatViewPolicy } from "../src/view/timelinePolicy";

const seconds = (year: number, month: number, day: number, hour = 9, minute = 5) => new Date(year, month - 1, day, hour, minute).getTime() / 1000;

test("真实入箱时间贯通pending和历史，排队/消费不改变发送时刻与身份", () => {
  const received = seconds(2026, 11, 14);
  const inbox = [{ arrival: 3, kind: "user_message", title: "", content: "hello", request_id: "req-time", received_at: received }].map(projectInboxItem);
  const pending = pendingUserNodes(inbox, [])[0];
  const history = projectEntries([{
    entry_key: "input:7", kind: "input.received", seq: 7, idx: 0, last_seq: 7, rev: 1,
    run_id: null, step: 0, payload: { inbox_arrival: 3, request_id: "req-time", messages: [{ role: "user", content: "hello", timestamp: received }] },
  }] as never, chatViewPolicy)[0];
  assert.equal(inbox[0].receivedAt, received);
  assert.equal(pending.sentAt, received);
  assert.equal(history.sentAt, received);
  assert.ok(history.replaces?.includes(pending.key));
  assert.deepEqual(pendingUserNodes(inbox, [history]), []);
  for (const bad of [undefined, 0, -1, NaN, Infinity, 1e20]) {
    const old = [{ arrival: received, kind: "user_message", title: "", content: "old", request_id: "old", received_at: bad }].map(projectInboxItem);
    assert.equal(pendingUserNodes(old, [])[0].sentAt, undefined, "arrival must never become a clock fallback");
    const unknown = projectEntries([{ entry_key: "old", kind: "input.received", seq: 1, idx: 0, last_seq: 1, rev: 1, run_id: null, step: 0, payload: { messages: [{ role: "user", content: "old", timestamp: bad }] } }] as never, chatViewPolicy)[0];
    assert.equal(unknown.sentAt, undefined);
  }
});

test("消息和Run Footer共用本地日期层级：当天、同月、同年和跨年", () => {
  setLocale("zh-CN");
  const now = new Date(2026, 10, 14, 11, 28);
  assert.equal(clockLabel(seconds(2026, 11, 14), now), "09:05");
  assert.equal(clockLabel(seconds(2026, 11, 13), now), "13日 09:05");
  assert.equal(clockLabel(seconds(2026, 10, 13), now), "10月13日 09:05");
  assert.equal(clockLabel(seconds(2025, 10, 13), now), "2025年10月13日 09:05");
  assert.equal(clockLabel(seconds(2025, 12, 31, 23, 59), new Date(2026, 0, 1)), "2025年12月31日 23:59");
  assert.equal(clockLabel(seconds(2026, 11, 14, 0, 1), now), "00:01");
});

test("未知和非法时间不显示；日期层级比较日历而不是过去24小时", () => {
  for (const value of [undefined, null, 0, -1, NaN, Infinity, 1e20]) assert.equal(clockLabel(value), null);
  assert.equal(clockLabel(seconds(2026, 11, 13, 23, 59), new Date(2026, 10, 14, 0, 1)), "13日 23:59");
  assert.equal(clockLabel(seconds(2026, 11, 14), new Date(NaN)), null);
});

test("英文沿用相同日期层级；Run Footer直接复用格式化结果", () => {
  setLocale("en");
  try {
    const now = new Date(2026, 10, 14);
    assert.equal(clockLabel(seconds(2026, 11, 14), now), "09:05");
    assert.equal(clockLabel(seconds(2026, 11, 13), now), "Day 13 09:05");
    assert.equal(clockLabel(seconds(2026, 10, 13), now), "10/13 09:05");
    assert.equal(clockLabel(seconds(2025, 10, 13), now), "2025/10/13 09:05");
    const endedAt = seconds(2025, 10, 13);
    assert.equal(runFootView({ kind: "run", key: "run", rev: 1, outcome: "completed", endedAt } as never).endedAtLabel, clockLabel(endedAt));
  } finally { setLocale("zh-CN"); }
});
