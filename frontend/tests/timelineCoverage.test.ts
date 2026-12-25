import assert from "node:assert/strict";
import test from "node:test";
import type { TimelineItem } from "@anywhere-x/engine-sdk";
import { TimelineSync } from "../src/composables/timelineSync.ts";
import { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { chatViewPolicy } from "../src/view/timelinePolicy.ts";
const entry = (key: string, kind: string, payload: Record<string, unknown>, rev = 1): TimelineItem => ({ entry_key: key, kind, payload, rev, run_id: "r", seq: kind === "run" ? 1 : 2, idx: 0, last_seq: 2, step: 0 });
const run = (rev = 1, terminal = true) => entry("r", "run", terminal ? { outcome: "completed", started_at: 1, ended_at: 9 } : { started_at: 1 }, rev);
const answer = entry("answer", "model.call.content", { content: "最后正文只是摘要" });
function setup() { const store = new ConversationStore("coverage"); return { store, sync: new TimelineSync(store, chatViewPolicy), state: () => store.state.nodes.find((node) => node.kind === "run")?.loadState }; }

test("普通历史摘要带最后正文仍是summary，增量见过过程也不能声称取全", () => {
  for (const kind of ["summary", "incremental"] as const) {
    const { sync, state } = setup(); sync.docs({ rev: 1, timeline: [run(), answer] }, { kind });
    assert.equal(state(), "summary");
  }
});
test("空详情成功也明确取全，不能依赖多出一个过程条目触发complete", () => {
  const { sync, state } = setup(); sync.ingestPage({ rev: 1, before: null, runs: [{ run: run(), items: [] }] });
  assert.equal(state(), "summary"); sync.ingestRun({ rev: 7, run: run(), items: [] });
  assert.equal(state(), "complete"); assert.equal(sync.rev, -1, "详情不推进事件流流水位");
});
test("running全量只是当时快照，后续终态仍须明确详情成功才complete", () => {
  const { sync, state } = setup(); sync.ingestRun({ rev: 1, run: run(1, false), items: [answer] }); assert.equal(state(), "loading");
  sync.docs({ rev: 2, timeline: [run(2)] }, { kind: "incremental" }); assert.equal(state(), "summary");
  sync.ingestRun({ rev: 2, run: run(2), items: [answer] }); assert.equal(state(), "complete");
});
test("旧摘要/普通增量/live不抹合法完整详情；更高run版本使旧回执失效", () => {
  const { sync, state } = setup(); sync.ingestRun({ rev: 4, run: run(4), items: [answer] }); assert.equal(state(), "complete");
  sync.docs({ rev: 2, timeline: [run(2), answer] }, { kind: "summary" }); assert.equal(state(), "complete");
  sync.docs({ rev: 5, timeline: [entry("note", "tool.ended", { name: "Bash", outcome: "completed" })] }, { kind: "incremental" }); assert.equal(state(), "complete");
  sync.setLive({ rev: 1, items: {} }); assert.equal(state(), "complete");
  sync.docs({ rev: 6, timeline: [run(5)] }, { kind: "incremental" }); assert.equal(state(), "summary");
  sync.ingestRun({ rev: 6, run: run(5), items: [answer] }); assert.equal(state(), "complete");
  sync.ingestRun({ rev: 4, run: run(4), items: [] }); assert.equal(state(), "complete", "迟到旧详情不能擦掉较新完整回执");
});
