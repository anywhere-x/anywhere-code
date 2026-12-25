/** Send-card parsing: real recipient identity, current-session directory/name fallback, delivery state and detail payload. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  subagentDispatchView,
  subagentSendToDispatchView,
  subagentSendView,
} from "../src/components/chat/toolCallView.ts";

// 引擎 SendSubagentMessage 的参数是 {agent_id, task, task_title}——
// 这里曾经写成 {message, title}，与实现同错，所以"标题为空、正文打不开"没被测出来。
const ARGS = JSON.stringify({
  agent_id: "agent_child_01",
  task: "请补充第二部分结论",
  task_title: "补充结论",
});

test("终态：result 附带 label/name（引擎单源解析），title/body 取 args", () => {
  const view = subagentSendView(
    "SendSubagentMessage",
    ARGS,
    JSON.stringify({
      status: "sent",
      agent_id: "agent_child_01",
      agent_label: "调研员",
      agent_name: "researcher",
      message: "指令已投递给子智能体…",
    }),
    false,
    "call_send_1",
  );
  assert.ok(view);
  assert.equal(view.agentId, "agent_child_01");
  assert.equal(view.title, "补充结论");
  // 展开区要渲染的那段正文，同样是引擎的真实字段（`task`）：
  // 读错字段的表现是"卡片只剩图标 + 发送消息，点开也没有内容"。
  assert.equal(view.body, "请补充第二部分结论");
  assert.equal(view.agentLabel, "调研员");
  assert.equal(view.agentName, "researcher");
  assert.equal(view.status, "done");
  assert.equal(view.deduplicated, false);
  assert.equal(view.toolCallId, "call_send_1");
});

test("幂等去重：deduplicated 声明进视图（投递状态文案区分）", () => {
  const view = subagentSendView(
    "SendSubagentMessage",
    ARGS,
    JSON.stringify({
      status: "sent",
      agent_id: "agent_child_01",
      agent_label: "researcher",
      agent_name: "researcher",
      deduplicated: true,
    }),
  );
  assert.ok(view);
  assert.equal(view.status, "done");
  assert.equal(view.deduplicated, true);
});

test("执行期与终态：从当前会话完整目录按真实agentId解析，不依赖活跃状态", () => {
  for (const result of ['', JSON.stringify({ status: 'sent' })]) {
    const view = subagentSendView("SendSubagentMessage", ARGS, result, false, "call_send_2", [
      { agentId: "agent_other", label: "别的代理", name: "other" },
      { agentId: "agent_child_01", label: "调研员", name: "researcher" },
    ]);
    assert.ok(view);
    assert.equal(view.status, result ? "done" : "running");
    assert.equal(view.agentId, "agent_child_01");
    assert.equal(view.agentLabel, "调研员");
    assert.equal(view.agentName, "researcher");
  }
  const byName = subagentSendView("SendSubagentMessage", ARGS, "", false, "call_send_3", [
    { agentId: "agent_child_01", name: "researcher" },
  ]);
  assert.equal(byName?.agentLabel, "researcher");
});

test("目录缺席或未包含接收方时显示真实agent_id，不从同名代理猜测", () => {
  for (const directory of [undefined, [], [{ agentId: 'different-agent', label: 'agent_child_01', name: 'researcher' }]]) {
    const view = subagentSendView("SendSubagentMessage", ARGS, JSON.stringify({ status: 'sent' }), false, "send", directory);
    assert.ok(view);
    assert.equal(view.agentLabel, "agent_child_01");
    assert.equal(view.agentName, "");
    assert.equal(view.status, "done");
    assert.equal(subagentSendToDispatchView(view).childAgentId, 'agent_child_01');
  }
});

test("历史receipt真实name优先于目录，空身份和非对象JSON不伪造目标", () => {
  const view = subagentSendView('SendSubagentMessage', ARGS, JSON.stringify({ status: 'sent', agent_name: 'receipt-name' }), false, 'send', [
    { agentId: 'agent_child_01', label: 'directory-label', name: 'directory-name' },
  ]);
  assert.equal(view?.agentLabel, 'receipt-name');
  for (const value of ['null', '[]', '"text"', '{}']) {
    const empty = subagentSendView('SendSubagentMessage', value, value);
    assert.equal(empty?.agentId, '');
    assert.equal(empty?.agentLabel, '');
  }
});

test("错误与打断映射 failed/stopped；args 残缺 JSON 容错（身份走 result）", () => {
  const failed = subagentSendView(
    "SendSubagentMessage",
    ARGS,
    JSON.stringify({ error: { code: "SUBAGENT_NOT_FOUND", message: "不存在" } }),
  );
  assert.equal(failed?.status, "failed");
  const interrupted = subagentSendView(
    "SendSubagentMessage",
    "{\"agent_id\": \"agent_child_01\", \"mess", // 组装流入中（残缺 JSON）
    "",
    true,
    "call_send_4",
  );
  assert.ok(interrupted);
  assert.equal(interrupted.status, "stopped");
  assert.equal(interrupted.agentId, "");
  // result 的 agent_id 优先；args 兜底。
  const fromArgsOnly = subagentSendView(
    "SendSubagentMessage",
    ARGS,
    JSON.stringify({ status: "sent", agent_label: "调研员" }),
  );
  assert.equal(fromArgsOnly?.agentId, "agent_child_01");
  // 非发送工具恒 null。
  assert.equal(subagentSendView("DispatchSubagent", ARGS, "{}"), null);
  assert.equal(subagentSendView("Read", ARGS, "{}"), null);
});

test("详情打开载荷：与调度卡同款视图，sendOrigin 标记只按 agentId 直配", () => {
  const view = subagentSendView(
    "SendSubagentMessage",
    ARGS,
    JSON.stringify({
      status: "sent",
      agent_id: "agent_child_01",
      agent_label: "调研员",
      agent_name: "researcher",
    }),
    false,
    "call_send_5",
  );
  assert.ok(view);
  const dispatch = subagentSendToDispatchView(view);
  assert.equal(dispatch.childAgentId, "agent_child_01");
  assert.equal(dispatch.agentLabel, "调研员");
  assert.equal(dispatch.mode, "async");
  assert.equal(dispatch.status, "done");
  assert.equal(dispatch.toolCallId, "call_send_5");
  assert.equal(dispatch.sendOrigin, true);
  // title 缺席的旧卡（schema 必传前）：任务文案回退通用描述。
  const legacy = subagentSendToDispatchView({
    agentId: "agent_child_01",
    toolCallId: "call_old",
    title: "",
    agentLabel: "",
    agentName: "",
    body: "",
    status: "done",
    deduplicated: false,
  });
  assert.equal(legacy.task, "发送追加指令");
});

test("调度卡终态 label 升级：result 的 agent_label（引擎单源）恒优先于 args 原始名", () => {
  // subagentDispatchView 同轮升级：result 就绪后 label 不再依赖前端目录反查。
  const view = subagentDispatchView(
    "DispatchSubagent",
    JSON.stringify({ name: "researcher", task: "调研" }),
    JSON.stringify({
      dispatch_id: "d1",
      child_agent_id: "agent_01X",
      status: "accepted",
      agent_label: "调研员",
      agent_name: "researcher",
    }),
  );
  assert.ok(view);
  assert.equal(view.agentLabel, "调研员");
  // result 未就绪：回退 args 原始名（产品目录反查链不变）。
  const running = subagentDispatchView(
    "DispatchSubagent",
    JSON.stringify({ name: "researcher", task: "调研" }),
    "",
  );
  assert.equal(running?.agentLabel, "researcher");
});
