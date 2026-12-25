/**
 * View decisions and copy for the file action card (pure functions, so they can be unit-tested
 * under the Node test runner).
 *
 * This logic was pulled out of FileActionCard.vue so that behaviors such as the failure-state
 * decision and the collapsed-state omission hint can be covered by pure functions without the
 * Vue runtime (frontend tests use node:test + esbuild, no DOM and no mounted components).
 */

import type { EngineReminder, ToolCardPayload } from "@anywhere-x/engine-sdk";
import { t } from "../composables/useLocale";
import { parsePartialJsonObject } from "./partialJsonObject";

export type FileActionStatus =
  | "preparing"
  | "running"
  | "done"
  | "error"
  | "skipped"
  | "blocked"
  | "interrupted";

/** Failure / interruption / denial are not a successfully applied state, but the planned diff is kept. */
export function isFailedStatus(status: FileActionStatus): boolean {
  return status === "error" || status === "interrupted";
}

export interface CanonicalPatchRow {
  type: "context" | "add" | "remove";
  text: string;
  partial?: boolean;
}

export interface CanonicalPatchHunk {
  header: string | null;
  rows: CanonicalPatchRow[];
}

export interface CanonicalRowsPreview {
  rows: PatchPreviewRow[];
  totalRows: number;
}

export interface PatchPreviewRow {
  type: CanonicalPatchRow["type"] | "separator";
  text: string;
  key: string;
  lineNumber: number | null;
  partial?: boolean;
}

/** Trims the canonical rows handed over by the projection layer as-is.
 *
 * When ``showHunkHeadings`` is true, a "change N" divider heading is inserted between hunks.
 * The File Action card leaves it off by default: the change area shows only content lines, never
 * meaningless hunk headings.
 */
export function tailCanonicalRows(
  hunks: CanonicalPatchHunk[],
  limit: number,
  maxLineChars: number,
  showHunkHeadings = false,
): CanonicalRowsPreview {
  // Historical/stale messages may carry structurally incomplete hunk/row data; guard defensively so rendering cannot crash.
  const safeHunks = Array.isArray(hunks) ? hunks.filter((h) => h && Array.isArray(h.rows)) : [];
  const canonicalRows = safeHunks.flatMap((hunk, hunkIndex) => (
    hunk.rows.map((row, rowIndex) => {
      const text = typeof row?.text === "string" ? row.text : "";
      return {
        type: row?.type || "context",
        text: text.length > maxLineChars ? `${text.slice(0, maxLineChars)}…` : text,
        key: `${hunkIndex}:${rowIndex}`,
        lineNumber: 0,
        partial: row?.partial,
        hunkIndex,
        header: hunk?.header,
      };
    })
  )).map((row, index) => ({ ...row, lineNumber: index + 1 }));
  const selected = canonicalRows.slice(-Math.max(0, limit));
  const rows: PatchPreviewRow[] = [];
  let previousHunk: number | null = null;
  for (const row of selected) {
    if (row.hunkIndex !== previousHunk && showHunkHeadings) {
      const header = String(row.header || "").trim();
      const ordinal = t("utils.fileAction.hunkOrdinal", { n: row.hunkIndex + 1 });
      rows.push({
        type: "separator",
        text: header ? `${ordinal} · ${header}` : ordinal,
        key: `hunk:${row.hunkIndex}`,
        lineNumber: null,
      });
    }
    rows.push({
      type: row.type,
      text: row.text,
      key: row.key,
      lineNumber: row.lineNumber,
      ...(row.partial ? { partial: true } : {}),
    });
    previousHunk = row.hunkIndex;
  }
  return {
    rows,
    totalRows: canonicalRows.length,
  };
}

export interface PreparingArgumentField {
  path: Array<string | number>;
  state: "streaming" | "complete";
  redacted: boolean;
  value?: unknown;
}

