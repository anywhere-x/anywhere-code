import { parseDeviceFileUri } from "@anywhere-x/engine-sdk/browser";
/** Pure adaptation from business nodes to component props; mounts no component and touches no network or DOM. */
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";
import type { MessageFileBlock } from "../api";
import type { ToolCall } from "../components/chat/toolcards/types";
import { displayNameOf } from "../components/chat/toolcards/registry";
import { parsePartialJsonObject } from "../utils/partialJsonObject";
import { fileActionsFromTool } from "../utils/fileActionView";
import { t } from "../composables/useLocale";
import { deviceErrorMessage } from "../utils/deviceErrorMessage";
import type { ToolCallItem } from "./items";
import { fileToolSnapshotOf, patchFileEntryOf } from "./patchEntries";

/**
 * Node → the input of the raw tool card (**reusing the existing tool card rendering** instead of painting another
 * one).
 *
 * This step is product-side shape adaptation: the engine's `tool.*` cards and `ToolCall` express the same thing,
 * only with different field names (`arguments` ↔ `args`) and different status enums.
 */
/**
 * Tool arguments → structured object (**streaming-safe**).
 *
 * A live tool entry from the engine hands over JSON text that may not be complete yet (SDK: `arguments: string`).
 * Calling `JSON.parse` alone yields `{}` until the arguments finish streaming — a Bash card with no command, a
 * file card with no file name — so while long arguments stream (a large Write) the user stares at an empty card.
 *
 * So when the full parse fails it falls back to a partial parse: completed fields are used directly, an unfinished
 * string takes the prefix received so far (objects/arrays are taken only once closed, so half a structure is never
 * treated as a value).
 */
function argsOf(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "string") return raw as Record<string, unknown>;
  const text = raw.trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    const out: Record<string, unknown> = {};
    for (const field of parsePartialJsonObject(text).fields) {
      const [head] = field.path;
      if (field.path.length !== 1 || typeof head !== "string") continue;
      if (!field.complete && field.value_kind !== "string") continue;
      out[head] = field.value;
    }
    return out;
  }
}

/**
 * Engine attachments → `MessageItem` file blocks.
 *
 * The engine provides a "flat attachment array" (`messages[].attachments`) whose field names are not guaranteed to
 * be normalized; values are read leniently here and a block is produced only when both path and device id are
 * present (an attachment without a path cannot render a chip). **Image attachments never become file blocks** —
 * `imageAttachmentsOf` routes them into thumbnails (the gallery above the user message bubble) so they no longer
 * mix into the body as file chips or links.
 */
export function fileBlocksOf(attachments: readonly unknown[]): MessageFileBlock[] {
  return attachmentBlocksOf(attachments.filter((raw) => !isImageAttachment((raw ?? {}) as Record<string, unknown>)));
}

/** Attachment blocks of a complete message (for copy/edit), preserving order and MIME for image refill. */
export function attachmentBlocksOf(attachments: readonly unknown[]): MessageFileBlock[] {
  const out: MessageFileBlock[] = [];
  for (const raw of attachments) {
    const file = (raw ?? {}) as Record<string, unknown>;
    const location = (file.location ?? {}) as Record<string, unknown>;
    const reference = typeof file.uri === "string" ? parseDeviceFileUri(file.uri) : null;
    if (typeof file.uri === "string" && !reference) continue;
    const path = reference?.path ?? String(file.path ?? file.file_path ?? location.path ?? "");
    if (!path) continue;
    const deviceId = reference?.device ?? String(file.deviceId ?? file.device_id ?? location.deviceId ?? "local");
    const filename = file.name ?? file.filename ?? file.fileName ?? location.filename;
    const mime = String(file.mime_type ?? file.mimeType ?? "");
    out.push({
      type: "file",
      path,
      ...(filename ? { filename: String(filename) } : {}),
      ...(mime ? { mime_type: mime } : {}),
      ...(file.isDir === true || file.is_dir === true ? { is_dir: true } : {}),
      location: { deviceId, path },
    });
  }
  return out;
}

/** Whether an attachment is an image (mime prefix check; field names read leniently). */
function isImageAttachment(file: Record<string, unknown>): boolean {
  const mime = String(file.mime_type ?? file.mimeType ?? "");
  return mime.startsWith("image/");
}

/** Normalized shape of an image attachment: a thumbnail is renderable only with both device and path present. */
export interface UserImageAttachment {
  deviceId: string;
  path: string;
  name: string;
}

/**
 * Images among the engine attachments → a thumbnail list (the input of the gallery above the user message bubble).
 *
 * Same lenient reading as `fileBlocksOf`: a thumbnail is produced only when the mime is `image/*` and both path and
 * device id are present; other attachments (not an image, or no path) are not here. Together the two functions do
 * one complete triage of the same attachment array: images go to the gallery, files to chips, incomplete items are
 * dropped.
 */
export function imageAttachmentsOf(attachments: readonly unknown[]): UserImageAttachment[] {
  const out: UserImageAttachment[] = [];
  for (const raw of attachments) {
    const file = (raw ?? {}) as Record<string, unknown>;
    if (!isImageAttachment(file)) continue;
    const location = (file.location ?? {}) as Record<string, unknown>;
    const reference = typeof file.uri === "string" ? parseDeviceFileUri(file.uri) : null;
    if (typeof file.uri === "string" && !reference) continue;
    const path = reference?.path ?? String(file.path ?? file.file_path ?? location.path ?? "");
    if (!path) continue;
    const deviceId = reference?.device ?? String(file.deviceId ?? file.device_id ?? location.deviceId ?? "local");
    const name = file.name ?? file.filename ?? file.fileName;
    out.push({ deviceId, path, name: String(name || t("view.attachment.untitledImage")) });
  }
  return out;
}

