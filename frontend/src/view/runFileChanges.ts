import { parseDeviceFileUri } from "@anywhere-x/engine-sdk/browser";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";
import type { ToolCallItem } from "./items";

export interface RunFileEdit {
  key: string;
  toolName: string;
  change: NonNullable<ToolCallItem["fileChange"]>;
}

export interface RunChangedFile {
  /** Stable file identity within a run: execution device plus canonical path. */
  key: string;
  deviceId: string | null;
  path: string;
  added: number | null;
  removed: number | null;
  edits: RunFileEdit[];
}

export interface RunFileChangesItem extends TimelineNode {
  kind: "runFileChanges";
  runKey: string;
  files: RunChangedFile[];
}

function lineCount(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Sum confirmed tool changes, not a net diff between the beginning and end of a run. */
export function sumFileChangeCounts(values: Array<number | null>): number | null {
  return values.some(value => value === null) ? null : values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

/** Pure projection over loaded facts. Never fetch history or count argument previews as applied edits. */
export function runFileChangeCards(items: readonly TimelineNode[]): RunFileChangesItem[] {
  const filesByRun = new Map<string, Map<string, RunChangedFile>>();
  const seen = new Set<string>();
  for (const node of items) {
    if (node.kind !== "toolCall" || !node.runKey || seen.has(node.key)) continue;
    const tool = node as ToolCallItem;
    if (!["edit", "write", "apply_patch"].includes(tool.name.toLowerCase())) continue;
    // A failed batch can contain an already committed prefix. Never count the draft or skipped tail.
    const changes = tool.fileChanges?.filter(change => change.outcome === "completed")
      ?? (tool.status === "completed" && !tool.isError && tool.fileChange ? [tool.fileChange] : []);
    seen.add(node.key);
    for (const [index, change] of changes.entries()) {
      if (!change?.path) continue;
      const added = lineCount(change.added), removed = lineCount(change.removed);
      // Writing identical content is not a modification; an empty newly created file still is.
      if (change.change === "modified" && added === 0 && removed === 0 && !change.patch) continue;
      let files = filesByRun.get(node.runKey);
      if (!files) filesByRun.set(node.runKey, files = new Map());
      const location = change.uri === undefined ? null : parseDeviceFileUri(change.uri);
      const deviceId = change.uri === undefined
        ? (typeof change.device_id === "string" && change.device_id.trim() ? change.device_id : null)
        : (location?.device ?? null);
      const path = location?.path ?? change.path;
      const key = JSON.stringify([deviceId, path]);
      let file = files.get(key);
      if (!file) {
        file = { key, deviceId, path, added: 0, removed: 0, edits: [] };
        files.set(key, file);
      }
      file.added = sumFileChangeCounts([file.added, added]);
      file.removed = sumFileChangeCounts([file.removed, removed]);
      file.edits.push({ key: tool.fileChanges ? `${node.key}:${index}` : node.key, toolName: tool.name, change });
    }
  }
  const summaries: RunFileChangesItem[] = [];
  for (const run of items) {
    if (run.kind !== "run" || run.terminal !== true) continue;
    const runId = String(run.runId);
    const files = filesByRun.get(runId);
    if (!files?.size) continue;
    summaries.push({
      key: `${run.key}:file-changes`, rev: run.rev, kind: "runFileChanges",
      runKey: runId, terminal: true, files: [...files.values()],
    });
  }
  return summaries;
}
