import { MERGE } from "@anywhere-x/conversation-skeleton/classic";
import { chatViewPolicy, cardKindOf } from "../src/view/timelinePolicy.ts";
/**
 * 适配层：引擎时间线 → 骨架条目。
 *
 * 锁的是"骨架需要的三个字段到底怎么填"（这是产品口径，唯一耦合引擎的地方）：
 * 1. 执行卡：带结局 → runPhase "end"；否则 "start"（骨架只认这个结构事实）；
 * 2. 工具：cluster=process / gate=2 / terminal=outcome 非空；
 * 3. 思考：cluster=process / gate=3；回答与用户消息**不声明 cluster**（永不合并）。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { projectEntries, projectWithLive, sessionTimelineEntries, toItem } from "./fixtures/chatProjection";
import { toFileView, toShellView, toToolCallView } from "../src/view/contentAdapter.ts";
import { TimelineSync } from "../src/composables/timelineSync.ts";
import { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { deriveRows } from "@anywhere-x/conversation-skeleton";
import type { TimelineItem } from "@anywhere-x/engine-sdk";

function entry(kind: string, payload: Record<string, unknown>, seq = 1, runId: string | null = "r1"): TimelineItem {
  return { seq, idx: 0, entry_key: `${kind}-${seq}`, last_seq: seq, rev: 1, run_id: runId, step: null, kind, payload };
}

test("MCP 初始化按执行隔离，过程归组时状态仍独立显示", () => {
  const entries = [entry("run", { started_at: 1 }),
    entry("tool.ended", { name: "Read", outcome: "completed" }, 2),
    entry("tool.ended", { name: "Read", outcome: "completed" }, 3)];
  // 引擎不再给状态条目文案（只有 name）：成组后的标题是产品措辞
  const pending = (key: string, run_id: string, name: string) => ({ key, kind: "mcp_prepare" as const, run_id, step: 0, started_at: 1, name });
  const nodes = projectWithLive(entries, { rev: 1, items: {
    docs: pending("docs", "r1", "docs"), fs: pending("fs", "r1", "fs"), other: pending("other", "other-run", "web"),
  } }, chatViewPolicy);
  const block = deriveRows(nodes).find((row) => row.kind === "runBlock");
  assert.equal(block?.kind, "runBlock");
  if (block?.kind !== "runBlock") return;
  assert.deepEqual(block.rows.map((row) => row.kind), ["fold", "single"]);
  const notice = block.rows[1];
  assert.equal(notice.kind, "single");
  if (notice.kind === "single") assert.equal(notice.item.title, "MCP 初始化 · 正在连接 2 个服务");
  assert.equal(nodes.filter((node) => node.noticeKind === "mcp_prepare").length, 2, "different executions must not combine initialization states");
});

test("执行卡：同一条节点，字段随阶段累加（没有 start/end 两种节点）", () => {
  const running = toItem(entry("run", { title: "看一看", started_at: 100 }, 1), chatViewPolicy) as { kind: string; runId?: string; title?: string; terminal: boolean; outcome?: string; loadState?: string };
  assert.equal(running.kind, "run");
  assert.equal(running.runId, "r1");
  assert.equal(running.title, "看一看");
  assert.equal(running.outcome, undefined);
  assert.equal(running.terminal, false);
  assert.equal(running.loadState, "loading");

  const ended = toItem(entry("run", { title: "看一看", outcome: "completed", ended_at: 112, rewind_to_seq: 3 }, 9), chatViewPolicy) as
    { terminal: boolean; outcome?: string; endedAt?: number; rewindToSeq?: number; loadState?: string };
  assert.equal(ended.outcome, "completed");
  assert.equal(ended.terminal, true);
  assert.equal(ended.endedAt, 112);
  assert.equal(ended.rewindToSeq, 3);
  assert.equal(ended.loadState, "summary");   // 分页里过程还没取

  for (const [payload, expected] of [
    // The projection keeps the engine's wording verbatim and adds the localized label: i18n
    // translates the machine kind, never the producer's text.
    [{ stop_reason: { kind: "user_stopped", text: "用户停止" } }, { kind: "user_stopped", text: "用户停止", label: "已被用户停止" }],
    [{ reason: "非当前契约的历史原因" }, undefined],
    [{ stop_reason: { kind: "failed" }, reason: "不能掩盖坏载荷" }, undefined],
    [{}, undefined],
  ] as const) {
    const node = toItem(entry("run", { outcome: "interrupted", ...payload }), chatViewPolicy)!;
    assert.equal(node.terminal, true);
    assert.deepEqual(node.stopReason, expected);
  }
});

test("分叉与回退检查点由引擎独立声明", () => {
  const ended = toItem(entry("run", {
    outcome: "completed", rewind_to_seq: 0, fork_to_seq: 9,
    rewind_checkpoint_id: "fixture-checkpoint/before", fork_checkpoint_id: "fixture-checkpoint/after",
  }, 2), chatViewPolicy)!;
  assert.equal(ended.forkToSeq, 9);
  assert.equal(ended.rewindToSeq, 0);
  assert.equal(ended.forkCheckpointId, "fixture-checkpoint/after");
  assert.equal(ended.rewindCheckpointId, "fixture-checkpoint/before");
  const navigationOnly = toItem(entry("run", { outcome: "completed", rewind_to_seq: 0, fork_to_seq: 9 }), chatViewPolicy)!;
  assert.equal(navigationOnly.forkCheckpointId, undefined);
  assert.equal(navigationOnly.rewindCheckpointId, undefined);
  assert.equal(toItem(entry("run", { outcome: "completed", rewind_to_seq: 0, fork_to_seq: null }), chatViewPolicy)!.forkToSeq, undefined);
  assert.equal(toItem(entry("run", { rewind_to_seq: null, fork_to_seq: null }), chatViewPolicy)!.forkToSeq, undefined);
});

test("分叉标记独立保留来源位置，不进入执行块或折叠组", () => {
  const fork = toItem(entry("session.forked", { source_session_id: "source", checkpoint_id: "cp-9", copied_through_seq: 9 }, 10, null), chatViewPolicy)!;
  assert.equal(fork.kind, "fork");
  assert.equal(fork.sourceSessionId, "source");
  assert.equal(fork.copiedToSeq, 9);
  assert.equal(fork.runKey, undefined);
  assert.equal(fork.cluster, undefined);
});

test("新版会话分叉标记保留引擎声明的来源位置", () => {
  const fork = toItem(entry("session.forked", {
    source_session_id: "source", checkpoint_id: "published-checkpoint", copied_through_seq: 9,
  }, 10, null), chatViewPolicy);
  assert.equal(fork?.kind, "fork");
  assert.equal(fork?.sourceSessionId, "source");
  assert.equal(fork?.copiedToSeq, 9);
  assert.equal(fork?.runKey, undefined);
});

test("新版时间线按持久坐标投影输入、图片、回复和分叉", () => {
  const image = { type: "image", url: "https://fixture.invalid/diagram.png" };
  const entries = sessionTimelineEntries([
    { item_id: "answer", kind: "assistant_message", seq: 7, idx: 1, rev: 9,
      run_id: "r1", step: 2, text: "看到了", replaces: ["draft"] },
    { item_id: "fork", kind: "session.forked", seq: 8, idx: 0, rev: 8,
      source_session_id: "source", copied_through_seq: 7 },
    { item_id: "input", kind: "input", seq: 7, idx: 0, rev: 10,
      run_id: "r1", request_id: "request", received_at: 100,
      input: { kind: "message", text: "看图", attachments: [image] } },
    { item_id: "checkpoint", kind: "checkpoint", rev: 10, checkpoint_id: "opaque" },
  ]);
  const nodes = projectEntries(entries, chatViewPolicy);
  assert.deepEqual(nodes.map(node => [node.kind, node.sourceEntryKey, node.seq]), [
    ["userMessage", "input", 7], ["answer", "answer", 7], ["fork", "fork", 8],
  ]);
  assert.deepEqual(nodes[0].attachments, [image]);
  assert.equal(nodes[0].text, "看图");
  assert.equal(nodes[0].sentAt, 100);
  assert.equal(nodes[0].requestId, "request");
  assert.equal(nodes[1].text, "看到了");
  assert.equal(nodes[1].step, 2);
  assert.deepEqual(nodes[1].replaces, ["draft"]);
  assert.equal(nodes[2].sourceSessionId, "source");
});

test("工具：cluster/gate/terminal 按产品口径填", () => {
  const running = toItem(entry("tool.dispatched", { name: "Read", arguments: { path: "a" } }, 2), chatViewPolicy);
  assert.equal((running as { cluster?: string }).cluster, MERGE.cluster);
  assert.equal((running as { gate?: number }).gate, MERGE.toolGate);
  assert.equal((running as { terminal?: boolean }).terminal, false);
  assert.equal((running as { status?: string }).status, "dispatched");

  const done = toItem(entry("tool.ended", { name: "Read", outcome: "completed", message: { content: "内容" } }, 3), chatViewPolicy);
  assert.equal((done as { terminal?: boolean }).terminal, true);
  assert.equal((done as { status?: string }).status, "completed");
});

test("思考参与合并，回答与用户消息不参与", () => {
  const thinking = toItem(entry("model.call.reasoning", { reasoning: "想" }, 2), chatViewPolicy);
  assert.equal((thinking as { cluster?: string }).cluster, MERGE.cluster);
  assert.equal((thinking as { gate?: number }).gate, MERGE.thinkingGate);
  assert.equal((thinking as { text?: string }).text, "想");
  assert.equal(toItem(entry("model.call.reasoning", { reasoning: "" }, 3), chatViewPolicy), null, "空思考不产出节点");

  const answer = toItem(entry("model.call.content", { content: "答" }, 4), chatViewPolicy);
  assert.equal((answer as { cluster?: string }).cluster, undefined);

  const user = toItem(entry("input.received", { messages: ["问"] }, 1), chatViewPolicy);
  assert.equal((user as { cluster?: string }).cluster, undefined);
});

test("一页历史 → 条目数组，顺序保持；展开某轮同样", () => {
  const page = {
    rev: 5,
    before: null,
    runs: [
      { run: entry("run", { title: "t", started_at: 1 }, 1), items: [entry("input.received", { messages: ["问"] }, 2)] },
      { run: entry("run", { outcome: "completed", ended_at: 9 }, 3), items: [entry("model.call.content", { content: "答" }, 4)] },
      { run: null, items: [entry("future.card", { nested: { preserved: true } }, 5, null)] },
    ],
  };
  const store = new ConversationStore("page");
  const sync = new TimelineSync(store, chatViewPolicy);
  sync.ingestPage(page as never);
  const items = store.state.nodes;
  // 投影顺序就是引擎坐标顺序：只有**唤醒这一轮**的那条输入（按 `trigger.request_id`
  // 配对）会在渲染时被提到执行卡上方；这份夹具没有 `request_id`，所以原样。
  assert.deepEqual(items.map((item) => item.key), ["run-1", "input.received-2", "run-3", "model.call.content-4", "future.card-5"]);
  assert.equal(items[4]?.kind, "future.card");
  assert.deepEqual(items[4]?.raw, { nested: { preserved: true } });
  assert.equal(items[4]?.runId, undefined);

  const detailStore = new ConversationStore("run");
  new TimelineSync(detailStore, chatViewPolicy).ingestRun({ rev: 9, run: entry("run", { title: "t" }, 1), items: [entry("tool.dispatched", { name: "X" }, 2)] });
  assert.equal(detailStore.state.nodes.length, 2);
});

test("适配后的节点能直接喂给骨架派生（工具 2 次成组）", () => {
  const store = new ConversationStore("derive");
  new TimelineSync(store, chatViewPolicy).ingestPage({
    rev: 1, before: null,
    runs: [{
      run: entry("run", { title: "t", started_at: 1 }, 1),
      items: [
        entry("model.call.reasoning", { text: "想" }, 2),
        entry("tool.ended", { name: "A", outcome: "ok" }, 3),
        entry("tool.ended", { name: "B", outcome: "ok" }, 4),
      ],
    }],
  } as never);
  const rows = deriveRows(store.state.nodes);
  assert.equal(rows[0].kind, "runBlock");
  const block = rows[0];
  assert.equal(block.kind === "runBlock" && block.rows[0].kind, "fold");
});

test("工具卡形态：内置工具各有定制卡（builtin），MCP/未知工具走通用卡（tool）", () => {
  // 判定统一查内置工具卡注册表（toolcards/registry.ts）：20 个内置工具
  // 一律 "builtin"（各自挂定制卡组件）；MCP 与未知名 "tool"（通用卡）。
  for (const name of ["Bash", "Write", "Edit", "Read", "List", "Glob", "Grep",
    "SwitchWorkspace", "ChangeDirectory", "CopyFile", "WaitMailbox", "Skill",
    "ShellTaskList", "ShellTaskKill",
    "DispatchSubagent", "SendSubagentMessage", "StopSubagent", "ListSubagents",
    "SubagentStatus", "SendParentMessage"]) {
    assert.equal(cardKindOf(name, ""), "builtin", name);
  }
  assert.equal(cardKindOf("mcp__web__search", ""), "tool");
  assert.equal(cardKindOf("some_new_tool", ""), "tool");
  // 退役契约：待办工具随引擎待办清单移除，不再是内置卡，回落到通用卡。
  assert.equal(cardKindOf("TodoWrite", ""), "tool");
  assert.equal(cardKindOf("TodoRead", ""), "tool");
});

test("显式产品策略同时控制正式与 live 卡片，不隐式套用聊天默认规则", () => {
  const policy = {
    ...chatViewPolicy,
    cardKindOf: () => "custom-business-card",
    layout: (items: readonly import("@anywhere-x/conversation-data").ConversationEntry[]) =>
      items.map(item => item.kind === "thinking" ? { ...item, cluster: "custom-process", gate: 9 } : item),
  };
  const stored = toItem(entry("tool.ended", { name: "Bash", outcome: "ok" }, 3), policy)!;
  const live = projectWithLive([], { rev: 1, items: {
    live: { key: "live", kind: "tool_call", run_id: "r1", step: 1, name: "Bash", call_id: "c", arguments: "{}", started_at: 1 },
  } } as never, policy)[0];
  for (const node of [stored, live]) {
    assert.equal(node.cardKind, "custom-business-card");
    assert.equal(node.cluster, undefined);
  }
  const thought = toItem(entry("model.call.reasoning", { reasoning: "想" }, 4), policy)!;
  assert.equal(thought.cluster, "custom-process");
  assert.equal(thought.gate, 9);
});

test("命令工具在参数流式生成时也保留可展开的部分命令", () => {
  const shell = toShellView({
    key: "live:bash", kind: "toolCall", name: "Bash", callId: "bash",
    arguments: '{"command":"printf hello', argumentsStreaming: true,
    status: "dispatched",
  } as never);
  assert.equal(shell.status, "preparing");
  assert.equal(shell.command, 'printf hello');
});

test("工具卡在参数生成时准备中，只被同一次模型调用的持久卡取代", () => {
  const key = "live:tool_call:reused";
  const live = { rev: 1, items: { [key]: {
    key, kind: "tool_call" as const, run_id: "r1", step: 2, name: "Read", call_id: "reused", arguments: "{", started_at: 1,
  } } };
  const previous = { ...entry("model.call.tool_call", { name: "Read", call_id: "reused", arguments: {} }, 1, "r0"),
    step: 2, replaces: [key] };
  const current = { ...entry("tool.dispatched", { name: "Read", call_id: "reused", arguments: { path: "note.txt" } }, 2),
    step: 2, replaces: [key] };
  const preparing = projectWithLive([previous], live, chatViewPolicy).find(node => node.key === key);
  assert.ok(preparing);
  assert.equal(toToolCallView(preparing).status, "preparing");
  assert.equal(toShellView({ ...preparing, name: "Bash" } as typeof preparing).status, "preparing");
  assert.equal(toFileView({ ...preparing, name: "Write" } as typeof preparing).status, "preparing");
  const after = projectWithLive([previous, current], live, chatViewPolicy);
  assert.equal(after.some(node => node.key === key), false);
  const running = after.find(node => node.key === current.entry_key);
  assert.ok(running);
  assert.equal(toToolCallView(running).status, "running");
  assert.deepEqual(running.replaces, [key]);
});
