import assert from "node:assert/strict";
import test from "node:test";
import { applyLiveOp, emptyLiveDocument } from "@anywhere-x/engine-sdk/browser";
import { projectWithLive, toItem } from "./fixtures/chatProjection";
import { chatViewPolicy } from "../src/view/timelinePolicy.ts";
import { toToolCallView } from "../src/view/contentAdapter.ts";
import { dispatchArgumentFields, dispatchCanOpen, subagentDispatchView } from "../src/components/chat/toolCallView.ts";
import { dispatchCardStatus, indexDispatchFacts, type DispatchFact } from "../src/components/chat/dispatchCardView.ts";

// Engine contract (BL-30): `template` selects the definition; `name` is the subagent's own name and may be omitted.
const args = { template: "researcher", name: "日志侦探", task_title: '检查 "流式" 标题', task: "正文\n含转义与中文，不作为标题", inherit_context: false };
const raw = JSON.stringify(args);
const callId = "call_stream_dispatch";
const liveKey = `live:tool_call:${callId}`;

function fact(overrides: Partial<DispatchFact> = {}): DispatchFact {
  return { toolCallId: callId, firstRoundKnown: true, dispatchRunId: "dispatch-run", firstRoundState: null,
    state: "running", agentLabel: "researcher", agentKind: "template", firstRoundStartedAt: "2026-11-13T01:00:00Z",
    firstRoundFinishedAt: null, todos: [], awaitsProduct: false, ...overrides };
}

test("逐字符 wire append：Dispatch preparing 保留完整字段，未闭合名称和转义不泄漏", () => {
  let doc = emptyLiveDocument();
  doc = applyLiveOp(doc, { rev: 1, op: "put", item: { key: liveKey, kind: "tool_call", call_id: callId, run_id: "parent-run", step: 1, started_at: 1794531600, name: "DispatchSubagent", arguments: "" } }).doc;
  for (let index = 0; index < raw.length; index++) {
    doc = applyLiveOp(doc, { rev: index + 2, op: "append", key: liveKey, field: "arguments", offset: index, text: raw[index] }).doc;
    const node = projectWithLive([], doc, chatViewPolicy)[0];
    const card = toToolCallView(node);
    const view = subagentDispatchView(card.name, card.args, card.result, card.childAgentId, false, card.id)!;
    assert.equal(card.id, callId);
    assert.equal(card.status, "preparing");
    assert.equal(dispatchCanOpen(view, card.status), false);
    // 参数还在流式写入：尚无派遣事实，卡片状态交回 null，由调用方回退，不拿未完成参数猜。
    assert.equal(dispatchCardStatus(null), null);
    const titleEnd = raw.indexOf(JSON.stringify(args.task_title)) + JSON.stringify(args.task_title).length;
    assert.equal(view.taskTitle, index + 1 >= titleEnd ? args.task_title : "");
    for (const [key, expected] of [["agentName", args.template], ["ownName", args.name], ["taskBody", args.task]] as const) {
      assert.ok(view[key] === "" || view[key] === expected, `${key} 不得出现未完成字段`);
    }
    assert.ok(!view.task.includes('task_title') && !view.task.includes('{"'));
  }
  assert.deepEqual(dispatchArgumentFields(raw.slice(0, -1)), { agentName: args.template, ownName: args.name, taskTitle: args.task_title, taskBody: args.task });
  assert.deepEqual(dispatchArgumentFields('{"template":"researcher","name":"日志\\u'), { agentName: "researcher", ownName: "", taskTitle: "", taskBody: "" });
  assert.deepEqual(dispatchArgumentFields('{"template":{},"name":null,"task_title":null,"task":123}'), { agentName: "", ownName: "", taskTitle: "", taskBody: "" });
  assert.deepEqual(dispatchArgumentFields('{"nested":{"template":"wrong","name":"wrong"},"template":"right","name":"mine",'), { agentName: "right", ownName: "mine", taskTitle: "", taskBody: "" });
  // A dispatch that declares no name: the own name stays empty, never the template's.
  assert.deepEqual(dispatchArgumentFields('{"template":"worker","task":"x"}'), { agentName: "worker", ownName: "", taskTitle: "", taskBody: "x" });
  // A card persisted under the earlier contract: `name` was the definition and there is no own name to read.
  assert.deepEqual(dispatchArgumentFields('{"name":"worker","task":"x"}'), { agentName: "worker", ownName: "", taskTitle: "", taskBody: "x" });
});

test("已发出到真实执行结束：详情要求 child ID，成功回执不能伪造 child 完成", () => {
  const entry = { entry_key: `tool:${callId}`, kind: "tool.dispatched", rev: 1, seq: 2, idx: 0, last_seq: 2, run_id: "parent-run", step: 1,
    payload: { name: "DispatchSubagent", call_id: callId, arguments: args } };
  const card = toToolCallView(toItem(entry, chatViewPolicy)!);
  const noChild = subagentDispatchView(card.name, card.args, card.result)!;
  assert.equal(card.status, "running");
  assert.equal(dispatchCanOpen(noChild, card.status), false);
  assert.equal(dispatchCanOpen({ childAgentId: "  " }, "done"), false);
  assert.equal(dispatchCanOpen({ childAgentId: "real-child" }, "preparing"), false);
  const view = subagentDispatchView(card.name, card.args, '{"agent_id":"real-child","status":"completed"}')!;
  assert.equal(dispatchCanOpen(view, "done"), true);
  assert.equal(view.task, args.task_title);
  assert.equal(view.taskBody, args.task);
  // 回执只是「已发出」的凭据：没有派遣事实时卡片状态为 null，成功回执的 completed 不冒充本次 dispatch_run 的首轮结局。
  assert.equal(dispatchCardStatus(null), null);
  assert.equal(indexDispatchFacts([], []).get(callId), undefined);
  for (const status of ["dispatched", "created", "completed"]) {
    const receipt = subagentDispatchView(card.name, card.args, JSON.stringify({ agent_id: "real-child", status }))!;
    assert.equal(receipt.receiptStatus, status);
    // 旧回执的 phase 不等于完成：不管回执写的是什么，没有事实就不给终态。
    assert.equal(dispatchCardStatus(null, false), null);
    // 详情只依赖回执里的真实 child（且工具已发出），与卡片状态无关。
    assert.equal(dispatchCanOpen(receipt, card.status), true);
  }
  // 有真实派遣事实时按首轮结局裁决，工具自身状态不参与。
  assert.equal(dispatchCardStatus(fact({ firstRoundKnown: false, dispatchRunId: null })), "unknown");
  assert.equal(dispatchCardStatus(fact()), "running");
  assert.equal(dispatchCardStatus(fact({ firstRoundState: "completed", state: "running" })), "done");
  // 续发把派遣行推回 running：已收口的首轮结局不改。
  assert.equal(dispatchCardStatus(fact({ firstRoundState: "failed", state: "running" })), "failed");
  assert.equal(dispatchCardStatus(fact({ firstRoundState: "cancelled", state: "running" })), "stopped");
});
