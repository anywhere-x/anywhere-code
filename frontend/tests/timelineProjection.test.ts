/** Session observation projections and engine-declared timing. */
import assert from "node:assert/strict";
import test from "node:test";
import { projectActiveSubagents, projectFinishedFromSnapshot } from '../src/components/chat/activeSubagentProjection'
import { dispatchCardStatus, indexDispatchFacts } from '../src/components/chat/dispatchCardView'
import { subagentDispatchView } from '../src/components/chat/toolCallView'
import { resolveFocusTarget, subagentRuntimeAppearance } from '../src/components/chat/subagentView'
import { applyObservationFrame, applyObservationOpening, emptyObservation } from "@anywhere-x/engine-sdk/browser";
import { projectSessionLive } from "@anywhere-x/conversation-data/observation";
import { projectAgent, projectSessionObservation, projectSubagentRows } from "../src/services/timeline/projection.ts";
import { projectWithLive } from "./fixtures/chatProjection";
import { chatViewPolicy } from "../src/view/timelinePolicy.ts";

function observeCollections(fields: Partial<import("@anywhere-x/engine-sdk/browser").ObservationSnapshot>) {
  const opening = applyObservationOpening(emptyObservation("session"), {
    observation_cursor: "collections", before: null, items: [],
    snapshot: {
      session_id: "session", main_agent_id: "main", agent_id: "main", lifecycle: "active", activity: "idle",
      rev: 4, agents: [{ agent_id: "main", rev: 4, status: "idle", suspended: false,
        stage: null, tool_sources: [], inherited_subagents: [], context_usage: null }],
      subagents: [], subagents_rev: 0, queued_inputs: [], pending_blocks: [], ...fields,
    },
  });
  assert.equal(opening.applied, true);
  return { snapshot: opening.state.snapshot!, view: projectSessionObservation(opening.state) };
}

test("会话观察投影使用主代理版本，保留排队和待答复身份", () => {
  const agent = {
    agent_id: "main", rev: 19, status: "running" as const, run_id: "r2", suspended: true,
    model: { id: "model-id", name: "model-label", provider: "openai-responses" },
    stage: { kind: "tool" as const, call_ids: ["exec-call"] },
    tool_sources: [{ name: "files", kind: "mcp", status: "ok" as const, reason: "", tool_count: 1 }],
    inherited_subagents: [{ source_session_id: "source", agent_id: "inherited", name: "Reader", task_title: "Read" }],
    last_completed: { run_id: "r1", outcome: "completed" as const, ended_at: 20 },
    context_usage: { used: 12, window: 100, compact_at: 80, basis: "usage" as const, complete: true, reason: null },
  };
  const opened = applyObservationOpening(emptyObservation("session"), {
    observation_cursor: "independent-cursor",
    before: null,
    items: [],
    snapshot: {
      session_id: "session", activity: "running", lifecycle: "active", main_agent_id: "main",
      metadata: { source: "chat" },
      agents: [{ ...agent, agent_id: "other", rev: 51 }, agent],
      rev: 51, subagents: [], subagents_rev: 0,
      queued_inputs: [{ arrival: 3, kind: "user_message", content: "", title: "", request_id: "queued", received_at: 30, attachments: [{ type: "image" }] }],
      pending_blocks: [{ agent_id: "child", run_id: "child-run", block_id: "block", call_id: "call", kind: "wait", deadline: null, block: { kind: "question", payload: { q: 1 } } }],
    },
  });
  const view = projectSessionObservation(opened.state);
  assert.equal(view.agent?.rev, 19);
  assert.equal(view.agent?.runId, "r2");
  assert.deepEqual(view.agent?.todos, [], "当前会话快照没有待办字段，面板应为空");
  assert.equal(view.agent?.suspended, true);
  assert.equal(view.agent?.step, null);
  assert.equal(view.agent?.model?.id, "model-id");
  assert.deepEqual(view.agent?.stage, { kind: "tool", callIds: ["exec-call"] });
  assert.equal(view.agent?.toolSources[0]?.toolCount, 1);
  assert.equal(view.agent?.inheritedSubagents[0]?.sourceSessionId, "source");
  assert.equal(view.agent?.contextUsage?.used, 12);
  assert.equal(view.agent?.metadata?.source, "chat");
  assert.equal(view.lastCompleted?.run_id, "r1");
  assert.equal(view.queuedInputs[0]?.requestId, "queued");
  assert.equal(view.queuedInputs[0]?.receivedAt, 30);
  assert.deepEqual(view.queuedInputs[0]?.attachments, [{ type: "image" }]);
  assert.equal(view.pending[0]?.agentId, "child");
  assert.equal(view.pending[0]?.blockId, "block");
  assert.deepEqual(view.pending[0]?.blockPayload, { q: 1 });
});