export interface PreparingFileAction {
  fromPath?: string;
  filePath: string;
  operation: "add" | "update" | "delete" | "move";
  rows: CanonicalPatchRow[];
}

function preparingField(
  fields: ReadonlyArray<PreparingArgumentField>,
  name: string,
): PreparingArgumentField | undefined {
  return fields.find((field) => field.path[field.path.length - 1] === name);
}

function plannedRows(
  type: "add" | "remove",
  field: PreparingArgumentField | undefined,
): CanonicalPatchRow[] {
  if (field?.redacted || typeof field?.value !== "string" || !field.value) return [];
  const normalized = field.value.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (normalized.endsWith("\n")) lines.pop();
  return lines.map((text, index) => ({
    type,
    text,
    ...(field.state === "streaming"
      && !normalized.endsWith("\n")
      && index === lines.length - 1
      ? { partial: true }
      : {}),
  }));
}

/** Maps the write/edit planning-state fields to display plan rows; reads no file and computes no real diff. */
export function preparingFileActionFromFields(
  toolName: string,
  fields: ReadonlyArray<PreparingArgumentField>,
): PreparingFileAction | null {
  const normalized = toolName.trim().toLowerCase();
  if (normalized !== "write" && normalized !== "edit") return null;
  const pathField = preparingField(fields, "file_path") || preparingField(fields, "path");
  const filePath = pathField?.redacted || typeof pathField?.value !== "string"
    ? ""
    : pathField.value;
  if (normalized === "write") {
    return {
      filePath,
      operation: "add",
      rows: plannedRows("add", preparingField(fields, "content")),
    };
  }
  return {
    filePath,
    operation: "update",
    rows: [
      ...plannedRows("remove", preparingField(fields, "old_string") ?? preparingField(fields, "old_text")),
      ...plannedRows("add", preparingField(fields, "new_string") ?? preparingField(fields, "new_text")),
    ],
  };
}

/**
 * Omission hint copy for the expanded state (the tail is cut off when the diff exceeds
 * maxPreviewLines).
 *
 * Rendered in the expanded state only; the collapsed state shows nothing — the card header
 * already carries the +N/−M statistics, so repeating line counts on the mask would be redundant.
 * Returns null when nothing was omitted.
 */
export function truncationHint(
  hiddenLineCount: number,
  maxPreviewLines: number,
): string | null {
  if (hiddenLineCount <= 0) return null;
  return t("utils.fileAction.truncationHint", { shown: maxPreviewLines, hidden: hiddenLineCount });
}

// ---------------------------------------------------------------- tool entry → card props

/**
 * File change (engine `payload.file_change`, TL-16): **present only when the write succeeded and
 * the tool declared it**.
 *
 * `patch` is a unified diff (3 context lines, with `@@` hunk headers, without `---/+++` file
 * headers). The engine can report totals without a patch, or omit a total.
 */
export interface FileChangeLike {
  from_path?: string;
  path?: string;
  change?: string;
  added?: number | null;
  removed?: number | null;
  patch?: string;
  /** True when `patch` exceeds 256 KiB as UTF-8 (the line counts are still complete). */
  patch_truncated?: boolean;
}

export interface FilePatchFile {
  path: string;
  operation: "add" | "update" | "delete" | "move";
  addedLines: number | null;
  removedLines: number | null;
  hunks: CanonicalPatchHunk[];
  /** true = planning state: the lines come from the tool's old/new arguments, not from the file's real diff. */
  planned?: boolean;
}

export interface FilePatch {
  files: FilePatchFile[];
  addedLines: number | null;
  removedLines: number | null;
  /** true = planning state (the card lowers the red/green contrast accordingly and never presents argument readings as confirmed changes). */
  planned?: boolean;
}

