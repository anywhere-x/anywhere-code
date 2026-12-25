import type { ConversationEntry } from "@anywhere-x/conversation-data";
import { fileActionsFromTool, type FileAction, type FileToolSnapshot } from "../utils/fileActionView";
import { deviceErrorMessage } from "../utils/deviceErrorMessage";

/**
 * A patch is presented as one tool call per file it names.
 *
 * Nothing new is built on top of the fold rules for it: each file is an ordinary tool item, so
 * "two in a row fold" and "count by label" apply to a patch exactly as to separate calls.
 */

/** The one row an item split out of a patch draws; set at projection, read as is at render. */
export interface PatchFileEntry extends ConversationEntry {
  kind: "toolCall";
  /** The call this file belongs to; every part keeps the call's own id. */
  callId?: string;
  fileAction: FileAction;
  /** Declared by the split: this part is the first file of its call, so what belongs to the call as a whole shows here. */
  callHead: boolean;
}

/** Whether an item is one file of a split patch, by the field the split sets — never by name or shape. */
export function patchFileEntryOf(entry: ConversationEntry): PatchFileEntry | null {
  return entry.kind === "toolCall" && Object.hasOwn(entry, "fileAction") ? entry as PatchFileEntry : null;
}

/**
 * A tool item as the file-card mapping reads it. The one place that knows which item fields feed
 * the rows, so the split at projection and the rendering of an ordinary call can never diverge.
 */
export function fileToolSnapshotOf(item: {
  key: string; name?: string; title?: string; declaredTitle?: string; callId?: string;
  arguments?: unknown; argumentsStreaming?: boolean; status?: unknown; error?: unknown; result?: unknown;
  fileChange?: unknown; fileChanges?: unknown;
}): FileToolSnapshot {
  return {
    toolName: item.name ?? "file",
    // The row reads the declared title; `title` itself may name the fold category instead.
    title: item.declaredTitle ?? item.title,
    callId: item.callId ?? item.key,
    arguments: item.arguments,
    argumentsStreaming: item.argumentsStreaming,
    status: item.status,
    result: deviceErrorMessage(item.error as Parameters<typeof deviceErrorMessage>[0], String(item.result ?? "")),
    fileChange: item.fileChange,
    fileChanges: item.fileChanges as FileToolSnapshot["fileChanges"],
  };
}

function rowsOf(entry: ConversationEntry): FileAction[] | null {
  if (entry.kind !== "toolCall" || String(entry.name).trim().toLowerCase() !== "apply_patch") return null;
  return fileActionsFromTool(fileToolSnapshotOf(entry));
}

/**
 * Split every patch call into one entry per file, in place, keeping the call's position and order
 * of files. Other entries pass through untouched (same object, same key).
 *
 * Every patch is split, a one-file patch included, and a part is keyed by its file's position in
 * the patch. Both follow from the arguments streaming in: a file's name grows character by
 * character, and a second file appears without warning, so position is the only thing that is
 * stable — and a key that changed when the second file arrived would rebuild the first row.
 */
export function splitPatchEntries(entries: readonly ConversationEntry[]): ConversationEntry[] {
  const out: ConversationEntry[] = [];
  for (const entry of entries) {
    const rows = rowsOf(entry);
    if (!rows) {
      out.push(entry);
      continue;
    }
    const { fileChanges: _receipts, fileChange: _receipt, ...call } = entry;
    for (const [index, fileAction] of rows.entries()) {
      out.push({ ...call, key: `${entry.key}#${index}`, fileAction, callHead: index === 0 });
    }
  }
  return out;
}
