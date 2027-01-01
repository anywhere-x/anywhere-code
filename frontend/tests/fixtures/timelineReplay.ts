import assert from "node:assert/strict";
import { applyObservationFrame, applyObservationOpening, emptyLiveDocument, emptyObservation } from "@anywhere-x/engine-sdk/browser";
import type { LiveDocument, TimelineItem } from "@anywhere-x/engine-sdk";
import { pageEntries, runEntries, type PendingInboxRow, type TimelineReadOrigin } from "@anywhere-x/conversation-data";
import { TimelineSync } from "../../src/composables/timelineSync";

// The recorded fixtures contain TimelineItem rows. Feed their identities and
// revisions through the SDK, then hand the product the same full state it
// receives from useSessionSync. Updating previews never advances the cursor.
function opening() {
  const result = applyObservationOpening(emptyObservation("replay"), {
    observation_cursor: "opening", before: null, items: [],
    snapshot: {
      session_id: "replay", main_agent_id: "main", agent_id: "main", lifecycle: "active", activity: "idle",
      rev: 1, agents: [{ agent_id: "main", rev: 1, status: "idle", suspended: false,
        stage: null, tool_sources: [], inherited_subagents: [], context_usage: null }],
      subagents: [], subagents_rev: 0, queued_inputs: [], pending_blocks: [],
    },
  });
  assert.ok(result.applied);
  return result.state;
}

export class TimelineReplay {
  private readonly sync: TimelineSync;
  private state = opening();
  private live = emptyLiveDocument();
  private pending: readonly PendingInboxRow[] = [];
  private details = new Map<string, number>();

  constructor(...args: ConstructorParameters<typeof TimelineSync>) {
    this.sync = new TimelineSync(...args);
  }

  get store() { return this.sync.store; }
  get cursor() { return this.state.cursor; }

  reset() {
    this.state = opening();
    this.live = emptyLiveDocument();
    this.pending = [];
    this.details.clear();
    this.sync.reset();
  }

  reproject() { this.sync.reproject(); }

  page(page: Parameters<typeof pageEntries>[0]) {
    this.commit({ timeline: pageEntries(page) }, { kind: "summary" });
  }

  detail(detail: Parameters<typeof runEntries>[0]) {
    const runId = detail.run.entry_key;
    this.commit({ timeline: runEntries(detail) }, { kind: "detail", runId, runRev: detail.run.rev });
  }

  commit(frame: { timeline?: TimelineItem[]; rev?: number }, origin: TimelineReadOrigin) {
    const upsert_items = (frame.timeline ?? []).map(row => ({
      item_id: row.entry_key, kind: row.kind, rev: row.rev, row,
    }));
    const result = applyObservationFrame(this.state, { event: "update", data: { upsert_items } });
    assert.notEqual(result.reason, "malformed");
    this.state = result.state;
    if (origin.kind === "detail" && this.state.items.get(origin.runId)?.rev === origin.runRev) {
      this.details.set(origin.runId, origin.runRev);
    }
    this.publish(origin);
  }

  preview(doc: LiveDocument, origin: TimelineReadOrigin = { kind: "incremental" }) {
    this.live = doc;
    this.publish(origin);
  }

  inbox(items: readonly PendingInboxRow[], origin: TimelineReadOrigin) {
    this.pending = items;
    this.publish(origin);
  }

  private publish(origin: TimelineReadOrigin) {
    const complete = new Set<string>();
    for (const [id, rev] of this.details) if (this.state.items.get(id)?.rev === rev) complete.add(id);
    this.sync.setSessionState([...this.state.items.values()].map(item => item.row as TimelineItem),
      this.live, this.pending, complete, origin);
  }
}
