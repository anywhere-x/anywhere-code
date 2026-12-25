import { isWaitToolName } from "@anywhere-x/conversation-data";
/** The wait tool's product verdict and the projection strategy share one implementation. */
export { isWaitToolName } from "@anywhere-x/conversation-data";
import type { ChatIconName } from "./ChatIcon.vue";
import type { SubagentDirectoryEntry } from "./subagentDirectory";
import { formatDuration } from "../../utils/relativeTime";
import { parsePartialJsonObject } from "../../utils/partialJsonObject";
import { t } from "../../composables/useLocale";
import {
  headerIconFor,
  inlineDetailOf,
  isSelfDescribed,
  displayNameOf,
} from "./toolcards/registry";

export { headerIconFor } from "./toolcards/registry";

/**Display threshold for long-running tool cards: a card whose duration exceeds 3 minutes gets a duration readout at the
 * right end (short calls are not disturbed — the vast majority of tools return in seconds, and tagging every one with a
 * duration would only drown the row's information). */
export const LONG_TOOL_DURATION_MS = 3 * 60 * 1000;

/**Duration readout at the right end of a tool card row: formatted copy when the duration exceeds the threshold, otherwise
 * an empty string.
 *
 * Source = the engine tool message's message.execution_time_ms (the measured execution duration written when tool.ended
 * settles, the same source as the journal). A running card has no such value — it appears only after settling, which
 * naturally means "final duration". */
export function longToolDurationLabel(executionTimeMs: number | null | undefined): string {
  if (typeof executionTimeMs !== "number" || !Number.isFinite(executionTimeMs)) return "";
  if (executionTimeMs < LONG_TOOL_DURATION_MS) return "";
  return formatDuration(executionTimeMs);
}

export type ToolCallViewInput = {
  source: "builtin" | "mcp";
  status: "preparing" | "running" | "done" | "error" | "blocked" | "interrupted";
  /**Tool name (lowercased for normalization), used to specialize the icon. */
  name?: string;
};

export type ToolCallRowView = {
  headerIcon: ChatIconName;
  statusIcon: ChatIconName | null;
  statusText: string;
  active: boolean;
};

/**Fact-card state set: the tool call has settled (done/failed/interrupted/moved to background — in the background case the
 * tool itself already returned and the process is reported separately by the background receipt), with the settled copy
 * "tool executed". */
const TOOL_CARD_SETTLED_STATUSES = new Set(["done", "error", "interrupted", "background"]);

/**State prefix of class-B tool rows: the rows that carry **only the tool name/short label and no action word in the
 * title** (MCP tools, tools not mapped in the engine's title table) — "running" while in flight and "tool executed" once
 * settled; the status word is the only state source for such rows.
 * Tool families whose row title is itself an action phrase (read file / write file / run command, ...) do not go through
 * here; see the registry's selfDescribed list. */
/**Whether the tool call has really been emitted (argument streaming finished).
 *
 * Subagent dispatch/send cards use it to decide whether the details can be opened: during ``preparing`` the args are still
 * streaming, the subagent identity can only be guessed from the task text/mode, and opening would easily look like something
 * else was opened; once the call is emitted it can be opened to watch progress (running / awaiting confirmation / settled)
 * without waiting for it to finish. */
export function isToolCallIssued(status: string): boolean {
  return status !== "preparing";
}

export function toolCardStatePrefix(status: string): string {
  if (status === "preparing") return "";
  if (TOOL_CARD_SETTLED_STATUSES.has(status)) return t("chat.tool.cardPrefixSettled");
  return t("chat.tool.cardPrefixRunning");
}

/** Wait and self-describing tools use their action title alone. */
export function toolRowStatePrefix(name: string, status: string): string {
  const lower = (name || "").toLowerCase();
  if (isWaitToolName(lower)) {
    // Suspended waiting is not "running": the hourglass icon and the settled state already carry the status.
    return "";
  }
  if (isSelfDescribed(lower)) return "";
  return toolCardStatePrefix(status);
}

