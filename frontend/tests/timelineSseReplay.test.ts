import { chatViewPolicy } from "../src/view/timelinePolicy.ts";
/**
 * 实时整合 = 刷新后的时间线：用一份真实录制的事件流回放，锁住"执行结束后
 * store 与历史投影完全相同"（plan_04：live 是文档操作，条目带 replaces）。
 *
 * 夹具保留 `product-timeline-mix` 的录制内容。模型首个思考和正文片段按当前
 * Rust 事件格式从带正文的 put 开始。这里只读夹具，不起服务。
 *
 * live 帧按消费方规则（SDK `applyLiveOp` 同一语义）应用成 live 文档，再交给
 * `TimelineSync.setLive`；docs 帧的条目按 rev 合并。期望值不经过同步层：最终
 * 整页 + 每次执行展开的条目按 `entry_key` 去重后走 `projectEntries`，执行卡
 * 标为过程已取全。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { applyLiveOp, emptyLiveDocument, type LiveDocument, type LiveEvent, type TimelineItem } from "@anywhere-x/engine-sdk/browser";
import { TimelineSync } from "../src/composables/timelineSync.ts";

// 状态类条目（与连接器 NOTICE_KINDS 同一集合；测试自持一份防循环依赖）
const NOTICE_KINDS = new Set(["model_retry_wait", "mcp_prepare", "compaction"]);
import { deriveRows } from "@anywhere-x/conversation-skeleton";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";
import { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { pageEntries, projectEntries, runEntries } from "./fixtures/chatProjection";
import fixture from "./fixtures/timeline-sse-mix.json";

type Frame = { event: string; data: Record<string, unknown> };

const frames = fixture.frames as Frame[];
const finalPage = fixture.final.page as never;
const finalRuns = Object.values(fixture.final.runs) as never[];

function expectedNodes(): TimelineNode[] {
  const latest = new Map<string, TimelineItem>();
  for (const entry of [...pageEntries(finalPage), ...finalRuns.flatMap((run) => runEntries(run))]) {
    const current = latest.get(entry.entry_key);
    if (!current || current.rev < entry.rev) latest.set(entry.entry_key, entry);
  }
  return projectEntries(latest.values(), chatViewPolicy).map((node) =>
    node.kind === "run" ? ({ ...node, loadState: "complete" } as TimelineNode) : node);
}

/** 渲染只按 `key@rev` 认变化；一致性比的是内容，去掉 rev。 */
function withoutRev(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutRev);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "rev").map(([key, each]) => [key, withoutRev(each)]));
  }
  return value;
}

/**
 * 回放器：docs 帧进条目表；live 帧按消费方规则应用成 live 文档（与 SDK
 * `applyLiveOp` 同一语义），整份交给 `TimelineSync.setLive`。开屏 docs 带
 * live 快照时整份替换。
 */
class Player {
  readonly sync: TimelineSync;
  live: LiveDocument = emptyLiveDocument();

  constructor() {
    this.sync = new TimelineSync(new ConversationStore("replay"), chatViewPolicy);
    this.sync.ingestPage(fixture.initial as never);
  }

  feed(sequence: Frame[], check?: (player: Player, at: number) => void): void {
    sequence.forEach((frame, at) => {
      this.apply(frame);
      check?.(this, at);
    });
  }

  private apply(frame: Frame): void {
    if (frame.event === "docs") {
      const snapshot = frame.data.live as LiveDocument | undefined;
      if (snapshot) this.live = { rev: snapshot.rev, items: { ...snapshot.items } };
      this.sync.docs(frame.data, { kind: "incremental" });
      this.sync.setLive(this.live);
    } else if (frame.event === "live") {
      const result = applyLiveOp(this.live, frame.data as unknown as LiveEvent);
      if (result.applied) this.live = result.doc;
      this.sync.setLive(this.live);
    }
  }

  /** 直接注入一份 live 文档（迟到帧用例）。 */
  setLive(doc: LiveDocument): void {
    this.live = doc;
    this.sync.setLive(doc);
  }
}

/** 首屏自动补过程：过程还没取全的已结束执行，按展开接口补一次。 */
function expandSummaries(player: Player): void {
  for (const node of player.sync.store.state.nodes) {
    const run = node as { kind: string; runId?: string; loadState?: string };
    if (run.kind !== "run" || run.loadState !== "summary") continue;
    const hit = finalRuns.find((each) => (each as { run: { entry_key: string } }).run.entry_key === run.runId);
    if (hit) player.sync.ingestRun(hit);
  }
}

