/** Pure functions for rendering the stream (raw journal rows), decoupled from the Vue components for easy unit
 * testing.
 *
 * The reading surface has one layer: **one event per row**. The row carries the structured summary of that
 * event (seq / time / type / one-line result), and opening it shows its structured fields plus the full payload
 * — no grouping, no folding, no world-line dimming: the journal is an append-only stream of facts, and reading
 * it means reading the entries and the raw text.
 *
 * Copy lives in the message tables: the maps below hold message keys, and every user-visible string goes out
 * through `t()` so the active locale decides the wording.
 */

import type { EventJournalRow } from "../../api";
import { t } from "../../composables/useLocale";

/** Machine event type -> message key of its full name. */
const TYPE_LABELS: Record<string, string> = {
  "session.created": "chat.eventType.agentCreated",
  "run.started": "chat.eventType.runStarted",
  "run.ended": "chat.eventType.runEnded",
  "input.received": "chat.eventType.inputReceived",
  "step.started": "chat.eventType.stepStarted",
  "step.ended": "chat.eventType.stepEnded",
  "model.call": "chat.eventType.modelCall",
  "tool.dispatched": "chat.eventType.toolDispatched",
  "tool.ended": "chat.eventType.toolEnded",
  "tools.resolved": "chat.eventType.toolsResolved",
  "wait.started": "chat.eventType.waitStarted",
  "wait.ended": "chat.eventType.waitEnded",
  "context.compaction": "chat.eventType.contextCompaction",
  "context.injected": "chat.eventType.contextInjected",
  "context.compacted": "chat.eventType.contextCompacted",
  "approval.started": "chat.eventType.approvalRequested",
  "approval.requested": "chat.eventType.approvalRequested",
  "approval.ended": "chat.eventType.approvalResolved",
  "approval.resolved": "chat.eventType.approvalResolved",
  "notice.raised": "chat.eventType.noticeRaised",
  "session.configured": "chat.eventType.sessionConfigured",
  "session.forked": "chat.eventType.sessionForked",
  "session.rewound": "chat.eventType.sessionRewound",
  "mcp.state_changed": "chat.eventType.mcpStateChanged",
};

export function eventTypeLabel(eventType: string | null | undefined): string {
  const value = String(eventType || "");
  const key = TYPE_LABELS[value];
  return key ? t(key) : value || t("chat.eventType.unknown");
}

/** Inline type badge: a short label with a fixed column width; the full name is in the tooltip. */
const TYPE_BADGES: Record<string, string> = {
  "session.created": "chat.eventBadge.agentCreated",
  "run.started": "chat.eventBadge.runStarted",
  "run.ended": "chat.eventBadge.runEnded",
  "input.received": "chat.eventBadge.inputReceived",
  "step.started": "chat.eventBadge.stepStarted",
  "step.ended": "chat.eventBadge.stepEnded",
  "model.call": "chat.eventBadge.modelCall",
  "tool.dispatched": "chat.eventBadge.toolDispatched",
  "tool.ended": "chat.eventBadge.toolEnded",
  "tools.resolved": "chat.eventBadge.toolsResolved",
  "wait.started": "chat.eventBadge.waitStarted",
  "wait.ended": "chat.eventBadge.waitEnded",
};

export function eventBadgeLabel(eventType: string | null | undefined): string {
  const value = String(eventType || "");
  const key = TYPE_BADGES[value];
  return key ? t(key) : eventTypeLabel(value);
}

/** Outcome word of a terminal payload: `outcome` is sometimes a top-level string (run/step/model) and sometimes
 *  an object (tool.ended's {kind}) — both shapes are normalized here. */
function outcomeKind(payload: Record<string, unknown>): string {
  const outcome = payload.outcome;
  if (typeof outcome === "string") return outcome;
  const kind = asRecord(outcome).kind;
  return typeof kind === "string" ? kind : "";
}

/** Error-class events: the summary text is tinted danger in the UI layer. */
export function isErrorEvent(
  eventType: string | null | undefined,
  payload?: Record<string, unknown>,
): boolean {
  const type = String(eventType || "");
  if (type === "tool.ended") {
    const kind = outcomeKind(asRecord(payload));
    return kind === "failed" || kind === "permission_denied";
  }
  if (type === "run.ended" || type === "step.ended") {
    return outcomeKind(asRecord(payload)) === "failed";
  }
  return false;
}

