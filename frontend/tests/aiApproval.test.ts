import assert from "node:assert/strict";
import test from "node:test";
import type { TimelineItem } from "@anywhere-x/engine-sdk/browser";
import { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { TimelineReplay } from "./fixtures/timelineReplay";
import { chatViewPolicy } from "../src/view/timelinePolicy";
import { aiApprovalView } from "../src/view/aiApprovalView";
import { toShellView, toFileView, toToolCallView } from "../src/view/contentAdapter";
import type { ToolCallItem } from "../src/view/items";

const request = { block_id: "b", call_id: "c", reviewer: "ai", deadline: 1, reason: { reason: "outside workspace" } };
const card = (rev: number, result?: Record<string, unknown>, outcome?: string): TimelineItem => ({
  entry_key: "tool:c", kind: result ? "approval.ended" : "approval.started", rev,
  seq: 3, idx: 0, last_seq: rev, run_id: "r", replaces: [],
  payload: { call_id: "c", name: "Bash", arguments: { command: "pwd" }, approval_request: request,
    ...(result ? { approval_result: result } : {}), ...(outcome ? { outcome } : {}) },
});
const makeSync = () => new TimelineReplay(new ConversationStore("approval-test"), chatViewPolicy);
const tool = (sync: TimelineReplay) => sync.store.state.nodes.find(node => node.key === "tool:c") as ToolCallItem;

test("AI approval: real folded fields survive SSE, reconnect snapshot and history without duplicate rows", () => {
  const sync = makeSync();
  sync.commit({ rev: 1, timeline: [card(1)] }, { kind: "incremental" });
  assert.equal(aiApprovalView(tool(sync))?.label, "AI审批中");
  assert.equal(tool(sync).cluster, undefined, "active approval must not be hidden in folded process groups");
  // The expired deadline does not invent timeout; only approval_result can resolve it.
  assert.equal(aiApprovalView(tool(sync))?.state, "running");
  for (const adapt of [toShellView, toFileView, toToolCallView]) assert.equal(adapt(tool(sync)).approval, null);
  const child = makeSync();
  child.commit({ timeline: [card(1)] }, { kind: "summary" });
  for (const [index, outcome] of ["approved", "rejected", "timed_out", "unavailable", "cancelled"].entries()) {
    const ended = card(index + 2, { outcome, reason: `engine reason: ${outcome}`, review: { risk: "low" } });
    sync.commit({ rev: index + 2, timeline: [ended] }, { kind: "incremental" });
    const restored = makeSync();
    restored.commit({ timeline: [ended] }, { kind: "summary" });
    assert.deepEqual(tool(sync), tool(restored));
    assert.equal(sync.store.state.nodes.length, 1);
    assert.deepEqual(aiApprovalView(tool(sync)), aiApprovalView(tool(restored)));
    assert.equal(aiApprovalView(tool(sync))?.state, outcome);
    assert.equal(aiApprovalView(tool(sync))?.reason, `engine reason: ${outcome}`);
    assert.notEqual(aiApprovalView(tool(sync))?.label, "AI审批中");
    if (["timed_out", "unavailable"].includes(outcome)) assert.ok(!aiApprovalView(tool(sync))?.label.includes("拒绝"));
    sync.commit({ timeline: [card(1)] }, { kind: "incremental" });
    assert.equal(aiApprovalView(tool(sync))?.state, outcome, "late start cannot resurrect review");
  }
  assert.equal(aiApprovalView(tool(child))?.state, "running", "independent child identity remains unchanged");
  assert.ok(sync.store.state.nodes.every(node => node.kind !== "answer"));
});

test("reviewer is explicit; human/legacy approvals retain controls and terminal tools never keep active review", () => {
  const sync = makeSync(); sync.commit({ timeline: [card(1)] }, { kind: "summary" });
  const node = tool(sync);
  for (const reviewer of ["user", undefined]) {
    const human = { ...node, approvalRequest: { ...request, reviewer } };
    assert.equal(aiApprovalView(human), null);
    assert.equal(toShellView(human).approval?.blockId, "b");
  }
  assert.equal(aiApprovalView({ ...node, terminal: true }), null);
  assert.equal(aiApprovalView({ ...node, approvalResult: { outcome: "future" } })?.state, "ended");
});