function assertMatchesTimeline(player: Player, label: string): void {
  // 普通 docs 不声明历史取全；按真实 run_id 详情夹具补读后再比较完整历史。
  expandSummaries(player);
  const actual = player.sync.store.state.nodes;
  const expected = expectedNodes();
  assert.deepEqual(withoutRev(actual), withoutRev(expected), `${label}：节点与历史投影不一致`);
  assert.deepEqual(withoutRev(deriveRows(actual)), withoutRev(deriveRows(expected)), `${label}：渲染行与历史投影不一致`);
}

/**
 * 任何时刻都不能出现同一步的两份正文/思考，也不能有空思考；
 * 执行块把 `pin` 行单独画在块尾，所以 pin 行必须本来就在块尾。
 */
function assertNoDuplicates(player: Player, at: number): void {
  for (const row of deriveRows(player.sync.store.state.nodes)) {
    if (row.kind !== "runBlock") continue;
    const entries = player.sync.store.state.nodes.filter(node => node.runKey === row.key);
    const pinned = entries.filter(node => node.pin);
    assert.ok(pinned.length <= 1, `第 ${at} 帧后 ${row.key} 出现多个可见正文`);
    if (pinned.length) {
      assert.equal(pinned[0].key, entries.at(-1)?.key, `第 ${at} 帧后提取的回答原本不在执行末尾`);
    }
  }
  const seen = new Set<string>();
  for (const node of player.sync.store.state.nodes) {
    const { runKey, step, text } = node as { runKey?: string; step?: number; text?: string };
    if (node.kind !== "answer" && node.kind !== "thinking") continue;
    if (node.kind === "thinking" && !node.drafting) assert.ok(text?.trim(), `第 ${at} 帧后出现空思考 ${node.key}`);
    const slot = `${runKey}:${step}:${node.kind}`;
    assert.ok(!seen.has(slot), `第 ${at} 帧后 ${slot} 出现两份`);
    seen.add(slot);
  }
}

test("夹具覆盖了各个阶段", () => {
  const liveOps = new Set(frames.filter((frame) => frame.event === "live").map((frame) => frame.data.op));
  for (const op of ["put", "append", "patch", "remove"]) {
    assert.ok(liveOps.has(op), `缺少 live op:${op}`);
  }
  const putKinds = new Set(frames
    .filter((frame) => frame.event === "live" && frame.data.op === "put")
    .map((frame) => (frame.data.item as { kind: string }).kind));
  for (const kind of ["thinking", "text", "tool_call", "tool_output", "model_attempt", "model_retry_wait"]) {
    assert.ok(putKinds.has(kind), `缺少 live put:${kind}`);
  }
  const entries = finalRuns.flatMap((run) => runEntries(run));
  assert.equal(finalRuns.length, 2);
  assert.ok(entries.some((entry) => entry.kind === "tool.ended" && entry.payload.outcome === "failed"), "缺少失败的工具");
  assert.ok(entries.some((entry) => entry.kind === "tool.ended" && entry.payload.outcome === "completed"), "缺少成功的工具");
  assert.ok(entries.filter((entry) => entry.kind === "input.received").length >= 3, "缺少执行中插话");
  // 条目带条目级 replaces（引擎读出时提升）
  assert.ok(entries.some((entry) => (entry.replaces ?? []).length > 0), "缺少带 replaces 的条目");
});

test("整段回放：执行结束后与历史投影一致，过程中不重复", () => {
  const player = new Player();
  player.feed(frames, assertNoDuplicates);
  assertMatchesTimeline(player, "整段回放");
});

test("详情补齐后刷新：一个节点都不变（rev 也不动）", () => {
  const player = new Player();
  player.feed(frames);
  expandSummaries(player);
  const before = JSON.stringify(player.sync.store.state.nodes);
  player.sync.ingestPage(finalPage);
  for (const run of finalRuns) player.sync.ingestRun(run);
  assert.equal(JSON.stringify(player.sync.store.state.nodes), before);
});

test("每一帧重复投递两次", () => {
  const player = new Player();
  player.feed(frames.flatMap((frame) => [frame, frame]), assertNoDuplicates);
  assertMatchesTimeline(player, "重复投递");
});

test("断线续传：任意位置断开后从更早几帧重放", () => {
  for (let cut = 1; cut < frames.length; cut += 1) {
    const player = new Player();
    player.feed([...frames.slice(0, cut), ...frames.slice(Math.max(0, cut - 6))], assertNoDuplicates);
    assertMatchesTimeline(player, `在第 ${cut} 帧断开`);
  }
});

