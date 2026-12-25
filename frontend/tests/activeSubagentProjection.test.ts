import assert from "node:assert/strict";
import test from "node:test";

import {
  isTerminalSubagent,
  projectActiveSubagents,
  projectFinishedFromSnapshot,
} from "../src/components/chat/activeSubagentProjection.ts";
import { toSubagentInfo, finishedToSubagentInfo } from "../src/components/chat/subagentView.ts";
import { indexDispatchFacts } from "../src/components/chat/dispatchCardView.ts";
import type { SubagentView } from "../src/services/timeline/viewTypes.ts";

/** 快照行（`docs.subagents.items` 的视图模型形状）：只写本组用例关心的字段。
 * 时刻/原因/等人标记按引擎缺席时的口径给默认值（null / 空串 / false），
 * 各用例按需覆写。 */
function row(overrides: Partial<SubagentView> = {}): SubagentView {
  return {
    agentId: "child_01",
    parentCallId: null,
    status: "running",
    runId: null,
    lastTitle: "调研仓库",
    lastOutcome: null,
    name: "explorer",
    label: "探索",
    startedAt: null,
    finishedAt: null,
    firstRoundStartedAt: null,
    firstRoundFinishedAt: null,
    lastReason: "",
    awaitsProduct: false,
    todos: [],
    ...overrides,
  };
}

test("子代理详情保留原定义身份，与重命名的展示标签分开", () => {
  const live = toSubagentInfo(projectActiveSubagents([row({ name: "explorer", label: "新展示名" })])[0]!);
  const finished = finishedToSubagentInfo(projectFinishedFromSnapshot([
    row({ name: "explorer", label: "新展示名", status: "idle", lastOutcome: "completed" }),
  ])[0]!);
  for (const info of [live, finished]) {
    assert.equal(info.agentName, "explorer");
    assert.equal(info.agentLabel, "新展示名");
  }
});

test("活跃清单按最近一次开始时间倒序，完成清单按最近一次结束时间倒序", () => {
  const dispatchRun = {
    parentCallId: "call_continued",
    triggerRequestId: "delivery_continued",
    runId: "run_first",
    startedAt: "2026-10-01T07:00:00.000Z",
    finishedAt: "2026-10-01T07:05:00.000Z",
    outcome: "completed" as const,
  };
  const finished = [
    {
      agentId: "middle",
      startedAt: "2026-10-01T09:00:00.000Z",
      finishedAt: "2026-10-01T10:30:00.000Z",
    },
    {
      agentId: "long_run",
      startedAt: "2026-10-01T08:00:00.000Z",
      finishedAt: "2026-10-01T11:00:00.000Z",
    },
    {
      agentId: "continued",
      parentCallId: dispatchRun.parentCallId,
      startedAt: "2026-10-01T10:00:00.000Z",
      finishedAt: "2026-10-01T10:40:00.000Z",
      firstRoundStartedAt: dispatchRun.startedAt,
      firstRoundFinishedAt: dispatchRun.finishedAt,
      dispatchRun,
    },
  ].map((item) => row({ ...item, status: "idle", lastOutcome: "completed" }));
  const active = finished.map((item) => ({ ...item, status: "running", lastOutcome: null, finishedAt: null }));
  const before = structuredClone({ active, finished });

  assert.deepEqual(
    projectActiveSubagents(active).map((item) => item.child_agent_id),
    ["continued", "middle", "long_run"],
  );
  assert.deepEqual(
    projectFinishedFromSnapshot(finished).map((item) => item.childAgentId),
    ["long_run", "continued", "middle"],
  );
  assert.deepEqual({ active, finished }, before, "不得重排或改写共享快照");
});

test("排序时间相同时保留快照顺序，排序时间缺失或无效时排在末尾", () => {
  for (const field of ["startedAt", "finishedAt"] as const) {
    const terminal = field === "finishedAt";
    const otherField = terminal ? "startedAt" : "finishedAt";
    const rows = [
      row({ agentId: "missing", [otherField]: "2026-10-01T10:00:00.000Z" }),
      row({ agentId: "same_a", [field]: "2026-10-01T09:00:00.000Z", [otherField]: "2026-10-01T07:00:00.000Z" }),
      row({ agentId: "invalid", [field]: "invalid", [otherField]: "2026-10-01T11:00:00.000Z" }),
      row({ agentId: "same_b", [field]: "2026-10-01T11:00:00.000+02:00", [otherField]: "2026-10-01T08:00:00.000Z" }),
    ].map((item) => terminal
      ? { ...item, status: "idle", lastOutcome: "completed" }
      : item);
    const ids = terminal
      ? projectFinishedFromSnapshot(rows).map((item) => item.childAgentId)
      : projectActiveSubagents(rows).map((item) => item.child_agent_id);
    assert.deepEqual(ids, ["same_a", "same_b", "missing", "invalid"], field);
  }
});