test("子代理清单和详情只在提问或人工审批时标记等待处理", () => {
  const agentFields = { rev: 1, stage: null, tool_sources: [], inherited_subagents: [], context_usage: null };
  const main = { ...agentFields, agent_id: "main", status: "idle" as const, suspended: false };
  const child = { ...agentFields, agent_id: "child", status: "running" as const, run_id: "child-run", suspended: true };
  // The directory flag can report any suspension, including WaitMailbox.
  const row = {
    ...child, parent_call_id: "dispatch", last_title: "子任务", last_outcome: null, awaits_product: true,
    name: "worker", label: "Worker", started_at: 1, finished_at: null, last_reason: null, result_preview: "",
    dispatch_run: { parent_call_id: "dispatch", trigger_request_id: "delivery", run_id: "child-run", outcome: null, started_at: 1, finished_at: null },
  };
  const question = {
    agent_id: "child", run_id: "child-run", block_id: "block", call_id: "call",
    kind: "wait" as const, deadline: null, block: { kind: "question", payload: {} },
  };
  const states = [
    { pending: [], waiting: false, label: "WaitMailbox" },
    { pending: [{ ...question, block: { kind: "automatic", payload: {} } }], waiting: false, label: "自动回执" },
    { pending: [{ ...question, agent_id: "main", run_id: "main-run" }], waiting: false, label: "主代理的提问" },
    { pending: [question], waiting: true, label: "Ask User Question" },
    { pending: [{ ...question, kind: "approval" as const, block: undefined }], waiting: true, label: "人工审批" },
    { pending: [], waiting: false, label: "答复后继续工作" },
  ];
  const opening = applyObservationOpening(emptyObservation("session"), {
    observation_cursor: "opening", before: null, items: [],
    snapshot: {
      session_id: "session", lifecycle: "active", activity: "running", main_agent_id: "main",
      rev: 1, agents: [main], subagents: [row], subagents_rev: 1, queued_inputs: [], pending_blocks: [],
    },
  });
  let state = opening.state;
  for (const [index, { pending, waiting, label }] of states.entries()) {
    const update = applyObservationFrame(state, {
      event: "update", id: `update-${index}`, data: { snapshot: { ...state.snapshot!, rev: index + 2, pending_blocks: pending } },
    });
    assert.equal(update.applied, true, label);
    state = update.state;
    const view = projectSessionObservation(state);
    const fact = indexDispatchFacts(projectActiveSubagents(view.subagents), []).get("dispatch");
    assert.equal(fact?.awaitsProduct, waiting, label);
    assert.equal(dispatchCardStatus(fact, fact?.awaitsProduct), waiting ? "awaits_product" : "running", label);
    assert.deepEqual(subagentRuntimeAppearance(projectAgent(child), view.pending, "child"), {
      avatarState: waiting ? "waiting" : "working", awaitsProduct: waiting, stoppable: true,
    }, label);
  }
});