test("中途打开页面：开屏快照加其后事件与连续消费一致", () => {
  // The engine's live snapshot enumerates item keys, not the order of put events.
  const modelOrder = (player: Player) => player.sync.store.state.nodes
    .filter(node => node.kind === "thinking" || node.kind === "answer")
    .map(node => ({ key: node.key, runKey: node.runKey, step: node.step, kind: node.kind }));
  let sawAnswerBeforeThinkingInSnapshot = false;
  for (let join = 0; join <= frames.length; join += 1) {
    const continuous = new Player();
    continuous.feed(frames.slice(0, join));
    const keys = Object.keys(continuous.live.items).sort();
    const snapshot: LiveDocument = {
      rev: continuous.live.rev,
      items: Object.fromEntries(keys.map(key => [key, continuous.live.items[key]])),
    };
    const seenAnswers = new Set<string>();
    for (const item of Object.values(snapshot.items)) {
      const scope = JSON.stringify([item.run_id, item.step]);
      if (item.kind === "text") seenAnswers.add(scope);
      if (item.kind === "thinking" && seenAnswers.has(scope)) sawAnswerBeforeThinkingInSnapshot = true;
    }

    const rejoined = new Player();
    // 开屏：之前的条目一次到齐（docs 帧的 timeline 合并）+ live 快照
    const before = frames.slice(0, join).filter((frame) => frame.event === "docs");
    const merged = before.flatMap((frame) => (frame.data.timeline as TimelineItem[] | undefined) ?? []);
    rejoined.sync.docs({ rev: 0, timeline: merged }, { kind: "incremental" });
    rejoined.setLive(snapshot);
    assert.deepEqual(modelOrder(rejoined), modelOrder(continuous), `第 ${join} 帧打开时思考和回答顺序不同`);
    rejoined.feed(frames.slice(join), assertNoDuplicates);
    expandSummaries(rejoined);
    assertMatchesTimeline(rejoined, `第 ${join} 帧打开`);
  }
  assert.ok(sawAnswerBeforeThinkingInSnapshot, "快照未覆盖同一步内回答先于思考");
});

test("live 帧整体晚到：不产生重复行", () => {
  // 极端乱序（所有 docs 先、所有 live 后）引擎不会产生——服务端按开屏 rev
  // 丢弃过期 live 事件。这里只验一条：无论顺序如何，同一内容不出现两份
  // （行去重由 key + replaces 保证，与到达顺序无关）。
  const player = new Player();
  const docs = frames.filter((frame) => frame.event === "docs");
  const live = frames.filter((frame) => frame.event === "live");
  player.feed([...docs, ...live], assertNoDuplicates);
});

test("执行结束后 live 文档为空：迟到的条目不出现", () => {
  const player = new Player();
  player.feed(frames);
  // 执行结束后引擎已删除该执行全部条目：live 文档里没有这次执行的东西。
  // 这里模拟"消费方手上只有空文档"的迟到帧——按 rev 去重，一概不应用。
  const stale = emptyLiveDocument();
  player.setLive(stale);
  assertMatchesTimeline(player, "迟到的新一步");
});

test("一帧 live 都没收到", () => {
  const player = new Player();
  player.feed(frames.filter((frame) => frame.event === "docs"));
  assertMatchesTimeline(player, "只有 docs");
});

test("瞬时状态：每条 live 状态条目恰好一行（引擎定生死）", () => {
  const player = new Player();
  const noticeKeys = () => player.sync.store.state.nodes
    .filter((node) => node.kind === "notice").map((node) => node.key).sort();
  frames.forEach((frame, at) => {
    player.feed([frame]);
    // 状态行按引擎声明的类别、条目键和开始时间投影。
    const wanted = Object.values(player.live.items)
      .filter((item) => NOTICE_KINDS.has(item.kind))
      .map((item) => `${item.key}@${item.started_at}`).sort();
    assert.deepEqual(noticeKeys(), wanted, `第 ${at} 帧后通知与 live 文档不一致`);
  });
});

