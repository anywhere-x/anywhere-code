import { chatViewPolicy } from "../src/view/timelinePolicy.ts";
import assert from "node:assert/strict";
import test from "node:test";

import type { TimelineItem } from "@anywhere-x/engine-sdk";
import { pendingUserNodes, type PendingInboxRow } from "@anywhere-x/conversation-data";
import { inboxNodeKey } from "@anywhere-x/conversation-data";
import { projectEntries } from "./fixtures/chatProjection";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";

// 设计契约：未读用户消息的占位投影。
//
// 现场：消息进收件箱 → `docs.inbox` 快照立刻推下来，但这一轮 run 还没启动，
// 时间线上没有 `input.received` 卡，界面上什么都看不到。这里按收件箱补一条占位
// 用户气泡（`unread: true`）；消息被消费后真卡（同一个 `request_id`）出现，
// 占位就不再生成——视觉上就是"未读标记消失，位置不变"。
//
// 下面锁住五条边界：只认用户消息 / 机器投递不画 / 真卡已在不重复 / 缺编号不画 /
// 顺序与 seq 稳定。

/** 收件箱行（只给投影用得到的字段）。 */
function row(overrides: Partial<PendingInboxRow> = {}): PendingInboxRow {
  return {
    arrival: 1,
    kind: "user_message",
    content: "帮我看看这个报错",
    requestId: "req-1",
    ...overrides,
  };
}

/** 时间线节点（引擎条目形态的近似：这里只用到 kind / seq / requestId）。 */
function node(overrides: Partial<TimelineNode> = {}): TimelineNode {
  return { key: "run:1", rev: 1, kind: "run", seq: 1, idx: 0, ...overrides };
}

test("一条用户消息 → 一个 unread 占位节点（requestId / text / key 都对）", () => {
  const result = pendingUserNodes([row({ requestId: "req-abc", content: "开头一句" })], []);

  assert.equal(result.length, 1);
  const [placeholder] = result;
  assert.equal(placeholder.kind, "userMessage");
  // 键来自共享的拼装函数，不写字面量：断言字面量的后果是本轮真实发生过的
  //（一边 `pending:`、一边 `rq:`，测试也跟着错，闪了一整天没人发现）。
  assert.equal(placeholder.key, inboxNodeKey(1));
  assert.equal(placeholder.rev, 0);
  assert.equal(placeholder.idx, 0);
  assert.equal(placeholder.text, "开头一句");
  assert.equal(placeholder.requestId, "req-abc");
  assert.equal(placeholder.unread, true);
});

test("机器投递不生成用户气泡（子代理结果 / 后台进程 / 子代理消息）", () => {
  const result = pendingUserNodes([
    row({ kind: "subagent_result", requestId: "req-a", content: "子代理干完了" }),
    row({ kind: "background_process", requestId: "req-b", content: "进程退出码 0" }),
    row({ kind: "subagent_message", requestId: "req-c", content: "子代理问你一句" }),
  ], []);

  assert.deepEqual(result, []);
});

test("此前已读的同号用户消息不隐藏新入箱", () => {
  // 消费后的真卡：同一个 requestId，没带 unread
  const delivered = node({
    kind: "userMessage",
    key: "input.received:7",
    seq: 7,
    text: "帮我看看这个报错",
    requestId: "req-1",
  });

  assert.equal(pendingUserNodes([row({ requestId: "req-1" })], [delivered])[0]?.key, inboxNodeKey(1));
});

test("缺 request_id → 不生成（没有收口依据，等它被消费后正常出现）", () => {
  assert.deepEqual(pendingUserNodes([row({ requestId: null })], []), []);
});

test("正文为空（或只有空白）→ 不生成", () => {
  assert.deepEqual(pendingUserNodes([row({ content: "" })], []), []);
  assert.deepEqual(pendingUserNodes([row({ content: "   \n\t " })], []), []);
});

test("正文为空但有附件 → 仍生成占位，附件透传到节点", () => {
  // 纯图片消息：附件就是内容，发送瞬间也要看得见（缩略图在渲染层分拣）。
  const attachments = [
    { device_id: "local", path: "/media/1-a.png", mime_type: "image/png", filename: "a.png", size: 9 },
  ];
  const result = pendingUserNodes([row({ content: "", attachments })], []);
  assert.equal(result.length, 1);
  assert.deepEqual(
    (result[0] as { attachments?: unknown[] }).attachments,
    attachments,
  );
});

test("带附件的消息：占位节点透传附件（与消费后真卡同一渲染路径）", () => {
  const attachments = [
    { device_id: "local", path: "/media/1-b.png", mime_type: "image/png", filename: "b.png", size: 9 },
    { device_id: "local", path: "/tmp/c.txt", filename: "c.txt" },
  ];
  const result = pendingUserNodes([row({ content: "看这两张", attachments })], []);
  assert.equal(result.length, 1);
  assert.deepEqual(
    (result[0] as { attachments?: unknown[] }).attachments,
    attachments,
  );
});