/** FileActionCard props (read/write/edit style file tools share one card from start to finish). */
export interface FileAction {
  fromPath?: string;
  id: string;
  toolName: string;
  fileName: string;
  filePath: string;
  phase: string;
  status: FileActionStatus;
  /** Approval request (engine SV-06): when present and unanswered, show the approve/reject buttons. */
  approval?: { blockId: string; reason: string } | null;
  patch?: FilePatch | null;
  /** The nature of this operation: write (add) / edit (update). Used for the title when there is no patch (a failed card with missing arguments, say). */
  operation?: "add" | "update" | "delete" | "move";
  result: string;
  applicationState?: "applied" | "failed" | "unknown" | null;
  /** The projected display title of this tool call. */
  toolTitle?: string;
  systemReminders?: EngineReminder[];
}

/** The facts the tool entry → card props mapping needs (a missing field counts as "absent", never inferred). */
export interface FileToolSnapshot {
  toolName?: unknown;
  title?: unknown;
  callId?: unknown;
  /** Raw argument text (JSON, possibly still streaming) or an already parsed object. */
  arguments?: unknown;
  /** Engine entry status: dispatched / awaitingApproval / awaitingInput / completed / failed / denied / interrupted. */
  status?: unknown;
  argumentsStreaming?: boolean;
  result?: unknown;
  fileChange?: unknown;
  fileChanges?: ToolCardPayload["file_changes"];
}

/**
 * unified diff → canonical hunks.
 *
 * Parses the unified diff the tool returned: `@@` hunk headers do not become display rows (the
 * card only wants content lines), empty hunks are dropped and comment lines such as
 * `\ No newline at end of file` are skipped. When `truncated` is true the last line is marked
 * partial (the engine truncates by bytes, so the final line may be half a line); that affects
 * highlighting only, never the text.
 */
export function parseUnifiedDiffHunks(diffText: string, truncated = false): CanonicalPatchHunk[] {
  const hunks: CanonicalPatchHunk[] = [];
  let current: CanonicalPatchHunk | null = null;
  for (const rawLine of String(diffText ?? "").split("\n")) {
    // File content may be CRLF: a trailing \r is not part of diff syntax.
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("@@")) {
      current = { header: null, rows: [] };
      hunks.push(current);
      continue;
    }
    if (!current || line.startsWith("\\")) continue;
    const marker = line.slice(0, 1);
    const type: CanonicalPatchRow["type"] | null =
      marker === " " ? "context" : marker === "+" ? "add" : marker === "-" ? "remove" : null;
    if (!type) continue;
    current.rows.push({ type, text: line.slice(1) });
  }
  const kept = hunks.filter((hunk) => hunk.rows.length > 0);
  const lastRow = kept[kept.length - 1]?.rows.at(-1);
  if (truncated && lastRow) lastRow.partial = true;
  return kept;
}

/** Engine entry status → card status. `denied` is not "awaiting confirmation": the review was already rejected, so the card lands on the failure face. */
const FILE_ACTION_STATUS: Record<string, FileActionStatus> = {
  dispatched: "running",
  awaitingApproval: "blocked",
  awaitingInput: "blocked",
  completed: "done",
  failed: "error",
  denied: "error",
  interrupted: "interrupted",
  skipped: "skipped",
};

/** The tool has settled: a real diff can only appear after this moment (the engine declares one only on a successful write). */
function isSettledEngineStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "denied" || status === "interrupted";
}

interface ParsedToolArguments {
  /** Whether the raw argument text is complete (false = the model is still emitting arguments). */
  complete: boolean;
  value: Record<string, unknown>;
  fields: PreparingArgumentField[];
}

/** Arguments (raw text or object) → structured fields; streaming incomplete JSON goes through partial parsing, taking only the complete leading values. */
function parseToolArguments(raw: unknown): ParsedToolArguments {
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return { complete: false, value: {}, fields: [] };
    const parsed = parsePartialJsonObject(text);
    return {
      complete: parsed.complete && parsed.value !== null,
      value: parsed.value ?? {},
      fields: parsed.fields.map((field): PreparingArgumentField => ({
        path: field.path,
        state: field.complete ? "complete" : "streaming",
        redacted: false,
        value: field.value,
      })),
    };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const value = raw as Record<string, unknown>;
    return {
      complete: true,
      value,
      fields: Object.entries(value).map(([key, field]): PreparingArgumentField => ({
        path: [key],
        state: "complete",
        redacted: false,
        value: field,
      })),
    };
  }
  return { complete: false, value: {}, fields: [] };
}