test("后续快照更新最近开工时间后，复用的子代理前移", () => {
  const rows = [
    row({ agentId: "reused", startedAt: "2026-10-01T08:00:00.000Z" }),
    row({ agentId: "newer", startedAt: "2026-10-01T09:00:00.000Z" }),
  ];
  assert.deepEqual(projectActiveSubagents(rows).map((item) => item.child_agent_id), ["newer", "reused"]);
  const updated = rows.map((item) => item.agentId === "reused"
    ? { ...item, startedAt: "2026-10-01T10:00:00.000Z" }
    : item);
  assert.deepEqual(projectActiveSubagents(updated).map((item) => item.child_agent_id), ["reused", "newer"]);
});

test("仅把未终态的派遣放进活跃清单", () => {
  const active = projectActiveSubagents([
    row(),
    row({ agentId: "child_done", status: "idle", lastOutcome: "completed" }),
  ]);
  assert.deepEqual(active, [{
    dispatch_id: "child_01",
    child_agent_id: "child_01",
    tool_call_id: "",
    task: "调研仓库",
    mode: "async",
    state: "running",
    first_round_state: null,
    first_round_known: false,
    dispatch_run_id: null,
    dispatch_phase: "running",
    agent_kind: "custom",
    agent_label: "探索",
    agent_name: "explorer",
    // 引擎缺席时一律 null / 空串 / false（消费方判空跳过那一栏）。
    own_name: null,
    created_at: null,
    started_at: null,
    first_round_started_at: null,
    first_round_finished_at: null,
    awaits_product: false,
    todos: [],
  }]);
});

test("代理名称（BL-30）随行进入活跃与完成清单，不覆盖模板身份", () => {
  const live = projectActiveSubagents([row({ ownName: "日志侦探" })])[0]!;
  assert.equal(live.own_name, "日志侦探");
  assert.equal(live.agent_name, "explorer", "agent_name 仍是模板名（定义身份），不装代理名称");
  assert.equal(live.agent_label, "探索", "模板显示名照旧");
  const info = toSubagentInfo(live);
  assert.equal(info.ownName, "日志侦探");
  assert.equal(info.agentName, "explorer");

  const done = projectFinishedFromSnapshot([
    row({ ownName: "日志侦探", status: "idle", lastOutcome: "completed" }),
  ])[0]!;
  assert.equal(done.ownName, "日志侦探");
  assert.equal(done.agentName, "explorer");
  assert.equal(finishedToSubagentInfo(done).ownName, "日志侦探");
  // A row the engine sent no name for: null, never borrowed from the template.
  assert.equal(projectActiveSubagents([row()])[0]!.own_name, null);
  assert.equal(projectFinishedFromSnapshot([row({ status: "idle", lastOutcome: "completed" })])[0]!.ownName, null);
});

test("parent_call_id 同时是派遣对位键与稳定 dispatch_id", () => {
  // 调度卡按 tool_call_id 认领自己那条派遣；没有 parent_call_id 时 dispatch_id
  // 退回子代理身份（会话级子代理也要能恒等定位），tool_call_id 为空串=无对位。
  const [withCall, withoutCall] = projectActiveSubagents([
    row({ agentId: "child_key", parentCallId: "call_key" }),
    row({ agentId: "child_bare" }),
  ]);
  assert.equal(withCall?.tool_call_id, "call_key");
  assert.equal(withCall?.dispatch_id, "call_key");
  assert.equal(withoutCall?.tool_call_id, "");
  assert.equal(withoutCall?.dispatch_id, "child_bare");
});

test('派遣首轮只读dispatchRun，lastOutcome仅代表当前列表结局', () => {
  const original = { parentCallId: 'call-a', triggerRequestId: 'delivery-a', runId: 'run-a', startedAt: null, finishedAt: null }
  const [completed, failed, interrupted, legacy] = projectActiveSubagents([
    row({ agentId: 'a', lastOutcome: null, dispatchRun: { ...original, outcome: 'completed' } }),
    row({ agentId: 'b', lastOutcome: 'completed', dispatchRun: { ...original, outcome: 'failed' } }),
    row({ agentId: 'c', lastOutcome: null, dispatchRun: { ...original, outcome: 'interrupted' } }),
    row({ agentId: 'd', lastOutcome: 'completed' }),
  ])
  assert.equal(completed?.first_round_state, 'completed')
  assert.equal(failed?.first_round_state, 'failed')
  assert.equal(interrupted?.first_round_state, 'cancelled')
  assert.equal(legacy?.first_round_state, null)
  assert.equal(legacy?.first_round_known, false)
})

