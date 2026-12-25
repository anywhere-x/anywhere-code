import assert from "node:assert/strict";
import test from "node:test";

import type { ActiveSubagentItem } from "../src/api/index.ts";
import {
  dispatchCardStatus,
  dispatchFocusIdentity,
  indexDispatchFacts,
  isDispatchSettled,
  lookupDispatchFact,
} from "../src/components/chat/dispatchCardView.ts";
import { type FinishedSubagentItem } from "../src/components/chat/subagentView.ts";
import { toolCallIdOf } from "../src/components/chat/toolCallView.ts";
import { subagentDefinitionDisplay } from "../src/utils/subagentDisplay.ts";
import { defaultAgentAvatar } from "../src/utils/agentAvatar.ts";

function activeItem(
  overrides: Partial<ActiveSubagentItem> = {},
): ActiveSubagentItem {
  return {
    dispatch_id: "disp_01",
    child_agent_id: "child_01",
    tool_call_id: "call_01",
    task: "审查改动",
    mode: "async",
    state: "running",
    first_round_state: null,
    first_round_known: true,
    dispatch_run_id: 'run-first',
    agent_kind: "template",
    agent_label: "审查员",
    agent_name: "reviewer",
    created_at: "2026-10-16T08:00:00.000Z",
    started_at: "2026-10-16T08:00:01.000Z",
    first_round_started_at: "2026-10-16T08:00:01.000Z",
    first_round_finished_at: null,
    awaits_product: false,
    todos: [],
    ...overrides,
  };
}

function finishedItem(
  overrides: Partial<FinishedSubagentItem> = {},
): FinishedSubagentItem {
  return {
    dispatchId: "disp_01",
    childAgentId: "child_01",
    toolCallId: "call_01",
    task: "审查改动",
    mode: "async",
    state: "completed",
    firstRoundState: "completed",
    firstRoundKnown: true,
    dispatchRunId: 'run-first',
    agentKind: "template",
    agentLabel: "审查员",
    createdAt: "2026-10-16T08:00:00.000Z",
    startedAt: "2026-10-16T08:00:01.000Z",
    finishedAt: "2026-10-16T08:05:00.000Z",
    firstRoundStartedAt: "2026-10-16T08:00:01.000Z",
    firstRoundFinishedAt: "2026-10-16T08:05:00.000Z",
    lastReason: "",
    ...overrides,
  };
}

test('终态紧凑投影依据首轮事实，续发及工具完成不能翻转派遣状态', () => {
  // 首轮结局直接映射成卡片终态；即便此刻被标成等人，已收口的结局也不改。
  for (const [firstRoundState, status] of [['completed', 'done'], ['failed', 'failed'], ['cancelled', 'stopped']] as const) {
    const fact = indexDispatchFacts([activeItem({ state: 'running', first_round_state: firstRoundState, awaits_product: true })], []).get('call_01')
    assert.equal(dispatchCardStatus(fact), status)
    assert.equal(isDispatchSettled(dispatchCardStatus(fact)), true)
  }
  // 首轮未收口：异步派遣工具返回不等于子代理结束。
  const active = indexDispatchFacts([activeItem()], []).get('call_01')
  assert.equal(dispatchCardStatus(active), 'running')
  assert.equal(isDispatchSettled(dispatchCardStatus(active)), false)
  // 等人由引擎显式声明，不从旧 waiting_* 状态猜。
  assert.equal(dispatchCardStatus(active, true), 'awaits_product')
  assert.equal(isDispatchSettled(dispatchCardStatus(active, true)), false)
  // 没有派遣事实：交回 null 由调用方回退（回执 phase 不等于子执行完成）。
  assert.equal(dispatchCardStatus(null), null)
});

test("派遣阶段与首轮绑定共同决定准备/运行，缺历史绑定维持未知", () => {
  const projected = (phase: ActiveSubagentItem["dispatch_phase"], known = false, runId: string | null = null) =>
    indexDispatchFacts([activeItem({ dispatch_phase: phase, state: phase === "running" ? "running" : "created", first_round_known: known, dispatch_run_id: runId })], []).get("call_01");
  for (const known of [false, true]) {
    const preparing = projected("dispatched", known);
    assert.equal(dispatchCardStatus(preparing), "preparing");
    assert.equal(isDispatchSettled("preparing"), false);
    for (const phase of ["idle", "running", undefined] as const) {
      assert.equal(dispatchCardStatus(projected(phase, known)), "unknown");
    }
  }
  assert.equal(dispatchCardStatus(projected("running", true, "first-run")), "running");
  for (const outcome of ["completed", "failed", "cancelled"] as const) {
    const fact = indexDispatchFacts([activeItem({ dispatch_phase: "dispatched", first_round_state: outcome })], []).get("call_01");
    assert.equal(isDispatchSettled(dispatchCardStatus(fact)), true, "续发 dispatched 不翻转已知首轮终态");
  }
});

