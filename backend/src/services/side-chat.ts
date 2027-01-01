import type { PermissionInput } from "@anywhere-x/engine-sdk";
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
