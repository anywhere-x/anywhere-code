import type { AppSessionCreated, AppSessionDelivery, AppSessionSent } from "../../../contracts/product-tools";
import { createHash } from "node:crypto";
import { getDb } from "../db";
import { getProject, listProjects } from "./projects-service";
import { deviceNotAvailable, resolveDeviceForEngine } from "./device-resolver";
import { deviceAvailability } from "./device-availability";
import { createdSessionWorkspaceBinding } from "./standalone-workspace";
import { listModels } from "./product-models";
import { pendingDirectory, pendingDetails, respondToPending } from "./session-pending";
import { cleanSessionTitle, SESSION_TITLE_MAX_LEN } from "./session-title";
import { listSessionsWithAgents, readSubagentDirectory } from "./session-subagents";
import { readConversation, searchToolResults, type ReadOptions } from "./session-reading";
import { resolveSessionReference } from "./session-references";
import { productConfig } from "../config";
import { engineBackendServices } from "./engine/backend-context";
import { engineFailure, newEnginePrincipal } from "./engine/context";
import { getClient } from "./engine/connection";
import { withEngineRequest } from "./engine/request-context";
import { productToolsBindingExists, type ProductToolsScope } from "./product-tools-scope";
import { searchSessions, sessionDirectory } from "./session-search";
import { localizePermissionPresets } from "./engine-catalogs";
import { withSessionTerminalLock } from "./session-terminals";

const text = { type: "string", pattern: "\\S" };
const title = { ...text, maxLength: SESSION_TITLE_MAX_LEN };
const offset = { type: "integer", minimum: 0 };
const model_id = { ...text, description: "Model selection from list_models: use the exact model_id, or append a supported thinking tier as model_id:tier (for example model_abc:high). Do not use the display name." };
const project_id = { ...text, description: "Owned project ID from list_projects." };
const limit = { type: "integer", minimum: 1, maximum: 10, description: "Runs per history window (default 5)." };
const max_chars = { type: "integer", minimum: 1, maximum: 16000, description: "Total message characters per response (default 8000)." };
const destinationFields = {
  session_id: { ...text, description: "A product session ID or a uniquely bound Engine ID across your connections." },
  product_session_id: { ...text, description: "Explicit product ID, including when session_id would be ambiguous." },
  target: { type: "string", enum: ["current"], description: "The calling session. Supply exactly one of session_id, product_session_id or target." },
};
const pendingTarget = {
  session_id: destinationFields.session_id, product_session_id: destinationFields.product_session_id,
  agent_id: { ...text, description: "Exact main or child agent ID from list_pending_requests." },
  block_id: { ...text, description: "Exact pending block ID from that same request." },
};
const answers = {
  type: "array", minItems: 1,
  items: { type: "object", additionalProperties: false, required: ["id", "answer"], properties: {
    id: text, answer: { oneOf: [text, { type: "array", minItems: 1, uniqueItems: true, items: text }] },
  } },
};
type Field = { type: string; enum?: string[]; minimum?: number; maximum?: number; maxLength?: number; description?: string };
type ToolModelSelection = { modelId: string; thinking?: string };

/** Parse the product-tool spelling model_id[:thinking_tier] without treating the tier as part of the model identity. */
export function resolveToolModelSelection(raw: string, models: ReturnType<typeof listModels>): ToolModelSelection {
  const value = raw.trim();
  const exact = models.find(model => model.id === value);
  if (exact) return { modelId: exact.id };
  const separator = value.lastIndexOf(":");
  if (separator <= 0 || separator === value.length - 1) {
    throw Object.assign(new Error("Use the exact model_id from list_models, optionally followed by :thinking_tier."), { status: 400, code: "INVALID_MODEL_SELECTION", retryable: false });
  }
  const modelId = value.slice(0, separator);
  const thinking = value.slice(separator + 1);
  const model = models.find(candidate => candidate.id === modelId);
  if (!model) {
    throw Object.assign(new Error("Use the exact model_id from list_models; the model display name is not accepted."), { status: 400, code: "INVALID_MODEL_SELECTION", retryable: false });
  }
  const options = model.thinking_options as Array<{ value?: string }> | undefined;
  if (!options?.some(option => option.value === thinking)) {
    const supported = options?.map(option => option.value).filter((value): value is string => Boolean(value)) ?? [];
    throw Object.assign(new Error(`Thinking tier "${thinking}" is not supported by this model. Supported tiers: ${supported.join(", ") || "none"}.`), { status: 400, code: "INVALID_THINKING_TIER", retryable: false });
  }
  return { modelId, thinking };
}
function tool(name: string, description: string, properties: Record<string, Field>, required: string[], readOnlyHint = true) {
  return { name, title: `chat.appTools.${name}`, description,
    inputSchema: { type: "object" as const, properties, required, additionalProperties: false },
    annotations: { readOnlyHint } };
}