test("会话预览沿用服务端标识，已落盘的预览从渲染文档移除", () => {
  const opened = applyObservationOpening(emptyObservation("session"), {
    observation_cursor: "opening", before: null, items: [],
    snapshot: {
      session_id: "session", activity: "running", lifecycle: "active", main_agent_id: "main",
      rev: 0, agents: [], subagents: [], subagents_rev: 0, queued_inputs: [], pending_blocks: [],
    },
  }).state;
  const preview = {
    item_id: "partial", agent_id: "main", kind: "assistant_text", run_id: "r1",
    step: 2, attempt: 0, started_at: 12, text: "Draft", stats: null, ended_at: null,
  };
  const live = applyObservationFrame(opened, {
    event: "live_snapshot", data: { items: [preview, { ...preview, item_id: "child-preview", agent_id: "child" }] },
  }).state;
  const document = projectSessionLive(live, "main", 5);
  assert.equal(document.rev, 5);
  assert.deepEqual(Object.keys(document.items), ["partial"]);
  assert.equal(document.items.partial?.key, "partial");
  assert.equal(document.items.partial?.kind, "text");
  assert.equal(document.items.partial?.step, 2);
  const committed = applyObservationFrame(live, {
    event: "update", id: "commit",
    data: { upsert_items: [{ item_id: "committed", rev: 12, kind: "assistant_message", replaces: ["partial"] }] },
  }).state;
  const settled = projectSessionLive(committed, "main", 6);
  assert.equal(settled.rev, 6);
  assert.deepEqual(Object.keys(settled.items), []);
});

test("提问参数预览随所属执行结案消失，迟到更新不会恢复旧卡片", () => {
  const agent = {
    agent_id: "main", rev: 1, suspended: false, stage: null,
    tool_sources: [], inherited_subagents: [], context_usage: null,
  };
  const snapshot = {
    session_id: "session", agent_id: "main", main_agent_id: "main",
    lifecycle: "active" as const, activity: "running" as const, rev: 1,
    agents: [{ ...agent, status: "running" as const, run_id: "r1" }],
    subagents: [], subagents_rev: 0, queued_inputs: [], pending_blocks: [],
  };
  let state = applyObservationOpening(emptyObservation("session"), {
    observation_cursor: "opening", before: null, items: [], snapshot,
  }).state;
  const toolPreview = {
    item_id: "question-r1", agent_id: "main", kind: "tool_call", run_id: "r1", step: 2,
    started_at: 12, name: "anywhere.ask_user_question", call_id: "question-call", arguments: "{",
  };
  const publishPreviews = (items: Array<typeof toolPreview>) => {
    const result = applyObservationFrame(state, { event: "live_snapshot", data: { items } });
    assert.equal(result.applied, true);
    state = result.state;
    return Object.keys(projectSessionLive(state, "main", 1).items);
  };
  assert.deepEqual(publishPreviews([toolPreview]), ["question-r1"]);

  const ended = applyObservationFrame(state, { event: "update", id: "stopped", data: {
    snapshot: { ...snapshot, rev: 2, activity: "idle", agents: [{ ...agent, rev: 2, status: "idle" }] },
    upsert_items: [{ item_id: "r1", kind: "run", run_id: "r1", agent_id: "main", rev: 2, outcome: "interrupted" }],
  } });
  assert.equal(ended.applied, true);
  state = ended.state;
  assert.deepEqual(Object.keys(projectSessionLive(state, "main", 2).items), []);
  assert.deepEqual(publishPreviews([toolPreview]), []);

  const resumed = applyObservationFrame(state, { event: "update", id: "next", data: {
    snapshot: { ...snapshot, rev: 3, agents: [{ ...agent, rev: 3, status: "running", run_id: "r2" }] },
  } });
  assert.equal(resumed.applied, true);
  state = resumed.state;
  assert.deepEqual(publishPreviews([toolPreview, { ...toolPreview, item_id: "question-r2", run_id: "r2" }]), ["question-r2"]);
});

