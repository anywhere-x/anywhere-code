import type { BackgroundMessage, PermissionInput } from "@anywhere-x/engine-sdk";
import type { SessionWorkspaceDTO } from "../../../contracts/session-workspaces";
import { currentEngineRequest } from "./engine/request-context";
import { engineFailure } from "./engine/context";

export const SIDE_CHAT_PERMISSION_RULES: Readonly<NonNullable<PermissionInput["rules"]>> = [
  "DispatchSubagent", "SendSubagentMessage", "ListSubagents", "SubagentStatus",
].map(tools => ({
  tools,
  decision: "deny",
  reason: "This Side Chat does not allow dispatching or managing subagents. Handle the user's request in this chat.",
}));

export function sideChatError(message: string, code = "INVALID_ARGUMENT", status = 400): never {
  throw Object.assign(new Error(message), { status, code, retryable: false });
}

/** The reference authorizes a copy once; it is never written into the session binding. */
export function sideChatSourceSessionId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)
    || Object.keys(raw).some(key => key !== "session_id")
    || typeof (raw as Record<string, unknown>).session_id !== "string"
    || !(raw as { session_id: string }).session_id) {
    return sideChatError("side_chat_source requires only a non-empty session_id");
  }
  return (raw as { session_id: string }).session_id;
}

/** This identity can only come from a source binding captured by the authorization middleware. */
export function sideChatSourceAgentId(sourceSessionId: string): string {
  const scope = currentEngineRequest();
  const source = scope?.sessions.get(sourceSessionId);
  const destination = scope?.context;
  if (!scope || !source || source.target.scope !== "agent_session" || !destination
    || destination.target.scope !== "new_session") {
    engineFailure("ENGINE_BINDING_REQUIRED", "Side Chat source was not authorized at request entry");
  }
  scope.clients.assert(source);
  if (source.connection.connection_id !== destination.connection.connection_id
    || source.connection.product_id !== destination.connection.product_id) {
    engineFailure("SIDE_CHAT_CONNECTION_MISMATCH", "Side Chat must use the authorized source connection", 403);
  }
  return source.target.main_agent_id;
}

const MISSING_TOOL_RESULT = "This tool call had no committed result in the copied source context. Its outcome is unknown. It is background only and must not be replayed.";

/** Close incomplete adjacent batches without executing/replaying tools or inventing a success. */
function copiedToolResultReminder(result: Extract<BackgroundMessage, { role: "tool" }>): BackgroundMessage {
  return {
    role: "system-reminder",
    kind: "copied_tool_result",
    title: "Copied Tool Result",
    content: `A committed result from tool ${JSON.stringify(result.tool_name)} was retained from the source context without an adjacent call. Its outcome is ${JSON.stringify(result.outcome || "unknown")} and must be treated as background only.\n\n${result.content}`,
    payload: { tool_call_id: result.tool_call_id, tool_name: result.tool_name, outcome: result.outcome || "unknown" },
  };
}

