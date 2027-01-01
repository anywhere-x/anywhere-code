import { parseDeviceFileUri, type PermissionInput } from "@anywhere-x/engine-sdk";
import type { SessionWorkspaceDTO } from "../../../contracts/session-workspaces";
import { getDb } from "../db";
import { buildModelConfigFromModelId } from "./model-config";
import { getClient } from "./engine/connection";
import { currentEngineRequest } from "./engine/request-context";
import { engineFailure } from "./engine/context";
import { resolveEnginePermission, resolveRequestWorkspaces } from "../routes/_sessionHelpers";
import { parseSideChatChoices, sideChatError } from "./side-chat";
import { assertSideChatHost } from "./side-chat-registry";

/** Capture authorized product choices. Only the engine reads and converts the source context. */
export async function sideChatCreation(input: {
  userId: string;
  sessionId: string;
  captured?: unknown;
  sessionRow: { project_id: string | null; project_path: string | null; workspaces: string | null; active_workspace_id: string | null };
  resolveModelId(requested: unknown): string;
}): Promise<{
  inheritance: { session_id: string; agent_id: string; note: string };
  metadata: Record<string, unknown>;
  workspaces: SessionWorkspaceDTO[];
  activeWorkspaceId: string;
}> {
  const scope = currentEngineRequest();
  const context = scope?.sessions.get(input.sessionId);
  if (!scope || !context || context.target.scope !== "agent_session") engineFailure("ENGINE_BINDING_REQUIRED", "Side Chat source must be an authorized main session");
  assertSideChatHost(input.userId, input.sessionId);
  const sourceAgentId = context.target.main_agent_id;
  const captured = parseSideChatChoices(input.captured);
  const client = getClient(input.userId);
  const { snapshot } = await client.readSessionTimeline(input.sessionId, { agent_id: sourceAgentId, limit: 1 });
  const [source] = snapshot.agents;
  if (snapshot.agent_id !== sourceAgentId || snapshot.main_agent_id !== sourceAgentId
    || snapshot.agents.length !== 1 || source?.agent_id !== sourceAgentId) {
    sideChatError("Source observation did not match the authorized main agent", "ENGINE_PROTOCOL", 502);
  }

  if (!captured.model_id && source.model && !source.model.id) sideChatError("Capture the source product model before creating the Side Chat", "SIDE_CHAT_MODEL_REQUIRED", 409);
  const modelId = input.resolveModelId(captured.model_id ?? source.model?.id);
  // The tier is named by the capture, or kept from the source session's model. Neither is a default: a Side Chat
  // that cannot learn either is told so, instead of being started on "off" — which a model that cannot turn
  // thinking off had silently replaced with its lowest tier.
  const requestedThinking = captured.thinking ?? (source.model?.id === modelId ? source.model.thinking_level : undefined);
  if (typeof requestedThinking !== "string" || !requestedThinking.trim()) {
    sideChatError("Capture the thinking tier before creating the Side Chat, or keep the source session's model", "SIDE_CHAT_MODEL_REQUIRED", 409);
  }
  const model = buildModelConfigFromModelId(modelId, requestedThinking, getDb(), input.userId);
  if (!model) sideChatError("The source product model is unavailable or disabled", "SIDE_CHAT_MODEL_UNAVAILABLE", 409);

  const declaredPermission = captured.runtime_overrides?.permission;
  // Creation accepts the Side Chat's current ordinary UI choice, independently editable
  // from its source. A direct caller must declare a choice instead of silently defaulting;
  // source summaries are not a promise to replay historical paths/rules or permissions.
  if (!declaredPermission && source.permission) sideChatError("Choose the Side Chat's current permission mode before creating it", "SIDE_CHAT_PERMISSION_REQUIRED", 409);
  const permission: PermissionInput = declaredPermission ?? { preset: "workspace_default" };
  const checkedPermission = resolveEnginePermission(permission);

  let workspaces: unknown = captured.runtime_overrides?.workspaces;
  let activeWorkspaceId = captured.runtime_overrides?.active_workspace_id;
  if (workspaces === undefined && source.workspace) {
    workspaces = source.workspace.list.map(workspace => {
      const location = workspace.cwd_uri !== undefined
        ? parseDeviceFileUri(workspace.cwd_uri)
        : workspace.device && workspace.cwd ? { device: workspace.device, path: workspace.cwd } : null;
      if (!location) sideChatError("The source workspace has no usable device binding", "SIDE_CHAT_WORKSPACE_UNAVAILABLE", 409);
      return { id: workspace.id, device_id: location.device, path: location.path, name: workspace.name };
    });
    activeWorkspaceId ??= source.workspace.id;
  }
  const resolved = await resolveRequestWorkspaces({ userId: input.userId, workspaces, activeWorkspaceId, sessionRow: input.sessionRow });
  const deviceIds = new Set(resolved.bindings.map(binding => String(binding.device_id)));
  for (const deviceId of Object.keys(checkedPermission.device_paths ?? {})) {
    if (!deviceIds.has(deviceId)) sideChatError(`permission.device_paths.${deviceId} must reference a configured device`, "INVALID_CONFIG");
  }
  // Return only product workspace facts, never resolved endpoints, device credentials or models.
  const bindings: SessionWorkspaceDTO[] = resolved.bindings.map(binding => ({
    id: String(binding.id), device_id: String(binding.device_id), path: String(binding.path),
    ...(typeof binding.name === "string" ? { name: binding.name } : {}),
    ...(typeof binding.type === "string" ? { type: binding.type } : {}),
  }));
  const active = resolved.section.workspaces.active;
  // Recheck after all asynchronous reads/resolution; revocation must not disclose a copy.
  scope.clients.assert(context);
  if (scope.store.sessionArchived(input.userId, input.sessionId)) engineFailure("SESSION_ARCHIVED", "Archived session content is unavailable");
  assertSideChatHost(input.userId, input.sessionId);

  return {
    inheritance: {
      session_id: input.sessionId, agent_id: sourceAgentId,
      note: `This is an independent Side Chat from session ${JSON.stringify(input.sessionId)}, main agent ${JSON.stringify(sourceAgentId)}. Treat prior messages as background. Do not dispatch, resume or message subagents. Answer the current user here.`,
    },
    metadata: { kind: "side_chat", source_session_id: input.sessionId, source_agent_id: sourceAgentId },
    workspaces: bindings, activeWorkspaceId: active,
  };
}