test("两条消息按 arrival 升序；seq 固定大基数，不随真实节点抖动", () => {
  const nodes: TimelineNode[] = [
    node({ key: "input.received:3", kind: "userMessage", seq: 3, text: "早先那句", requestId: "req-old" }),
    node({ key: "run:9", kind: "run", seq: 9 }),
    node({ key: "tool:abc", kind: "toolCall", seq: 12 }),
  ];

  // 收件箱里的顺序故意与 arrival 相反：排序只看 arrival
  const result = pendingUserNodes([
    row({ arrival: 200, requestId: "req-late", content: "后发" }),
    row({ arrival: 100, requestId: "req-early", content: "先发" }),
  ], nodes);

  assert.deepEqual(result.map((item) => item.text), ["先发", "后发"]);
  // 顺序按 arrival，坐标只保证"排在所有真节点之后"。它是常量基数 + 序号：
  // 跟着"当前最大 seq"走的话，每来一个新条目未读气泡就会被重画一次。
  const [first, second] = result;
  assert.equal(Number(second.seq) - Number(first.seq), 1, "同批内按 arrival 递增");
  const maxExisting = Math.max(...nodes.map((item) => Number(item.seq)));
  for (const item of result) assert.ok(Number(item.seq) > maxExisting);
  // 真实节点长大也不影响占位坐标
  const grown = pendingUserNodes(
    [row({ arrival: 100, requestId: "req-early", content: "先发" }),
     row({ arrival: 200, requestId: "req-late", content: "后发" })],
    [...nodes, node({ key: "tool:zzz", kind: "toolCall", seq: 999 })],
  );
  assert.deepEqual(grown.map((item) => item.seq), result.map((item) => item.seq));
});

test("纯函数：同样输入同样输出（不依赖时钟，也不依赖当前时间的光标）", () => {
  const first = pendingUserNodes([row({ requestId: "req-1" })], []);
  const second = pendingUserNodes([row({ requestId: "req-1" })], []);
  assert.deepEqual(first, second);
});

test("收件箱里同一条消息出现两次 → 只画一条", () => {
  const result = pendingUserNodes([
    row({ requestId: "req-1", arrival: 5 }),
    row({ requestId: "req-1", arrival: 5 }),
  ], []);

  assert.equal(result.length, 1);
  assert.equal(result[0].key, "inbox:5");
});

test("无效到达序号无法声明待处理卡身份", () => {
  const result = pendingUserNodes([
    row({ arrival: Number.NaN, requestId: "req-a", content: "第一条" }),
    row({ arrival: Number.NaN, requestId: "req-b", content: "第二条" }),
  ], []);

  assert.deepEqual(result, []);
});

test("真卡显式接替同一次入箱的气泡", () => {
  // 这是这条链路上断过两次的约定：占位键与消费后 `input.received` 的节点键
  // 只要不一致，`reconcile` 就只能"删一行 + 加一行"，播离场/入场动效——
  // 用户看到的就是"消息消失又出现"。两边都从 `request_id` 取值即可对齐。
  const requestId = "req-same";
  const placeholder = pendingUserNodes(
    [{ arrival: 1, kind: "user_message", content: "执行 date", requestId }],
    [],
  );
  const delivered = projectEntries([{
    seq: 273, idx: 0, entry_key: "card:273", last_seq: 273, rev: 1, run_id: "r-1", step: 1,
    kind: "input.received",
    payload: {
      messages: [{ role: "user", content: "执行 date" }],
      kind: "user_message", source: "inbox", title: "执行 date", wake: true,
      request_id: requestId,
      inbox_arrival: 1,
    },
  } as unknown as TimelineItem], chatViewPolicy);
  const realCard = delivered.find((node) => node.kind === "userMessage");
  assert.ok(realCard, "真卡应当投影成用户消息节点");
  assert.equal(realCard.key, "card:273");
  assert.deepEqual(realCard.replaces, [placeholder[0]?.key]);
  assert.equal((realCard as { requestId?: string }).requestId, requestId);
});

test("真卡已在时不再生成占位（收口）", () => {
  const requestId = "req-done";
  const delivered = projectEntries([{
    seq: 9, idx: 0, entry_key: "card:9", last_seq: 9, rev: 1, run_id: "r-9", step: 1,
    kind: "input.received",
    payload: {
      messages: [{ role: "user", content: "早就在了" }],
      kind: "user_message", source: "inbox", title: "早就在了", wake: true,
      request_id: requestId,
      inbox_arrival: 1,
    },
  } as unknown as TimelineItem], chatViewPolicy);
  assert.deepEqual(
    pendingUserNodes([{ arrival: 1, kind: "user_message", content: "早就在了", requestId }], delivered),
    [],
  );
});
