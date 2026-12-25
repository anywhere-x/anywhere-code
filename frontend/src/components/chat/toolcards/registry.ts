/**
 * Built-in tool card registry: **one custom card per built-in tool**, registered in one place and referenced everywhere.
 *
 * Previously "which tool uses which card" was scattered across three places: `timelinePolicy.cardKindOf` (which component
 * to mount), `toolCallView`'s icon/summary/display-name/status-prefix tables, and `ToolCallItem.vue`'s template branches
 * (the dispatch/send/report/todo/wait customizations crammed into one file). This table unifies the decisions:
 *
 * - `cardKindOf` consults `cardOf(name)`;
 * - icon/summary/display name/status prefix consult `rowSpecOf(name)`;
 * - component mounting consults `componentOf(name)` (built-in tool → its own small component; MCP/unknown → the generic
 *   card).
 *
 * The list is defined by the engine's 21 built-in tools (TL-02, `role_tools("main")`): twelve core
 * (Read/Write/Edit/apply_patch/List/Glob/Grep/Bash/SwitchWorkspace/ChangeDirectory/CopyFile/WaitMailbox/Skill), two background process
 * tools (ShellTaskList/ShellTaskKill), and seven orchestration tools (DispatchSubagent/SendSubagentMessage/StopSubagent/
 * ListSubagents/SubagentStatus/WaitMailbox/SendParentMessage). The todo tools (TodoWrite/TodoRead) were retired with the
 * engine's todo list; they are no longer mirrored here.
 *
 * When the engine adds a tool this table must be updated too — otherwise the new tool falls back to the generic MCP card
 * (still readable, but with no customization).
 */

import type { ChatIconName } from "../ChatIcon.vue";
import { hasMessage, t } from "../../../composables/useLocale";
import type { ToolCall } from "./types";

/** Row shape spec: icon, inline summary, display name, status prefix (shared by ToolRowCard and toolCallView). */
export interface ToolRowSpec {
  /** Leading icon (a ChatIcon name). */
  icon: ChatIconName;
  /** Inline summary extractor: input JSON (possibly incomplete) → summary text; empty string = no summary. */
  inlineDetail?: (args: Record<string, unknown>, resolveDeviceName?: (id: string) => string) => string;
  /** Self-describing in the row (the title already reads "action + object"): the status word is never shown. */
  selfDescribed?: boolean;
}

/** Summary length cap: longer values are truncated with an ellipsis so a long description cannot blow up the single row. */
export const DETAIL_MAX_LENGTH = 80;

export function truncateDetail(text: string): string {
  return text.length > DETAIL_MAX_LENGTH ? `${text.slice(0, DETAIL_MAX_LENGTH)}…` : text;
}