/**Subagent dispatch tool (engine tool `DispatchSubagent`): the row summary becomes "async task · task", and a click opens
 * the subagent details panel directly without expanding arguments/results. */
export function isSubagentDispatchTool(name: string): boolean {
  const lower = (name || "").toLowerCase();
  return lower === "dispatchsubagent";
}

/**Subagent send tool (engine tool `SendSubagentMessage`): a custom card reading "send message · {label}" with the title on
 * the secondary line plus the delivery state; a click opens the same details panel as the dispatch card. */
export function isSubagentSendTool(name: string): boolean {
  const lower = (name || "").toLowerCase();
  return lower === "sendsubagentmessage";
}

/**Subagent upstream report tool (engine tool `SendParentMessage`, visible on the subagent side only): a custom row reading
 * "report upstream · {title}", using the speech bubble shared with messaging a subagent — both rows are one word
 * travelling between the two sides, and the copy tells the direction. */
export function isParentSendTool(name: string): boolean {
  const lower = (name || "").toLowerCase();
  return lower === "sendparentmessage";
}

export interface SubagentDispatchView {
  childAgentId: string;
  /**Parent tool-call id of this card (the bare id — already normalized from the card source key): used for identity
   * fallback addressing (toolCallId -> dispatch counterpart). */
  toolCallId: string;
  task: string;
  mode: "sync" | "async";
  /**Subagent result state (mapped to the details panel header state badge). */
  status: "running" | "done" | "failed" | "stopped";
  agentLabel: string;
  /** Completed argument fields; optional for send-card focus requests. */
  agentName?: string;
  /** The subagent's own name as declared by the dispatch argument `name` (engine BL-30); empty when the model declared none. */
  ownName?: string;
  /** Raw receipt phase; successful tool completion is not child-run completion. */
  receiptStatus?: string;
  /** Explicit `task_title`, separate from the fallback used by `task`. */
  taskTitle?: string;
  taskBody?: string;
  /**Final reply text of a synchronous subagent (result.output.text; empty string by default). */
  output: string;
  /**Source marker of the send card (SendSubagentMessage): the subagent identity is matched by child_agent_id only (a send's
   * tool_call has no dispatch counterpart, and task/mode guessing would wrongly bind to a sibling dispatch).
   * Defaults to false for dispatch cards — they keep the task-text/mode fallback binding chain. */
  sendOrigin?: boolean;
}

/**The current DispatchSubagent only dispatches asynchronously: in flight it shows async dispatch, and once settled it shows async task. */
export function subagentDispatchRowPrefix(status: string): string {
  if (TOOL_CARD_SETTLED_STATUSES.has(status)) {
    return t("chat.subagent.dispatchRowSettled");
  }
  return t("chat.subagent.dispatchRowRunning");
}

/** Completed top-level strings remain available while the surrounding argument object streams.
 * Incomplete names are never used as identities, and unfinished escapes never leak into card text.
 *
 * Two engine contracts are persisted on dispatch cards, so both are read:
 * - current (BL-30, engine 4d36134f): `template` is the definition the dispatch selects — the only argument
 *   that identifies the catalogue entry — while `name` is the subagent's own name, which the model may omit;
 * - earlier cards: `name` was the definition and `template` did not exist, so there is no own name to read. */
export function dispatchArgumentFields(args: string): { agentName: string; ownName: string; taskTitle: string; taskBody: string } {
  const fields = new Map<string, string>();
  for (const field of parsePartialJsonObject(args).fields) {
    if (field.path.length !== 1 || !field.complete || typeof field.value !== "string") continue;
    const key = field.path[0];
    if (typeof key === "string") fields.set(key, field.value);
  }
  const template = (fields.get("template") || "").trim();
  const declaredName = (fields.get("name") || "").trim();
  return {
    agentName: template || declaredName,
    ownName: template ? declaredName : "",
    taskTitle: (fields.get("task_title") || "").trim(),
    taskBody: fields.get("task") || "",
  };
}