function fileChangeOf(value: unknown): FileChangeLike | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const path = typeof record.path === "string" ? record.path : "";
  if (!path) return null;
  return {
    path,
    from_path: stringOf(record.from_path),
    change: typeof record.change === "string" ? record.change : undefined,
    added: typeof record.added === "number" ? record.added : null,
    removed: typeof record.removed === "number" ? record.removed : null,
    patch: typeof record.patch === "string" ? record.patch : "",
    patch_truncated: record.patch_truncated === true,
  };
}

function countRows(hunks: CanonicalPatchHunk[], type: "add" | "remove"): number {
  let total = 0;
  for (const hunk of hunks) {
    for (const row of hunk.rows) if (row.type === type) total += 1;
  }
  return total;
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

/**
 * Patch: **real diff first, plan rows as fallback**.
 *
 * - Use the engine's declared totals. A complete patch can supply missing counts.
 * - the engine has not declared a change yet (output still streaming / waiting for approval /
 *   failed before dispatch, such as a mismatched original) → mechanically map the arguments'
 *   `content` (Write) or `old_*`/`new_*` (Edit) into added/removed lines, **without diffing**:
 *   any diff computed at this moment would be wrong, so the card only shows "these lines will be
 *   added/removed".
 */
function filePatchOf(
  change: FileChangeLike | null,
  planned: PreparingFileAction | null,
  filePath: string,
): FilePatch | null {
  if (change) {
    // The engine can report counts even when it supplies no diff rows.
    const patch = change.patch ?? "";
    const hunks = patch ? parseUnifiedDiffHunks(patch, change.patch_truncated === true) : [];
    const hasCompletePatch = hunks.length > 0 && !change.patch_truncated;
    const addedLines = change.added ?? (hasCompletePatch ? countRows(hunks, "add") : null);
    const removedLines = change.removed ?? (hasCompletePatch ? countRows(hunks, "remove") : null);
    if (!hunks.length && !addedLines && !removedLines) return null;
    return {
      files: [{
        path: change.path || filePath,
        operation: confirmedOperation(change) ?? "update",
        addedLines,
        removedLines,
        hunks,
        planned: false,
      }],
      addedLines,
      removedLines,
      planned: false,
    };
  }
  if (!planned || !planned.rows.length) return null;
  const plannedHunks: CanonicalPatchHunk[] = [{ header: null, rows: planned.rows }];
  const addedLines = countRows(plannedHunks, "add");
  const removedLines = countRows(plannedHunks, "remove");
  return {
    files: [{
      path: filePath || planned.filePath,
      operation: planned.operation,
      addedLines,
      removedLines,
      hunks: plannedHunks,
      planned: true,
    }],
    addedLines,
    removedLines,
    planned: true,
  };
}

// Custom tool previews are raw patch text. Persisted calls carry the same text as `input`.
// Read only explicit patch directives, never file contents, command output or error messages.
function rawPatchInput(raw: unknown): string {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return stringOf((raw as { input?: unknown }).input);
  }
  if (typeof raw !== "string") return "";
  const text = raw.trimStart();
  if (text.startsWith("*** Begin Patch") || text.startsWith("<<")) return text;
  // Live tool calls carry the model's JSON argument stream, not the decoded `input` value.
  // The partial parser exposes the completed prefix of a string field even before the closing
  // quote arrives, which lets the card show file names and +/- counts while the model is still emitting.
  const input = parsePartialJsonObject(raw).fields.find((field) => (
    field.path.length === 1 && field.path[0] === "input" && typeof field.value === "string"
  ));
  return typeof input?.value === "string" ? input.value : "";
}