test("首轮未收口：内部等待按运行中，产品等待由 awaits_product 声明", () => {
  const facts = indexDispatchFacts([activeItem()], []);
  const fact = facts.get("call_01");
  assert.equal(dispatchCardStatus(fact), "running");
  // 不从旧 waiting_* 状态猜测产品等待，只读取标准 awaits_product。
  assert.equal(
    dispatchCardStatus(indexDispatchFacts([activeItem({ state: "waiting_permission" })], []).get("call_01")),
    "running",
  );
  assert.equal(
    dispatchCardStatus(indexDispatchFacts([activeItem({ state: "waiting_external" })], []).get("call_01")),
    "running",
  );
  // 等待产品只认引擎的 awaits_product（未决人类审批 / 外部工具等待）。
  assert.equal(dispatchCardStatus(fact, true), "awaits_product");
  const waiting = indexDispatchFacts([activeItem({ awaits_product: true })], []).get("call_01");
  assert.equal(waiting?.awaitsProduct, true);
  assert.equal(dispatchCardStatus(waiting, waiting?.awaitsProduct), "awaits_product");
  assert.equal(isDispatchSettled(dispatchCardStatus(fact)), false);
});

test("首轮已收口：续发把派遣行推回活跃也不改这张卡的状态", () => {
  // 续发轮起跑后 state 回到 running，first_round_state 仍是首轮终态——
  // 旧调度卡必须停在完成，不能被续发改回运行中。
  const facts = indexDispatchFacts(
    [activeItem({ state: "running", first_round_state: "completed" })],
    [],
  );
  const status = dispatchCardStatus(facts.get("call_01"));
  assert.equal(status, "done");
  assert.equal(isDispatchSettled(status), true);
});

test("首轮失败 / 已停止：终局态分别映射", () => {
  const failed = indexDispatchFacts(
    [activeItem({ state: "running", first_round_state: "failed" })],
    [],
  );
  assert.equal(dispatchCardStatus(failed.get("call_01")), "failed");
  const stopped = indexDispatchFacts([], [finishedItem({ state: "cancelled", firstRoundState: "cancelled" })]);
  assert.equal(dispatchCardStatus(stopped.get("call_01")), "stopped");
});

test("终态清单条目直接给完成态；无对位事实返回 null 由调用方回退", () => {
  const facts = indexDispatchFacts([], [finishedItem()]);
  assert.equal(dispatchCardStatus(facts.get("call_01")), "done");
  assert.equal(dispatchCardStatus(facts.get("call_unknown")), null);
});

test("活跃侧覆盖终态侧：同一条派遣以活跃清单最新待办为准", () => {
  const facts = indexDispatchFacts(
    [
      activeItem({
        first_round_state: null,
        todos: [{ id: "1", subject: "读代码", state: "in_progress" }],
      }),
    ],
    [finishedItem()],
  );
  assert.equal(facts.get("call_01")?.firstRoundState, null);
  assert.equal(facts.get("call_01")?.todos.length, 1);
});

test("无对位键的条目跳过（历史帧/未携带身份的行）", () => {
  const facts = indexDispatchFacts(
    [activeItem({ tool_call_id: "" })],
    [finishedItem({ toolCallId: "" })],
  );
  assert.equal(facts.size, 0);
});

test("卡 id 是来源键：先归一成裸工具调用 ID 再对位", () => {
  // 工具卡条目的 id 是 `tool:{reply_id}:{tool_call_id}`，派遣记录里存的是
  // 裸 tool_call_id——不归一就永远命中不到（卡片会退回旧渲染）。
  const facts = indexDispatchFacts([activeItem({ tool_call_id: "call_abc" })], []);
  const cardId = "tool:reply_01M5A5AB0SF0FZWPM5RFPZB54K:call_abc";
  assert.equal(lookupDispatchFact(facts, cardId)?.toolCallId, "call_abc");
  // 裸 id 形态（历史帧/其它宿主）直配。
  assert.equal(lookupDispatchFact(facts, "call_abc")?.toolCallId, "call_abc");
  assert.equal(lookupDispatchFact(facts, "tool:reply_x:call_none"), null);
  assert.equal(lookupDispatchFact(null, cardId), null);
});

test("工具卡 id 归一：只认 call_ 前缀尾段", () => {
  assert.equal(toolCallIdOf("tool:reply_x:call_abc"), "call_abc");
  assert.equal(toolCallIdOf("call_abc"), "call_abc");
  // 尾段不是工具调用 ID：原样返回（不猜）。
  assert.equal(toolCallIdOf("msg_dispatch"), "msg_dispatch");
});

