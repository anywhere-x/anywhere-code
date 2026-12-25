import assert from "node:assert/strict";
import test from "node:test";

import { thinkingStatusLabel } from "../src/utils/thinkingStatus.ts";

/**
 * 思考卡标签：流式 =「思考中…」（深度措辞只在结束后落地）；终态两档深度——
 * <5 秒「短暂思考」，≥5 秒「深入思考」；中断态优先于深度判定；
 * 无耗时数据（老数据无 startedAt）归「短暂思考」（不显示计时器）。
 */
test("thinkingStatusLabel 流式思考中；终态两档：短暂思考 / 深入思考", () => {
  assert.equal(thinkingStatusLabel({ streaming: true }, 300), "思考中…");
  assert.equal(thinkingStatusLabel({ streaming: true }, 4999), "思考中…");
  // 流式中不判深度——跨过阈值仍是思考中。
  assert.equal(thinkingStatusLabel({ streaming: true }, 5000), "思考中…");
  assert.equal(thinkingStatusLabel({ streaming: false }, 0), "短暂思考");
  assert.equal(thinkingStatusLabel({ streaming: false }, 4999), "短暂思考");
  assert.equal(thinkingStatusLabel({ streaming: false }, 5000), "深入思考");
  assert.equal(thinkingStatusLabel({ streaming: false }, 62000), "深入思考");
  assert.equal(thinkingStatusLabel({ streaming: false, interrupted: true }, 300), "思考已中断");
  assert.equal(thinkingStatusLabel({ streaming: false, interrupted: true }, 8000), "思考已中断");
  // 无起点（startedAt 缺失的老数据）归短暂思考，不带计时器。
  assert.equal(thinkingStatusLabel({ streaming: false }, null), "短暂思考");
  assert.equal(thinkingStatusLabel({ streaming: false }, undefined), "短暂思考");
});