test("dispatched（已派遣、子代理尚未登记）复用既有 created 词表", () => {
  const [dispatched, idleNoOutcome] = projectActiveSubagents([
    row({ agentId: "a", status: "dispatched", lastTitle: null }),
    row({ agentId: "b", status: "idle", lastOutcome: null }),
  ]);
  assert.equal(dispatched?.state, "created");
  assert.equal(dispatched?.dispatch_phase, "dispatched");
  assert.equal(idleNoOutcome?.dispatch_phase, "idle");
  assert.equal(dispatched?.task, "");
  assert.equal(idleNoOutcome?.state, "created");
});

test("待办清单透传；label 缺席退 name，两者都缺席退「通用」", () => {
  const [item, bare] = projectActiveSubagents([
    row({
      todos: [{ id: "1", subject: "读代码", state: "in_progress" }],
    }),
    row({ agentId: "child_bare", name: null, label: null }),
  ]);
  assert.deepEqual(item?.todos, [{ id: "1", subject: "读代码", state: "in_progress" }]);
  assert.equal(item?.agent_name, "explorer");
  assert.equal(bare?.agent_label, "通用");
  assert.equal(bare?.agent_name, "");
});

test("终态行由同一份快照派生到 finished 清单，且不进活跃清单", () => {
  const rows = [
    row({ agentId: "child_done", parentCallId: "call_done", status: "idle", lastOutcome: "completed" }),
    row({ agentId: "child_live", parentCallId: "call_live" }),
  ];
  assert.equal(isTerminalSubagent(rows[0]!), true);
  assert.equal(isTerminalSubagent(rows[1]!), false);

  const finished = projectFinishedFromSnapshot(rows);
  assert.deepEqual(finished.map((item) => [item.childAgentId, item.toolCallId, item.state]), [
    ["child_done", "call_done", "completed"],
  ]);
  assert.deepEqual(projectActiveSubagents(rows).map((item) => item.child_agent_id), ["child_live"]);
});

test("终态清单：interrupted 映射为 cancelled；未知结局不入清单", () => {
  const finished = projectFinishedFromSnapshot([
    row({ agentId: "a", status: "idle", lastOutcome: "interrupted" }),
    row({ agentId: "b", status: "idle", lastOutcome: "mystery" }),
  ]);
  assert.equal(finished.length, 1);
  assert.equal(finished[0]?.state, "cancelled");
  assert.equal(finished[0]?.firstRoundState, null, '缺少创建run声明不能拿最近中断冒充首轮结局');
  assert.equal(finished[0]?.firstRoundKnown, false);
  // 完成时刻引擎不下发：留空，不编造。
  assert.equal(finished[0]?.finishedAt, null);
});

test("活跃行带上最近一次执行的起止与「等人」标记", () => {
  const [item] = projectActiveSubagents([
    row({
      startedAt: "2026-10-01T08:00:01.000Z",
      finishedAt: null,
      awaitsProduct: true,
      lastReason: "",
    }),
  ]);
  assert.equal(item?.started_at, "2026-10-01T08:00:01.000Z");
  assert.equal(item?.awaits_product, true);
});

test('调度run时刻单独透传，缺绑定不从旧首轮时刻补关联', () => {
  const dispatchRun = { parentCallId: 'call-a', triggerRequestId: 'delivery-a', runId: 'run-a', outcome: 'completed' as const, startedAt: '2026-10-01T08:00:00.000Z', finishedAt: '2026-10-01T08:05:00.000Z' }
  const [item] = projectActiveSubagents([row({ startedAt: '2026-10-01T09:00:00.000Z', dispatchRun })])
  assert.equal(item.first_round_started_at, dispatchRun.startedAt)
  assert.equal(item.first_round_finished_at, dispatchRun.finishedAt)
  assert.notEqual(item.first_round_started_at, item.started_at)
  const [finished] = projectFinishedFromSnapshot([row({ status: 'idle', lastOutcome: 'failed', dispatchRun })])
  assert.equal(finished.firstRoundState, 'completed')
  assert.equal(finished.state, 'failed')
  const [legacy] = projectActiveSubagents([row({ firstRoundStartedAt: dispatchRun.startedAt, firstRoundFinishedAt: dispatchRun.finishedAt })])
  assert.equal(legacy.first_round_started_at, null)
  assert.equal(legacy.first_round_finished_at, null)
})

