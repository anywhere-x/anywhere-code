/** Pure view models for the product panels: run title, outcome, duration, actions, and group summary.
 *  The skeleton only passes nodes through and manages structure; it takes no part in these business interpretations. */

import type { RunItem as TimelineRun } from "./items";

import type { TimelineNode } from "@anywhere-x/conversation-skeleton";
import { displayNameOf } from "../components/chat/toolcards/registry";
import { hasMessage, t } from "../composables/useLocale";
import { toToolCallView } from "./contentAdapter";
import { isSubagentDispatchTool, isSubagentSendTool, subagentDispatchView, subagentSendView } from "../components/chat/toolCallView";

/** Human-readable duration format: no unit guessing, switched by magnitude (0 seconds is shown too, so nothing ever "looks like it did not run"). */
export function formatDuration(ms: number | undefined | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return rest ? `${minutes}m${rest}s` : `${minutes}m`;
}

/** Difference between two run-card timestamps (seconds) → ms; null when either end is missing. */
export function runElapsedMs(startedAt: number | null | undefined, endedAt: number | null | undefined): number | null {
  if (typeof startedAt !== "number" || typeof endedAt !== "number") return null;
  return Math.max(0, Math.round((endedAt - startedAt) * 1000));
}

/** Run working time: whole seconds with localized unit labels ("hour"/"minute"/"second" as rendered in the UI); units whose value is 0 are omitted. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts = [
    hours ? t("view.panel.duration.hours", { h: hours }) : "",
    minutes ? t("view.panel.duration.minutes", { m: minutes }) : "",
    seconds ? t("view.panel.duration.seconds", { s: seconds }) : "",
  ];
  return parts.join("") || t("view.panel.duration.zero");
}

/** Local calendar hierarchy shared by user-message actions and run footers. */
export function clockLabel(at: number | null | undefined, now = new Date()): string | null {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
  const date = new Date(at * 1000);
  if (Number.isNaN(date.getTime()) || Number.isNaN(now.getTime())) return null;
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const year = date.getFullYear(), month = date.getMonth() + 1, day = date.getDate();
  if (year !== now.getFullYear()) return t("view.panel.time.year", { year, month, day, time });
  if (month !== now.getMonth() + 1) return t("view.panel.time.month", { month, day, time });
  if (day !== now.getDate()) return t("view.panel.time.day", { day, time });
  return time;
}

/** Tone of the outcome (the host colors from it; the skeleton builds nothing beyond the copy). */
export type OutcomeTone = "running" | "ok" | "failed" | "stopped" | "other";

/** Termination reason as the engine declares it (R-05) plus the product's localized label. */
export interface RunStopReason {
  /** Machine enum: drives icons and logic branches. */
  kind: string;
  /**
   * The engine's original wording, preserved for tooltips, unknown reasons and failure details.
   * Known status reasons use localized copy in the visible footer.
   */
  text: string;
  /** Projection-time label; the footer resolves known reasons against the current locale. */
  label?: string;
}

export interface RunHeadView {
  title: string;
  trigger: string | null;
  startedAt: number | null;
  /** The outcome of this round (non-null only when there is a runFoot). */
  outcome: string | null;
  outcomeLabel: string;
  outcomeTone: OutcomeTone;
  /** Termination reason (engine text verbatim + localized label; null when absent). */
  stopReason: RunStopReason | null;
  /** Scale summary of this round. */
  counts: { tools: number; thinking: number; answers: number; userMessages: number; notices: number };
}

export interface RunFootView {
  outcome: string;
  outcomeLabel: string;
  outcomeTone: OutcomeTone;
  /** Termination reason (engine R-05): `kind` is a machine enum, `text` the producer's wording, `label` the localized status. */
  stopReason: RunStopReason | null;
  startedAt: number | null;
  endedAt: number | null;
  durationMs: number | null;
  durationLabel: string;
  endedAtLabel: string | null;
  canRewind: boolean;
  canFork: boolean;
}

/** Outcome → label. Getters, not values: the table is built once at import time while the label must
 * follow the active language, so it is resolved on each read (property access is unchanged). */
const OUTCOME_LABEL: Record<string, string> = {
  get completed() { return t("view.panel.outcome.completed"); },
  get failed() { return t("view.panel.outcome.failed"); },
  get interrupted() { return t("view.panel.outcome.interrupted"); },
};

function outcomeToneOf(outcome: string | null | undefined): OutcomeTone {
  if (!outcome) return "running";
  if (outcome === "completed") return "ok";
  if (outcome === "failed") return "failed";
  if (outcome === "interrupted") return "stopped";
  return "other";
}

/** Run head view: **the outcome comes only from runFoot** (no tail means no outcome — never guessed). */
/**
 * Run block head: **the user message is not shown** (it already sits outside the block); it shows
 * 「icon + summary (N tools / M thinking segments) + duration + status」 — matching the head shape of the former round
 * work panel.
 */
export function runHeadView(run: TimelineRun, runItems: TimelineNode[] = []): RunHeadView {
  const counts = { tools: 0, thinking: 0, answers: 0, userMessages: 0, notices: 0 };
  for (const node of runItems) {
    if (node.kind === "toolCall") counts.tools += 1;
    else if (node.kind === "thinking") counts.thinking += 1;
    else if (node.kind === "answer") counts.answers += 1;
    else if (node.kind === "userMessage") counts.userMessages += 1;
    else if (node.kind === "notice") counts.notices += 1;
  }
  const outcome = run.outcome ?? null;
  return {
    // The title is kept for places that need it (such as a fold panel tooltip), but the head does not render it
    title: run.title?.trim() ?? "",
    trigger: run.trigger?.kind ?? null,
    startedAt: run.startedAt ?? null,
    outcome,
    outcomeLabel: outcome ? (OUTCOME_LABEL[outcome] ?? outcome) : t("view.panel.outcome.running"),
    outcomeTone: outcomeToneOf(outcome),
    stopReason: run.stopReason ?? null,
    counts,
  };
}

