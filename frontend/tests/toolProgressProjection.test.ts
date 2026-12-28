/**
 * Tool-card progress (SV-13): the engine's live `tool_progress` entries are attached to the executing tool card of
 * the same call and shown nowhere else.
 *
 * The chain is the real one: the SDK observation reducer folds the wire frames, `projectSessionLive` renders the
 * agent's live document, and the product `TimelineSync` (the projection exit `useSessionSync` uses) publishes into the
 * skeleton store. The product-side reduction reads that document; nothing here re-implements it.
 *
 * Wire frames use the shape the engine sends (`skeletonTimelineSource.test.ts` pins the same envelope):
 *   `live`          `{ agent_id, rev, op: { put: { item } } }` / `{ agent_id, rev, op: { patch: { key, set } } }`
 *   `live_snapshot` `{ items: [...] }` — the whole preview document, replaced
 *   `live_remove`   `{ item_ids: [...] }`
 */
import assert from "node:assert/strict";
import test from "node:test";
import { applyLiveOp, applyObservationFrame, applyObservationOpening, emptyObservation } from "@anywhere-x/engine-sdk/browser";
import type { LiveDocument } from "@anywhere-x/engine-sdk";
import { projectSessionLive } from "@anywhere-x/conversation-data/observation";
import { sessionTimelineEntries } from "@anywhere-x/conversation-data";
import { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { TimelineSync } from "../src/composables/timelineSync";
import { chatViewPolicy } from "../src/view/timelinePolicy";
import { toToolCallView } from "../src/view/contentAdapter";

const SESSION = "session";
const AGENT = "main";
const RUN = "run-1";

/**
 * A committed tool card in the observation shape: `kind` is the timeline kind the engine writes (`tool.dispatched`
 * while the call is open, `tool.ended` once it settled) and the card's facts sit at the top level.
 */
function committedTool(callId: string, outcome?: "completed" | "failed" | "interrupted", replaces: string[] = []) {
  return {
    item_id: `tool:${callId}`, kind: outcome ? "tool.ended" : "tool.dispatched", rev: outcome ? 2 : 1,
    agent_id: AGENT, run_id: RUN, step: 1, seq: 10, idx: 0,
    replaces, call_id: callId, name: "Read", title: "Read File", arguments: { file_path: "/w/a.txt" },
    ...(outcome ? { outcome, message: { content: "ok", execution_time_ms: 1200 } } : {}),
  };
}

/** The engine's live `tool_progress` entry in the exact wire shape (SV-13). */
function progress(callId: string, percent: number, startedAt = 100, label?: string) {
  return {
    item_id: `live:tool_progress:${callId}`, agent_id: AGENT, run_id: RUN, step: 1, started_at: startedAt, kind: "tool_progress",
    call_id: callId, percent, ...(label !== undefined ? { label } : {}),
  };
}

/** The engine's live `tool_call` entry: the card is still a preview (its arguments are streaming). */
function liveToolCall(callId: string) {
  return {
    item_id: `live:tool_call:${callId}`, agent_id: AGENT, run_id: RUN, step: 1, started_at: 100, kind: "tool_call",
    call_id: callId, name: "Read", title: "Read File", index: 0, arguments: JSON.stringify({ file_path: "/w/a.txt" }),
  };
}

/** One wire `live` frame (the engine's envelope). */
const put = (item: unknown, rev: number) => ({ agent_id: AGENT, rev, op: { put: { item } } });
const patch = (key: string, set: Record<string, unknown>, rev: number) => ({ agent_id: AGENT, rev, op: { patch: { key, set } } });

type ObservationState = ReturnType<typeof applyObservationOpening>["state"];

/** One real session pipeline: observation frames in, the skeleton store's nodes out. */
function pipeline(committed: unknown[] = []) {
  const snapshot = {
    session_id: SESSION, agent_id: AGENT, main_agent_id: AGENT, lifecycle: "active" as const, activity: "running" as const,
    rev: 1, agents: [{ agent_id: AGENT, rev: 1, status: "running" as const, run_id: RUN, suspended: false, stage: null,
      tool_sources: [], inherited_subagents: [], context_usage: null }],
    subagents: [], subagents_rev: 0, queued_inputs: [], pending_blocks: [],
  };
  const opening = applyObservationOpening(emptyObservation(SESSION), {
    observation_cursor: "opening", before: null, items: committed, snapshot,
  });
  assert.equal(opening.applied, true);
  let state: ObservationState = opening.state;
  const store = new ConversationStore(`${SESSION}:${AGENT}`);
  const sync = new TimelineSync(store, chatViewPolicy);
  let renderRevision = 0;
  /** The same two inputs `useSessionSync` hands the sync: committed items as timeline items, and the agent's live document. */
  const publish = (live?: LiveDocument) => {
    sync.setSessionState(
      sessionTimelineEntries(state.items.values()),
      live ?? projectSessionLive(state, AGENT, ++renderRevision), [], new Set(), { kind: "incremental" },
    );
  };
  publish();
  return {
    store,
    /** Apply one real wire frame and republish (`live` / `live_snapshot` / `live_remove` / `update`). */
    frame(event: string, data: unknown, id?: string) {
      const result = applyObservationFrame(state, { event, ...(id ? { id } : {}), data } as never);
      assert.equal(result.applied, true, `${event} frame applied (got ${result.reason ?? "ok"})`);
      state = result.state;
      publish();
    },
    /**
     * Apply a `patch` straight onto the live document through the SDK applier. The wire whitelist of `set` lives in the
     * SDK build (`toLiveEvent`), and the installed build does not know `percent` yet; the applier itself has none.
     * On the wire this is the same document the engine's patch would leave behind.
     */
    patch(key: string, set: Record<string, unknown>) {
      const live = projectSessionLive(state, AGENT, ++renderRevision);
      const applied = applyLiveOp(live, { rev: live.rev + 1000, op: "patch", key, set });
      assert.equal(applied.applied, true, "patch applied");
      publish(applied.doc);
    },
  };
}

/** Every tool card in the store as the product's card sees it. */
function toolCards(store: ConversationStore) {
  return store.state.nodes
    .filter(node => node.kind === "toolCall")
    .map(node => ({ node, view: toToolCallView(node) }));
}

function onlyTool(store: ConversationStore) {
  const cards = toolCards(store);
  assert.equal(cards.length, 1, "exactly one tool card is rendered");
  return cards[0]!;
}

/** A live preview card is `preparing` while its arguments stream; a committed-but-open card is `running`. Both are executing. */
const EXECUTING = new Set(["preparing", "running"]);
function assertExecuting(view: { status: string }) {
  assert.ok(EXECUTING.has(view.status), `the card is executing (got ${view.status})`);
}

test("(a) put tool_progress 40 → the executing card of the same call_id carries progressPercent 40", () => {
  const p = pipeline();
  p.frame("live", put(liveToolCall("call-a"), 1));
  assert.equal(onlyTool(p.store).view.progressPercent, undefined, "no entry yet: no percentage");
  p.frame("live", put(progress("call-a", 40), 2));
  const { node, view } = onlyTool(p.store);
  assertExecuting(view);
  assert.equal((node as { progressPercent?: number }).progressPercent, 40);
  assert.equal(view.progressPercent, 40);
  assert.equal(view.progressLabel, undefined);
});

test("(b) patch to 70 → 70; a later patch to 100 with a label → 100 and the label", () => {
  const p = pipeline();
  p.frame("live", put(liveToolCall("call-a"), 1));
  p.frame("live", put(progress("call-a", 40), 2));
  assert.equal(onlyTool(p.store).view.progressPercent, 40);
  p.patch("live:tool_progress:call-a", { percent: 70 });
  assert.equal(onlyTool(p.store).view.progressPercent, 70);
  p.patch("live:tool_progress:call-a", { percent: 100, label: "几乎完成" });
  const { view } = onlyTool(p.store);
  assert.equal(view.progressPercent, 100);
  assert.equal(view.progressLabel, "几乎完成");
});

test("(c) remove the entry → the percentage disappears while the tool is still executing", () => {
  const p = pipeline();
  p.frame("live", put(liveToolCall("call-a"), 1));
  p.frame("live", put(progress("call-a", 40), 2));
  assert.equal(onlyTool(p.store).view.progressPercent, 40);
  p.frame("live_remove", { item_ids: ["live:tool_progress:call-a"] });
  const { node, view } = onlyTool(p.store);
  assertExecuting(view);
  assert.equal(view.progressPercent, undefined);
  assert.equal(Object.hasOwn(node, "progressPercent"), false, "the field is absent, not merely undefined");
});

test("(d) the card becomes done (committed) → no percentage even while the entry is still in the document", () => {
  const p = pipeline();
  p.frame("live", put(liveToolCall("call-a"), 1));
  p.frame("live", put(progress("call-a", 40), 2));
  assert.equal(onlyTool(p.store).view.progressPercent, 40);
  // The committed card supersedes the live tool_call preview (replaces); the progress entry is not removed yet.
  p.frame("update", { upsert_items: [committedTool("call-a", "completed", ["live:tool_call:call-a"])] }, "commit");
  const { node, view } = onlyTool(p.store);
  assert.equal(view.status, "done");
  assert.equal(view.progressPercent, undefined);
  assert.equal(Object.hasOwn(node, "progressPercent"), false);
});

test("(d) a committed tool card never shows a percentage, whatever the live document holds", () => {
  // History path: the committed card arrives with the opening and a stale progress entry is in the same document.
  const p = pipeline([committedTool("call-a", "completed")]);
  p.frame("live_snapshot", { items: [progress("call-a", 55)] });
  const { node, view } = onlyTool(p.store);
  assert.equal(view.status, "done");
  assert.equal(view.progressPercent, undefined);
  assert.equal(Object.hasOwn(node, "progressPercent"), false);
  // A reopened page projects history alone: nothing to show either.
  const history = onlyTool(pipeline([committedTool("call-a", "completed")]).store);
  assert.equal(history.view.status, "done");
  assert.equal(Object.hasOwn(history.node, "progressPercent"), false);
  // A dispatched-but-still-open committed card (arguments complete) is executing and does show it.
  const open = pipeline([committedTool("call-a")]);
  open.frame("live", put(progress("call-a", 61), 1));
  const { node: openNode, view: openView } = onlyTool(open.store);
  assert.equal(openView.status, "running");
  assert.equal(openView.progressPercent, 61);
  assert.equal((openNode as { progressPercent?: number }).progressPercent, 61);
});

test("(e) out-of-range or non-integer percent is ignored: 120, -1, 3.5, NaN, \"40\"", () => {
  for (const bad of [120, -1, 3.5, Number.NaN, "40"] as const) {
    const p = pipeline();
    p.frame("live", put(liveToolCall("call-a"), 1));
    p.frame("live", put({ ...progress("call-a", 0), percent: bad }, 2));
    const { node, view } = onlyTool(p.store);
    assertExecuting(view);
    assert.equal(view.progressPercent, undefined, `percent ${String(bad)} must be ignored`);
    assert.equal(Object.hasOwn(node, "progressPercent"), false, String(bad));
  }
  // The boundary values are valid whole shares.
  for (const good of [0, 100]) {
    const p = pipeline();
    p.frame("live", put(liveToolCall("call-a"), 1));
    p.frame("live", put(progress("call-a", good), 2));
    assert.equal(onlyTool(p.store).view.progressPercent, good);
  }
});

test("(e) percent 0 is a reported share, not the absence of one", () => {
  // 0 is the lower boundary of a valid whole share (SV-13). A falsy check would drop it and the card would look like a
  // tool that reports nothing; the field must be present with the value 0 on the node and on the view alike.
  const p = pipeline();
  p.frame("live", put(liveToolCall("call-a"), 1));
  assert.equal(Object.hasOwn(onlyTool(p.store).node, "progressPercent"), false, "no entry yet: the field is absent");
  p.frame("live", put(progress("call-a", 0), 2));
  const { node, view } = onlyTool(p.store);
  assertExecuting(view);
  assert.equal(Object.hasOwn(node, "progressPercent"), true, "the field is present, not absent");
  assert.equal((node as { progressPercent?: number }).progressPercent, 0);
  assert.equal(view.progressPercent, 0);
  assert.notEqual(view.progressPercent, undefined, "0 is not read as no percentage");
  assert.equal(view.progressLabel, undefined);
  // A patch back to 0 after a larger share is still a reported share (the tool restarted or re-measured).
  p.patch("live:tool_progress:call-a", { percent: 40 });
  assert.equal(onlyTool(p.store).view.progressPercent, 40);
  p.patch("live:tool_progress:call-a", { percent: 0 });
  const { node: back, view: backView } = onlyTool(p.store);
  assertExecuting(backView);
  assert.equal(Object.hasOwn(back, "progressPercent"), true);
  assert.equal(backView.progressPercent, 0);
});

test("(e) a patch to an invalid percent drops the display instead of showing a wrong number", () => {
  const p = pipeline();
  p.frame("live", put(liveToolCall("call-a"), 1));
  p.frame("live", put(progress("call-a", 40), 2));
  assert.equal(onlyTool(p.store).view.progressPercent, 40);
  p.patch("live:tool_progress:call-a", { percent: 101 });
  const { node, view } = onlyTool(p.store);
  assertExecuting(view);
  assert.equal(view.progressPercent, undefined);
  assert.equal(Object.hasOwn(node, "progressPercent"), false);
});

test("(f) an entry without a matching call_id does not affect other cards; several entries pick the newest started_at", () => {
  const p = pipeline();
  p.frame("live", put(liveToolCall("call-a"), 1));
  p.frame("live", put(liveToolCall("call-b"), 2));
  p.frame("live", put(progress("call-zz", 90), 3)); // orphan: no tool call of this id
  const cards = toolCards(p.store);
  assert.equal(cards.length, 2);
  for (const { view } of cards) assert.equal(view.progressPercent, undefined);
  // Now only call-b gets progress.
  p.frame("live", put(progress("call-b", 30, 101), 4));
  const byCall = new Map(toolCards(p.store).map(card => [card.view.id, card]));
  assert.equal(byCall.get("call-a")?.view.progressPercent, undefined);
  assert.equal(byCall.get("call-b")?.view.progressPercent, 30);

  // Provider call ids recur: an entry of another run or step is not this card's progress.
  const otherRun = pipeline();
  otherRun.frame("live", put(liveToolCall("call-a"), 1));
  otherRun.frame("live", put({ ...progress("call-a", 80), run_id: "run-other" }, 2));
  assert.equal(onlyTool(otherRun.store).view.progressPercent, undefined, "progress of another run");
  const otherStep = pipeline();
  otherStep.frame("live", put(liveToolCall("call-a"), 1));
  otherStep.frame("live", put({ ...progress("call-a", 80), step: 2 }, 2));
  assert.equal(onlyTool(otherStep.store).view.progressPercent, undefined, "progress of another step");

  // Two entries for one call: the newest started_at wins, whichever order the document enumerates them.
  const several = pipeline();
  several.frame("live_snapshot", { items: [
    liveToolCall("call-a"),
    { ...progress("call-a", 65, 130), item_id: "live:tool_progress:call-a:new" },
    { ...progress("call-a", 10, 100), item_id: "live:tool_progress:call-a:old" },
  ] });
  assert.equal(onlyTool(several.store).view.progressPercent, 65);
});

test("(g) a whole live_snapshot replacement (reconnect) yields the same result as the increments", () => {
  const incremental = pipeline();
  incremental.frame("live", put(liveToolCall("call-a"), 1));
  incremental.frame("live", put(progress("call-a", 40), 2));
  incremental.patch("live:tool_progress:call-a", { percent: 70, label: "copying" });
  const viaIncrements = onlyTool(incremental.store).view;
  assert.equal(viaIncrements.progressPercent, 70);

  const snapshot = pipeline();
  snapshot.frame("live_snapshot", { items: [liveToolCall("call-a"), { ...progress("call-a", 70), label: "copying" }] });
  const viaSnapshot = onlyTool(snapshot.store).view;
  assert.equal(viaSnapshot.status, viaIncrements.status);
  assert.equal(viaSnapshot.progressPercent, viaIncrements.progressPercent);
  assert.equal(viaSnapshot.progressLabel, viaIncrements.progressLabel);

  // The replacement is authoritative: a snapshot without the entry removes the percentage (no stale local state).
  snapshot.frame("live_snapshot", { items: [liveToolCall("call-a")] });
  const { node, view } = onlyTool(snapshot.store);
  assertExecuting(view);
  assert.equal(view.progressPercent, undefined);
  assert.equal(Object.hasOwn(node, "progressPercent"), false);
  // And an empty document (the run ended) leaves no card at all.
  snapshot.frame("live_snapshot", { items: [] });
  assert.equal(toolCards(snapshot.store).length, 0);
});

test("a settled card (failed / interrupted) never shows a percentage", () => {
  for (const outcome of ["failed", "interrupted"] as const) {
    const ended = pipeline([committedTool("call-a", outcome)]);
    ended.frame("live", put(progress("call-a", 40), 1));
    const { view } = onlyTool(ended.store);
    assert.equal(view.status, outcome === "failed" ? "error" : "interrupted");
    assert.equal(view.progressPercent, undefined);
  }
});

test("the live document carries the SDK's tool_progress entry (LiveToolProgressItem)", () => {
  // Type-level check only: the document shape used above is the SDK's declared one.
  const doc: LiveDocument = { rev: 1, items: { "live:tool_progress:call-a": {
    key: "live:tool_progress:call-a", kind: "tool_progress", run_id: RUN, step: 1, started_at: 100, call_id: "call-a", percent: 40,
  } } };
  assert.equal(doc.items["live:tool_progress:call-a"]?.kind, "tool_progress");
});