/**
 * Name the offending field instead of answering "invalid arguments". The model
 * only sees this text, so an unnamed conflict makes it retry the same shape.
 */
function argumentProblem(schema: { required: string[]; properties: Record<string, Field> }, args: Record<string, unknown>): string | undefined {
  const missing = schema.required.find(key => !Object.hasOwn(args, key));
  if (missing) return `Missing the required field "${missing}".`;
  for (const [key, value] of Object.entries(args)) {
    const field = schema.properties[key];
    if (!field) return `Unknown field "${key}". Accepted fields: ${Object.keys(schema.properties).join(", ")}.`;
    if (field.type === "array") {
      if (!Array.isArray(value) || !value.length) return `"${key}" must be a non-empty array.`;
      continue;
    }
    if (field.type === "boolean") {
      if (typeof value !== "boolean") return `"${key}" must be a boolean.`;
      continue;
    }
    if (field.type === "integer") {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return `"${key}" must be a whole number.`;
      if (value < field.minimum!) return `"${key}" must be at least ${field.minimum}.`;
      if (field.maximum !== undefined && value > field.maximum) return `"${key}" must be at most ${field.maximum}.`;
      continue;
    }
    if (typeof value !== "string" || !value.trim()) return `"${key}" must be a non-empty string.`;
    if (field.enum !== undefined && !field.enum.includes(value)) return `"${key}" must be one of: ${field.enum.join(", ")}.`;
    if (field.maxLength !== undefined && [...value].length > field.maxLength) return `"${key}" is longer than ${field.maxLength} characters.`;
  }
  if (args.include_messages === false) {
    const conflict = ["agent_id", "cursor", "limit", "max_chars"].find(key => Object.hasOwn(args, key));
    if (conflict) return `"include_messages": false returns product metadata alone, so "${conflict}" cannot be combined with it.`;
  }
  if (args.cursor !== undefined) {
    const conflict = Object.keys(args).find(key => key !== "cursor" && key !== "max_chars");
    if (conflict) return `"cursor" continues a reference read, so it cannot be combined with "${conflict}". Pass the cursor alone or with "max_chars".`;
  }
  return undefined;
}
const permissionChoices = localizePermissionPresets("en");
const permissionField = {
  type: "string",
  enum: permissionChoices.map(choice => choice.name),
  description: "Initial execution permission. Omit for default permissions. "
    + permissionChoices.map(choice => `${choice.name} — ${choice.description}`).join(" "),
};

