/**
 * Product-side entry shapes: **the layer that knows "tool / answer / thinking / run"**.
 *
 * The skeleton needs only `TimelineNode` / `TimelineRun`; the interfaces here are type convenience for the product when
 * building data and writing renderers, and take no part in any skeleton decision.
 */

import type { ToolCardPayload, EngineReminder, McpSourceFailure, ToolFailure } from "@anywhere-x/engine-sdk";
import type { TimelineNode, TimelineRun } from "@anywhere-x/conversation-skeleton";
import type { ToolCall } from "../components/chat/toolcards/types";

export interface UserMessageItem extends TimelineNode {
  kind: "userMessage";
  text: string;
  requestId?: string;
  /** Explicit engine declarations shared by pending and persisted user inputs. */
  compactionIntent?: boolean;
  metadata?: Record<string, unknown>;
  /** Send instant (engine epoch seconds): input.received uses messages[0].timestamp, the unread placeholder uses arrival. */
  sentAt?: number;
  /** Attachments (engine flat shape; field names not guaranteed normalized): images go to the thumbnail gallery, the rest to file chips. */
  attachments?: Array<Record<string, unknown>>;
}

export interface ThinkingItem extends TimelineNode {
  kind: "thinking";
  drafting?: true;
  text: string;
  streaming?: boolean;
  durationMs?: number;
  stoppedBy?: "user" | "parent";
}

export interface AnswerItem extends TimelineNode {
  kind: "answer";
  text: string;
  streaming?: boolean;
  stoppedBy?: "user" | "parent";
  timing?: { firstTokenMs?: number; textFirstMs?: number; durationMs?: number };
}

export interface ToolCallItem extends TimelineNode {
  kind: "toolCall";
  name: string;
  title?: string;
  /** The declared display title in the current language (TL-04); `title` may instead name a fold category. */
  declaredTitle?: string;
  callId?: string;
  arguments?: unknown;
  /** The engine live tool-call fragment is still generating its arguments. */
  argumentsStreaming?: boolean;
  status: "dispatched" | "awaitingApproval" | "awaitingInput" | "completed" | "failed" | "denied" | "interrupted";
  result?: string;
  error?: ToolFailure;
  systemReminders?: EngineReminder[];
  waitRequest?: ToolCall["waitRequest"];
  waitResult?: ToolCall["waitResult"];
  executionTimeMs?: number;
  attachments?: ToolResultAttachment[];
  backgroundProcess?: Record<string, unknown>;
  childAgentId?: string;
  isError?: boolean;
  blockId?: string;
  /** Folded engine approval lifecycle; kept on the same tool identity for SSE and history. */
  approvalRequest?: Record<string, unknown>;
  approvalResult?: Record<string, unknown>;
  fileChange?: ToolCardPayload["file_change"];
  fileChanges?: ToolCardPayload["file_changes"];
  /** Workspace facts the engine declares with tool.ended when switching/setting the workspace succeeds (DV-08). */
  workspaces?: {
    current_workspace_id?: string;
    list?: Array<{ id?: string; cwd?: string }>;
  };
  /** Progress the executing call reported itself (SV-13), reduced onto the card from the live document; see `ToolCall.progressPercent`. */
  progressPercent?: number;
  progressLabel?: string;
}

/** Attachment reference of the current ToolMessage: device and path are declared by the producer. */
export interface ToolResultAttachment {
  uri?: string;
  device_id: string;
  path: string;
  mime_type: string;
  filename?: string;
}

export interface NoticeItem extends TimelineNode {
  failedSources?: McpSourceFailure[];
  kind: "notice";
  noticeKind: string;
  /** Sender identity declared by inbox delivery origin. */
  sourceAgentId?: string;
  metadata?: Record<string, unknown>;
  title?: string;
  detail?: string;
  outcome?: unknown;
  trigger?: unknown;
  summary?: unknown;
  archiveUri?: string;
}

/** Product run card: the structure is inherited from the skeleton; display and action fields are interpreted only in the product layer. */
export interface RunItem extends TimelineRun {
  usage?: import("../services/timeline/usage").UsageTotalsView;
  title?: string;
  startedAt?: number;
  trigger?: { kind: string; requestId?: string };
  triggerEntryKey?: string;
  outcome?: string;
  endedAt?: number;
  /**
   * Termination reason declared by the engine; the skeleton only passes it through as an opaque payload.
   * `text` is the engine's wording (verbatim, never translated — for `failed` it carries the failure
   * detail), `label` is the localized status copy for `kind`.
   */
  stopReason?: { kind: string; text: string; label?: string };
  rewindCheckpointId?: string;
  forkCheckpointId?: string;
  rewindToSeq?: number;
  forkToSeq?: number;
}