// The parser accepts the same patch wrapped in <<EOF. Only remove outer
// markers; spaces on update lines are significant and must survive streaming.
function patchInput(raw: unknown): string {
  let text = rawPatchInput(raw).trimStart().replaceAll("\r\n", "\n");
  const wrapper = /^<<(?:EOF|'EOF'|"EOF")\n/.exec(text);
  if (wrapper) text = text.slice(wrapper[0].length).trimStart().replace(/\nEOF\s*$/, "");
  return text.replace(/\n[^\S\n]*\*\*\* End Patch\s*$/, "\n*** End Patch");
}

const patchOperations = { Add: "add", Update: "update", Delete: "delete" } as const;
type Operation = PreparingFileAction["operation"];
/** The row's own action word: which of the file-edit kinds this one row is (the icon follows it too). */
function patchLabel(operation?: Operation): string {
  return t(operation === "move" ? "Move File" : operation === "add" ? "Create File" : operation === "delete" ? "Delete File"
    : operation === "update" ? "Edit File" : "File Edit");
}

function confirmedOperation(change: FileChangeLike | null): Operation | undefined {
  return change?.change === "moved" ? "move" : change?.change === "created" ? "add" : change?.change === "deleted" ? "delete"
    : change?.change === "modified" ? "update" : undefined;
}

/** The tools the timeline draws as file rows: one row per edited file, from the patch or the single write/edit. */
const FILE_EDIT_TOOLS: ReadonlySet<string> = new Set(["apply_patch", "write", "edit"]);

export function isFileEditTool(name: unknown): boolean {
  return FILE_EDIT_TOOLS.has(stringOf(name).trim().toLowerCase());
}

function* patchHeaders(input: string) {
  if (!/^\*\*\* Begin Patch[^\S\n]*\n/.test(input)) return;
  let updating = false;
  const header = /^([^\S\n]*)\*\*\* (Add|Update|Delete) File: ([^\n]*)(?:\n\*\*\* Move to: ([^\n]*))?|^\*\*\* End Patch[^\S\n]*$/gm;
  for (const match of input.matchAll(header)) {
    if (!match[2]) return;
    // In an Update, an indented file header is literal context, not a target.
    if (updating && match[1]) continue;
    updating = match[2] === "Update";
    const move = updating && match[4] !== undefined;
    const source = match[3].trimEnd();
    yield { operation: move ? "move" as const : patchOperations[match[2] as keyof typeof patchOperations],
      filePath: move ? match[4].trimEnd() : source, fromPath: move ? source : undefined,
      start: match.index, body: match.index + match[0].length };
  }
}

/** Creating, editing, moving and deleting are all one kind of work in the summary: changing files. */
export function fileEditTitle(): string {
  return t("File Edit");
}

/** A truncated argument preview must not be shown as a complete list of approval targets. */
export function patchApprovalTargets(raw: unknown) {
  const input = patchInput(raw);
  if (!/\r?\n\*\*\* End Patch(?:\r?\n)?$/.test(input)) return [];
  return [...patchHeaders(input)];
}

function patchPlans(raw: unknown, streaming: boolean): PreparingFileAction[] {
  const input = patchInput(raw);
  const headers = [...patchHeaders(input)];
  return headers.map(({ operation, filePath, fromPath, body }, index) => {
    const rows: CanonicalPatchRow[] = [];
    const lines = input.slice(body, headers[index + 1]?.start).split(/\r?\n/);

    for (const [i, line] of lines.entries()) {
      if (line.startsWith("*** ")) break;
      if (operation === "delete" || (operation === "add" && line[0] !== "+")) continue;
      const type = line[0] === "+" ? "add" : line[0] === "-" ? "remove" : line[0] === " " ? "context" : null;
      if (type) rows.push({ type, text: line.slice(1), ...(streaming && i === lines.length - 1 ? { partial: true } : {}) });
    }
    return { operation, filePath, fromPath, rows };
  });
}