/** Details must address an observed child, never guess a sibling from its name/task. */
export function dispatchCanOpen(view: Pick<SubagentDispatchView, "childAgentId"> | null | undefined, toolStatus: string): boolean {
  return isToolCallIssued(toolStatus) && Boolean(view?.childAgentId.trim());
}

/** Dispatch arguments provide display text; receipts provide the real child identity.
 * Child-run settlement is resolved separately and exclusively from this dispatch's facts. */
export function subagentDispatchView(
  name: string,
  args: string,
  result: string,
  contentChildAgentId?: string,
  cardInterrupted?: boolean,
  toolCallId?: string,
): SubagentDispatchView | null {
  if (!isSubagentDispatchTool(name)) return null;
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(result);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
  } catch { /* No receipt yet. */ }
  const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
  const childAgentId = text(payload.child_agent_id) || text(payload.agent_id) || text(contentChildAgentId);
  const { agentName, ownName, taskTitle, taskBody } = dispatchArgumentFields(args);
  const task = taskTitle || taskBody.trim().slice(0, 50) || text(payload.task);
  const rawStatus = text(payload.status).toLowerCase();
  const outputRaw: unknown = payload.output;
  return {
    childAgentId,
    toolCallId: toolCallIdOf(toolCallId || ""),
    task,
    taskTitle,
    taskBody,
    agentName,
    ownName,
    receiptStatus: rawStatus,
    mode: "async",
    status: !childAgentId ? (cardInterrupted ? "stopped" : "running")
      : rawStatus === "failed" || rawStatus === "error" || payload.error
      ? "failed"
      : rawStatus === "interrupted" || cardInterrupted ? "stopped"
        : rawStatus === "completed" || rawStatus === "done" ? "done" : "running",
    // Fallback text only; the row is authoritative once it exists. The subagent's own name (BL-30) reads first.
    agentLabel: text(payload.agent_label) || ownName || agentName,
    output: typeof outputRaw === "object" && outputRaw !== null
      ? text((outputRaw as Record<string, unknown>).text)
      : text(outputRaw),
  };
}

/**Send card view (the SendSubagentMessage custom card): the title reads "send message · {label}", with the secondary line
 * carrying the title (the message title declared in the tool arguments) and the delivery state. */
export interface SubagentSendView {
  /**Target subagent (child agent id) — filled in order from args/result/activity frame. */
  agentId: string;
  toolCallId: string;
  /**Tool argument `task_title`: the title the model gave this instruction (the engine schema's field name; older cards may
   *  omit it, and the row then only shows "send message · target"). */
  title: string;
  /**Tool argument `task`: the instruction body actually sent to the subagent (raw markdown).
   *  The row can show the full instruction as a tooltip. */
  body: string;
  /** Receipt label/name, then the current session's complete directory, then the actual recipient id. */
  agentLabel: string;
  agentName: string;
  status: "running" | "done" | "failed" | "stopped";
  /**Idempotent-dedup hit (the duplicate instruction was already delivered) — distinguishes the delivery state copy. */
  deduplicated: boolean;
}

/**Resolve the recipient by its actual id against the current session's complete directory.
 * Current engine receipts contain only status, so args remain the identity source; historical
 * receipt labels/names take priority when present. Directory absence falls back to the id. */
export function subagentSendView(
  name: string,
  args: string,
  result: string,
  cardInterrupted?: boolean,
  toolCallId?: string,
  directory?: ReadonlyArray<SubagentDirectoryEntry>,
): SubagentSendView | null {
  if (!isSubagentSendTool(name)) return null;
  const parseRecord = (value: string): Record<string, unknown> => {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch { return {}; }
  };
  const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
  const argPayload = parseRecord(args);
  const payload = parseRecord(result);
  const agentId = text(payload.agent_id) || text(argPayload.agent_id);
  const recipient = agentId ? directory?.find(item => item.agentId === agentId) : undefined;
  const agentLabel = text(payload.agent_label) || text(payload.agent_name)
    || text(recipient?.label) || text(recipient?.name) || agentId;
  const agentName = text(payload.agent_name) || text(recipient?.name);
  const hasError = payload.error !== undefined && payload.error !== null;
  const rawStatus = String(payload.status || "").toLowerCase();
  const status: SubagentSendView["status"] = cardInterrupted
    ? "stopped"
    : hasError || rawStatus === "failed" || rawStatus === "error"
      ? "failed"
      : rawStatus === "sent"
        ? "done"
        : "running";
  return {
    agentId,
    toolCallId: toolCallIdOf(toolCallId || ""),
    title: typeof argPayload.task_title === "string" ? argPayload.task_title : "",
    body: typeof argPayload.task === "string" ? argPayload.task : "",
    agentLabel,
    agentName,
    status,
    deduplicated: payload.deduplicated === true,
  };
}

