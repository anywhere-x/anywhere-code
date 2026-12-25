import assert from "node:assert/strict";
import test from "node:test";

import { setLocale } from "../src/composables/useLocale.ts";
import { isRoutineStopNote, runStopNote, type RunFootView, type RunStopReason } from "../src/view/panelViews.ts";

function foot(outcome: string, stopReason: RunStopReason | null): RunFootView {
  return {
    outcome,
    outcomeLabel: "",
    outcomeTone: "other",
    stopReason,
    startedAt: null,
    endedAt: null,
    durationMs: null,
    durationLabel: "",
    endedAtLabel: null,
    canRewind: false,
    canFork: false,
  };
}

test("失败详情包含生产前缀并原样展示，不翻译或裁剪", () => {
  const reason = { kind: "failed", text: "Failed: ProviderError: HTTP 402 -> insufficient balance", label: "执行失败" };
  assert.equal(runStopNote(foot("failed", reason)), reason.text);
});

test("生产声明未记录失败原因时仍展示完整生产原文", () => {
  const reason = { kind: "failed", text: "Failed; no failure reason was recorded.", label: "执行失败" };
  assert.equal(runStopNote(foot("failed", reason)), reason.text);
});

test("停止、预算和压缩原因按当前语言展示，同一 Footer 数据可切换语言", () => {
  const cases = [
    ["user_stopped", "interrupted", "已被用户停止", "Stopped by the user"],
    ["parent_stopped", "interrupted", "已被主代理停止", "Stopped by the main agent"],
    ["max_steps_reached", "completed", "已到步数上限，未完成", "Stopped at the step limit without finishing"],
    ["max_wall_s_reached", "completed", "已到时间上限，未完成", "Stopped at the wall-clock limit without finishing"],
    ["compaction_done", "completed", "本轮仅执行上下文压缩", "This run only compacted the context"],
  ];
  try {
    for (const [kind, outcome, chinese, english] of cases) {
      const reason = { kind, text: "Original producer text", label: "stale projection label" };
      const view = foot(outcome, reason);
      setLocale("zh-CN");
      assert.equal(runStopNote(view), chinese);
      setLocale("en");
      assert.equal(runStopNote(view), english);
      assert.equal(reason.text, "Original producer text");
    }
  } finally {
    setLocale("zh-CN");
  }
});

test("失败 outcome 即使带已知状态 kind 也保留具体报错", () => {
  const reason = { kind: "user_stopped", text: "Failed: shutdown error" };
  assert.equal(runStopNote(foot("failed", reason)), reason.text);
});

test("压缩尾注是常规信息不是警示：预算到顶与失败仍是警示", () => {
  const compacted = { kind: "compaction_done", text: "Context compaction finished." };
  assert.equal(isRoutineStopNote(foot("completed", compacted)), true);
  const capped = { kind: "max_steps_reached", text: "Stopped at the step limit without finishing." };
  assert.equal(isRoutineStopNote(foot("completed", capped)), false);
  assert.equal(isRoutineStopNote(foot("failed", { kind: "failed", text: "Failed: boom" })), false);
  assert.equal(isRoutineStopNote(foot("completed", null)), false);
});

test("正常完成不显示终止说明", () => {
  const done = { kind: "model_completed", text: "The model gave its final answer.", label: "模型已完成回答" };
  assert.equal(runStopNote(foot("completed", done)), "");
  assert.equal(runStopNote(foot("completed", null)), "");
});

test("未知 kind 保留引擎原文，不吞掉详情或将原文当作翻译模板", () => {
  const legacy = { kind: "model_error", text: "declared failure {@:detail}" };
  assert.equal(runStopNote(foot("failed", legacy)), legacy.text);
  assert.equal(runStopNote(foot("interrupted", legacy)), legacy.text);
  assert.equal(runStopNote(foot("completed", legacy)), "");
});

test("缺少 stop_reason 或文案时按 outcome 兜底", () => {
  assert.equal(runStopNote(foot("failed", null)), "执行失败");
  assert.equal(runStopNote(foot("interrupted", null)), "已中断");
  assert.equal(runStopNote(foot("failed", { kind: "failed", text: "" })), "执行失败");
  assert.equal(runStopNote(foot("interrupted", { kind: "user_stopped", text: "" })), "已被用户停止");
});
