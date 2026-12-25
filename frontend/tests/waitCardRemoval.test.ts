import assert from "node:assert/strict";
import test from "node:test";

import type { TimelineItem } from "@anywhere-x/engine-sdk";
import { projectEntries } from "./fixtures/chatProjection";
import { chatViewPolicy } from "../src/view/timelinePolicy";

/**
 * 等待卡（WaitMailbox）只在"等的那一刻"有意义：它显示倒计时、说明代理卡在哪。
 * 收口之后这一行对读的人没有信息量——用户不关心历史上在哪里等过，所以它从
 * 时间线上消失（当前风格，条目本身照旧留在流水与视图里）。
 *
 * 判据只有两个引擎事实：工具名是等待工具、这张卡已收口（顶层有非空 outcome）。
 */

function entry(payload: Record<string, unknown>, kind = "tool.ended"): TimelineItem {
  return {
    seq: 1,
    idx: 0,
    entry_key: "tool:call-1",
    last_seq: 1,
    rev: 1,
    run_id: "r-1",
    step: 0,
    kind,
    payload,
  } as unknown as TimelineItem;
}

const omit = (item: TimelineItem) => projectEntries([item], chatViewPolicy).length === 0;

test("等待中（没有 outcome）：卡留着，倒计时还要用它", () => {
  assert.equal(
    omit(entry({ name: "WaitMailbox", arguments: { timeout_ms: 120_000 } }, "tool.dispatched")),
    false,
  );
  // 已开等待但没结束：有 wait_request，仍然没有 outcome
  assert.equal(
    omit(entry({ name: "WaitMailbox", wait_request: { deadline: 1 } })),
    false,
  );
});

test("收口之后：从时间线移除", () => {
  assert.equal(omit(entry({ name: "WaitMailbox", outcome: "completed" })), true);
  assert.equal(omit(entry({ name: "WaitMailbox", outcome: "failed" })), true);
});

test("别的工具卡一概不动", () => {
  assert.equal(omit(entry({ name: "Bash", outcome: "completed" })), false);
  assert.equal(omit(entry({ name: "DispatchSubagent", outcome: "completed" })), false);
  // 产品工具的等待（问用户、等外部结果）是历史的一部分，不删
  assert.equal(omit(entry({ name: "ask_user_question", outcome: "completed" })), false);
});

test("空 outcome 视为没收口：不误删", () => {
  assert.equal(omit(entry({ name: "WaitMailbox", outcome: "" })), false);
  assert.equal(omit(entry({ name: "WaitMailbox", outcome: null })), false);
});

test("策略之外的条目（没有 name）不受影响", () => {
  assert.equal(omit(entry({ outcome: "completed" })), false);
  assert.equal(omit({ kind: "model.call.content", payload: { content: "在" } } as never), false);
});