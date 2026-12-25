import assert from "node:assert/strict";
import test from "node:test";
import type { LiveItem } from "@anywhere-x/engine-sdk";
import { projectWithLive } from "./fixtures/chatProjection";
import { chatViewPolicy } from "../src/view/timelinePolicy";
import { setLocale } from "../src/composables/useLocale";

setLocale("zh-CN");

const policy = chatViewPolicy;

test("重试等待：按 attempt 与剩余秒出句子（引擎每秒 patch 剩余秒，行原地更新）", () => {
  assert.equal(
    policy.noticeTitleOf({ key: "k", kind: "model_retry_wait", run_id: "r", step: 1, started_at: 1, label: "", attempt: 1, remaining_s: 5 }),
    "重试中，第 2 次，还剩 5 秒",
  );
  assert.equal(
    policy.noticeTitleOf({ key: "k", kind: "model_retry_wait", run_id: "r", step: 1, started_at: 1, label: "", attempt: 3, remaining_s: 1 }),
    "重试中，第 4 次，还剩 1 秒",
  );
});

test("工具源准备与压缩上下文：按 kind 出句子，源名是引擎给的 name", () => {
  assert.equal(
    policy.noticeTitleOf({ key: "k", kind: "mcp_prepare", run_id: "r", step: 0, started_at: 1, label: "", name: "docs" }),
    "正在连接 docs",
  );
  assert.equal(
    policy.noticeTitleOf({ key: "k", kind: "compaction", run_id: "r", step: 1, started_at: 1, label: "" }),
    "正在整理上下文",
  );
});

test("构思和流式思考跨独立帧共享一个骨架条目", () => {
  const attempt: LiveItem = {
    key: "live:r1:1:attempt",
    kind: "model_attempt",
    run_id: "r1",
    step: 1,
    started_at: 1,
    attempt: 1,
    label: "",
  };
  const pending = projectWithLive([], { rev: 1, items: { [attempt.key]: attempt } }, policy);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, "thinking");
  assert.equal(pending[0].drafting, true);

  const thinking = {
    ...attempt, key: "live:r1:1:thinking", kind: "thinking", text: "首个片段",
    stats: { first_token_ms: 12, output_tokens: 1, tokens_per_s: 3, estimated: true },
    ended_at: null,
  } satisfies LiveItem;
  for (const items of [{ [attempt.key]: attempt, [thinking.key]: thinking }, { [thinking.key]: thinking }]) {
    const speaking = projectWithLive([], { rev: 2, items }, policy);
    assert.equal(speaking.length, 1);
    assert.equal(speaking[0].key, pending[0].key);
    assert.equal(speaking[0].kind, "thinking");
    assert.equal(speaking[0].drafting, undefined);
    assert.equal(speaking[0].text, thinking.text);
  }

  const plain = { ...thinking, key: "live:r1:1:text", kind: "text" } satisfies LiveItem;
  const answer = projectWithLive([], { rev: 3, items: { [plain.key]: plain } }, policy);
  assert.deepEqual(answer.map(node => node.kind), ["answer"]);
  assert.deepEqual(projectWithLive([], { rev: 2, items: {} }, policy), []);
});
