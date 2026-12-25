/**
 * 子代理派遣工具行视图模型：派遣卡点击直达右侧「子智能体」面板的子代理
 * 详情（不展开入参/结果），行内摘要为「异步任务 · task」（引擎只有
 * `DispatchSubagent` 这一种异步派遣）。
 * 本测试锁定 subagentDispatchView 的事实提取与状态映射、行前缀路由。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  findActiveDispatchChild,
  isSubagentDispatchTool,
  subagentDispatchRowPrefix,
  subagentDispatchView,
} from "../src/components/chat/toolCallView";

test("工具名识别：只认引擎的 DispatchSubagent", () => {
  assert.equal(isSubagentDispatchTool("DispatchSubagent"), true);
  assert.equal(isSubagentDispatchTool("dispatchsubagent"), true);
  assert.equal(isSubagentDispatchTool("Bash"), false);
  assert.equal(isSubagentDispatchTool(""), false);
});

test("当前派遣：agent_id/dispatched 回执与 args 解析为异步焦点", () => {
  const view = subagentDispatchView(
    "DispatchSubagent",
    JSON.stringify({ name: "researcher", task: "统计仓库测试" }),
    JSON.stringify({
      agent_id: "agent_01X",
      status: "dispatched",
    }),
  );
  assert.ok(view);
  assert.equal(view.childAgentId, "agent_01X");
  assert.equal(view.task, "统计仓库测试");
  assert.equal(view.mode, "async");
  assert.equal(view.status, "running");
  assert.equal(view.agentLabel, "researcher");
});

test("派遣回执：completed 映射 done，output.text 进详情回复区", () => {
  const view = subagentDispatchView(
    "DispatchSubagent",
    JSON.stringify({ name: "forkAgent", task: "梳理依赖" }),
    JSON.stringify({
      dispatch_id: "d2",
      child_agent_id: "agent_01Y",
      status: "completed",
      output: { text: "依赖梳理完成" },
    }),
  );
  assert.ok(view);
  assert.equal(view.childAgentId, "agent_01Y");
  assert.equal(view.mode, "async");
  assert.equal(view.status, "done");
  assert.equal(view.output, "依赖梳理完成");
});

test("派遣：标题取 task_title，正文 task 不能顶替标题", () => {
  // 引擎现契约（实测参数）：{name, task_title, inherit_context, task}——
  // `task_title` 是给人看的标题，`task` 是发下去的整段指令正文。
  const view = subagentDispatchView(
    "DispatchSubagent",
    JSON.stringify({
      name: "generalPurpose",
      task_title: "分段执行计数脚本并核对结果",
      inherit_context: false,
      task: "你是执行者。请严格按下面的顺序完成这件事，并在最后如实汇报观察到的事实。\n\n第 1 步：列出计数脚本的四个分段……",
    }),
    JSON.stringify({ child_agent_id: "agent_02A", status: "accepted" }),
  );
  assert.ok(view);
  assert.equal(view.task, "分段执行计数脚本并核对结果");
  // 当前引擎子代理名参数为 `name`。
  assert.equal(view.agentLabel, "generalPurpose");
});

test("派遣：缺少 task_title 的历史卡回退到 task（旧引擎把正文放在 task）", () => {
  const view = subagentDispatchView(
    "DispatchSubagent",
    JSON.stringify({ name: "researcher", task: "统计仓库测试" }),
    "",
  );
  assert.ok(view);
  assert.equal(view.task, "统计仓库测试");
});

test("失败与中断映射 failed/stopped；error 载荷同样判失败", () => {
  const failed = subagentDispatchView(
    "DispatchSubagent",
    "{}",
    JSON.stringify({ child_agent_id: "agent_01Z", status: "failed", error: "boom" }),
  );
  assert.equal(failed?.status, "failed");
  const interrupted = subagentDispatchView(
    "DispatchSubagent",
    "{}",
    JSON.stringify({ child_agent_id: "agent_01Z", status: "interrupted" }),
  );
  assert.equal(interrupted?.status, "stopped");
});

test("result 未就绪（派遣进行中）：返回 running 视图（childAgentId 空，由活跃清单解析）", () => {
  const running = subagentDispatchView(
    "DispatchSubagent",
    JSON.stringify({ name: "researcher", task: "调研市场" }),
    "",
  );
  assert.ok(running);
  assert.equal(running.childAgentId, "");
  assert.equal(running.status, "running");
  assert.equal(running.mode, "async");
  assert.equal(running.agentLabel, "researcher");
  // result 可解析但无 child id（如纯失败回执）——同样 running 回退。
  const noChild = subagentDispatchView(
    "DispatchSubagent",
    "{}",
    JSON.stringify({ status: "failed", error: "dispatch rejected" }),
  );
  assert.ok(noChild);
  assert.equal(noChild.childAgentId, "");
  assert.equal(noChild.status, "running");
  // 非派遣工具恒 null。
  assert.equal(subagentDispatchView("bash", "{}", JSON.stringify({ child_agent_id: "x" })), null);
});

test("findActiveDispatchChild：派遣中按任务文本/模式解析子身份", () => {
  const items = [
    { child_agent_id: "agent_a", task: "调研市场", mode: "async" },
    { child_agent_id: "agent_b", task: "写报告", mode: "sync" },
    { child_agent_id: "", task: "坏行" },
  ];
  const hit = findActiveDispatchChild(items, "调研市场", "async");
  assert.equal(hit?.child_agent_id, "agent_a");
  // 任务不匹配时按模式收窄（首个命中）。
  const byMode = findActiveDispatchChild(items, "未知任务", "sync");
  assert.equal(byMode?.child_agent_id, "agent_b");
  assert.equal(findActiveDispatchChild([], "x", "sync"), null);
});

test("行前缀路由：引擎只有异步派遣——在途「异步调度」，落账「异步任务」", () => {
  // 派遣过程中即显示异步，不等终态。
  assert.equal(subagentDispatchRowPrefix("done"), "异步任务");
  assert.equal(subagentDispatchRowPrefix("background"), "异步任务");
  assert.equal(subagentDispatchRowPrefix("preparing"), "异步调度");
  assert.equal(subagentDispatchRowPrefix("running"), "异步调度");
  // blocked（等待审批/外部等待——调用已开始的在途阶段）同样带模式。
  assert.equal(subagentDispatchRowPrefix("blocked"), "异步调度");
});

test("打断终态：卡内容声明的子身份兜底 + interrupted 卡状态映射 stopped", () => {
  // 观测载荷：父打断级联下父 wait 被 superseded 解除、无 JSON
  // result 回填——引擎在卡内容声明 childAgentId，view 经第四参取身份。
  const view = subagentDispatchView(
    "DispatchSubagent",
    JSON.stringify({ task: "让子智能体向用户提一个问题" }),
    "",
    "agent_child_interrupted",
    true,
  );
  assert.ok(view);
  assert.equal(view.childAgentId, "agent_child_interrupted");
  assert.equal(view.status, "stopped", "打断卡状态不误显示运行中");
  assert.equal(view.task, "让子智能体向用户提一个问题");
  // result JSON 恒优先于内容兜底。
  const fromResult = subagentDispatchView(
    "DispatchSubagent",
    "{}",
    JSON.stringify({ child_agent_id: "agent_from_result", status: "completed" }),
    "agent_child_interrupted",
  );
  assert.equal(fromResult.childAgentId, "agent_from_result");
  assert.equal(fromResult.status, "done");
  // 均无身份：running 视图（回退活跃清单绑定路径）。
  const running = subagentDispatchView("DispatchSubagent", "{}", "");
  assert.equal(running.childAgentId, "");
  assert.equal(running.status, "running");
});

test("打断卡无身份声明（存量数据）：toolCallId 透传供回退寻址 + 状态 stopped", () => {
  // 打断合成收口声明缺席的卡——result 是纯声明
  // 文案、卡内容无 childAgentId。视图携带 toolCallId（经后端派遣对位
  // 异步解析子身份），状态如实 stopped（不再是假 running）。
  const legacy = subagentDispatchView(
    "DispatchSubagent",
    JSON.stringify({ task: "阶段一独立审查", name: "code-reviewer" }),
    "interrupted while executing: user; side effects unknown",
    undefined,
    true,
    "call_FiV95odjinTaG9RhQn7Ov7D0",
  );
  assert.ok(legacy);
  assert.equal(legacy.childAgentId, "");
  assert.equal(legacy.toolCallId, "call_FiV95odjinTaG9RhQn7Ov7D0");
  assert.equal(legacy.status, "stopped");
  // 有身份的视图同样透传 toolCallId。
  const withChild = subagentDispatchView(
    "DispatchSubagent",
    "{}",
    JSON.stringify({ child_agent_id: "agent_a", status: "completed" }),
    undefined,
    false,
    "call_with_child",
  );
  assert.equal(withChild.toolCallId, "call_with_child");
});