test("实时阶段：片段先出现，权威条目到了就被取代", () => {
  const player = new Player();
  const nodeOf = (key: string) => player.sync.store.state.nodes.find((node) => node.key === key) as
    (TimelineNode & { text?: string; result?: string; streaming?: boolean }) | undefined;
  const firstDocsWith = (key: string) => frames.findIndex((frame) => frame.event === "docs"
    && ((frame.data.timeline as TimelineItem[] | undefined) ?? []).some((entry) => entry.entry_key === key));

  const answerAt = firstDocsWith("card:7");
  player.feed(frames.slice(0, answerAt));
  const run = String((frames[answerAt].data.timeline as TimelineItem[])[0].run_id);
  // 块2（"，再读文件。"）在权威条目落库后被 replaces remove 无害丢弃：
  // live 上可见的是首块（合批窗口内的后续块随 remove 一起消失）。
  assert.equal(nodeOf(`live:${run}:1:text`)?.text, "我先列目录");
  const thinking = player.sync.store.state.nodes.find(node => node.kind === "thinking"
    && node.runKey === run && node.step === 1);
  assert.equal(thinking?.text, "先看看工作区里有什么");
  // 权威条目还没到：工具调用以 live 条目出现（键是 live key）
  assert.equal(nodeOf("live:tool_call:c1")?.kind, "toolCall");

  player.feed(frames.slice(answerAt, answerAt + 1));
  // 权威条目到了：live 条目被 replaces 遮住，同一位置是落库的卡
  assert.equal(nodeOf(`live:${run}:1:text`), undefined);
  assert.equal(nodeOf("card:7")?.text, "我先列目录，再读文件。");

  const endedAt = frames.findIndex((frame) => frame.event === "docs"
    && ((frame.data.timeline as TimelineItem[] | undefined) ?? []).some((entry) => entry.entry_key === "tool:c1" && entry.kind === "tool.ended"));
  player.feed(frames.slice(answerAt + 1, endedAt));
  assert.equal(nodeOf("tool:c1")?.result, "one\ntwo\na.txt\n");
  player.feed(frames.slice(endedAt, endedAt + 1));
  assert.equal((nodeOf("tool:c1") as { status?: string })?.status, "completed");
});

test("状态通知：引擎留下几条就画几条（不在前端合并）", () => {
  // 构造性用例（不依赖录制的正常路径）：live 文档里同时存在两条
  // model_attempt（不同步号）——引擎某条路径漏删时会这样。
  // 产品约束：一个执行同一时刻只可能有一个尝试，通知至多一行。
  const player = new Player();
  const feed = (event: Record<string, unknown>) => {
    const result = applyLiveOp(player.live, event as never);
    if (result.applied) {
      player.live = result.doc;
      player.sync.setLive(result.doc);
    }
  };
  player.sync.docs({ rev: 1, timeline: [{ entry_key: "r1", rev: 1, seq: 1, idx: 0,
    kind: "run", run_id: "r1", step: 0,
    payload: { title: "跑", trigger: { kind: "user_message" }, started_at: 1 } }] }, { kind: "incremental" });
  feed({ rev: 1, op: "put", item: {
    key: "live:r1:1:retry", run_id: "r1", step: 1, kind: "model_retry_wait",
    started_at: 10, attempt: 1, remaining_s: 5 } });
  feed({ rev: 2, op: "put", item: {
    key: "live:r1:2:retry", run_id: "r1", step: 2, kind: "model_retry_wait",
    started_at: 20, attempt: 1, remaining_s: 5 } });
  const attempts = player.sync.store.state.nodes
    .filter((node) => node.kind === "notice" && (node as { noticeKind?: string }).noticeKind === "model_retry_wait");
  assert.equal(attempts.length, 2, "文档里有两条就画两行——合并是引擎的责任，不是投影的");
});

test("MCP 初始化按执行合为一行，数量更新保持身份且最后一个结束后消失", () => {
  const player = new Player();
  const feed = (event: Record<string, unknown>) => {
    const result = applyLiveOp(player.live, event as never);
    if (result.applied) {
      player.live = result.doc;
      player.sync.setLive(result.doc);
    }
  };
  player.sync.docs({ rev: 1, timeline: [{ entry_key: "r1", rev: 1, seq: 1, idx: 0,
    kind: "run", run_id: "r1", step: 0,
    payload: { title: "跑", trigger: { kind: "user_message" }, started_at: 1 } }] }, { kind: "incremental" });
  for (const [index, name] of ["docs", "fs", "web"].entries()) {
    feed({ rev: index + 1, op: "put", item: {
      key: `live:r1:mcp:${name}`, run_id: "r1", step: 0, kind: "mcp_prepare",
      started_at: index + 1, name, label: `正在连接 ${name}` } });
  }
  const notices = player.sync.store.state.nodes.filter((node) => node.kind === "notice");
  assert.equal(notices.length, 1, "三个源同时准备只占一行");
  assert.equal(notices[0].title, "MCP 初始化 · 正在连接 3 个服务");
  assert.equal(notices[0].cluster, undefined, "初始化状态不参与过程折叠");
  assert.equal(notices[0].terminal, false);
  assert.equal(notices[0].detail, "docs\nfs\nweb");
  const key = notices[0].key;
  // 逐个结束：移除即消失
  const result = applyLiveOp(player.live, { rev: 9, op: "remove", keys: ["live:r1:mcp:fs"] } as never);
  if (result.applied) { player.live = result.doc; player.sync.setLive(result.doc); }
  const remaining = player.sync.store.state.nodes.filter((node) => node.kind === "notice");
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].key, key);
  assert.equal(remaining[0].title, "MCP 初始化 · 正在连接 2 个服务");
  assert.equal(remaining[0].detail, "docs\nweb");
  const finished = applyLiveOp(player.live, { rev: 10, op: "remove", keys: ["live:r1:mcp:docs", "live:r1:mcp:web"] } as never);
  if (finished.applied) player.sync.setLive(finished.doc);
  assert.equal(player.sync.store.state.nodes.filter((node) => node.kind === "notice").length, 0);
});

