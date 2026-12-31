/**
 * Product view data for the session observation and the engine-declared model usage.
 * Only field renaming and null normalization happen here; item classification and structural projection are handled by the Harness conversation packages.
 */

import type { AgentPermission, MessageMetadata } from "@anywhere-x/engine-sdk";
import type { SubagentTodoItem } from "../../api";

/** One todo list entry (taken from `AgentSnapshot.todos`, sourced from the tool's TodoWrite state). */
export interface TodoView {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
}

/** Tool-source preparation result (`AgentSnapshot.tool_sources`). */
export interface ToolSourceView {
  name: string;
  kind: string;
  status: "ok" | "failed";
  reason: string;
  toolCount: number;
}

/** One switchable space in the engine snapshot (an item of `AgentSnapshot.workspace.list`).
 * `cwd` is this agent's working directory inside that space; `device`/`name` are declared by the effective config and are
 * absent when the config changed or the reference dangles — readers treat that as "unknown" and must not substitute the old config. */
export interface WorkspaceSpace {
  root?: string;
  id: string;
  cwd: string;
  device?: string;
  name?: string;
}

export interface InheritedSubagentView {
  /** Final engine source identity; only the product source lookup may turn it into a navigation target. */
  sourceSessionId: string;
  agentId: string;
  name: string;
  taskTitle: string;
}

/** Agent status snapshot view (`AgentSnapshot`): run state, config echo and usage of the main conversation. */
export interface AgentStatusView {
  runUsage?: import("./usage").UsageTotalsView | null;
  sessionUsage?: import("./usage").UsageTotalsView | null;
  inheritedSubagents: InheritedSubagentView[];
  /** Opaque metadata declared at session creation, independent of message metadata and config. */
  metadata: MessageMetadata | null;
  rev: number;
  status: "running" | "idle";
  runId: string | null;
  configRequestId: string | null;
  /** Latest queued config identity. Display follows it before consumption; run state remains observed. */
  pendingConfigRequestId: string | null;
  /** Title of the most recent run ("what it was last doing" uses this, not the session title). */
  lastTitle: string | null;
  lastOutcome: string | null;
  /** Suspended (approval/waiting) is one kind of running. Null means the read path did not report it. */
  suspended: boolean | null;
  step: number | null;
  stage: { kind: "tool"; callIds: string[] } | null;
  toolSources: ToolSourceView[];
  model: { id: string | null; name: string; provider: string; thinking_level?: string } | null;
  /** Effective facts, even while a pending configuration is previewed in the composer. */
  appliedModel?: AgentStatusView["model"];
  appliedPermission?: AgentPermission | null;
  permission: AgentPermission | null;
  permissionPolicy?: 'inherit' | 'custom' | null;
  /** Workspace view for configuration previews. */
  workspace: {
    id: string;
    cwd: string;
    /** Every space the engine can switch to right now; absent when the config does not declare `device`/`name`. */
    spaces: WorkspaceSpace[];
  } | null;
  /** Workspace in effect, independent of any queued config preview. */
  appliedWorkspace: AgentStatusView["workspace"];
  contextUsage: { used: number | null; window: number; compactAt: number;
    basis?: "usage" | "estimate"; complete?: boolean } | null;
  lastCall: {
    firstTokenMs: number | null;
    textFirstMs: number | null;
    thoughtMs: number | null;
    durationMs: number;
    completionTokens: number | null;
    /** Total input of this call (the denominator of the cache hit rate). null when the engine does not send it. */
    promptTokens: number | null;
    /** The part that hit the cache (the numerator of the hit rate). */
    cachedTokens: number | null;
    /** The part newly written into the cache this time (cache writes cost money; the hover text states the rule). */
    cacheCreationTokens: number | null;
    tokensPerS: number | null;
  } | null;
  todos: TodoView[];
}

/**
 * Subagent todo row.
 *
 * It reuses the tightened vocabulary from the product API (`SubagentTodoItem`) directly: that is already "the three-key
 * trimmed item in list-display wording", and building another same-shaped type here would only create two copies that drift.
 */
export type SubagentTodoView = SubagentTodoItem;

/**
 * Subagent row (`SubagentsSnapshot.items`, identical to an engine agent list row).
 *
 * `status` is an **open vocabulary** (the engine will add words; anything the product does not know must be passed
 * through as-is, never treated as an error): the three declared values are `idle`, `running` and `dispatched`
 * (dispatched but the subagent is not registered yet — the short window between the dispatch card showing "sent" and the subagent becoming addressable).
 */
