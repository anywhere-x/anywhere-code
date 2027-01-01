import assert from "node:assert/strict";
import test from "node:test";
import type { LiveDocument, LiveThinkingItem } from "@anywhere-x/engine-sdk";
import { formatTokens } from "../src/components/chat/contextWindowRing";
import { formatStripRate, formatTokenRate } from "../src/utils/contextSize";
import { projectAgent } from "../src/services/timeline/projection";
import { contextSnapshot, formatHitRate, projectUsage, runningMetrics } from "../src/services/timeline/usage";

test("the strip keeps agent session totals and falls back to the last measured speed between samples", () => {
  const agent = projectAgent({
    status: "running", run_id: "current",
    last_call: { tokens_per_s: 17.7, first_token_ms: 380 },
    run_usage: { prompt_tokens: 100, completion_tokens: 8, cached_tokens: 25, cache_hit_rate: 0.25 },
    session_usage: { prompt_tokens: 300, completion_tokens: 40, cached_tokens: 225, cache_hit_rate: 0.75 },
  } as never)!;
  const thinking: LiveThinkingItem = {
    kind: "thinking", key: "x", run_id: "current", step: 2, attempt: 1, started_at: 100,
    text: "foo", ended_at: null, stats: { estimated: true, output_tokens: 2, first_token_ms: 140, tokens_per_s: null },
  };
  const live: LiveDocument = { rev: 1, items: { x: thinking } };
  assert.equal(agent.lastCall?.firstTokenMs, 380);
  assert.equal(agent.sessionUsage?.cacheHitRate, 0.75);
  assert.equal(contextSnapshot(agent)?.sessionUsage?.promptTokens, 300);
  assert.equal(contextSnapshot(agent)?.used, null);
  const last = { cacheHitRate: 0.75, tps: 17.7, firstTokenMs: 380, totalTokens: 340 };
  assert.deepEqual(runningMetrics(agent, live), { ...last, firstTokenMs: 140 });
  thinking.stats = { estimated: true, output_tokens: 1, first_token_ms: 4900, tokens_per_s: 0.2 };
  assert.deepEqual(runningMetrics(agent, live), { ...last, firstTokenMs: 4900, tps: 0.2 });
  thinking.stats = { estimated: true, output_tokens: 100, first_token_ms: 4900, tokens_per_s: 20 };
  live.items.y = { ...thinking, key: "y", run_id: "old", started_at: 200, stats: null };
  assert.deepEqual(runningMetrics(agent, live), { ...last, firstTokenMs: 4900, tps: 20 });
  thinking.ended_at = 101;
  assert.deepEqual(runningMetrics(agent, live), last);
  thinking.ended_at = null;
  assert.deepEqual(runningMetrics({ ...agent, status: "idle" }, live), last);
  assert.deepEqual(runningMetrics({ ...agent, runId: "next", runUsage: null }, live), last);
  assert.deepEqual(runningMetrics(null, live), { cacheHitRate: null, tps: null, firstTokenMs: null, totalTokens: null });
  assert.equal(runningMetrics({ ...agent, sessionUsage: null }, live).cacheHitRate, null);
});

test("missing metrics stay unknown while measured zeroes remain visible", () => {
  assert.equal(projectUsage({}), null);
  assert.equal(projectUsage(null), null);
  const measured = projectUsage({ prompt_tokens: 200, cached_tokens: 0, completion_tokens: 0, cache_hit_rate: 0 })!;
  assert.equal(measured.completionTokens, 0);
  assert.equal(formatHitRate(measured.cacheHitRate), "0.0%");
  assert.equal(formatHitRate(1), "100.0%");
  assert.equal(formatHitRate(0.5), "50.0%");
  assert.equal(formatHitRate(null), "—");
  assert.equal(formatHitRate(0.8521), "85.2%");
});

test("compact token counts and speeds scale at K and M without trailing zeroes", () => {
  assert.deepEqual([0, 999, 1000, 4096, 12500, 999994, 999995, 1000000, 1048576].map(formatTokens),
    ["0", "999", "1K", "4.1K", "12.5K", "999.99K", "1M", "1M", "1.05M"]);
  assert.deepEqual([42.8, 999.9, 1000, 1234.5, 1000000].map(formatTokenRate),
    ["42.8", "999.9", "1K", "1.24K", "1M"]);
  assert.deepEqual([144.7, 1234.5, 12340, 123456, 999999, 1240000].map(formatStripRate),
    ["145", "1K", "12K", "123K", "1M", "1M"]);
});