test("派遣事实保留首轮开工时刻（续发不改写）", () => {
  const facts = indexDispatchFacts(
    projectActiveSubagents([
      row({
        // 派遣事实表按父工具调用 ID 索引：没有 parent_call_id 的行不进事实表。
        parentCallId: "call_first_round",
        status: "running",
        firstRoundStartedAt: "2026-10-01T08:00:00.000Z",
        firstRoundFinishedAt: null,
        dispatchRun: { parentCallId: 'call_first_round', triggerRequestId: 'delivery-first', runId: 'run-first', outcome: null, startedAt: '2026-10-01T08:00:00.000Z', finishedAt: null },
        // 续发过：最近一次执行已经换到 09:00，首轮读数不能跟着跳。
        startedAt: "2026-10-01T09:00:00.000Z",
      }),
    ]),
    [],
  );
  const fact = facts.get("call_first_round");
  assert.equal(fact?.dispatchRunId, "run-first");
  assert.equal(fact?.firstRoundStartedAt, "2026-10-01T08:00:00.000Z");
  assert.equal(fact?.firstRoundFinishedAt, null);
});

test("终态行带上起止与引擎写下的结局原因", () => {
  const finished = projectFinishedFromSnapshot([
    row({
      agentId: "child_failed",
      status: "idle",
      lastOutcome: "failed",
      startedAt: "2026-10-01T08:00:01.000Z",
      finishedAt: "2026-10-01T08:05:00.000Z",
      lastReason: "子代理运行失败：模型超时",
    }),
  ]);
  assert.equal(finished.length, 1);
  assert.equal(finished[0]?.startedAt, "2026-10-01T08:00:01.000Z");
  assert.equal(finished[0]?.finishedAt, "2026-10-01T08:05:00.000Z");
  // 失败行副行文案读它（列表行由 SubagentDockPanel.finishedSummary 取用）。
  assert.equal(finished[0]?.lastReason, "子代理运行失败：模型超时");
});

test("缺 agent_id 的快照行一律丢弃（不生成空身份行）", () => {
  assert.deepEqual(projectActiveSubagents([]), []);
  assert.deepEqual(projectActiveSubagents([row({ agentId: "" })]), []);
  assert.deepEqual(projectFinishedFromSnapshot([row({ agentId: "", status: "idle", lastOutcome: "completed" })]), []);
});

test("created 态不丢条目：在飞派遣的身份对位不缺数据", () => {
  // 面板「进行中」分组、工具卡行内身份解析与详情寻址都靠这份身份，
  // 缺了即红（卡片点击另有门禁：参数流式期不可点，调用发出后即可点开看进度）。
  const [first] = projectActiveSubagents([row({ status: "dispatched", parentCallId: "call_first" })]);
  assert.ok(first);
  const info = toSubagentInfo(first);
  assert.equal(info.childAgentId, "child_01");
  assert.equal(info.status, "preparing");
  assert.equal(info.id, "call_first");
});

test("waiting_* 机制状态不再映射 paused：机器等待按运行中呈现", () => {
  // waiting_* 是引擎内部挂起机制（机器等待同样落在其中）；「是否在等人」改由
  // 引擎的 `awaits_product` 表达（详情头部胶囊读它），状态一律按运行中——与会话级
  // 状态点同一口径。
  const info = toSubagentInfo({
    dispatch_id: "disp_02",
    child_agent_id: "child_02",
    tool_call_id: "",
    task: "改代码",
    mode: "sync",
    state: "waiting_permission",
    first_round_state: null,
    agent_kind: "template",
    agent_label: "我的审查员",
    agent_name: "reviewer",
    created_at: null,
    started_at: null,
    first_round_started_at: null,
    first_round_finished_at: null,
    awaits_product: true,
    todos: [],
  });
  assert.equal(info.status, "running");
  assert.equal(info.childAgentId, "child_02");
  assert.equal(info.agentKind, "template");
  assert.equal(info.agentLabel, "我的审查员");
  // 等人标记单独透传：状态仍是运行中，头部胶囊单独表达「等你操作」。
  assert.equal(info.awaitsProduct, true);
});

test("时间戳缺席时详情视图不给开工时刻（不拿本地时间补）", () => {
  const [item] = projectActiveSubagents([row()]);
  const info = toSubagentInfo(item!);
  assert.equal(info.startedAt, null);
});