/**Send card -> details panel open payload (the same destination as the dispatch card): the details prefer the live list
 * entry (matched directly by agentId) and the task copy falls back to the message title. sendOrigin marks the subagent
 * identity as matched by agentId only — it takes no part in the dispatch card's task-text/mode guess binding. */
export function subagentSendToDispatchView(send: SubagentSendView): SubagentDispatchView {
  return {
    childAgentId: send.agentId,
    toolCallId: send.toolCallId,
    task: send.title || t("chat.subagent.followUpInstruction"),
    mode: "async",
    status: send.status,
    agentLabel: send.agentLabel,
    output: "",
    sendOrigin: true,
  };
}

/**Upstream report row view (the SendParentMessage custom row): the row only carries the message title and body declared by
 * the tool arguments — the recipient is always the parent agent of the current session and takes no row space; delivery
 * success is carried by the card's own state and stays out of the view. */
export interface ParentSendView {
  /**Tool argument title: the title the model declared for this report (required by the schema; older cards may omit it). */
  title: string;
  /**Tool argument `body`: the report body (raw markdown, rendered directly in the expanded area). */
  body: string;
}

/**Resolves the upstream report row facts: returns null for another tool (the caller falls back to the generic tool row).
 * Arguments are read-only — the result (delivery receipt) takes no part in the row. */
export function parentSendView(name: string, args: string): ParentSendView | null {
  if (!isParentSendTool(name)) return null;
  let argPayload: Record<string, unknown> = {};
  try {
    argPayload = JSON.parse(args) as Record<string, unknown>;
  } catch {
    /* args still streaming (incomplete JSON): the caller falls back to the structured fields for title and body. */
  }
  return {
    title: String(argPayload.title || ""),
    // The engine's argument name is `body` (SendParentMessage's input_schema: title / body / wake).
    // This used to read `message` — a field that does not exist, so the body was always empty when expanded.
    body: String(argPayload.body || ""),
  };
}

/**The wait tool only shows its summary row and never expands arguments/results; a blocked row is likewise not clickable. */
/**During an in-flight dispatch (result not ready) resolves the subagent identity from the active subagent list: an exact
 * match on the task text first, then narrowed by the dispatch mode; with several hits the first is taken (the marginal case
 * of concurrent dispatches of the same task — any hit can open the details panel, and result corrects it once it arrives). */
export function findActiveDispatchChild<T extends {
  child_agent_id: string;
  task?: string;
  mode?: string;
}>(
  items: ReadonlyArray<T>,
  task: string,
  mode: string,
): T | null {
  const candidates = items.filter((item) => item.child_agent_id);
  const byTask = candidates.filter((item) => (item.task || "") === task && task !== "");
  const matched = byTask.length > 0
    ? byTask
    : candidates.filter((item) => (item.mode || "sync") === mode);
  return matched[0] ?? null;
}

export function toolCallCanExpand(name: string, status: ToolCallViewInput["status"]): boolean {
  if (status === "blocked") return false;
  if (
    status === "preparing"
    && !["edit", "write"].includes((name || "").toLowerCase())
  ) return false;
  return !isWaitToolName(name);
}

/**Row summary length cap: beyond it the text is truncated with an ellipsis, so a long description cannot blow up the single row. */
export const DETAIL_MAX_LENGTH = 80;

