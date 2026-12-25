import assert from "node:assert/strict";
import test from "node:test";
import type { EventJournalRow } from "../src/api";
import { eventTypeLabel, eventRowSummary, journalRowDisplay, mergeEventRows } from "../src/components/chat/eventStreamView";

const row = (seq: number, type: string, payload: Record<string, unknown> = {}): EventJournalRow => ({
  seq, type, payload, run_id: "run", step: 1, source_key: `source-${seq}`, occurred_at: 1700000000,
});
test("Debug preserves unknown event types and complete raw payloads", () => {
  const event = row(3, "product.new_event", { body: "x".repeat(1000), nested: { kind: "opaque" } });
  assert.equal(eventTypeLabel(event.type), event.type);
  assert.deepEqual(JSON.parse(journalRowDisplay(event)), event);
});
test("Debug uses current engine event types and declared model and stop payloads", () => {
  assert.equal(eventTypeLabel("approval.started"), eventTypeLabel("approval.requested"));
  assert.equal(eventTypeLabel("approval.ended"), eventTypeLabel("approval.resolved"));
  assert.equal(eventRowSummary(row(1, "session.created", { name: "reviewer" })), "reviewer");
  assert.match(eventRowSummary(row(3, "run.ended", { outcome: "failed", stop_reason: { kind: "model_error", text: "declared failure" } })), /declared failure/);
  assert.match(eventRowSummary(row(2, "model.call", { message: { content: "actual model text" } })), /actual model text/);
});
test("Debug merges pages by the agent-local sequence, preserving all raw events", () => {
  const merged = mergeEventRows([row(3, "run.ended"), row(2, "model.call")], [row(2, "model.call"), row(1, "session.created")]);
  assert.deepEqual(merged.map(item => item.seq), [3, 2, 1]);
});