test("首轮起止时间原样进事实表：续发不改写，缺值留空不伪造", () => {
  // 已收口：事实表带的是首轮起止（即便此刻子代理又被续发、聚合状态回到活跃）。
  const settled = indexDispatchFacts(
    [
      activeItem({
        state: "running",
        first_round_state: "completed",
        first_round_finished_at: "2026-10-16T08:05:00.000Z",
      }),
    ],
    [],
  ).get("call_01");
  assert.equal(settled?.firstRoundStartedAt, "2026-10-16T08:00:01.000Z");
  assert.equal(settled?.firstRoundFinishedAt, "2026-10-16T08:05:00.000Z");

  // 未收口：只有开工时刻，结束时刻留空。
  const running = indexDispatchFacts(
    [activeItem({ first_round_started_at: "2026-10-16T09:28:30.000Z" })],
    [],
  ).get("call_01");
  assert.equal(running?.firstRoundStartedAt, "2026-10-16T09:28:30.000Z");
  assert.equal(running?.firstRoundFinishedAt, null);

  // 终态清单条目同样带上首轮起止。
  const finished = indexDispatchFacts([], [finishedItem()]).get("call_01");
  assert.equal(finished?.firstRoundStartedAt, "2026-10-16T08:00:01.000Z");
  assert.equal(finished?.firstRoundFinishedAt, "2026-10-16T08:05:00.000Z");
});

test("统一定义展示：资源键优先、禁用定义仍匹配，展示 label 不得匹配或参与哈希", () => {
  // 头像按名称哈希；目录项上的 avatar 字段已被忽略（升级前存下的值）。
  const avatar = defaultAgentAvatar("reviewer");
  const catalog = [
    { state_key: "product/reviewer", name: "reviewer", label: "新审查员", avatar, enabled: false },
    { state_key: "product/other", name: "other", label: "旧审查员", avatar: { shape: "bean", color: "green" } as const },
  ];
  assert.deepEqual(subagentDefinitionDisplay("product/reviewer", catalog, "旧审查员"), { label: "新审查员", avatar });
  assert.deepEqual(subagentDefinitionDisplay("reviewer", catalog, "旧审查员").avatar, avatar);
  for (const label of ["旧审查员", "新审查员"]) {
    assert.deepEqual(subagentDefinitionDisplay("missing", catalog, label).avatar, defaultAgentAvatar("missing"));
    assert.deepEqual(subagentDefinitionDisplay("", catalog, label).avatar, defaultAgentAvatar(""));
  }
  assert.deepEqual(subagentDefinitionDisplay("旧审查员", catalog).avatar, defaultAgentAvatar("旧审查员"), "label 不成为目录 identity");
  assert.deepEqual(subagentDefinitionDisplay("other", catalog).avatar, defaultAgentAvatar("other"), "目录项上残留的 avatar 不参与解析");
  const ambiguous = [...catalog, { state_key: "other/reviewer", name: "reviewer", avatar: { shape: "bean", color: "green" } as const }];
  assert.deepEqual(subagentDefinitionDisplay("reviewer", ambiguous).avatar, defaultAgentAvatar("reviewer"));
  assert.deepEqual(subagentDefinitionDisplay("product/reviewer", ambiguous).avatar, avatar);
});

test("从调度卡打开详情：事实身份优先，缺席时保留参数定义名而非 label", () => {
  const facts = indexDispatchFacts(
    [],
    [finishedItem({ agentLabel: "代码审查员", agentName: "product/reviewer", agentKind: "template" })],
  );
  assert.equal(facts.get("call_01")?.agentName, "product/reviewer");
  assert.equal(indexDispatchFacts([activeItem()], []).get("call_01")?.agentName, "reviewer");
  assert.deepEqual(
    dispatchFocusIdentity({ toolCallId: "call_01", agentLabel: "researcher", agentName: "args-name" }, facts),
    { agentLabel: "代码审查员", agentName: "product/reviewer", agentKind: "template", ownName: null },
  );
  assert.deepEqual(
    dispatchFocusIdentity({ toolCallId: "call_unknown", agentLabel: "研究员", agentName: "researcher" }, facts),
    { agentLabel: "研究员", agentName: "researcher", agentKind: "custom", ownName: null },
  );
  assert.deepEqual(
    dispatchFocusIdentity({ toolCallId: "", agentLabel: "研究员" }, null),
    { agentLabel: "研究员", agentName: "", agentKind: "custom", ownName: null },
  );
});

test("代理名称（BL-30）：目录行优先，行缺席时才取派遣参数声明的名称", () => {
  const facts = indexDispatchFacts(
    [activeItem({ own_name: "日志侦探" })],
    [finishedItem({ agentName: "product/reviewer", agentKind: "template", ownName: "审查员甲" })],
  );
  assert.equal(facts.get("call_01")?.ownName, "日志侦探", "活跃行携带自己的代理名称");
  // The directory row is authoritative even when the card argument says something else.
  assert.equal(
    dispatchFocusIdentity({ toolCallId: "call_01", agentLabel: "researcher", ownName: "参数里的旧名" }, facts).ownName,
    "日志侦探",
  );
  // No row yet: the dispatch argument's declared name stands in.
  assert.equal(
    dispatchFocusIdentity({ toolCallId: "call_pending", agentLabel: "researcher", ownName: "日志侦探" }, facts).ownName,
    "日志侦探",
  );
  // Nothing declared anywhere: null, never the definition name.
  assert.equal(dispatchFocusIdentity({ toolCallId: "call_pending", agentLabel: "researcher" }, facts).ownName, null);
});