test('权限来源只读生产方声明，不从有效预设或名字推断', () => {
  const base = { rev: 1, status: 'idle', run_id: null, last_title: null, last_outcome: null, permission: { preset: 'default', name: null, presence: 'unattended', attitude: 'ai_review' } }
  for (const policy of ['inherit', 'custom', null] as const) {
    assert.equal(projectAgent({ ...base, permission_policy: policy } as never)?.permissionPolicy, policy)
    assert.equal(projectSubagentRows([{ ...base, agent_id: 'child', permission_policy: policy }])[0].permissionPolicy, policy)
  }
  assert.equal(projectAgent(base as never)?.permissionPolicy, null)
})

test('真实dispatch_run快照→目录→卡片：续发与冷加载不改变原派遣结局，多child不混', () => {
  const dispatch = { parent_call_id: 'call-original', trigger_request_id: 'delivery-create', run_id: 'run-original', outcome: 'completed', started_at: 1730000000, finished_at: 1730000012 }
  const raw = { agent_id: 'child-reused', parent_call_id: 'call-original', name: 'reader', label: '阅读者', status: 'idle', run_id: 'run-original', last_outcome: 'completed', last_title: '原任务', suspended: false, dispatch_run: dispatch, first_round_started_at: 1730000000, first_round_finished_at: 1730000012 }
  const project = (items: unknown[]) => {
    const rows = projectSubagentRows(items)
    return { rows, active: projectActiveSubagents(rows), finished: projectFinishedFromSnapshot(rows) }
  }
  for (const latest of [raw, { ...raw, status: 'running', run_id: 'run-followup', last_outcome: null, last_title: '续发任务' }, { ...raw, run_id: 'run-followup', last_outcome: 'failed' }]) {
    const state = project(JSON.parse(JSON.stringify([latest, { ...raw, agent_id: 'child-new', parent_call_id: 'call-new', status: 'running', last_outcome: null, dispatch_run: { ...dispatch, parent_call_id: 'call-new', trigger_request_id: 'delivery-new', run_id: 'run-new', outcome: null, finished_at: null } }])))
    const facts = indexDispatchFacts(state.active, state.finished)
    const original = facts.get('call-original')!
    assert.equal(original.dispatchRunId, 'run-original')
    assert.equal(dispatchCardStatus(original), 'done')
    assert.equal(Date.parse(original.firstRoundStartedAt!), dispatch.started_at * 1000)
    assert.equal(Date.parse(original.firstRoundFinishedAt!), dispatch.finished_at * 1000)
    assert.equal(dispatchCardStatus(facts.get('call-new')), 'running')
    assert.equal(facts.has('send-followup-call'), false, 'SendSubagentMessage不占用创建派遣的call身份')
    const toolView = subagentDispatchView('DispatchSubagent', '{"name":"reader","task_title":"原任务"}', '{"agent_id":"child-reused","status":"dispatched"}', undefined, false, 'call-original')!
    const focus = resolveFocusTarget({ ...toolView, seq: 1, status: 'done', result: '原结果' }, state.active, state.finished)
    assert.equal(focus.status, 'done')
    assert.equal(focus.result, '原结果')
  }
  const missing = project([{ ...raw, dispatch_run: null, status: 'running', last_outcome: null }])
  const missingFact = indexDispatchFacts(missing.active, missing.finished).get('call-original')
  assert.equal(dispatchCardStatus(missingFact), 'unknown')
  assert.equal(missingFact?.firstRoundStartedAt, null)
  assert.equal(missingFact?.firstRoundFinishedAt, null)
  const mismatched = project([{ ...raw, dispatch_run: { ...dispatch, parent_call_id: 'other-call' } }])
  assert.equal(mismatched.rows[0].dispatchRun, null, '旁轮声明不匹配parent_call_id不得用于当前卡')
  assert.equal(dispatchCardStatus(null), null)
})

