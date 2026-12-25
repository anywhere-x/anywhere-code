/**
 * 子代理视图模型：详情视图形状与「打开哪个子代理」的解析链。
 *
 * 锁定三件事：终态行 → 详情视图的状态映射与列表标签单源；时间锚的回落顺序；
 * 焦点解析优先级（已知子身份 > toolCallId 对位 > 活跃清单任务/模式绑定 >
 * 请求快照），且发送卡不参与任务/模式猜测。
 *
 * 终态清单的来源是引擎快照（`projectFinishedFromSnapshot`，用例在
 * `activeSubagentProjection.test.ts`）；旧端点解析器已随
 * `GET /v1/subagents/finished` 退役删除，本文件因此改用字面量行。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import {
  runningWorkingText,
  finishedItemTime,
  finishedStatusLabel,
  runningActivityLine,
  finishedToSubagentInfo,
  toSubagentInfo,
  resolveFocusTarget,
  resolveSubagentTarget,
  type FinishedSubagentItem,
  type SubagentFocusRequest,
} from "../src/components/chat/subagentView.ts";
import type { ActiveSubagentItem } from "../src/api/index.ts";

function finishedItem(
  overrides: Partial<FinishedSubagentItem> = {},
): FinishedSubagentItem {
  return {
    dispatchId: "disp_1",
    childAgentId: "child_1",
    toolCallId: "call_1",
    task: "审查改动",
    mode: "async",
    state: "completed",
    firstRoundState: "completed",
    agentKind: "template",
    agentLabel: "审查员",
    createdAt: "2026-10-01T08:00:00.000Z",
    startedAt: "2026-10-01T08:00:01.000Z",
    finishedAt: "2026-10-01T08:05:00.000Z",
    firstRoundStartedAt: "2026-10-01T08:00:01.000Z",
    firstRoundFinishedAt: "2026-10-01T08:05:00.000Z",
    lastReason: "",
    ...overrides,
  };
}

function activeItem(overrides: Partial<ActiveSubagentItem> = {}): ActiveSubagentItem {
  return {
    dispatch_id: "disp_live",
    child_agent_id: "child_live",
    task: "在跑的任务",
    mode: "sync",
    state: "running",
    agent_kind: "custom",
    agent_label: "通用",
    agent_name: "",
    created_at: "2026-10-01T09:00:00.000Z",
    started_at: "2026-10-01T09:00:01.000Z",
    ...overrides,
  };
}

function focusRequest(overrides: Partial<SubagentFocusRequest> = {}): SubagentFocusRequest {
  return {
    seq: 1,
    childAgentId: "",
    toolCallId: "",
    task: "在跑的任务",
    mode: "sync",
    agentLabel: "通用",
    status: "running",
    result: "",
    ...overrides,
  };
}

test("终态行 → 详情视图：状态与起止时刻随行，供头部与耗时使用", () => {
  const info = finishedToSubagentInfo(finishedItem({ state: "failed" }));
  assert.equal(info.status, "failed");
  assert.equal(info.startedAt, "2026-10-01T08:00:01.000Z");
  assert.equal(info.finishedAt, "2026-10-01T08:05:00.000Z");
});

test("终态状态 → 详情状态与列表标签单源映射", () => {
  assert.equal(finishedStatusLabel("completed"), "完成");
  assert.equal(finishedStatusLabel("failed"), "失败");
  assert.equal(finishedStatusLabel("cancelled"), "已停止");
  assert.equal(finishedToSubagentInfo(finishedItem()).status, "done");
  assert.equal(
    finishedToSubagentInfo(finishedItem({ state: "failed" })).status,
    "failed",
  );
  assert.equal(
    finishedToSubagentInfo(finishedItem({ state: "cancelled" })).status,
    "stopped",
  );
});

test("终态行时间锚：完成时刻优先，缺列回落开工/创建时刻", () => {
  const base = finishedItem();
  assert.equal(finishedItemTime(base), "2026-10-01T08:05:00.000Z");
  assert.equal(
    finishedItemTime({ ...base, finishedAt: "" }),
    "2026-10-01T08:00:01.000Z",
  );
  assert.equal(
    finishedItemTime({ ...base, finishedAt: "", startedAt: "" }),
    "2026-10-01T08:00:00.000Z",
  );
});

test("完成派遣的焦点快照保留定义名，续发不能替换身份或首轮终态", () => {
  for (const status of ["done", "failed", "stopped"] as const) {
    const hit = resolveFocusTarget(focusRequest({
      childAgentId: "child_live", toolCallId: "call_first", status,
      agentName: "product/reviewer", agentLabel: "已改名的审查员",
    }), [activeItem({ agent_name: "other-name" })], []);
    assert.equal(hit.status, status);
    assert.equal(hit.agentName, "product/reviewer");
    assert.equal(hit.agentLabel, "已改名的审查员");
  }
  const fallback = resolveFocusTarget(focusRequest({ agentName: "researcher", task: "missing" }), [], []);
  assert.equal(fallback.agentName, "researcher");
  const active = toSubagentInfo(activeItem({ agent_name: "product/reviewer" }));
  const done = finishedToSubagentInfo(finishedItem({ agentName: "product/reviewer" }));
  assert.equal(active.agentName, done.agentName);
});

test("焦点解析：已知子身份优先，且活体状态取活跃清单", () => {
  const active = [activeItem()];
  const finished = [finishedItem()];
  const hit = resolveFocusTarget(
    focusRequest({ childAgentId: "child_live", status: "done" }),
    active,
    finished,
  );
  assert.equal(hit.childAgentId, "child_live");
  // 状态以活跃清单为准（活体），不沿用请求快照。
  assert.equal(hit.status, "running");
  assert.equal(hit.id, "disp_live");
});

test("焦点解析：已知子身份命中终态清单（离场后仍可寻址）", () => {
  const hit = resolveFocusTarget(
    focusRequest({ childAgentId: "child_1", status: "running" }),
    [],
    [finishedItem({ state: "cancelled" })],
  );
  assert.equal(hit.childAgentId, "child_1");
  assert.equal(hit.status, "stopped");
  assert.equal(hit.agentLabel, "审查员");
});

test("焦点解析：无身份时按 toolCallId 对位终态清单（存量卡精确寻址）", () => {
  const hit = resolveFocusTarget(
    focusRequest({ toolCallId: "call_1", task: "别的任务文本", mode: "async" }),
    [],
    [finishedItem()],
  );
  assert.equal(hit.childAgentId, "child_1");
  assert.equal(hit.task, "审查改动");
});

test("焦点解析：派遣进行中按任务/模式绑定活跃清单；发送卡不参与猜测", () => {
  const active = [activeItem()];
  const bound = resolveFocusTarget(focusRequest(), active, []);
  assert.equal(bound.childAgentId, "child_live");

  // 发送卡（sendOrigin）：不按任务文本猜——沿用请求快照，保持「不可观测」。
  const send = resolveFocusTarget(focusRequest({ sendOrigin: true }), active, []);
  assert.equal(send.childAgentId, "");
  assert.equal(send.status, "running");
});

test("焦点解析：无一命中时保留请求快照（详情头部仍可读）", () => {
  const hit = resolveFocusTarget(
    focusRequest({ task: "没人在跑的任务", agentLabel: "审查员", status: "preparing" }),
    [],
    [],
  );
  assert.equal(hit.childAgentId, "");
  assert.equal(hit.task, "没人在跑的任务");
  assert.equal(hit.agentLabel, "审查员");
  assert.equal(hit.status, "preparing");
});

test("详情目标只按稳定身份读取当前快照，不沿用派遣首轮和旧入口元数据", () => {
  const target = {childAgentId: "child_live", toolCallId: "old-call", status: "done", task: "旧任务", agentName: "旧头像"};
  const live = resolveSubagentTarget(target, [activeItem({agent_name: "current-worker"})], []);
  assert.equal(live.status, "running"); assert.equal(live.agentName, "current-worker");
  assert.equal(live.task, "在跑的任务");
  const done = resolveSubagentTarget(target, [], [finishedItem({childAgentId: "child_live", state: "failed", agentName: "current-reviewer"})]);
  assert.equal(done.status, "failed"); assert.equal(done.agentName, "current-reviewer");
  const missing = resolveSubagentTarget(target, [], []);
  assert.equal(missing.childAgentId, "child_live"); assert.equal(missing.status, "unknown");
  assert.equal(missing.task, ""); assert.equal(missing.agentName, undefined);
});

test("未注册详情只按精确父调用补身份，同任务或过期调用不能切到其他子代理", () => {
  const target = {childAgentId: "", toolCallId: "exact-call"};
  const decoy = activeItem({tool_call_id: "other-call"});
  assert.equal(resolveSubagentTarget(target, [decoy], []).childAgentId, "");
  assert.equal(resolveSubagentTarget(target, [decoy, activeItem({child_agent_id: "exact-child", tool_call_id: "exact-call"})], []).childAgentId, "exact-child");
  assert.equal(resolveSubagentTarget(target, [], [finishedItem({toolCallId: "exact-call"})]).childAgentId, "child_1");
  assert.equal(resolveSubagentTarget({childAgentId: "known-child", toolCallId: "exact-call"}, [decoy], [finishedItem({toolCallId: "exact-call"})]).childAgentId, "known-child");
});

test("进程所属代理跳转：权威清单缺少目标时返回列表", () => {
  const requests: Array<Omit<SubagentFocusRequest, "seq"> | undefined> = [];
  const open = processAgentOpener([activeItem()], [finishedItem()], (request) => requests.push(request));
  open("missing_agent");
  assert.deepEqual(requests, [undefined]);
});

test("进程所属代理跳转：已有清单仍使用活跃及终态转换结果", () => {
  const requests: Array<Omit<SubagentFocusRequest, "seq"> | undefined> = [];
  const open = processAgentOpener([activeItem()], [finishedItem()], (request) => requests.push(request));
  open("child_live");
  open("child_1");
  assert.equal(requests[0]?.status, "running");
  assert.equal(requests[0]?.task, "在跑的任务");
  assert.equal(requests[0]?.mode, "sync");
  assert.equal(requests[1]?.status, "done");
  assert.equal(requests[1]?.task, "审查改动");
  assert.equal(requests[1]?.agentLabel, "审查员");
});

/** Execute the actual host handler with only its inventory/focus dependencies, without mounting ChatView. */
function processAgentOpener(
  active: ActiveSubagentItem[],
  finished: FinishedSubagentItem[],
  focus: (request?: Omit<SubagentFocusRequest, "seq">) => void,
): (agentId: string) => void {
  const require = createRequire(import.meta.url);
  const ts = require("typescript") as typeof import("typescript");
  const { parse } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
  const source = readFileSync(new URL("../src/views/ChatView.vue", import.meta.url), "utf8");
  const script = parse(source).descriptor.scriptSetup!.content;
  const ast = ts.createSourceFile("ChatView.ts", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const handler = ast.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "openProcessAgent");
  assert.ok(handler, "ChatView must expose the process owner navigation handler");
  const code = ts.transpileModule(handler.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function("activeSubagents", "finishedSubagents", "toSubagentInfo", "finishedToSubagentInfo", "focusSubagentPanel", `${code}\nreturn openProcessAgent;`)(
    { value: active }, { value: finished }, toSubagentInfo, finishedToSubagentInfo, focus,
  );
}

test("终态清单类型导出可被消费方按字段读取", () => {
  const item: FinishedSubagentItem = finishedItem();
  assert.equal(item.state, "completed");
  assert.equal(item.firstRoundState, "completed");
});

test("当前活动行取项顺序：进行项 → 最近完成 → 首项；无待办返回 null", () => {
  const todo = (id: string, subject: string, state: string) => ({
    id, subject, state: state as never,
  });

  // 有待办但没有进行项、也没有完成项 → 首个待办项。
  assert.deepEqual(
    runningActivityLine([todo("1", "读代码", "pending"), todo("2", "写补丁", "pending")]),
    { text: "读代码", state: "pending" },
  );

  // 有完成项、无进行项 → 最后一次完成项（列表顺序里最靠后的那条）。
  assert.deepEqual(
    runningActivityLine([
      todo("1", "已完成A", "completed"),
      todo("2", "待办B", "pending"),
      todo("3", "已完成C", "completed"),
    ]),
    { text: "已完成C", state: "completed" },
  );

  // 有进行项 → 它优先（即使前面有完成项、后面有待办）。
  assert.deepEqual(
    runningActivityLine([
      todo("1", "已完成A", "completed"),
      todo("2", "正在做B", "in_progress"),
      todo("3", "待办C", "pending"),
    ]),
    { text: "正在做B", state: "in_progress" },
  );

  // 有待办但全部已取消 → 回退首个待办项（不挑取消项，规则只看完成/进行）。
  assert.deepEqual(
    runningActivityLine([todo("1", "取消项", "cancelled")]),
    { text: "取消项", state: "cancelled" },
  );

  // 没有待办 → null（调用方用「正在工作中…」兜底）。
  assert.equal(runningActivityLine([]), null);
  assert.equal(runningWorkingText(), "正在工作中…");
});