/** Type prefix -> visual tone (colour of the row's type label; the template consumes it through the tone-* class). */
export type EventTone = "run" | "model" | "tool" | "session" | "context" | "lifecycle";

export function eventTone(eventType: string | null | undefined): EventTone {
  const value = String(eventType || "");
  if (value.startsWith("run.")) return "run";
  if (value.startsWith("model.") || value.startsWith("input.")) return "model";
  if (value.startsWith("tool.") || value.startsWith("step.")) return "tool";
  if (value.startsWith("session.")) return "session";
  if (value.startsWith("context.")) return "context";
  return "lifecycle";
}

// --- Defensive value accessors for summary extraction (payload is a loose Record) ---

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Stringify: strings as-is, objects/arrays as JSON, empty values as an empty string. */
function textOf(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** Fallback summary for unregistered types: it only recognizes common semantic fields in the payload and
 *  leaves the summary empty otherwise — never inventing a structure the reading surface does not have. */
function previewOf(payload: Record<string, unknown>, max = 40): string {
  for (const key of ["message", "reason", "kind", "name", "title", "text", "body", "cause"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return truncate(value, max);
  }
  return "";
}

/** The row-level step number (the step column filled in at the commit point, 1-based) wins; legacy frames and
 *  old reading surfaces fall back to the payload's step_id — 0 only when neither source exists (the UI then
 *  shows no step number). */
function stepOf(row: EventJournalRow, payload: Record<string, unknown>): number {
  const rowStep = Number(row.step);
  if (Number.isFinite(rowStep) && rowStep > 0) return rowStep;
  const payloadStep = Number(payload.step_id ?? payload.step);
  return Number.isFinite(payloadStep) && payloadStep > 0 ? payloadStep : 0;
}

/** Short thousand notation: 1.2k / 980. */
function shortCount(value: unknown): string {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (num >= 1000) return `${(num / 1000).toFixed(num >= 10000 ? 0 : 1)}k`;
  return String(num);
}

/** Delivery kind consumed by the inbox (machine word) -> message key of the human word. */
const INPUT_KIND_TEXT: Record<string, string> = {
  user_input: "chat.inputKind.userInput",
  user_message: "chat.inputKind.userInput",
  agent_input: "chat.inputKind.agentInput",
  machine_notice: "chat.inputKind.systemNotice",
  system_notice: "chat.inputKind.systemNotice",
  subagent_result: "chat.inputKind.subagentResult",
  subagent_message: "chat.inputKind.subagentMessage",
  background_process: "chat.inputKind.backgroundProcess",
  tool_result: "chat.inputKind.toolResult",
};

/** Source type of a background injection entry (machine word) -> message key of the human word. */
const INJECTED_KIND_TEXT: Record<string, string> = {
  model_init: "chat.injectedKind.model",
  permission_init: "chat.injectedKind.permission",
  device_init: "chat.injectedKind.device",
  project_context: "chat.injectedKind.project",
  skill_init: "chat.injectedKind.skill",
  agent_init: "chat.injectedKind.agent",
  system_reminder: "chat.injectedKind.systemReminder",
};

/** Wait trigger condition (machine word) -> message key of the human word. */
const WAIT_AWAITING_TEXT: Record<string, string> = {
  inbox: "chat.awaiting.inbox",
  approval: "chat.awaiting.approval",
  process: "chat.awaiting.process",
  timer: "chat.awaiting.timer",
  tool: "chat.awaiting.tool",
};

/** Machine word -> message key, translated on read; unknown values fall back to the raw value. */
function labelOf(keys: Record<string, string>, value: unknown): string {
  const key = keys[String(value ?? "")];
  return key ? t(key) : "";
}

/** New-engine outcome machine word -> plain language (unknown values fall back to the raw value). */
function outcomeLabel(outcome: string): string {
  const labels: Record<string, string> = {
    completed: "chat.outcome.completed",
    failed: "chat.outcome.failed",
    interrupted: "chat.outcome.interrupted",
    dispatched: "chat.outcome.dispatched",
    ok: "chat.outcome.ok",
    resolved: "chat.outcome.resolved",
  };
  const key = labels[outcome];
  return key ? t(key) : outcome;
}

/**
 * One-line summary of a row (defensive extraction of structured values: missing fields degrade to an empty
 * string, never guessed outside the contract). The summary only has to answer "what did this do at a glance";
 * the full fields are in the expanded area.
 */
export function eventRowSummary(row: EventJournalRow): string {
  const payload = asRecord(row.payload);
  switch (row.type) {
    case "session.created":
      return truncate(textOf(payload.name) || textOf(payload.label), 24)
        || t("chat.eventSummary.agentCreated");
    case "run.started":
      return truncate(textOf(payload.title), 40) || t("chat.eventSummary.runStarted");
    case "run.ended": {
      const outcome = outcomeLabel(outcomeKind(payload));
      // Current engine stop reason (R-05): stop_reason.text.
      const stopReason = asRecord(payload.stop_reason);
      // Stop reason (R-05): `stop_reason.text` is the engine's own wording. Event rows are raw
      // journal payloads (not projected nodes), so it stays untranslated here by design.
      const reasonText = stopReason ? textOf(stopReason.text) : "";
      const reason = truncate(reasonText, 60);
      return [outcome, reason].filter(Boolean).join(" · ");
    }
    case "input.received": {
      const messages = asArray(payload.messages).map(asRecord);
      const first = messages[0];
      const kind = labelOf(INPUT_KIND_TEXT, payload.kind) || truncate(textOf(payload.kind), 12);
      const content = first ? truncate(textOf(first.content), 56) : "";
      return [
        kind,
        content,
        messages.length > 1 ? t("chat.eventSummary.messageCount", { n: messages.length }) : "",
      ]
        .filter(Boolean)
        .join(" · ");
    }
    case "step.started": {
      const step = stepOf(row, payload);
      const kind = textOf(payload.kind) === "compaction"
        ? t("chat.eventSummary.compactionStep")
        : t("chat.eventSummary.step");
      return step ? `${kind} ${step}` : "";
    }
    case "step.ended": {
      const step = stepOf(row, payload);
      const kind = textOf(payload.kind) === "compaction"
        ? t("chat.eventSummary.compactionStep")
        : t("chat.eventSummary.step");
      const outcome = outcomeLabel(outcomeKind(payload));
      return [`${kind}${step ? ` ${step}` : ""}`, outcome].filter(Boolean).join(" · ");
    }
    case "model.call": {
      const message = asRecord(payload.message);
      const content = truncate(textOf(message.content), 48);
      const calls = asArray(message.tool_calls).length;
      const usage = asRecord(payload.usage);
      const total = shortCount(usage.total_tokens ?? usage.tokens);
      return [
        content,
        calls ? t("chat.eventSummary.toolCallCount", { n: calls }) : "",
        total ? `${total} tok` : "",
      ]
        .filter(Boolean)
        .join(" · ");
    }
    case "tool.dispatched": {
      const name = truncate(textOf(payload.title) || textOf(payload.name), 24);
      const args = asRecord(payload.arguments);
      const firstArg = Object.values(args).find((value) => value !== null && value !== undefined);
      const argPreview = firstArg === undefined ? "" : truncate(textOf(firstArg), 40);
      return [name, argPreview].filter(Boolean).join(" · ");
    }
    case "tool.ended": {
      const name = truncate(textOf(payload.name), 20);
      const kind = outcomeKind(payload);
      // Success is the norm and takes no summary space (the type column already says this is a tool ending); only abnormal outcomes are called out.
      const outcome = kind === "completed" || kind === "succeeded" || !kind
        ? ""
        : outcomeLabel(kind);
      const message = asRecord(payload.message);
      const result = truncate(textOf(message.content ?? message.text), 40);
      return [name, outcome, result].filter(Boolean).join(" · ");
    }
    case "tools.resolved": {
      const sources = asArray(payload.sources).map(asRecord);
      if (!sources.length) return "";
      const ok = sources.filter((source) => textOf(source.status) === "ok").length;
      return t("chat.eventSummary.sourcesReady", { total: sources.length, ok });
    }
    case "wait.started": {
      const awaiting = labelOf(WAIT_AWAITING_TEXT, payload.awaiting)
        || truncate(textOf(payload.awaiting), 12);
      const callId = truncate(textOf(payload.call_id), 20);
      const word = awaiting
        ? t("chat.eventSummary.waitingFor", { target: awaiting })
        : t("chat.eventSummary.waiting");
      return [word, callId].filter(Boolean).join(" · ");
    }
    case "wait.ended": {
      const outcome = outcomeLabel(outcomeKind(payload));
      const awaiting = labelOf(WAIT_AWAITING_TEXT, payload.awaiting)
        || truncate(textOf(payload.awaiting), 12);
      return [outcome, awaiting].filter(Boolean).join(" · ");
    }
    case "context.injected": {
      const turns = asArray(payload.turns).map(asRecord);
      if (!turns.length) return "";
      const kinds = [
        ...new Set(
          turns
            .map((turn) => labelOf(INJECTED_KIND_TEXT, turn.kind)
              || truncate(textOf(turn.kind), 10))
            .filter(Boolean),
        ),
      ];
      return [
        t("chat.eventSummary.injectedTurns", { n: turns.length }),
        kinds.join(t("chat.eventSummary.kindSeparator")),
      ]
        .filter(Boolean)
        .join(" · ");
    }
    case "context.compacted": {
      const compacted = Number(payload.compacted_message_count || 0);
      const retained = Number(payload.retained_message_count || 0);
      const trigger = truncate(textOf(payload.trigger), 24);
      return [
        compacted > 0 ? t("chat.eventSummary.compactedMessages", { n: compacted }) : "",
        retained > 0 ? t("chat.eventSummary.retainedMessages", { n: retained }) : "",
        trigger,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    case "context.compaction": {
      const compacted = Number(payload.compacted_message_count || 0);
      const retained = Number(payload.retained_message_count || 0);
      return [
        compacted > 0 ? t("chat.eventSummary.compactedMessages", { n: compacted }) : "",
        retained > 0 ? t("chat.eventSummary.retainedMessages", { n: retained }) : "",
        truncate(textOf(payload.trigger), 24),
      ]
        .filter(Boolean)
        .join(" · ");
    }
    case "notice.raised": {
      const notice = asRecord(payload.notice);
      const text = truncate(textOf(notice.message ?? notice.kind ?? payload.notice), 40);
      const source = truncate(textOf(payload.source), 16);
      return [
        text,
        source ? t("chat.eventSummary.noticeSource", { source }) : "",
      ]
        .filter(Boolean)
        .join("");
    }
    case "mcp.state_changed": {
      const server = truncate(textOf(payload.server), 24);
      const transition = textOf(payload.transition);
      const state = transition === "degraded"
        ? t("chat.mcpState.degraded")
        : t("chat.mcpState.exited");
      return server ? t("chat.eventSummary.mcpState", { server, state }) : "";
    }
    default:
      // Unregistered type (new in the engine): do not guess the structure, but do not leave an empty row either —
      // take the most common semantic fields from the payload for one summary line, and leave it empty only when
      // nothing is recognized.
      return previewOf(payload);
  }
}

/** Timestamps have two bases: epoch seconds (engine) and ISO strings (old reading surfaces).
 *  Seconds and milliseconds are told apart by magnitude — 13 digits are already milliseconds and must not be
 *  multiplied by 1000 again. */
function clockOf(value: string | number | null | undefined): string {
  const ms = typeof value === "number"
    ? (value >= 1e12 ? value : value * 1000)
    : Date.parse(String(value || ""));
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const pad = (num: number, size = 2): string => String(num).padStart(size, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

/** Row time: HH:MM:SS.mmm. The full timestamp is retained in the JSON. */
export function shortClock(value: string | number | null | undefined): string {
  return clockOf(value).slice(11);
}

export function journalRowDisplay(row: EventJournalRow): string {
  return JSON.stringify(row, null, 2);
}

export function mergeEventRows(
  existing: readonly EventJournalRow[],
  incoming: readonly EventJournalRow[],
): EventJournalRow[] {
  const byIdentity = new Map<string, EventJournalRow>();
  for (const row of [...existing, ...incoming]) {
    byIdentity.set(String(row.seq), row);
  }
  return [...byIdentity.values()].sort((a, b) => b.seq - a.seq);
}