/** Run tail view: duration/timestamps/actions are all derived from end. */
export function runFootView(run: TimelineRun): RunFootView {
  const outcome = run.outcome ?? "other";
  const startedAt = run.startedAt ?? null;
  const endedAt = run.endedAt ?? null;
  const durationMs = runElapsedMs(startedAt, endedAt);
  return {
    outcome,
    outcomeLabel: OUTCOME_LABEL[outcome] ?? outcome,
    outcomeTone: outcomeToneOf(outcome),
    stopReason: run.stopReason ?? null,
    startedAt,
    endedAt,
    durationMs,
    durationLabel: durationMs === null ? "" : formatElapsed(durationMs),
    endedAtLabel: clockLabel(endedAt),
    canRewind: Boolean(run.rewindCheckpointId),
    canFork: Boolean(run.forkCheckpointId),
  };
}

// ------------------------------------------------------------------ Run tail note

/** Reasons that carry a note when a run footer is rendered. */
const COMPLETED_NOTE_KINDS = new Set(["max_steps_reached", "max_wall_s_reached", "compaction_done"]);

/** Localize known status reasons at render time; preserve failure details and unknown producer copy. */
export function runStopNote(view: RunFootView): string {
  const stopReason = view.stopReason;
  if (view.outcome === "completed" && !COMPLETED_NOTE_KINDS.has(stopReason?.kind ?? "")) return "";
  if (stopReason) {
    const key = `view.renderers.stopReason.${stopReason.kind}`;
    // Failure text carries the concrete error, so a generic status must never replace it.
    if (view.outcome !== "failed" && stopReason.kind !== "failed" && hasMessage(key)) return t(key);
    if (stopReason.text) return stopReason.text;
  }
  switch (view.outcome) {
    case "failed": return t("view.renderers.outcome.failed");
    case "interrupted": return t("view.renderers.outcome.interrupted");
    case "cancelled": return t("view.renderers.outcome.cancelled");
    case "stopped_early": return t("view.renderers.outcome.stoppedEarly");
    default: return "";
  }
}

/**
 * Whether the tail note is routine information rather than a warning. A compaction-only run did
 * its only job and completed normally (CP-12) — amber copy with the interrupted glyph would read
 * as a failure; every other note-carrying end (failure, interruption, budget caps) is abnormal
 * and keeps the warning presentation.
 */
export function isRoutineStopNote(view: RunFootView): boolean {
  return isCompactionOnlyRun(view);
}

/** The engine declares this terminal reason for runs dedicated to compaction (CP-12). */
export function isCompactionOnlyRun(run: { outcome?: string; stopReason?: { kind: string } | null }): boolean {
  return run.outcome === "completed" && run.stopReason?.kind === "compaction_done";
}

/**
 * The fold counts tools by the same projected display label used in the row, one per item.
 * A patch is already one item per file by the time it gets here, so it needs no rule of its own.
 */
export function explorationCounts(items: TimelineNode[]): Array<{ label: string; count: number; unit?: string }> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const raw = item as unknown as { title?: string; name?: string; noticeKind?: string };
    if (item.kind === "toolCall") {
      const label = displayNameOf(raw.name, raw.title);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    } else if (item.kind === "notice") {
      let key: string | undefined;
      switch (raw.noticeKind) {
        case "inbox.background_process": key = "view.panel.exploration.backgroundProcess"; break;
        case "inbox.subagent_message": key = "chat.inbox.leadSubagentMessage"; break;
        case "inbox.subagent_result": key = "chat.inbox.leadSubagentResult"; break;
      }
      if (key) {
        const label = t(key);
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
    }
  }
  return [...counts].map(([label, count]) => ({ label, count }));
}

export interface SubagentInteractionParticipant {
  id: string;
  name?: string;
  label?: string;
}

/** Use the same receipt and argument identities as the individual interaction cards. */
export function subagentInteractionParticipants(items: readonly TimelineNode[]): SubagentInteractionParticipant[] {
  const participants = new Map<string, SubagentInteractionParticipant>();
  const record = (id: string, name?: string, label?: string) => {
    if (!id) return;
    const previous = participants.get(id);
    const definitionName = previous?.name || name;
    const displayLabel = previous?.label || label;
    participants.set(id, {
      id,
      ...(definitionName ? { name: definitionName } : {}),
      ...(displayLabel ? { label: displayLabel } : {}),
    });
  };
  for (const item of items) {
    if (item.kind === "notice" && (item.noticeKind === "inbox.subagent_message" || item.noticeKind === "inbox.subagent_result")) {
      if (typeof item.sourceAgentId === "string") record(item.sourceAgentId.trim());
    } else if (item.kind === "toolCall" && typeof item.name === "string") {
      if (isSubagentDispatchTool(item.name)) {
        const card = toToolCallView(item);
        const dispatch = subagentDispatchView(card.name, card.args ?? "", card.result ?? "", card.childAgentId);
        if (dispatch) record(dispatch.childAgentId, dispatch.agentName, dispatch.agentLabel !== dispatch.agentName ? dispatch.agentLabel : undefined);
      } else if (isSubagentSendTool(item.name)) {
        const card = toToolCallView(item);
        const send = subagentSendView(card.name, card.args ?? "", card.result ?? "");
        if (send) record(send.agentId, send.agentName, send.agentLabel !== send.agentId && send.agentLabel !== send.agentName ? send.agentLabel : undefined);
      }
    }
  }
  return [...participants.values()];
}