test("状态通知：孤儿条目照实显示（清理是引擎的责任）", () => {
  // 引擎清理漏了（或历史数据里）旧执行留下的 model_attempt：它所属的
  // 执行卡不在当前投影里。投影层不判断该不该显示——照实画出来，
  // 让问题暴露在源头；"看不见"由引擎的 remove_run / clear 保证。
  const player = new Player();
  // 当前页只有 r2 的执行卡
  player.sync.docs({ rev: 1, timeline: [{ entry_key: "r2", rev: 1, seq: 1, idx: 0,
    kind: "run", run_id: "r2", step: 0,
    payload: { title: "当前", trigger: { kind: "user_message" }, started_at: 2 } }] }, { kind: "incremental" });
  const feed = (event: Record<string, unknown>) => {
    const result = applyLiveOp(player.live, event as never);
    if (result.applied) {
      player.live = result.doc;
      player.sync.setLive(result.doc);
    }
  };
  feed({ rev: 1, op: "put", item: { key: "live:r1:5:retry", run_id: "r1", step: 5,
    kind: "model_retry_wait", started_at: 1, attempt: 1, remaining_s: 3 } });   // 孤儿
  feed({ rev: 2, op: "put", item: { key: "live:r2:1:retry", run_id: "r2", step: 1,
    kind: "model_retry_wait", started_at: 2, attempt: 1, remaining_s: 3 } });   // 当前
  const notices = player.sync.store.state.nodes.filter((node) => node.kind === "notice");
  assert.equal(notices.length, 2, "引擎留下的两条都照实显示");
});

test("最终回答标记：执行结束时最后一条是模型文字才 pin", () => {
  const base = (runId: string, outcome?: string) => ({
    entry_key: runId, rev: 1, seq: 1, idx: 0, kind: "run", run_id: runId, step: 0,
    payload: { title: "跑", trigger: { kind: "user_message" }, started_at: 1, ...(outcome ? { outcome } : {}) },
  });
  const item = (key: string, kind: string, runId: string, seq: number) => ({
    entry_key: key, rev: seq, seq, idx: 0, kind, run_id: runId, step: 1,
    payload: kind.includes("content") ? { content: "字" }
      : kind.includes("tool") ? { call_id: "c1", name: "Bash", outcome: "completed" }
      : { messages: [{ role: "user", content: "问" }] },
    replaces: [],
  });
  const pinOf = (entries: unknown[]) => {
    const sync = new TimelineSync(new ConversationStore("pin"), chatViewPolicy);
    sync.docs({ rev: 9, timeline: entries as never }, { kind: "incremental" });
    return sync.store.state.nodes.filter((node) => (node as { pin?: boolean }).pin).map((node) => node.key);
  };
  // ① 结束 + 最后一条是文字 → pin
  assert.deepEqual(
    pinOf([base("r1", "completed"), item("card:2", "input.received", "r1", 2), item("card:5", "model.call.content", "r1", 5)]),
    ["card:5"],
  );
  // ② 结束 + 最后一条是工具卡 → 不 pin（中断/纯工具收尾没有最终回答）
  assert.deepEqual(
    pinOf([base("r1", "interrupted"), item("card:2", "input.received", "r1", 2), item("tool:c1", "tool.ended", "r1", 5)]),
    [],
  );
  // ③ 进行中 + 最后一条是文字 → 不 pin（那只是某步旁白）
  assert.deepEqual(
    pinOf([base("r1"), item("card:2", "input.received", "r1", 2), item("card:5", "model.call.content", "r1", 5)]),
    [],
  );
});