export const sessionTools = [
  tool("list_engines", "List active Engine connections available to this owner. Use connection_id to select the destination of create_session.", { offset }, []),
  tool("list_models", "List enabled models available to your main sessions. Each item includes the exact model_id, description, and supported thinking_options. Use model_id or model_id:thinking_tier to create a session or change the model for a cross-session message.", { offset }, []),
  tool("list_projects", "List the user's projects and registered workspace directories, primary first. Use next_offset for more.", { offset }, []),
  tool("list_sessions", "List active sessions with up to five child agents each, optionally in one project. Use next_offset for more sessions and pass session_id plus subagents_next to list_session_subagents for more children. null subagents means unavailable.", { project_id, offset }, []),
  tool("search_sessions", "Search titles and public messages, optionally in one project. Use next_offset even for empty pages. Pass a match cursor to read_session to start at the matched text.", { project_id, query: { ...text, maxLength: 128 }, offset }, ["query"]),
  tool("read_session", "Read one session. Three mutually exclusive shapes. (1) Product metadata for the calling session: {target: \"current\", include_messages: false}. (2) Recent messages: give exactly one of session_id, product_session_id or target, optionally with agent_id, limit and max_chars. (3) Continue a search hit or an earlier page: pass the cursor alone, optionally with max_chars; a cursor never combines with a session target, agent_id, limit or offset. Pass next unchanged to continue, stop when absent. Message from keys map to reply session IDs in sources.", {
    ...destinationFields, include_messages: { type: "boolean", description: "Defaults to true. Set false for product metadata alone; then no other field is allowed." },
    agent_id: { ...text, description: "Read this agent in the selected session. Omit for the main agent. Get IDs from list_sessions or list_session_subagents. Not allowed beside a cursor." },
    cursor: { ...text, description: "Continuation or search hit. Use alone or with max_chars only." }, limit, max_chars,
  }, []),
  tool("create_session", "Create a session in an existing project and send its first message. The project supplies the workspace and device. Use list_projects if you need the project ID. The Engine defaults to this connection. Only on explicit user request.", {
    connection_id: text,
    project_id: { ...project_id, description: "Required project ID from list_projects. The project supplies its workspace and device." },
    title,
    model: { ...model_id, description: "Model selection from list_models: model_id[:thinking_tier]. Example: model_abc:high." },
    message: text, permission: permissionField },
  ["title", "model", "message", "project_id"], false),
  tool("send_message", "Send a message with the destination session’s existing permissions. To reply to an <anywhere_ai_message>, use its <product_session_id> as product_session_id. message is the body text alone: do not write the <anywhere_ai_message> envelope or its tags in it, and do not escape XML. Delivery does not wait for a reply. Optional model: model_id[:thinking_tier] from list_models.", { ...destinationFields, message: text, model: { ...model_id, description: "Optional model selection: model_id[:thinking_tier]. By default use the destination session’s selected model." } }, ["message"], false),
  tool("list_pending_requests", "List human approvals and questions from main and child agents. Two mutually exclusive shapes. (1) Directory: no session target; pages through summaries grouped by session_id with requests per session, optionally filtered by project_id, and always follow next_offset even on empty pages. (2) Details: give exactly one of session_id, product_session_id or target, and nothing else, to inspect that session's actions, arguments and questions before responding.",
    { ...destinationFields, offset, project_id }, []),
  tool("resolve_approval", "Approve or reject one pending action in another session. Inspect the action first and follow the user's authorization. Use one session identifier plus agent_id and block_id. Only rejection accepts a reason.", {
    ...pendingTarget, decision: { type: "string", enum: ["approved", "rejected"] }, reason: text,
  }, ["agent_id", "block_id", "decision"], false),
  tool("answer_question", "Answer one pending question panel in another session under the user's direction. Use one session identifier plus agent_id and block_id. Supply answers as [{id, answer}], each question ID once. Use a string for text or single_select, a string array for multi_select.",
    { ...pendingTarget, answers }, ["agent_id", "block_id", "answers"], false),
  tool("rename_session", "Change the title of one active session. Use target=current for this session or identify another session. Does not send a message or start a run.",
    { ...destinationFields, title }, ["title"], false),
  tool("list_session_subagents", "Page through one session's child agents, including current status, task and result preview. Keep the session target and add next fields to continue. On reset, restart without after. Use read_session with agent_id for the conversation.",
    { ...destinationFields, after: text, limit: { type: "integer", minimum: 1, maximum: 100 } }, []),
  tool("interrupt_session", "Stop a specific main run in another session on explicit user request. Read that session first to obtain its interrupt_ref, then send that reference with the same session target; the reference names one run, so never reuse it for a newer one. The calling session cannot be interrupted, and pending requests are handled with resolve_approval and answer_question. not_active means that run is no longer active.",
    { session_id: destinationFields.session_id, product_session_id: destinationFields.product_session_id, interrupt_ref: text }, ["interrupt_ref"], false),
  tool("interrupt_subagent", "Stop only the selected child in a session on explicit user request. Get its agent_id from list_session_subagents; the main agent is not a child, so stop it with interrupt_session. stopping is an acknowledgement, not a final outcome.",
    { ...destinationFields, agent_id: text }, ["agent_id"], false),
];