test("代理快照：运行态/挂起/用量/上次调用/待办逐项归一", () => {
  const view = projectAgent({
    rev: 9,
    status: "running",
    run_id: "run-7",
    last_title: "改配置",
    last_outcome: null,
    suspended: true,
    step: 3,
    stage: { kind: "tool", call_ids: ["c1", "c2"] },
    tool_sources: [{ name: "builtin", kind: "builtin", status: "ok", reason: "", tool_count: 12 }],
    config_request_id: "req-1",
    model: { id: " product-model ", name: "gpt-4o-mini", provider: "openai-responses" },
    permission: { preset: "workspace_default", name: "产品展示标识", presence: "attended", attitude: "cautious" },
    workspace: { id: "local", cwd: "/tmp/w" },
    context_usage: { used: 1200, window: 128000, compact_at: 100000 },
    last_call: {
      first_token_ms: 200,
      text_first_ms: 700,
      duration_ms: 2000,
      completion_tokens: 321,
      tokens_per_s: 160.5,
    },
    todos: [{ id: "t1", content: "改配置", status: "in_progress" }],
  });
  assert.ok(view);
  if (!view) return;
  assert.equal(view.status, "running");
  assert.equal(view.runId, "run-7");
  assert.equal(view.suspended, true);
  assert.deepEqual(view.stage?.callIds, ["c1", "c2"]);
  assert.equal(view.model?.name, "gpt-4o-mini");
  assert.equal(view.model?.id, " product-model ");
  assert.equal(projectAgent({ model: { id: "", name: "m" } } as never)?.model?.id, "");
  assert.equal(projectAgent({ model: { name: "m" } } as never)?.model?.id, null);
  assert.equal(view.permission?.preset, "workspace_default");
  assert.equal(view.permission?.name, "产品展示标识");
  assert.equal(view.workspace?.cwd, "/tmp/w");
  assert.equal(view.contextUsage?.used, 1200);
  // 思考时长由引擎声明的两个时刻相减（700 - 200）。
  assert.equal(view.lastCall?.thoughtMs, 500);
  for (const [last_call, expected] of [
    [{ first_token_ms: 100, text_first_ms: 400 }, 300],
    [{ first_token_ms: 500, text_first_ms: 400 }, null],
    [{ text_first_ms: 400 }, null],
  ] as const) assert.equal(projectAgent({ last_call } as never)?.lastCall?.thoughtMs, expected);
  assert.equal(projectAgent({ last_call: null } as never)?.lastCall, null);
  assert.equal(view.lastCall?.tokensPerS, 160.5);
  assert.equal(view.todos[0]?.status, "in_progress");
  assert.equal(projectAgent(undefined), null);
});

test("工作空间清单：引擎给了就逐项带出，缺设备/名字不编造", () => {
  const view = projectAgent({
    workspace: {
      id: "ws-b",
      cwd: "/work/b",
      list: [
        { id: "ws-a", cwd: "/work/a", device: "d1", name: "网页" },
        { id: "ws-b", cwd: "/work/b", device: "d2" },
        { id: "", cwd: "/work/x", device: "d3" },
        { id: "ws-c" },
      ],
    },
  } as never);
  assert.deepEqual(view?.workspace, {
    id: "ws-b",
    cwd: "/work/b",
    spaces: [
      { id: "ws-a", cwd: "/work/a", device: "d1", name: "网页" },
      { id: "ws-b", cwd: "/work/b", device: "d2" },
      { id: "ws-c", cwd: "" },
    ],
  });
  // 旧引擎不带 list：清单为空，读方按「只有当前空间」处理。
  assert.deepEqual(
    projectAgent({ workspace: { id: "old", cwd: "/w" } } as never)?.workspace,
    { id: "old", cwd: "/w", spaces: [] },
  );
});

