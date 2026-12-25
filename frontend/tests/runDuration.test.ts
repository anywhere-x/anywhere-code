import { chatViewPolicy } from "../src/view/timelinePolicy.ts";
/**
 * 执行卡的工作时间：引擎的 `started_at / ended_at` 是秒（带小数），
 * 时长必须换成毫秒再格式化；显示为整秒的中文单位。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { formatElapsed, runElapsedMs, runFootView } from "../src/view/panelViews.ts";
import { toItem } from "./fixtures/chatProjection";
import type { TimelineItem } from "@anywhere-x/engine-sdk";
import type { TimelineRun } from "@anywhere-x/conversation-skeleton";

test("工作耗时：秒级时刻之差换成毫秒", () => {
  assert.equal(runElapsedMs(1793347577.624, 1793347617.632), 40008);
  assert.equal(runElapsedMs(1793347577.624, null), null);

  const entry = {
    seq: 1, idx: 0, entry_key: "r-1", run_id: "r-1", step: null, kind: "run", rev: 3,
    payload: { title: "t", started_at: 1793347577.624, outcome: "completed", ended_at: 1793347617.632 },
  } as unknown as TimelineItem;
  const view = runFootView(toItem(entry, chatViewPolicy) as TimelineRun);
  assert.equal(view.durationLabel, "40秒");
});

test("工作时间：整秒、中文单位、省略为 0 的单位", () => {
  assert.equal(formatElapsed(0), "0秒");
  assert.equal(formatElapsed(999), "0秒");
  assert.equal(formatElapsed(12_400), "12秒");
  assert.equal(formatElapsed(125_000), "2分钟5秒");
  assert.equal(formatElapsed(3_600_000), "1小时");
  assert.equal(formatElapsed(3_723_000), "1小时2分钟3秒");
  assert.equal(formatElapsed(3_605_000), "1小时5秒");
});
