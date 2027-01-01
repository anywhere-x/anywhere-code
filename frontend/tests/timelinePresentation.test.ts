import assert from "node:assert/strict";
import test from "node:test";
import { ConversationStore, type ConversationChange } from "@anywhere-x/conversation-skeleton";
import { TimelineReplay } from "./fixtures/timelineReplay";
import { chatViewPolicy } from "../src/view/timelinePolicy";
import type { TimelineItem } from "@anywhere-x/engine-sdk";

const item = (key: string): TimelineItem => ({ entry_key: key, kind: "model.call.content", payload: { content: key }, rev: 1, run_id: "r", seq: 2, idx: 0, last_seq: 2, step: 1 });
const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

test("historical summaries, details and snapshots explicitly mark restored additions", async () => {
  const store = new ConversationStore("presentation");
  const sync = new TimelineReplay(store, chatViewPolicy);
  let change: ConversationChange = {};
  store.subscribe((_, next) => { change = next; });
  sync.commit({ timeline: [item("summary")] }, { kind: "summary" }); await flush();
  assert.deepEqual(change.restored, ["summary"]);
  sync.commit({ timeline: [item("detail")] }, { kind: "detail", runId: "r", runRev: 1 }); await flush();
  assert.deepEqual(change.restored, ["detail"]);
  sync.preview({ rev: 1, items: { old: { key: "old", kind: "text", run_id: "r", step: 1, text: "old", started_at: 1 } } }, { kind: "summary" }); await flush();
  assert.deepEqual(change.restored, ["old"]);
  sync.inbox([{ arrival: 1, kind: "user_message", requestId: "pending", content: "queued" }], { kind: "summary" }); await flush();
  assert.deepEqual(change.restored, change.appends);
  sync.commit({ timeline: [item("new")] }, { kind: "incremental" }); await flush();
  assert.deepEqual(change.appends, ["new"]);
  assert.deepEqual(change.restored ?? [], []);
});

test("microtask batching preserves restoration per key without hiding live arrivals", async () => {
  const store = new ConversationStore("mixed");
  let change: ConversationChange = {};
  store.subscribe((_, next) => { change = next; });
  const history = { key: "old", kind: "card", rev: 1 };
  const live = { key: "new", kind: "card", rev: 1 };
  store.reconcile([history], { presentation: "restore" });
  store.reconcile([history, live]);
  store.reconcile([history, live, { ...history, key: "later" }], { presentation: "restore" });
  await flush();
  assert.deepEqual(change.appends, ["old", "new", "later"]);
  assert.deepEqual(change.restored, ["old", "later"]);
  assert.ok(store.state.nodes.every((node) => !("presentation" in node)), "animation intent must stay outside domain nodes");
});