export function truncateDetail(text: string): string {
  return text.length > DETAIL_MAX_LENGTH ? `${text.slice(0, DETAIL_MAX_LENGTH)}…` : text;
}

/**Device name resolver: device_id -> user-readable device name (the product device catalogue is the single source of truth,
 * the same label as the device chip). Returns an empty string when not found and the caller falls back to the raw id. */
export type DeviceNameResolver = (deviceId: string) => string;

/**Extracts the row summary from the argument JSON: file paths / search terms / skill names / task and process key
 * information. The extractors are all registered in the registry (`toolcards/registry.ts`); this function only parses and
 * forwards. */
export function toolCallInlineDetail(
  name: string,
  argsJson: string,
  resolveDeviceName?: DeviceNameResolver,
): string {
  return inlineDetailOf(name, argsJson, resolveDeviceName);
}

export function toolCallDisplayName(name: string, title: string, argsJson: string): string {
  const lower = name.toLowerCase();
  if (isWaitToolName(lower)) {
    const intent = toolCallInlineDetail(name, argsJson);
    if (intent) return intent;
  }
  return displayNameOf(name, title);
}

/**Tool card id -> parent tool-call id.
 *
 * A card entry's ``id`` is the message-source key (``tool:{reply_id}:{tool_call_id}``) and in historical shapes may also be the
 * bare tool-call id; dispatch records and tool results both use the bare ``tool_call_id``, so it must be normalized through this
 * function before matching (otherwise it never hits).
 */
export function toolCallIdOf(cardId: string): string {
  const text = String(cardId || "");
  const tail = text.slice(text.lastIndexOf(":") + 1);
  return tail.startsWith("call_") ? tail : text;
}

export function toolCallRowView(tool: ToolCallViewInput): ToolCallRowView {
  // Specialize the leading icon by tool type: read file / view skill / task list / search each have their own icon.
  const headerIcon = headerIconFor((tool.name || "").toLowerCase());
  if (tool.status === "preparing") {
    return { headerIcon, statusIcon: null, statusText: "", active: true };
  }
  if (tool.status === "running") {
    // For the wait tool, running = waiting (the flipping hourglass animation is carried by the leading icon).
    if (isWaitToolName(tool.name || "")) {
      return {
        headerIcon,
        statusIcon: "loading",
        statusText: t("chat.tool.statusWaiting"),
        active: true,
      };
    }
    return {
      headerIcon,
      statusIcon: "loading",
      statusText: t("chat.tool.statusRunning"),
      active: true,
    };
  }
  if (tool.status === "blocked") {
    // For the subagent dispatch tool, blocked = external_tool wait (the subagent is running), not waiting for user
    // confirmation — mapped back to running (no exclamation mark, to avoid misleading).
    if (isSubagentDispatchTool(tool.name || "")) {
      return {
        headerIcon,
        statusIcon: "loading",
        statusText: t("chat.tool.statusActive"),
        active: true,
      };
    }
    // For the wait tool, blocked = external suspension waiting on the inbox (the deadline declaration travels with the
    // activity snapshot) — the same "waiting" state, not the "awaiting confirmation" exclamation mark.
    if (isWaitToolName(tool.name || "")) {
      return {
        headerIcon,
        statusIcon: "loading",
        statusText: t("chat.tool.statusWaiting"),
        active: true,
      };
    }
    return {
      headerIcon,
      statusIcon: "warning",
      statusText: t("chat.tool.statusAwaitingConfirm"),
      active: true,
    };
  }
  if (tool.status === "error") {
    return {
      headerIcon,
      statusIcon: "close",
      statusText: t("chat.tool.statusFailed"),
      active: false,
    };
  }
  if (tool.status === "interrupted") {
    return {
      headerIcon,
      statusIcon: "interrupted",
      statusText: t("chat.tool.statusInterrupted"),
      active: false,
    };
  }
  return {
    headerIcon,
    statusIcon: null,
    statusText: t("chat.tool.statusDone"),
    active: false,
  };
}