/**
 * Tool entry → file card props (**single source of truth**; the renderer only forwards the
 * shape).
 *
 * The three fact tiers each cover their own part: the live state has only arguments (plan rows),
 * the successful terminal state has the engine's real diff, and failure/denial has no
 * `file_change` — the plan rows stay put and the card renders the error reason below the diff, so
 * a "failed write" still shows what was meant to change before showing why it did not.
 */
export function fileActionsFromTool(snapshot: FileToolSnapshot): FileAction[] {
  const change = fileChangeOf(snapshot.fileChange);
  if (stringOf(snapshot.toolName).toLowerCase() !== "apply_patch") {
    const args = parseToolArguments(snapshot.arguments);
    return [fileAction(snapshot, change, preparingFileActionFromFields(stringOf(snapshot.toolName), args.fields), args)];
  }
  if (snapshot.fileChanges?.length) {
    return snapshot.fileChanges.map(receipt => {
      const status = receipt.edit_outcome ?? receipt.outcome;
      const action = fileAction({ ...snapshot, status, argumentsStreaming: false,
        result: status === "completed" || status === "skipped" ? "" : snapshot.result,
      }, fileChangeOf(receipt), null);
      if (receipt.edit_outcome) {
        action.toolTitle = t(receipt.edit_outcome === "interrupted" ? "chat.file.movedEditUnknown" : "chat.file.movedEditFailed");
      }
      return action;
    });
  }
  // A rejected patch has no receipts:
  // keep its individual plans visible, but never publish them as applied changes.
  const plans = change ? [] : patchPlans(snapshot.arguments, !!snapshot.argumentsStreaming);
  return (plans.length ? plans : [null]).map(plan => fileAction(snapshot, change, plan));
}

export function fileActionFromTool(snapshot: FileToolSnapshot): FileAction {
  return fileActionsFromTool(snapshot)[0];
}

function fileAction(snapshot: FileToolSnapshot, change: FileChangeLike | null,
  planned: PreparingFileAction | null, args?: ParsedToolArguments): FileAction {
  const toolName = stringOf(snapshot.toolName) || "file";
  const engineStatus = stringOf(snapshot.status) || "dispatched";
  const status = snapshot.argumentsStreaming ? "preparing" : FILE_ACTION_STATUS[engineStatus] ?? "running";
  const isPatch = toolName.toLowerCase() === "apply_patch";
  const operation = confirmedOperation(change) ?? planned?.operation
    ?? (isPatch ? undefined : /(write|create)/.test(toolName.toLowerCase()) ? "add" : "update");
  const filePath = change?.path
    || stringOf(args?.value.path)
    || stringOf(args?.value.file_path)
    || planned?.filePath
    || "";
  const fromPath = change?.from_path || planned?.fromPath;
  const patch = filePatchOf(change, isPatch && status === "done" ? null : planned, filePath);
  return {
    id: stringOf(snapshot.callId),
    toolName,
    fileName: fromPath ? (baseName(fromPath) === baseName(filePath)
      ? `${fromPath} → ${filePath}` : `${baseName(fromPath)} → ${baseName(filePath)}`) : baseName(filePath),
    fromPath,
    filePath,
    operation,
    phase: engineStatus === "denied"
      ? "rejected"
      : !isSettledEngineStatus(engineStatus) && (isPatch ? snapshot.argumentsStreaming : !args?.complete)
        ? "generating"
        : "",
    status,
    patch,
    result: stringOf(snapshot.result),
    applicationState:
      status === "done"
        ? "applied"
        : engineStatus === "interrupted"
          ? "unknown"
          : status === "error"
            ? "failed"
            : null,
    toolTitle: isPatch ? patchLabel(operation) : stringOf(snapshot.title) || toolName,
  };
}
