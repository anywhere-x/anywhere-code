/** Pure presentation of committed engine summaries and product-owned read cursors. */
import type { SessionItem, SessionStatusItem, SessionStatusDocuments } from "../api";
import { sessionActivityAt, sessionActivityTime, sortSessionsByActivity } from "./sessionActivity";

export interface SessionStatusNotification {
  kind: "done" | "paused"; id: string; title: string | null;
  paused_reason: string | null; identity: string; outcome?: string;
}
export interface SessionStatusMergeResult {
  items: SessionItem[]; changed: boolean; removedIds: string[]; newIds: string[];
  notifications: SessionStatusNotification[];
}

/** Label declared human attention by kind and owner. */
export function sessionAttention(session: SessionItem): {
  input: boolean; approval: boolean; source: "main" | "child" | "mixed";
} | null {
  if (session.engine_status?.availability !== "available") return null;
  let input = false, approval = false, main = false, child = false;
  for (const block of session.engine_status.summary?.attention ?? []) {
    input ||= block.kind === "question";
    approval ||= block.kind === "approval";
    main ||= block.agent_id === session.agent_id;
    child ||= block.agent_id !== session.agent_id;
  }
  return input || approval ? { input, approval, source: main ? child ? "mixed" : "main" : "child" } : null;
}
function unread(item: SessionItem): number {
  const completed = item.engine_status?.summary?.last_completed;
  return completed && completed.run_id !== item.last_read_completed_run_id ? 1 : 0;
}

export function mergeSessionStatuses(current: SessionItem[], statuses: SessionStatusItem[], options: { newSessionIds?: ReadonlySet<string> } = {}): SessionStatusMergeResult {
  const byId = new Map(statuses.map(item => [item.id, item]));
  const notifications: SessionStatusNotification[] = [];
  let changed = false;
  let activityChanged = false;
  const items = current.map(previous => {
    const next = byId.get(previous.id);
    if (!next) return previous;
    const before = previous.engine_status;
    if (next.result !== "ok") {
      if (before?.availability === next.result) return previous;
      changed = true;
      return { ...previous, engine_status: { ...before, availability: next.result } };
    }
    // Only the product's persisted ISO is authoritative. SDK seconds, document revisions,
    // unavailable responses and local interaction cannot establish activity time.
    const nextActivity = next.updated_at;
    const advancesActivity = nextActivity !== undefined && Number.isFinite(Date.parse(nextActivity))
      && Date.parse(nextActivity) > sessionActivityTime(previous);
    activityChanged ||= advancesActivity;
    const previousSummary = before?.summary;
    const summary = previousSummary && previousSummary.rev >= next.summary.rev ? previousSummary : next.summary;
    const documents: SessionStatusDocuments = { availability: "available", summary };
    const previousReadRev = previous.last_read_completed_rev ?? 0;
    const readRev = next.last_read_completed_rev ?? previousReadRev;
    const acceptCursor = readRev > previousReadRev || (readRev === previousReadRev && previous.last_read_completed_run_id == null);
    const item: SessionItem = { ...previous, engine_status: documents,
      ...(advancesActivity ? { last_activity_at: nextActivity, updated_at: nextActivity } : {}),
      last_read_completed_run_id: acceptCursor ? next.last_read_completed_run_id ?? previous.last_read_completed_run_id : previous.last_read_completed_run_id,
      last_read_completed_rev: acceptCursor ? readRev : previousReadRev };
    item.unread = unread(item);
    const completion = summary.last_completed;
    if (completion && ((previousSummary && completion.run_id !== previousSummary.last_completed?.run_id) || options.newSessionIds?.has(item.id))) {
      notifications.push({ kind: "done", id: item.id, title: item.title, paused_reason: null,
        identity: `run:${item.id}:${completion.run_id}`, outcome: completion.outcome });
    }
    if (summary !== previousSummary) {
      const oldBlocks = new Set(previousSummary?.attention.map(block => JSON.stringify([block.agent_id, block.block_id])));
      for (const block of summary.attention) {
        if (!oldBlocks.has(JSON.stringify([block.agent_id, block.block_id]))) {
          notifications.push({ kind: "paused", id: item.id, title: item.title,
            paused_reason: block.kind === "question" ? "user_input" : "user_confirm",
            identity: `block:${item.id}:${block.agent_id}:${block.block_id}` });
        }
      }
    }
    if (!advancesActivity && before?.availability === "available" && summary === previousSummary
      && item.unread === previous.unread && item.last_read_completed_run_id === previous.last_read_completed_run_id
      && item.last_read_completed_rev === previous.last_read_completed_rev) return previous;
    changed = true;
    return item;
  });
  return { items: activityChanged ? sortSessionsByActivity(items) : changed ? items : current,
    changed, removedIds: [], newIds: [], notifications };
}


/** A metadata list refresh must not discard fresher activity, engine documents or read receipts. */
export function mergeSessionMetadata(previous: SessionItem[], incoming: SessionItem[]): SessionItem[] {
  const byId = new Map(previous.map(item => [item.id, item]));
  let activityPreserved = false;
  const items = incoming.map(row => {
    const old = byId.get(row.id);
    if (!old) return row;
    const preserveActivity = sessionActivityTime(old) > sessionActivityTime(row);
    activityPreserved ||= preserveActivity;
    const activity = preserveActivity
      ? { last_activity_at: sessionActivityAt(old), updated_at: sessionActivityAt(old) }
      : { last_activity_at: sessionActivityAt(row), updated_at: sessionActivityAt(row) };
    if (old.agent_id !== row.agent_id) return { ...row, ...activity };
    const cursor = (old.last_read_completed_rev ?? 0) > (row.last_read_completed_rev ?? 0)
      ? { last_read_completed_run_id: old.last_read_completed_run_id, last_read_completed_rev: old.last_read_completed_rev } : {};
    const item = { ...old, ...row, ...cursor, ...activity, engine_status: old.engine_status };
    item.unread = unread(item);
    return item;
  });
  // The incoming cursor catalog is already ordered. Only locally fresher activity can
  // invalidate that order; avoid sorting/extra ID reads on every accumulated catalog.
  return activityPreserved ? sortSessionsByActivity(items) : items;
}
export type SessionDotState = "running" | "paused" | "unread" | "idle" | "unknown" | "unavailable";
export function sessionDotState(session: SessionItem, _opts?: { activeId?: string | null; streaming?: boolean }): SessionDotState {
  const state = session.engine_status;
  if (state && state.availability !== "available") return state.availability === "unknown" ? "unknown" : "unavailable";
  if (!state?.summary) return "unknown";
  if (sessionAttention(session)) return "paused";
  if (state.summary.working) return "running";
  if (session.unread) return "unread";
  return "idle";
}

export type SessionRunIconState = "idle" | "running" | "waiting" | "completed" | "failed" | "stopped" | "unavailable" | "unknown";

/** Project current work first, then the latest recorded terminal result. */
export function sessionRunIconState(session: SessionItem): SessionRunIconState {
  const state = sessionDotState(session);
  if (state === "paused") return "waiting";
  if (state !== "idle" && state !== "unread") return state;

  switch (session.engine_status?.summary?.last_outcome) {
    case "completed": return "completed";
    case "failed": return "failed";
    case "interrupted": return "stopped";
    default: return "idle";
  }
}
