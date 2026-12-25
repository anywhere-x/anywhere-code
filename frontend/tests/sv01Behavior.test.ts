import assert from "node:assert/strict";
import test from "node:test";
import type { TimelineItem } from "@anywhere-x/engine-sdk";
import { findRewindCheckpoint, projectEntries, toItem } from "./fixtures/chatProjection";
import { chatViewPolicy } from "../src/view/timelinePolicy";
import { answerView, thinkingView } from "../src/view/entryViews";
import { runFootView, runStopNote } from "../src/view/panelViews";
const entry = (kind: string, payload: Record<string, unknown>, seq = 1): TimelineItem => ({ entry_key: `${kind}:${seq}`, kind, payload, seq, idx: 0, last_seq: seq, rev: 1, run_id: "r", step: 1 });
test("only the declared wake input moves above the run when a later input reuses its request id", () => {
  const wake = entry("input.received", { request_id: "same", messages: [{ content: "trigger" }] }, 2);
  const followup = entry("input.received", { request_id: "same", messages: [{ content: "follow-up" }] }, 3);
  const run = entry("run", { trigger: { kind: "user_message", request_id: "same" }, outcome: "completed", trigger_entry_key: wake.entry_key, rewind_checkpoint_id: "rewind-r" });
  const nodes = projectEntries([run, wake, followup], chatViewPolicy);
  assert.deepEqual(nodes.map(node => [node.sourceEntryKey, node.runKey]), [
    [wake.entry_key, undefined], [run.entry_key, undefined], [followup.entry_key, "r"],
  ]);
  assert.deepEqual(nodes.map(node => node.key), [wake.entry_key, run.entry_key, followup.entry_key]);
  assert.equal(findRewindCheckpoint(nodes, wake.entry_key)?.checkpointId, "rewind-r");
  assert.equal(findRewindCheckpoint(nodes, followup.entry_key), undefined);
  assert.equal(findRewindCheckpoint(nodes, "same"), undefined);
  assert.equal(projectEntries([run, followup], chatViewPolicy)[1].key, followup.entry_key);
  const withoutDeclaration = { ...run, payload: { trigger: { kind: "user_message", request_id: "same" } } };
  assert.equal(projectEntries([withoutDeclaration, wake], chatViewPolicy)[1].runKey, "r");
});
test("a finished round keeps a body inside the process when later entries follow, without reordering producer entries or lifting other inputs", () => {
  const source = [entry("run", { outcome: "interrupted", trigger_entry_key: "input.received:3", trigger: { kind: "user_message", request_id: "wake" } }),
    entry("input.received", { request_id: "batch", messages: [{ content: "other input" }] }, 2),
    entry("input.received", { request_id: "wake", messages: [{ content: "trigger" }] }, 3),
    entry("model.call.content", { content: "earlier body" }, 4), entry("model.call.content", { content: "last partial body", stopped_by: "user" }, 5),
    entry("tool.ended", { name: "Read", outcome: "completed" }, 6)];
  const nodes = source.map(item => toItem(item, chatViewPolicy)!);
  const originalOrder = nodes.map(node => node.key);
  const lifted = chatViewPolicy.layout(nodes);
  assert.deepEqual(nodes.map(node => node.key), originalOrder);
  assert.deepEqual(lifted.slice(1).map(node => node.key), originalOrder.filter(key => key !== "input.received:3"));
  assert.deepEqual(lifted.filter(node => node.pin).map(node => node.key), []);
  assert.equal(lifted[0].key, "input.received:3");
  assert.equal(lifted.find(node => node.key === "input.received:2")?.runKey, "r");
  assert.equal(lifted.find(node => node.key === "input.received:3")?.runKey, undefined);
});
test("running rounds and finished tool-only rounds never invent a pinned body", () => {
  const running = [toItem(entry("run", {}), chatViewPolicy)!, toItem(entry("model.call.content", { content: "partial" }, 2), chatViewPolicy)!];
  assert.equal(chatViewPolicy.layout(running).some(node => node.pin), false);
  const onlyTools = [toItem(entry("run", { outcome: "interrupted" }), chatViewPolicy)!, toItem(entry("tool.ended", { name: "Read", outcome: "interrupted" }, 2), chatViewPolicy)!];
  assert.equal(chatViewPolicy.layout(onlyTools).some(node => node.pin), false);
});
test("run tail localizes declared status reasons and preserves producer failure details", () => {
  for (const [kind, text, outcome, expected] of [
    ["user_stopped", "Stopped by the user.", "interrupted", "已被用户停止"],
    ["parent_stopped", "Stopped by the main agent.", "interrupted", "已被主代理停止"],
    ["max_steps_reached", "Stopped at the step limit.", "completed", "已到步数上限，未完成"],
    ["max_wall_s_reached", "Stopped at the wall-clock limit.", "completed", "已到时间上限，未完成"],
    ["failed", "Failed: PRODUCER_FAILURE_TEXT", "failed", "Failed: PRODUCER_FAILURE_TEXT"],
  ]) {
    const node = toItem(entry("run", { outcome, stop_reason: { kind, text } }), chatViewPolicy)!;
    assert.equal(runStopNote(runFootView(node as never)), expected);
    assert.equal((node.stopReason as { text: string }).text, text);
  }
});
test("only an ended run's actual tail answer is exposed outside the process", () => {
  for (const outcome of ["completed", "interrupted", "failed"]) {
    const run = toItem(entry("run", { outcome }), chatViewPolicy)!;
    const answer = toItem(entry("model.call.content", { content: "earlier answer" }, 2), chatViewPolicy)!;
    for (const later of [
      entry("input.received", { request_id: "followup", messages: [{ content: "new user message" }] }, 3),
      entry("model.call.reasoning", { reasoning: "new thinking", stopped_by: "user" }, 3),
      entry("tool.ended", { name: "Read", outcome: "completed" }, 3),
    ]) {
      assert.deepEqual(chatViewPolicy.layout([run, answer, toItem(later, chatViewPolicy)!]).filter(node => node.pin), []);
    }
    assert.deepEqual(chatViewPolicy.layout([run, answer]).filter(node => node.pin).map(node => node.key), [answer.key]);
    const final = toItem(entry("model.call.content", { content: "answer after followup" }, 4), chatViewPolicy)!;
    const followup = toItem(entry("input.received", { request_id: "followup", messages: [{ content: "new user message" }] }, 3), chatViewPolicy)!;
    assert.deepEqual(chatViewPolicy.layout([run, answer, followup, final]).filter(node => node.pin).map(node => node.key), [final.key]);
  }
});
test("partial fragments keep the engine's stop fact on the node and add no card-level stop copy", () => {
  for (const [kind, body, project] of [
    ["model.call.content", { content: "partial body" }, answerView],
    ["model.call.reasoning", { reasoning: "partial reasoning" }, thinkingView],
  ] as const) {
    for (const stoppedBy of ["user", "parent"] as const) {
      const node = toItem(entry(kind, { ...body, stopped_by: stoppedBy }), chatViewPolicy)!;
      assert.equal(node.stoppedBy, stoppedBy, `${kind} keeps the call-level stop initiator`);
      // The card shows the body only: the stop status is stated once, by the run footer.
      assert.equal(project(node as never).text.text, body.content ?? body.reasoning);
      assert.equal("stopLabel" in (project(node as never) as object), false);
    }
    assert.equal(toItem(entry(kind, body), chatViewPolicy)!.stoppedBy, undefined);
    assert.equal(toItem(entry(kind, { ...body, stopped_by: "unknown" }), chatViewPolicy)!.stoppedBy, undefined);
  }
});