test("子代理快照：起止时刻按引擎的秒口径换成毫秒 ISO，缺席为 null", () => {
  const [view] = projectSubagentRows([{
      agent_id: "child-1",
      status: "running",
      run_id: null,
      last_title: "子任务",
      last_outcome: null,
      suspended: false,
      name: "researcher",
      // 引擎 `occurred_at` 口径是秒：1730000000s = 2024-10-27T03:33:20.000Z。
      started_at: 1730000000,
      finished_at: null,
      first_round_started_at: 1730000000,
      first_round_finished_at: 1730000300,
      last_reason: "model_timeout",
      awaits_product: true,
    } as never]);
  assert.equal(view?.startedAt, "2024-10-27T03:33:20.000Z");
  assert.equal(view?.finishedAt, null);
  assert.equal(view?.firstRoundStartedAt, "2024-10-27T03:33:20.000Z");
  assert.equal(view?.firstRoundFinishedAt, "2024-10-27T03:38:20.000Z");
  assert.equal(view?.lastReason, "model_timeout");
  assert.equal(view?.awaitsProduct, false, "a directory row alone does not declare a question or human approval");

  // 老帧没有这几个键：null / 空串 / false，不崩也不编。
  const [legacy] = projectSubagentRows([{
      agent_id: "child-2",
      status: "running",
      run_id: null,
      last_title: null,
      last_outcome: null,
      suspended: false,
    }]);
  assert.equal(legacy?.startedAt, null);
  assert.equal(legacy?.finishedAt, null);
  assert.equal(legacy?.firstRoundStartedAt, null);
  assert.equal(legacy?.firstRoundFinishedAt, null);
  assert.equal(legacy?.lastReason, "");
  assert.equal(legacy?.awaitsProduct, false);
});

test("子代理待办：引擎的 {content,status} 翻成卡片的 {subject,state}", () => {
  // 历史快照的 todos 同形，使用 {id, content, status}，与主代理任务面板
  // 吃的是同一份。卡片消费方要 {id, subject, state}——翻译在这一层做完。
  // 曾经这里直接读 subject/state，读到 undefined，整行被丢掉，于是右侧列表与
  // 派遣卡上的待办摘要恒为空。
  const [view] = projectSubagentRows([{
      agent_id: "child-1",
      status: "running",
      run_id: null,
      last_title: null,
      last_outcome: null,
      suspended: false,
      todos: [
        { id: "t1", content: "读配置", status: "completed" },
        { id: "t2", content: "改启动参数", status: "in_progress" },
      ],
    } as never]);
  assert.deepEqual(view?.todos, [
    { id: "t1", subject: "读配置", state: "completed" },
    { id: "t2", subject: "改启动参数", state: "in_progress" },
  ]);
  // 状态不在词表内的行照旧丢弃，不猜。
  const [dropped] = projectSubagentRows([{
      agent_id: "child-2",
      status: "running",
      run_id: null,
      last_title: null,
      last_outcome: null,
      suspended: false,
      todos: [{ id: "t1", content: "x", status: "unknown_state" }],
    } as never]);
  assert.deepEqual(dropped?.todos, []);
});

test("会话观察集合：字段改名、缺席为空而不补默认值", () => {
  assert.deepEqual(projectSessionObservation(emptyObservation("session")).subagents, []);
  assert.equal(projectSubagentRows([{
      agent_id: "child-1",
      status: "running",
      run_id: null,
      last_title: "子任务",
      last_outcome: null,
      suspended: false,
      name: "researcher",
    }])[0]?.name, "researcher");

  const pending = observeCollections({ pending_blocks: [
      { agent_id: "main", block_id: "b-1", kind: "approval", call_id: "c1", run_id: "run-1", deadline: null, reason: { rule: "write" } },
      {
        agent_id: "main", block_id: "b-2",
        kind: "wait",
        call_id: "c2",
        run_id: "run-1",
        deadline: 1730000000,
        block: { kind: "question", payload: { q: 1 } },
      },
    ] }).view.pending;
  assert.equal(pending[0]?.reason?.rule, "write");
  assert.equal(pending[0]?.blockKind, null);
  assert.equal(pending[1]?.kind, "wait");
  assert.equal(pending[1]?.blockKind, "question");

  const inbox = observeCollections({ queued_inputs: [{
      arrival: 1730000000,
      kind: "user_message",
      title: "排队中",
      content: "排队正文",
      request_id: "req-9",
    }] });
  assert.equal(inbox.snapshot.rev, 4);
  assert.equal(inbox.view.queuedInputs[0]?.requestId, "req-9");
  assert.equal(inbox.view.queuedInputs[0]?.compactionIntent, false);
  assert.deepEqual(projectSessionObservation(emptyObservation("session")).queuedInputs, []);
});


