/**
 * Shared argument types for tool cards (used by built-in tool cards and the generic MCP card).
 *
 * `ToolCall` used to live in `ToolCallItem.vue`; it moved here when the tool cards were split
 * out, and `ToolCallItem.vue` re-exports it so existing import paths keep working.
 */

import type { EngineReminder } from "@anywhere-x/engine-sdk";
import type { ToolResultAttachment } from "../../../view/items";

/** Every fact of one tool card (produced by the `toToolCallView` transform layer). */
export interface ToolCall {
  id: string;
  name: string;
  source: "builtin" | "mcp";
  serverName: string;
  title: string;
  args: string;
  result: string;
  systemReminders?: EngineReminder[];
  waitRequest?: { block_id?: string; deadline?: number; block?: { kind: string; payload: unknown } };
  waitResult?: { outcome?: string; result?: { content?: string } };
  /** Attachment reference of the current tool message; device and path are never guessed from context. */
  attachments?: ToolResultAttachment[];
  status: "preparing" | "running" | "done" | "error" | "blocked" | "interrupted";
  /** Outstanding human approval for this tool call. */
  approval?: { blockId: string; reason: string } | null;
  /**Start instant of the wait tool (message created_at, server clock). */
  startedAt?: number;
  /**Waiting deadline (engine `wait_request.deadline`, **epoch seconds**, the same basis as
   * `occurred_at`) — the countdown reads it directly when present; only when absent does it fall
   * back to startedAt + the `timeout_ms` argument.
   * It was once declared here as an ISO string and never assigned, so the countdown never showed. */
  deadline?: number;
  /**Dispatched child identity (observation payload: the engine declares the interrupting final
   * state in the card content — when result carries no JSON, the popover addresses the child
   * timeline through this). */
  childAgentId?: string;
  /**Measured execution duration once settled (engine message.execution_time_ms; only present
   * after tool.ended — a running card has no value). Long runs (>3 minutes) get a readout at the
   * right end of the row. */
  executionTimeMs?: number;
  /**Workspace facts the engine declares with tool.ended on a successful switch/set workspace
   * (DV-08): the current workspace id and the directory start of each workspace. Not declared on
   * failure. */
  workspaces?: WorkspacesDeclaration;
  /**Progress the executing tool reported itself (SV-13 live `tool_progress`): a plain whole 0..100 share with
   * no unit, shown verbatim. Present only while the card is `preparing`/`running` and the engine holds such an
   * entry for this call; a settled card (history) never has one, and the product derives progress from nothing. */
  progressPercent?: number;
  /**Optional display text the tool supplied with its progress. */
  progressLabel?: string;
}

/**Engine `workspaces` declaration (`{current_workspace_id, list: [{id, cwd}]}`). */
export interface WorkspacesDeclaration {
  current_workspace_id?: string;
  list?: Array<{ id?: string; cwd?: string }>;
}

/** Session context of a tool card (passed down explicitly by renderers; an independently mounted root cannot reach the page's provide). */
export interface ToolCardContext {
  sessionId?: string;
  currentDeviceId?: string;
}