/** Node → ShellCard input (command tools such as Bash). */
/** An unresolved human approval is displayed on the tool card. The decision panel owns the response. */
function approvalOf(raw: Record<string, unknown>): { blockId: string; reason: string } | null {
  if (raw.terminal === true || ["completed", "failed", "denied", "interrupted"].includes(String(raw.status))) return null;
  const req = (raw as { approvalRequest?: Record<string, unknown> }).approvalRequest;
  const done = (raw as { approvalResult?: unknown }).approvalResult;
  if (!req || done || req.reviewer === "ai") return null;
  const blockId = typeof req.block_id === "string" ? req.block_id : "";
  if (!blockId) return null;
  const reason = (req.reason as Record<string, unknown> | undefined)?.reason;
  return { blockId, reason: typeof reason === "string" ? reason : "" };
}

export function toShellView(node: TimelineNode): Record<string, unknown> {
  const raw = node as ToolCallItem;
  const args = argsOf(raw.arguments);
  const status = raw.status ?? "dispatched";
  const map: Record<string, "preparing" | "running" | "done" | "error" | "blocked" | "interrupted"> = {
    dispatched: "running", awaitingApproval: "blocked", awaitingInput: "blocked",
    completed: "done", failed: "error", denied: "error", interrupted: "interrupted",
  };
  return {
    id: raw.callId ?? node.key,
    name: raw.name ?? "Bash",
    title: displayNameOf(raw.name, raw.title),
    approval: approvalOf(raw),
    command: String(args.command ?? ""),
    cwd: String(args.cwd ?? ""),
    purpose: String(args.description ?? args.intent ?? ""),
    output: deviceErrorMessage(raw.error, raw.result ?? ""),
    systemReminders: raw.systemReminders,
    backgrounded: Boolean(raw.backgroundProcess),
    logUri: typeof raw.backgroundProcess?.log_uri === "string" ? raw.backgroundProcess.log_uri : undefined,
    executionTimeMs: raw.executionTimeMs,
    status: raw.argumentsStreaming ? "preparing" : map[status] ?? "running",
  };
}

/** Node → FileActionCard input (file tools such as read/write/edit).
 *
 * "What this card shows" is decided entirely by `fileActionFromTool` (a pure function, unit-testable): the live
 * state builds plan rows from the arguments, the final state uses the real diff from the engine's
 * `file_change.patch` with the real added/removed line counts, and the failed state keeps the plan rows and hands
 * the error reason to the card to render below the diff. Only the approval payload is added here.
 * A patch is one node per file already, so a node is always exactly one row. */
export function toFileView(node: TimelineNode): Record<string, unknown> {
  const raw = node as ToolCallItem;
  // A file split out of a patch carries the one row it draws; any other item computes its row here.
  const part = patchFileEntryOf(raw);
  const file = part ? part.fileAction : fileActionsFromTool(fileToolSnapshotOf(raw))[0];
  return { ...file, approval: approvalOf(raw), systemReminders: part && !part.callHead ? undefined : raw.systemReminders };
}

export function toToolCallView(node: TimelineNode): ToolCall {
  const raw = node as ToolCallItem & {
    /** Wait card: the segment where the engine's `wait.started` is merged into the tool card (including deadline, epoch seconds). */
    waitRequest?: { deadline?: number; awaiting?: string; block_id?: string; call_id?: string };
    /** Workspace facts the engine declares with tool.ended when switching/setting the workspace succeeds. */
    workspaces?: { current_workspace_id?: string; list?: Array<{ id?: string; cwd?: string }> };
  };
  const status = raw.status ?? "dispatched";
  const map: Record<string, ToolCall["status"]> = {
    dispatched: "running",
    awaitingApproval: "blocked",
    awaitingInput: "blocked",
    completed: "done",
    failed: "error",
    denied: "error",
    interrupted: "interrupted",
  };
  const args = raw.arguments;
  return {
    id: raw.callId ?? node.key,
    name: raw.name ?? "tool",
    approval: approvalOf(raw),
    source: "builtin",
    serverName: "",
    title: displayNameOf(raw.name, raw.title),
    args: typeof args === "string" ? args : args === undefined ? "" : JSON.stringify(args),
    result: deviceErrorMessage(raw.error, raw.result ?? ""),
    systemReminders: raw.systemReminders,
    waitRequest: raw.waitRequest,
    waitResult: raw.waitResult,
    status: raw.argumentsStreaming ? "preparing" : map[status] ?? "running",
    executionTimeMs: raw.executionTimeMs,
    attachments: raw.attachments,
    childAgentId: raw.childAgentId,
    // The preferred basis for the countdown: the absolute deadline the engine computed when the wait started.
    ...(typeof raw.waitRequest?.deadline === "number"
      ? { deadline: raw.waitRequest.deadline }
      : {}),
    ...(raw.workspaces ? { workspaces: raw.workspaces } : {}),
    // Tool progress (SV-13) reaches the card only through the projection, which attaches it to executing calls alone.
    ...(typeof raw.progressPercent === "number" ? { progressPercent: raw.progressPercent } : {}),
    ...(typeof raw.progressLabel === "string" && raw.progressLabel ? { progressLabel: raw.progressLabel } : {}),
  };
}