test("配置确认身份由SDK快照逐字投影，不根据空间值或运行号推断", () => {
  assert.equal(projectAgent({ config_request_id: "accepted-config-id", run_id: "different-run" } as never)?.configRequestId, "accepted-config-id");
  assert.equal(projectAgent({ config_request_id: null, workspace: { id: "B", cwd: "/B" } } as never)?.configRequestId, null);
});

/**
 * 裁决请求：引擎把「要决策什么」和「为什么要决策」各拆成结构化半边（kind/code + params），
 * 产品只按声明的字段读；旧的两句自由文本降级成兜底，不再当作主字段。
 */
test("裁决请求投影：结构化半边优先，文本字段只是兜底", () => {
  const [fresh] = observeCollections({ pending_blocks: [{
      agent_id: "main", block_id: "b-1", kind: "approval", call_id: "c1", run_id: "r1", deadline: null,
      request: {
        tool: { name: "write", title: "Write File", arguments: { path: "/w/a.txt" } },
        question: { kind: "write", params: { object: "/w/a.txt" } },
        basis: { code: "outside_workspace", params: { axis: "write", path: "/w/a.txt", root: "/w" } },
        question_text: "Allow writing to /w/a.txt?",
        why_text: "path is not in the write allowlist",
        escalated: false,
      },
    }] }).view.pending;
  assert.deepEqual(fresh?.request?.question, { kind: "write", params: { object: "/w/a.txt" } });
  assert.deepEqual(fresh?.request?.basis, { code: "outside_workspace", params: { axis: "write", path: "/w/a.txt", root: "/w" } });
  assert.equal(fresh?.request?.questionText, "Allow writing to /w/a.txt?");
  assert.equal(fresh?.request?.whyText, "path is not in the write allowlist");
  assert.equal(fresh?.request?.toolTitle, "Write File");
  assert.equal(fresh?.request?.escalated, false);
});

test("裁决请求投影：旧形态（字符串问句、无 basis）不冒充结构化", () => {
  const [legacy] = observeCollections({ pending_blocks: [{
      agent_id: "main", block_id: "b-2", kind: "approval", call_id: "c2", run_id: "r1", deadline: null,
      // 旧引擎：question/why 是句子，没有 code/kind
      request: { tool: { name: "bash" }, question: "是否允许执行命令？", why: "人话理由" },
    }] }).view.pending;
  assert.equal(legacy?.request?.question, null);
  assert.equal(legacy?.request?.basis, null);
  // 旧字段不读：拿不到结构化半边时由面板退通用问句
  assert.equal(legacy?.request?.questionText, "");
  assert.equal(legacy?.request?.whyText, "");
});

test("裁决请求投影：kind/code 缺失或不是字符串时不算结构化", () => {
  const [broken] = observeCollections({ pending_blocks: [{
      agent_id: "main", block_id: "b-3", kind: "approval", call_id: "c3", run_id: "r1", deadline: null,
      request: { tool: { name: "write" }, question: { params: { object: "/w/a" } }, basis: { params: {} }, question_text: "fallback?", why_text: "fallback why" },
    }] }).view.pending;
  assert.equal(broken?.request?.question, null);
  assert.equal(broken?.request?.basis, null);
  assert.equal(broken?.request?.questionText, "fallback?");
  assert.equal(broken?.request?.whyText, "fallback why");
});


test("ApplyPatch 的 live 工具调用沿用持久化的规范名称", () => {
  const [node] = projectWithLive([], {
    rev: 1,
    items: {
      patch: {
        key: "patch", run_id: "run", step: 1, kind: "tool_call", started_at: 1,
        name: "ApplyPatch", call_id: "call", index: 0, arguments: "{",
      },
    },
  } as never, chatViewPolicy);
  assert.equal(node?.kind, "toolCall");
  assert.equal((node as { name?: string } | undefined)?.name, "apply_patch");
});