export interface SubagentView {
  agentId: string;
  /**
   * Call id of the tool call that dispatched it (engine `parent_call_id`).
   *
   * The dispatch card uses it to match its own run-time facts; null when there is no dispatch source (session-level
   * subagent, or an old frame without the field) — consumers treat that as "nothing to match" and must not fall back to guessing from the task text.
   */
  /** Exact run awakened by this child's creating dispatch delivery; latest run fields remain independent. */
  dispatchRun?: {
    parentCallId: string;
    triggerRequestId: string;
    runId: string | null;
    outcome: 'completed' | 'failed' | 'interrupted' | null;
    startedAt: string | null;
    finishedAt: string | null;
  } | null;
  parentCallId: string | null;
  permissionPolicy?: 'inherit' | 'custom' | null;
  status: string;
  runId: string | null;
  lastTitle: string | null;
  lastOutcome: string | null;
  name: string | null;
  label: string | null;
  /**
   * The subagent's own name as dispatched (engine BL-30, read-surface `agent_name`), fixed with its
   * creation fact and shown verbatim. Never derived from the template: when the dispatch declared no
   * name the engine itself fills it with the template's display name, and `null` means the engine sent
   * none (a dispatch not yet registered, or a row older than the field).
   *
   * Not the definition identity: `name` is the template, this is the instance.
   */
  ownName: string | null;
  /** Start and end of the most recent run.
   *
   * The engine's `occurred_at` is in **seconds**, and `projection.ts` already converts it to milliseconds here (×1000) before
   * serializing to an ISO string — every downstream consumer (`formatElapsed` / `formatRelativeTime` / the heartbeat's
   * `serverNow()`) works in milliseconds, so the unit must be unified once, at the projection, otherwise "running for 3
   * minutes" would be read as "running for 50000 minutes".
   *
   * Not started yet / still running / never ran → null: consumers skip that field when null instead of faking an instant. */
  startedAt: string | null;
  finishedAt: string | null;
  /** Start and end of the **first round**: the first `run.started` / first
   * `run.ended` in the subagent's journal, so a subagent that continued later does not shift with those continuations — the dispatch card's "running for / duration"
   * reads only this pair (`firstRoundFinishedAt` is null while the first round has not run yet or is still running).
   *
   * This is a **different measure** from `startedAt` / `finishedAt` above (most recent run):
   * the dispatch card reads the first round and the "running for" in the right-hand list reads the most recent run; do not mix them.
   * Also already converted from engine seconds to millisecond ISO at the projection. */
  firstRoundStartedAt: string | null;
  firstRoundFinishedAt: string | null;
  /** Outcome reason written in `run.ended` (may be an empty string) — the failure row's secondary line reads it. */
  lastReason: string;
  /** The observation declares an unanswered question or human approval owned by this subagent. */
  awaitsProduct: boolean;
  /** That subagent's todo list; empty array when the engine does not send it (old frame / no list created). */
  todos: SubagentTodoView[];
  /** Summary of the body text handed back last time (the engine truncates to 400 characters, SV-10). Shown on the second line of a completed
   *  row; empty string for failed/interrupted rows (explained by `lastReason`). */
  resultPreview: string;
}

/**
 * "What is being decided" as the engine declares it: a closed kind plus the variables its sentence
 * needs. The engine writes no sentence any more — the wording is the product's, per kind.
 */
export interface ApprovalQuestion {
  /** `write` / `edit` / `read` / `bash` / `bash_escape` / `generic` (closed vocabulary). */
  kind: string;
  /** Render variables of that kind: `{object}` for file kinds, `{intent}` for commands, `{title}` for generic. */
  params: Record<string, unknown>;
}

/** "Why a decision is needed" as the engine declares it: the verdict layer's code plus its variables. */
export interface ApprovalBasis {
  /** One of the engine's closed basis codes (`outside_workspace`, `rule_ask`, `sandbox_escape`, …). */
  code: string;
  /** Render variables of that code: `{axis,path,root}`, `{tool}`, `{rule_index,reason}`, `{cause}`, … */
  params: Record<string, unknown>;
}

/** The structured decision request of an approval item (engine pending.request): what to decide and why. */
export interface ApprovalRequestView {
  toolName: string;
  toolTitle: string;
  arguments: Record<string, unknown>;
  /** What to decide, structured: null when the engine sent no structured half (a row written before it existed). */
  question: ApprovalQuestion | null;
  /** Why decide, structured: null when the engine sent no structured half. */
  basis: ApprovalBasis | null;
  /** The engine's own fallback sentence, shown when `question` is absent or its kind is unknown here. */
  questionText: string;
  /** The engine's own fallback sentence for the reason, shown when `basis` is absent or its code is unknown here. */
  whyText: string;
  /** Request to run outside the sandbox (DV-12): a heavier decision; the question says so and the UI adds a badge. */
  escalated: boolean;
}

export interface PendingView {
  blockId: string;
  kind: "approval" | "wait";
  callId: string;
  runId: string | null;
  /** Owning agent (engine SV-12 agent_id): used to route a child card answered on the main agent's observation page. */
  agentId: string | null;
  /** Structured decision request (engine SV-12, approval items): tool/question/reason — the product only draws this block. */
  request: ApprovalRequestView | null;
  deadline: number | null;
  reason: Record<string, unknown> | null;
  blockKind: string | null;
  blockPayload: unknown;
}

/** Unread inbox (`InboxSnapshot`): the whole snapshot, with `system_notice` never appearing. */
export interface InboxItemView {
  arrival: number;
  /** Server-recorded receipt instant in epoch seconds; absent on historical unknown data. */
  receivedAt?: number;
  kind: string;
  title: string;
  content: string;
  /** Opaque product-defined message metadata, independent of message content. */
  metadata?: Record<string, unknown>;
  /** Attachments (engine `attachments`, shape not guaranteed normalized): used by the user-message placeholder projection to render thumbnails/chips. */
  attachments: unknown[];
  compactionIntent: boolean;
  requestId: string | null;
}

export interface InboxView {
  /** The per-inbox document revision, when the read path declares it. */
  rev: number | null;
  items: InboxItemView[];
}

/** Closed-form description of a failed read: branched only on engine error codes, never on copy. */
export interface TimelineReadError {
  /** Engine closed error code, or a constant of the product read path itself (such as `TIMELINE_INVALID`). */
  code: string;
  /** Human-readable body supplied by the server (display only, never used for decisions). */
  message: string;
  /** HTTP status (0 for connection-layer failures). */
  status: number;
  retryable: boolean;
}