export async function runSessionTool(scope: ProductToolsScope, name: string, args: Record<string, unknown>, callId: string, agentId: string) {
  const schema = sessionTools.find(t => t.name === name)?.inputSchema;
  if (!schema) engineFailure("INVALID_ARGUMENT", `Unknown session tool "${name}".`, 400);
  const problem = argumentProblem(schema, args);
  if (problem) engineFailure("INVALID_ARGUMENT", problem, 400);
  const owner = scope.owner_user_id;
  const requestId = createHash("sha256").update(JSON.stringify([scope.product_session_id, name, callId])).digest("hex");
  const backend = engineBackendServices();
  const caller = backend.store.session(owner, scope.product_session_id);
  if (!caller || caller.main_agent_id !== agentId) engineFailure("UNAUTHORIZED", "Caller is not the bound main agent", 403);
  const source = { kind: "anywhere_code" as const, session_id: scope.product_session_id, agent_id: caller.main_agent_id };
  const principal = newEnginePrincipal(owner, productConfig.auth.authEnabled);
  const start = (args.offset as number | undefined) ?? 0;
  if (name === "list_engines") {
    const connections = backend.directory.list(principal).filter(row => row.state === "active" && row.credential_configured);
    const items = connections.slice(start, start + 32).map(({ connection_id, name, kind }) => ({
      connection_id, name, kind, current: connection_id === scope.connection_id,
    }));
    return { items, ...(start + 32 < connections.length ? { next_offset: start + 32 } : {}) };
  }
  if (name === "list_models") {
    const models = listModels(owner, true);
    const items = models.slice(start, start + 32).map(row => ({
      model_id: row.id, model: row.model, provider_name: row.provider_name,
      description: typeof row.definition?.usage_notes === "string" ? row.definition.usage_notes : "",
      thinking_options: row.thinking_options,
    }));
    return { items, ...(start + 32 < models.length ? { next_offset: start + 32 } : {}) };
  }
  if (name === "list_projects") {
    const rows = listProjects(getDb(), owner, { offset: start, limit: 33 });
    const items = rows.slice(0, 32).map(({ id, title, workspaces }) => ({ project_id: id, title,
      workspaces: workspaces.map(({ id, name, path, device_id }) => ({ id, name, path, device_id })) }));
    return { items, ...(rows.length > 32 ? { next_offset: start + 32 } : {}) };
  }
  const projectId = args.project_id as string | undefined;
  const project = projectId ? getProject(getDb(), owner, projectId) : undefined;
  if (projectId && !project) engineFailure("NOT_FOUND", "Project not found", 404);
  if (name === "list_sessions") return listSessionsWithAgents(principal, requestId, start, projectId);
  if (name === "search_sessions") return searchToolResults(scope, await searchSessions(principal, args.query as string, start, undefined, projectId));
  if (name === "list_pending_requests") {
    if (!args.session_id && !args.product_session_id && !args.target) return pendingDirectory(principal, requestId, start, projectId);
    const extra = [args.offset !== undefined ? "offset" : "", projectId ? "project_id" : ""].filter(Boolean);
    if (extra.length) engineFailure("INVALID_ARGUMENT",
      `A single-session request lists that session's requests in full, so ${extra.map(key => `"${key}"`).join(" and ")} cannot be combined with a session target. Omit the target to browse the directory.`, 400);
  }
  const creating = name === "create_session";
  let id = scope.product_session_id;
  let readOptions: ReadOptions = args;
  if (name === "read_session" && typeof args.cursor === "string") {
    const ref = resolveSessionReference(scope, args.cursor);
    if (ref.position.kind !== "read") engineFailure("INVALID_ARGUMENT", "This cursor comes from an interrupt read. Pass it to interrupt_session instead.", 400);
    id = ref.sessionId;
    readOptions = { ...ref.position.options, ...(typeof args.max_chars === "number" ? { max_chars: args.max_chars } : {}) };
  } else if (!creating) {
    const targets = Object.keys(destinationFields).filter(key => Object.hasOwn(args, key));
    if (targets.length !== 1 || (args.target !== undefined && args.target !== "current")) {
      engineFailure("INVALID_ARGUMENT", targets.length > 1
        ? `Give exactly one session target; received ${targets.map(key => `"${key}"`).join(" and ")}. Keep "product_session_id" when the product ID is known, or "target": "current" for this session.`
        : `Name exactly one session target: session_id, product_session_id or "target": "current".`, 400);
    }
    if (typeof args.product_session_id === "string") id = args.product_session_id;
    if (typeof args.session_id === "string") {
      const candidates = sessionDirectory(owner, 0, { lookup: args.session_id }).items;
      if (candidates.length > 1) {
        return { error: "AMBIGUOUS_SESSION_ID", candidates: candidates.map(({ session_id, title, connection_id }) =>
          ({ product_session_id: session_id, title, connection_id })), hint: "Use product_session_id or target=current." };
      }
      if (!candidates.length) engineFailure("SESSION_NOT_FOUND", "Session not found", 404);
      id = candidates[0].session_id;
    }
  }
  const item = sessionDirectory(owner, 0, { id }).items[0];
  if (!item) engineFailure("SESSION_NOT_FOUND", "Session not found", 404);
  if (name === "rename_session") {
    const cleaned = cleanSessionTitle(args.title as string);
    if (!cleaned) engineFailure("INVALID_ARGUMENT", "A session title is required", 400);
    if (item.title !== cleaned) {
      const result = getDb().prepare("UPDATE sessions SET title = ? WHERE id = ? AND owner_user_id = ? AND archived = 0")
        .run(cleaned, id, owner);
      if (!result.changes) engineFailure("SESSION_NOT_FOUND", "Session not found", 404);
    }
    return { session_id: id, title: cleaned };
  }
  if (name === "read_session" && args.include_messages === false) {
    const row = getDb().prepare("SELECT workspaces, active_workspace_id FROM sessions WHERE id=? AND owner_user_id=?")
      .get(id, owner) as { workspaces: string | null; active_workspace_id: string | null };
    const binding = createdSessionWorkspaceBinding(row);
    return { session_id: id, title: item.title, project_id: item.project_id, project_title: item.project_title, connection_id: item.connection_id,
      ...(item.side_chat_host_id ? { side_chat_host_id: item.side_chat_host_id } : {}), active_workspace_id: binding.active_workspace_id || null,
      workspaces: binding.workspaces.map(({ id, device_id, path, name }) => ({ id, device_id, path, name })) };
  }
  const send = async (sessionId: string, message: string, requestedSelection?: ToolModelSelection): Promise<AppSessionDelivery & { status: "delivered" }> => {
    const destination = backend.resolver.resolveForSession(principal, { product_session_id: sessionId, request_id: requestId });
    const { sendProductMessage } = await import("../routes/sessions");
    return withEngineRequest({ ...backend, principal, context: destination, sessions: new Map([[sessionId, destination]]), pendingBindings: new Map() },
      () => withSessionTerminalLock(sessionId, owner, async () => {
        const client = getClient(owner);
        const prior = await client.readSessionInput(sessionId, requestId);
        if (prior.status === "read" || prior.status === "queued") return { request_id: requestId, status: "delivered" };
        if (prior.status !== "unknown") engineFailure("SUBMISSION_REJECTED", "The original input was rejected");
        const { snapshot } = await client.readSessionTimeline(sessionId, { limit: 1 });
        const main = snapshot.agents.find(agent => agent.agent_id === snapshot.main_agent_id);
        if (!main) engineFailure("ENGINE_PROTOCOL", "The target session has no main-agent snapshot", 502);
        const initialModel = snapshot.metadata?.app_initial_model_id;
        const modelId = requestedSelection?.modelId ?? main.model_id
          ?? (typeof initialModel === "string" ? initialModel : undefined);
        const thinking = requestedSelection?.thinking;
        const initialPermission = snapshot.metadata?.app_initial_permission;
        const permission = typeof initialPermission === "string" && permissionField.enum.includes(initialPermission)
          ? initialPermission : undefined;
        if (!productToolsBindingExists(scope)) engineFailure("UNAUTHORIZED", "Callback authorization expired", 403);
        // An earlier queued input can establish permissions before this input is read.
        const preservePermission = main.permission !== undefined || snapshot.queued_inputs.length > 0;
        return sendProductMessage(owner, sessionId, message, requestId, source, modelId, thinking,
          preservePermission ? { kind: "preserve" } : { kind: "initial", choice: permission });
      }));
  };
  if (name === "send_message") {
    const selection = typeof args.model === "string"
      ? resolveToolModelSelection(args.model, listModels(owner, true))
      : undefined;
    return { session_id: id, title: item.title, ...await send(id, args.message as string, selection) } satisfies AppSessionSent;
  }
  const context = creating ? backend.resolver.resolveForNewSession(principal, {
    connection_id: typeof args.connection_id === "string" ? args.connection_id : scope.connection_id, window_id: "product-tools", selection_revision: "1", request_id: requestId,
  }) : backend.resolver.resolveForSession(principal, { product_session_id: id, request_id: requestId });
  const assertPrincipalCurrent = async () => {
    if (!productToolsBindingExists(scope)) engineFailure("UNAUTHORIZED", "Callback authorization expired", 403);
    backend.clients.assert(context);
  };
  return withEngineRequest({ ...backend, principal, context, assertPrincipalCurrent,
    sessions: creating ? new Map() : new Map([[id, context]]), pendingBindings: new Map() }, async () => {
    if (name === "interrupt_session" || name === "interrupt_subagent") {
      if (context.target.scope !== "agent_session") engineFailure("ENGINE_BINDING_REQUIRED", "Missing session binding");
      await assertPrincipalCurrent();
      const client = getClient(owner);
      if (name === "interrupt_session") {
        if (id === scope.product_session_id) engineFailure("INVALID_ARGUMENT", "This is the calling session; name another session to interrupt.", 400);
        const ref = resolveSessionReference(scope, args.interrupt_ref as string);
        if (ref.sessionId !== id || ref.position.kind !== "interrupt") {
          engineFailure("INVALID_ARGUMENT", "Read the target session again to obtain a fresh interrupt_ref, then send it with the same session target.", 400);
        }
        const { status } = await client.stopSessionRun({ session_id: id, run_id: ref.position.runId });
        return { session_id: id, status };
      }
      if (args.agent_id === context.target.main_agent_id) engineFailure("INVALID_ARGUMENT", "This agent is the main agent. Use interrupt_session to stop it, or name a child agent from list_session_subagents.", 400);
      return { session_id: id, ...await client.stopSubagent(id, args.agent_id as string) };
    }
    if (name === "list_session_subagents") {
      const directory = await readSubagentDirectory(getClient(owner), id, args.after as string | undefined, args.limit as number | undefined);
      return { session_id: id, title: item.title, ...directory };
    }
    if (name === "list_pending_requests") {
      const items = await pendingDetails(getClient(owner), id);
      return { session_id: id, title: item.title, items };
    }
    if (name === "resolve_approval" || name === "answer_question") {
      if (scope.product_session_id === id) engineFailure("INVALID_ARGUMENT", "This is the calling session; pending requests of another session only. Name that session as the target.", 400);
      return respondToPending(getClient(owner), id, name, args, assertPrincipalCurrent);
    }
    if (name === "read_session") {
      const page = await readConversation(getClient(owner), id, readOptions, scope);
      return { session_id: id, title: item.title, ...page };
    }
    const { createProductSession } = await import("../routes/sessions");
    await assertPrincipalCurrent();
    if (creating) {
      if (!project) engineFailure("NOT_FOUND", "Project not found", 404);
      const workspaces = project.workspaces.filter(workspace => {
        const device = resolveDeviceForEngine(workspace.device_id, owner);
        return device && deviceAvailability(device, context.connection).available;
      });
      const primary = project.workspaces[0];
      if (!primary || workspaces[0] !== primary) throw deviceNotAvailable();
      const selection = resolveToolModelSelection(args.model as string, listModels(owner, true));
      const modelId = selection.modelId;
      const created = await createProductSession(owner, {
        request_id: requestId, title: args.title as string, model_id: modelId,
        metadata: { app_initial_model_id: modelId,
          ...(args.permission !== undefined ? { app_initial_permission: args.permission } : {}) },
        project_id: project.id, workspaces, active_workspace_id: primary.id,
      });
      const result: Omit<AppSessionCreated, "message"> = { session_id: created.id, connection_id: context.connection.connection_id, project_id: created.project_id, title: created.title, status: created.status, model_id: created.model_id };
      try { return { ...result, message: await send(created.id, args.message as string, selection) }; }
      catch (error) {
        // Creation already committed. Preserve its identity even if delivery cannot be confirmed.
        const code = (error as { code?: string })?.code;
        return { ...result, message: { status: "unconfirmed", request_id: requestId,
          code: code && /^[A-Z_]{1,80}$/.test(code) ? code : "SUBMISSION_UNDETERMINED" } } satisfies AppSessionCreated;
      }
    }
    engineFailure("INVALID_ARGUMENT", "Unknown session tool", 400);
  });
}
