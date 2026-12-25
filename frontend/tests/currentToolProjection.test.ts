import assert from "node:assert/strict";
import test from "node:test";
import type { TimelineItem } from "@anywhere-x/engine-sdk";
import { deriveRows } from "@anywhere-x/conversation-skeleton";
import { toItem } from "./fixtures/chatProjection";
import { chatViewPolicy } from "../src/view/timelinePolicy.ts";
import { toFileView, toShellView, toToolCallView } from "../src/view/contentAdapter.ts";
import { explorationCounts } from "../src/view/panelViews.ts";
import { noticeView } from "../src/view/entryViews.ts";
import { setLocale } from "../src/composables/useLocale.ts";
import type { NoticeItem } from "../src/view/items.ts";

const entry = (payload: Record<string, unknown>, kind = "tool.ended"): TimelineItem => ({
  entry_key: "tool:current", rev: 2, seq: 3, idx: 0, last_seq: 3, run_id: "run", step: 1,
  kind, payload,
});

for (const outcome of ["completed", "failed", "denied", "interrupted"]) {
  test(`current engine ${outcome} survives connector and all existing card adapters`, () => {
    const node = toItem(entry({ name: "Write", call_id: "current", outcome,
      arguments: { path: "/tmp/a.txt", content: "planned\n" },
      message: { role: "tool", content: `${outcome}: actual engine reason`, outcome,
        is_error: outcome !== "completed", execution_time_ms: 240001 },
      approval_request: { block_id: "old-approval" },
    }), chatViewPolicy)!;
    assert.equal(node.terminal, true);
    assert.equal(node.status, outcome);
    for (const adapt of [toFileView, toShellView, toToolCallView]) {
      const card = adapt(node);
      assert.equal(card.status, outcome === "completed" ? "done" : outcome === "interrupted" ? "interrupted" : "error");
      assert.equal(card.approval, null, "settled calls cannot expose stale approval controls");
      assert.equal(card.result ?? card.output, `${outcome}: actual engine reason`);
    }
    const file = toFileView(node);
    assert.equal(file.applicationState, outcome === "completed" ? "applied" : outcome === "interrupted" ? "unknown" : "failed");
    assert.equal(toShellView(node).executionTimeMs, 240001);
    assert.equal(toToolCallView(node).executionTimeMs, 240001);
  });
}

test("current declarations and image attachments reach product cards without text inference", () => {
  const attachments = [{ device_id: "remote-child", path: "/data/media/a #图.png", mime_type: "image/png", filename: "a.png" }];
  const node = toItem(entry({ name: "Read", outcome: "completed", message: { content: "image reference", attachments },
    child_agent_id: "child-authority", background_process: { process_id: "p", device_id: "remote-child", reason: "budget" },
  }), chatViewPolicy)!;
  assert.deepEqual(toToolCallView(node).attachments, attachments);
  assert.equal(toToolCallView(node).childAgentId, "child-authority");
  assert.equal(toShellView(node).backgrounded, true);
  const textOnly = toItem(entry({ name: "Bash", outcome: "completed", message: { content: "后台运行 进程 p" } }), chatViewPolicy)!;
  assert.equal(toShellView(textOnly).backgrounded, false);
});

for (const outcome of ["completed", "failed", "interrupted"]) {
  test(`current compaction ${outcome} shows the outcome and summary without its trigger`, () => {
    const node = toItem(entry({ outcome, trigger: "manual", summary: outcome === "completed" ? "真实摘要正文" : null }, "context.compaction"), chatViewPolicy)!;
    const view = noticeView(node as NoticeItem);
    assert.match(view.title, new RegExp(outcome === "completed" ? "完成" : outcome === "failed" ? "失败" : "中断"));
    assert.equal(node.trigger, "manual");
    assert.equal(view.detail, outcome === "completed" ? "真实摘要正文" : "");
  });
}

test("skipped compaction uses the active locale for current and legacy receipts", () => {
  const englishTitle = "Context fits within the reserve budget. Compaction was skipped.";
  try {
    for (const reason of [englishTitle, "数据量太小，未执行压缩", undefined]) {
      const node = toItem(entry({
        outcome: "skipped", trigger: "manual", request_id: "compact-original",
        ...(reason === undefined ? {} : { reason }),
      }, "context.compaction"), chatViewPolicy)!;
      assert.equal(node.key, "tool:current");

      setLocale("zh-CN");
      const view = noticeView(node as NoticeItem);
      assert.equal(view.title, "上下文未超出预留预算，已跳过压缩。");
      assert.equal(node.trigger, "manual");
      assert.equal(view.detail, "");
      assert.equal(view.summary, "");
      assert.equal(view.compactionReason, reason);

      setLocale("en");
      assert.equal(noticeView(node as NoticeItem).title, englishTitle);
    }
  } finally {
    setLocale("zh-CN");
  }
});

test("adjacent dispatch, follow-ups, and both child notifications use one fold and keep their original cards", () => {
  const project = (key: string, seq: number, kind: string, payload: Record<string, unknown>) =>
    toItem({ ...entry(payload, kind), entry_key: key, seq, last_seq: seq, run_id: null }, chatViewPolicy)!;
  const tool = (key: string, seq: number, name: string, outcome: string | null = "completed") =>
    project(key, seq, outcome ? "tool.ended" : "tool.dispatched", { call_id: key, name, outcome });
  const notice = (key: string, seq: number, kind: string) =>
    project(key, seq, "inbox.message", { kind, title: key, content: `${key} body`, origin: { agent_id: "child" } });
  const dispatch = tool("dispatch", 2, "DispatchSubagent");
  const checkpoint = project("thinking", 3, "model.call.reasoning", { reasoning: "Waiting for context" });
  const progress = notice("progress", 4, "subagent_message");
  const followUp = tool("follow-up", 5, "SendSubagentMessage");
  const done = notice("done", 6, "subagent_result");
  const read = tool("read", 7, "Read");
  const bash = tool("bash", 8, "Bash");
  const nextSend = tool("next-send", 9, "SendSubagentMessage");
  const rows = deriveRows([dispatch, checkpoint, progress, followUp, done, read, bash, nextSend]);
  assert.deepEqual(rows.map(row => row.kind), ["fold", "fold", "single"]);
  const [interactions, work] = rows;
  assert.ok(interactions.kind === "fold" && work.kind === "fold");
  assert.equal(interactions.cluster, "subagent");
  assert.deepEqual(interactions.items, [dispatch, checkpoint, progress, followUp, done]);
  assert.equal(progress.detail, "progress body");
  assert.equal(done.detail, "done body");
  assert.equal(work.cluster, "process");
  assert.deepEqual(work.items, [read, bash]);
  assert.equal(deriveRows([dispatch, progress])[0].kind, "fold", "different card kinds count together");
  assert.equal(deriveRows([progress, done])[0].kind, "fold");
  assert.deepEqual(explorationCounts([progress, done]), [
    { label: "中途汇报", count: 1 }, { label: "最终答复", count: 1 },
  ]);
  const pending = tool("pending", 7, "SendSubagentMessage", null);
  const liveRows = deriveRows([dispatch, progress, pending, done]);
  assert.deepEqual(liveRows.map(row => row.kind), ["fold", "single", "single"]);
});
