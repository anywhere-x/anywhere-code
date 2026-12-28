import type { LiveDocument } from "@anywhere-x/engine-sdk";
import type { ConversationEntry } from "@anywhere-x/conversation-data";

/**
 * Tool progress (SV-13): the engine's live `tool_progress` entries, attached to the tool card they report on.
 *
 * `percent` is a plain whole share with no unit — the product shows that number and nothing else. It never derives
 * progress from arguments, output or elapsed time, and never converts it into bytes or remaining time.
 *
 * Entries are read by structure (`kind`, then the fields used here), not through the SDK's type union: an SDK build
 * that does not know this kind still stores the entry in the live document, and this reads it all the same.
 */
export interface ToolProgress {
  /** Whole share 0..100 the tool reported; shown verbatim. */
  percent: number;
  /** Optional display text the tool supplied (absent when it did not). */
  label?: string;
  /** Engine start time of the entry, used only to pick the newest of several entries for one call. */
  startedAt: number;
}

/** The identity a progress entry shares with its tool card: the engine's own `replaces` scope. Provider call ids recur. */
function scopeKey(runId: unknown, step: unknown): string {
  return `${typeof runId === "string" ? runId : ""}\u0000${typeof step === "number" ? step : ""}`;
}

/**
 * `(run_id, step)` → `call_id` → the progress reported for that call in the live document.
 *
 * An entry counts only when its `kind` is `tool_progress`, it carries a `call_id`, and `percent` is a whole 0..100
 * number; anything else is ignored, so no number is shown rather than a wrong one. When one call has several entries
 * in one scope the one with the newest `started_at` wins — a snapshot enumerates identities, not emission order.
 */
export function toolProgressByScope(live: LiveDocument | undefined): ReadonlyMap<string, ReadonlyMap<string, ToolProgress>> {
  const out = new Map<string, Map<string, ToolProgress>>();
  if (!live?.items) return out;
  for (const entry of Object.values(live.items)) {
    const item = entry as { kind?: unknown; call_id?: unknown; percent?: unknown; label?: unknown; started_at?: unknown; run_id?: unknown; step?: unknown };
    if (item?.kind !== "tool_progress") continue;
    const callId = item.call_id;
    const percent = item.percent;
    if (typeof callId !== "string" || !callId) continue;
    if (typeof percent !== "number" || !Number.isInteger(percent) || percent < 0 || percent > 100) continue;
    const label = typeof item.label === "string" && item.label.trim() ? item.label : undefined;
    const startedAt = typeof item.started_at === "number" && Number.isFinite(item.started_at) ? item.started_at : 0;
    const scope = scopeKey(item.run_id, item.step);
    let calls = out.get(scope);
    if (!calls) out.set(scope, calls = new Map());
    const current = calls.get(callId);
    if (current && current.startedAt >= startedAt) continue;
    calls.set(callId, { percent, startedAt, ...(label ? { label } : {}) });
  }
  return out;
}

/** The tool-card facts this reduction reads (a conversation entry is an open record; these are the ones that decide). */
type ToolCardEntry = ConversationEntry & {
  kind: "toolCall";
  /** `dispatched` = the engine handed the call over and it is executing; every other value is settled or blocked. */
  status?: unknown;
  callId?: unknown;
};

/** The card as the product publishes it: `progressPercent` while a percentage is shown, absent otherwise. */
export type ToolProgressCard = ToolCardEntry & { progressPercent?: number; progressLabel?: string };

/** The engine is executing this call right now (the model may still be streaming its arguments). */
function isExecuting(status: unknown): boolean {
  return status === "dispatched";
}

/** The same card without any progress fact (history never shows a percentage). */
function withoutProgress(card: ToolCardEntry): ToolCardEntry {
  if (card.progressPercent === undefined && !Object.hasOwn(card, "progressLabel")) return card;
  const { progressPercent: _percent, progressLabel: _label, ...rest } = card;
  return rest as ToolCardEntry;
}

/**
 * Attach the reported progress to the executing tool cards — the product-side reduction of items ∪ live for progress.
 *
 * It runs on the same projection exit as every other card fact, so history, SSE increments and a whole live
 * replacement all reach one result:
 * - a card carries `progressPercent` only while it is executing **and** the live document holds a `tool_progress`
 *   entry of its own `call_id`, in the card's own run and step;
 * - a committed card (`tool.ended` written: completed, failed or stopped) never carries one; the entry being removed,
 *   or the card leaving the executing state, drops the field.
 *
 * Cards that need no change keep their object identity; the returned array is always a new one.
 */
export function withToolProgress(nodes: readonly ConversationEntry[], live: LiveDocument | undefined): ConversationEntry[] {
  let progress: ReturnType<typeof toolProgressByScope> | undefined;
  return nodes.map(node => {
    if (node.kind !== "toolCall") return node;
    const card = node as ToolProgressCard;
    const callId = typeof card.callId === "string" ? card.callId : "";
    if (!callId || !isExecuting(card.status)) return withoutProgress(card);
    progress ??= toolProgressByScope(live);
    const entry = progress.get(scopeKey(card.runKey, card.step))?.get(callId);
    if (!entry) return withoutProgress(card);
    const next: ToolProgressCard = { ...card, progressPercent: entry.percent };
    if (entry.label) next.progressLabel = entry.label;
    else delete next.progressLabel;
    return next.progressPercent === card.progressPercent && next.progressLabel === card.progressLabel ? card : next;
  });
}