/** File-type tools show only the file name (last segment) inline; the full path stays in the detail popover / expanded card. */
export function baseName(path: string): string {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function stringField(parsed: Record<string, unknown>, key: string): string {
  return typeof parsed[key] === "string" ? truncateDetail(parsed[key] as string) : "";
}

/** File path summary: `file_path` first, `path` as fallback, taking only the last file-name segment (no truncation, line breaks as fallback). */
function fileNameDetail(parsed: Record<string, unknown>): string {
  const raw = typeof parsed.file_path === "string" && parsed.file_path
    ? parsed.file_path
    : typeof parsed.path === "string" ? parsed.path : "";
  return raw ? baseName(raw) : "";
}

/** Switch workspace: the row shows the workspace id (workspace_id). */
function workspaceDetail(parsed: Record<string, unknown>): string {
  return stringField(parsed, "workspace_id");
}

/** Copy file: source · destination (only the segment present is shown). */
function copyFileDetail(parsed: Record<string, unknown>): string {
  const source = stringField(parsed, "source_path");
  const target = stringField(parsed, "target_path");
  if (!source && !target) return "";
  return truncateDetail(target && source ? `${source}·${target}` : source || target);
}

/** Subagent addressing tools (Stop/SubagentStatus): agent_id. */
function agentIdDetail(parsed: Record<string, unknown>): string {
  return stringField(parsed, "agent_id");
}

/** Wait for inbox: wait_for (the wait description the model fills in, shown on the wait card). */
function waitMailboxDetail(parsed: Record<string, unknown>): string {
  return stringField(parsed, "wait_for");
}

/**
 * Row specs for the 21 built-in tools. Keys = the lowercase tool name (all predicates normalize to lowercase).
 *
 * The `selfDescribed` list matches the former `SELF_DESCRIBED_TOOLS` (tools whose engine title has an action heading and
 * whose row also carries an object or a summary); `switchdevice`/`changeworkspace`/`shelltasklog`/`reset_tools` in the old
 * list were leftovers of historical tool names — the engine's current names are `switchworkspace`/`changedirectory`, which
 * is corrected here as well.
 */
export const TOOL_ROW_SPECS: Readonly<Record<string, ToolRowSpec>> = {
  "anywhere.list_environment_variables": { icon: "search", selfDescribed: true },
  "anywhere.request_environment_variables": { icon: "ask-user", selfDescribed: true },
  "anywhere.list_engines": { icon: "engine", selfDescribed: true },
  "anywhere.list_models": { icon: "search", selfDescribed: true },
  "anywhere.list_projects": { icon: "folder", selfDescribed: true },
  "anywhere.list_session_subagents": { icon: "agent-inbox", selfDescribed: true },
  "anywhere.list_sessions": { icon: "search", selfDescribed: true },
  "anywhere.search_sessions": { icon: "search", inlineDetail: (a) => stringField(a, "query"), selfDescribed: true },
  "anywhere.read_session": { icon: "read-file", selfDescribed: true },
  "anywhere.create_session": { icon: "send-message", selfDescribed: true },
  "anywhere.send_message": { icon: "send-message", selfDescribed: true },
  "anywhere.interrupt_session": { icon: "stop", selfDescribed: true },
  "anywhere.interrupt_subagent": { icon: "stop", selfDescribed: true },
  "anywhere.list_pending_requests": { icon: "task-pending", selfDescribed: true },
  "anywhere.resolve_approval": { icon: "approval", selfDescribed: true },
  "anywhere.answer_question": { icon: "question", selfDescribed: true },
  "anywhere.rename_session": { icon: "message-edit", inlineDetail: (a) => stringField(a, "title"), selfDescribed: true },
  // —— files and search family (inline file name / pattern / path summary) ——
  read: { icon: "read-file", inlineDetail: fileNameDetail, selfDescribed: true },
  write: { icon: "create-file", inlineDetail: fileNameDetail, selfDescribed: true },
  apply_patch: { icon: "edit-file", inlineDetail: fileNameDetail, selfDescribed: true },
  edit: { icon: "edit-file", inlineDetail: fileNameDetail, selfDescribed: true },
  list: { icon: "folder", inlineDetail: (a) => stringField(a, "path"), selfDescribed: true },
  glob: { icon: "search", inlineDetail: (a) => stringField(a, "pattern"), selfDescribed: true },
  grep: { icon: "search", inlineDetail: (a) => stringField(a, "pattern"), selfDescribed: true },
  copyfile: { icon: "tool", inlineDetail: copyFileDetail, selfDescribed: true },
  // —— command ——
  bash: { icon: "terminal", selfDescribed: true },
  // —— workspace and working directory ——
  switchworkspace: { icon: "switch", inlineDetail: workspaceDetail, selfDescribed: true },
  changedirectory: { icon: "switch", inlineDetail: (a) => stringField(a, "path"), selfDescribed: true },
  // —— skill ——
  skill: { icon: "skill", inlineDetail: (a) => stringField(a, "skill"), selfDescribed: true },
  // —— background process family (inline process_id) ——
  // Listing processes is a **query** tool (look, do not act): magnifier icon, same class as Grep/Glob; stopping a process is
  // an action, so it keeps the terminal icon.
  shelltasklist: { icon: "search", selfDescribed: true },
  shelltaskkill: { icon: "terminal", inlineDetail: (a) => stringField(a, "process_id"), selfDescribed: true },
  // —— subagent family: the dispatch row / send card / report-up row / observation row carry the action in their copy;
  //    dispatching to a subagent is "conjure up a worker" — the magic-wand glyph ("dispatch-subagent"), drawn in the subagent
  //    purple (the same hue as the inbox rows that bring a subagent's words back) so it separates at a glance from the two
  //    message rows (send down / report up), which keep the gold speech bubble ("send-message" — a word travelling
  //    between the two). ——
  dispatchsubagent: { icon: "dispatch-subagent", selfDescribed: true },
  sendsubagentmessage: { icon: "send-message", selfDescribed: true },
  sendparentmessage: { icon: "send-message", selfDescribed: true },
  stopsubagent: { icon: "tool", inlineDetail: agentIdDetail, selfDescribed: true },
  // Listing / inspecting subagents are **query** tools: magnifier (same policy as listing processes).
  listsubagents: { icon: "search", selfDescribed: true },
  subagentstatus: { icon: "search", inlineDetail: agentIdDetail, selfDescribed: true },
  // —— wait for inbox (the intent is the displayed content, no status word at all) ——
  waitmailbox: { icon: "hourglass", inlineDetail: waitMailboxDetail },
};

/** Row spec lookup: unregistered tools (MCP/unknown) return null and the caller takes the generic fallback. */
export function rowSpecOf(name: string): ToolRowSpec | null {
  return TOOL_ROW_SPECS[(name || "").toLowerCase()] ?? null;
}

/** Leading icon: the registered value when present, otherwise the generic fallback (an MCP short name containing search counts as a search tool). */
export function headerIconFor(name: string): ChatIconName {
  const spec = rowSpecOf(name);
  if (spec) return spec.icon;
  const lower = (name || "").toLowerCase();
  const shortName = lower.split("__").pop() || lower;
  if (shortName.includes("search")) return "search";
  return "tool";
}

/** Whether it is self-describing (no status word at all). */
export function isSelfDescribed(name: string): boolean {
  return rowSpecOf(name)?.selfDescribed === true;
}

/** Whether a built-in tool has a custom card component (the list matches `BUILTIN_CARD_NAMES`). */
export function hasCardComponent(name: string): boolean {
  return BUILTIN_CARD_NAMES.includes((name || "").toLowerCase());
}

/** Names of built-in tools that have a custom card (lowercase). The component map lives in `renderers.ts` (.vue imports
 *  cannot live in this file — the esbuild used by node unit tests has no .vue loader, so only pure data modules can be
 *  imported directly by tests). */
export const BUILTIN_CARD_NAMES: readonly string[] = [
  "read", "write", "edit", "apply_patch", "list", "glob", "grep", "bash",
  "switchworkspace", "changedirectory", "copyfile", "waitmailbox", "skill",
  "shelltasklist", "shelltaskkill",
  "dispatchsubagent", "sendsubagentmessage", "stopsubagent", "listsubagents",
  "subagentstatus", "sendparentmessage",
];

/** Card kind (used by the connection layer's `cardKind`): built-in tools are always "builtin", everything else "tool" (the generic card). */
export function cardKindOf(name: string): "builtin" | "tool" {
  return hasCardComponent(name) ? "builtin" : "tool";
}

/** The full set of built-in tool names for tests and consumers to check against (PascalCase, matching engine TL-02). */
export const BUILTIN_TOOL_NAMES: readonly string[] = [
  "Read", "Write", "Edit", "apply_patch", "List", "Glob", "Grep", "Bash",
  "SwitchWorkspace", "ChangeDirectory", "CopyFile", "WaitMailbox", "Skill",
  "ShellTaskList", "ShellTaskKill",
  "DispatchSubagent", "SendSubagentMessage", "StopSubagent", "ListSubagents",
  "SubagentStatus", "SendParentMessage",
];

/** Input JSON (possibly incomplete) → structured object; null when parsing fails (no summary is shown). */
export function parseArgs(argsJson: string): Record<string, unknown> | null {
  if (!argsJson) return null;
  try {
    return JSON.parse(argsJson) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Unified inline summary entry: the registered extractor → text; unregistered / unparsable → empty string. */
export function inlineDetailOf(
  name: string,
  argsJson: string,
  resolveDeviceName?: (id: string) => string,
): string {
  const spec = rowSpecOf(name);
  if (!spec?.inlineDetail) return "";
  const parsed = parseArgs(argsJson);
  if (!parsed) return "";
  return spec.inlineDetail(parsed, resolveDeviceName);
}

/** APP controls also have localized titles on history recorded before the catalogue declared titles. */
export function displayNameOf(name?: string, title?: string): string {
  if (name?.startsWith("anywhere.") && rowSpecOf(name)) {
    return t(`chat.appTools.${name.slice("anywhere.".length)}`);
  }
  if (title?.startsWith("chat.appTools.") && hasMessage(title)) return t(title);
  return title || name || t("chat.tool.tool");
}

/** Convenience type exports (for card component props declarations). */
export type { ToolCall };