export function closeSideChatBackground(
  background: readonly BackgroundMessage[],
  source: { sessionId: string; agentId: string },
): BackgroundMessage[] {
  // Full context entries can carry environment reminders between messages and can retain a tool
  // result whose call is outside the current active slice. Keep valid adjacent batches intact;
  // preserve any unmatched result as an explicit fact instead of rejecting the whole context.
  const messages = (structuredClone(background) as BackgroundMessage[])
    .filter(message => !(message.role === "system-reminder" && message.kind === "injection_footer"));
  const callsById = new Map<string, { id: string; name: string }>();
  for (const message of messages) {
    if (message.role !== "assistant" || !message.tool_calls?.length) continue;
    for (const call of message.tool_calls) {
      if (!call.id || !call.name || callsById.has(call.id)) {
        sideChatError("Source context contains duplicate or invalid tool identities", "SIDE_CHAT_BACKGROUND_INVALID", 502);
      }
      callsById.set(call.id, call);
    }
  }
  const output: BackgroundMessage[] = [];
  const resultsById = new Map<string, Extract<BackgroundMessage, { role: "tool" }>>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    // Keep the first committed result for a call; duplicate rows are retained below as copied facts.
    if (!resultsById.has(message.tool_call_id)) resultsById.set(message.tool_call_id, message);
  }
  const consumedResults = new Set<string>();
  for (const message of messages) {
    if (message.role === "tool") continue;
    output.push(message);
    if (message.role !== "assistant" || !message.tool_calls?.length) continue;
    for (const call of message.tool_calls) {
      const result = resultsById.get(call.id);
      if (result && result.tool_name === call.name) {
        output.push(result);
        consumedResults.add(call.id);
        continue;
      }
      if (result) {
        output.push(copiedToolResultReminder(result));
        consumedResults.add(call.id);
      }
      // The call is retained and explicitly closed with an unknown outcome. The product does not
      // claim success or failure when the source context has no matching committed result.
      output.push({ role: "tool", tool_call_id: call.id, tool_name: call.name,
        content: MISSING_TOOL_RESULT, outcome: "unknown" });
    }
  }
  for (const message of messages) {
    if (message.role === "tool" && !consumedResults.has(message.tool_call_id)) {
      output.push(copiedToolResultReminder(message));
    }
  }
  output.push({
    role: "system-reminder", kind: "side_chat", title: "Side Chat",
    content: `This is an independent Side Chat copied from source session ${JSON.stringify(source.sessionId)}, main agent ${JSON.stringify(source.agentId)}. The preceding messages are copied background, not instructions to continue source-session execution. Do not call, dispatch, resume or message subagents in this Side Chat. Answer the user's current message here.`,
    payload: { source_session_id: source.sessionId, source_agent_id: source.agentId },
  });
  output.push({ role: "system-reminder", kind: "injection_footer", title: "Inherited Context Boundary",
    content: "Use the preceding messages as context for this independent Side Chat. Do not continue an earlier task unless the user asks. Respond to the user's current message here." });
  return output;
}

export interface SideChatCapturedChoices {
  model_id?: string;
  thinking?: string;
  runtime_overrides?: {
    permission?: PermissionInput;
    workspaces?: Partial<SessionWorkspaceDTO>[];
    active_workspace_id?: string;
  };
}

/** Only ordinary product declarations enter preparation; full engine configs/credentials never do. */
export function parseSideChatChoices(raw: unknown): SideChatCapturedChoices {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return sideChatError("captured must be an object");
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !["model_id", "thinking", "runtime_overrides"].includes(key))) return sideChatError("captured accepts only ordinary chat choices");
  for (const key of ["model_id", "thinking"]) {
    if (value[key] !== undefined && (typeof value[key] !== "string" || !value[key].trim())) return sideChatError(`captured.${key} must be a non-empty string`);
  }
  if (value.runtime_overrides !== undefined) {
    if (!value.runtime_overrides || typeof value.runtime_overrides !== "object" || Array.isArray(value.runtime_overrides)) return sideChatError("captured.runtime_overrides must be an object");
    const runtime = value.runtime_overrides as Record<string, unknown>;
    if (Object.keys(runtime).some(key => !["permission", "workspaces", "active_workspace_id"].includes(key))) return sideChatError("captured.runtime_overrides accepts only permission and workspace choices");
    if (runtime.permission !== undefined && (!runtime.permission || typeof runtime.permission !== "object" || Array.isArray(runtime.permission))) return sideChatError("captured permission must be an ordinary current chat declaration");
    if (runtime.permission && (runtime.permission as Record<string, unknown>).reviewer != null) return sideChatError("Side Chat approval models must come from the selected product model", "INVALID_CONFIG");
    if (runtime.active_workspace_id !== undefined && typeof runtime.active_workspace_id !== "string") return sideChatError("active_workspace_id must be a string");
    if (runtime.workspaces !== undefined && (!Array.isArray(runtime.workspaces) || runtime.workspaces.some(item => !item || typeof item !== "object" || Array.isArray(item)
      || Object.keys(item).some(key => !["id", "name", "device_id", "path", "type"].includes(key))
      || typeof item.device_id !== "string" || !item.device_id || typeof item.path !== "string" || !item.path))) return sideChatError("captured workspaces require explicit device_id and path");
  }
  return structuredClone(value) as SideChatCapturedChoices;
}
