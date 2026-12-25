import assert from "node:assert/strict";
import test from "node:test";

import { planThinkPreviewUpdate, thinkPreviewTarget } from "../src/components/chat/thinkPreview.ts";

test("同一行前缀延伸：只排队差额", () => {
  const plan = planThinkPreviewUpdate("正在推", "正在推演方案");
  assert.deepEqual(plan, { kind: "append", waitContent: "演方案", flushNow: null });
});

test("换到新的最后一行：从空串重新排队", () => {
  const plan = planThinkPreviewUpdate("上一行还没打完", "新的一行");
  assert.deepEqual(plan, { kind: "restart", waitContent: "新的一行" });
});

test("积压超阈值：一次性落到行尾", () => {
  const extra = "x".repeat(60);
  const plan = planThinkPreviewUpdate("a", `a${extra}`, 10);
  assert.equal(plan.kind, "append");
  if (plan.kind !== "append") return;
  assert.equal(plan.flushNow, extra);
  assert.equal(plan.waitContent, "");
});

test("目标取思考文本最后一行非空内容", () => {
  assert.equal(thinkPreviewTarget("第一行\n第二行\n第三行"), "第三行");
  assert.equal(thinkPreviewTarget(""), "");
});
