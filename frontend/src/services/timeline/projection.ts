/** Engine observations and model timing → product view data. */

import { projectUsage } from "./usage";
import { projectInboxItem } from "@anywhere-x/conversation-data";
import { parseDeviceFileUri } from "@anywhere-x/engine-sdk/browser";
import type {
  AgentSnapshot,
  InboxItem,
  ObservationAgent,
  ObservationState,
  ObservationSubagent,
  PendingItem,
} from "@anywhere-x/engine-sdk/browser";

import {
  asArray,
  asNumber,
  asObject,
  asString,
  asText,
  type JsonObject,
} from "./json";
import type {
  AgentStatusView,
  InheritedSubagentView,
  PendingView,
  ApprovalRequestView,
  SubagentView,
  SubagentTodoView,
  TodoView,
  ToolSourceView,
  WorkspaceSpace,
} from "./viewTypes";

function todoViews(value: unknown): TodoView[] {
  const todos: TodoView[] = [];
  for (const entry of asArray(value)) {
    const item = asObject(entry);
    if (!item) continue;
    const id = asString(item.id);
    if (!id) continue;
    const status = asString(item.status);
    todos.push({
      id,
      content: asString(item.content) ?? "",
      status: status === "in_progress" || status === "completed" || status === "cancelled"
        ? status
        : "pending",
    });
  }
  return todos;
}

function toolSourceViews(value: unknown): ToolSourceView[] {
  const sources: ToolSourceView[] = [];
  for (const entry of asArray(value)) {
    const item = asObject(entry);
    if (!item) continue;
    const name = asString(item.name);
    if (!name) continue;
    sources.push({
      name,
      kind: asString(item.kind) ?? "",
      status: asString(item.status) === "ok" ? "ok" : "failed",
      reason: asString(item.reason) ?? "",
      toolCount: asNumber(item.tool_count) ?? 0,
    });
  }
  return sources;
}

/** Agent status snapshot → view (thinking duration is the difference of the two engine-declared instants, not derived from the local clock). */
/** The switchable-space list declared by the engine (`workspace.list`). Missing ids and undeclared fields are never fabricated. */
function workspaceSpaces(value: unknown): WorkspaceSpace[] {
  const spaces: WorkspaceSpace[] = [];
  for (const entry of asArray(value)) {
    const item = asObject(entry);
    const id = item ? asString(item.id) : null;
    if (!item || !id) continue;
    const uri = asString(item.cwd_uri);
    const location = uri ? parseDeviceFileUri(uri) : null;
    const device = uri ? location?.device : asString(item.device);
    const rootUri = asString(item.root_uri);
    const root = rootUri ? parseDeviceFileUri(rootUri) : null;
    const name = asString(item.name);
    spaces.push({
      id,
      ...(root && root.device === device ? { root: root.path } : {}),
      cwd: location?.path ?? asString(item.cwd) ?? "",
      ...(device ? { device } : {}),
      ...(name ? { name } : {}),
    });
  }
  return spaces;
}

export function projectInheritedSubagents(value: unknown): InheritedSubagentView[] {
  return asArray(value).flatMap(raw => {
    const row = asObject(raw);
    const sourceSessionId = row && asString(row.source_session_id);
    const agentId = row && asString(row.agent_id);
    if (!row || !sourceSessionId || !agentId) return [];
    return [{ sourceSessionId, agentId, name: asString(row.name) ?? "", taskTitle: asString(row.task_title) ?? "" }];
  });
}

function projectWorkspace(value: unknown): AgentStatusView["workspace"] {
  const workspace = asObject(value);
  if (!workspace) return null;
  const id = asString(workspace.id);
  const uri = asString(workspace.cwd_uri);
  const cwd = (uri && parseDeviceFileUri(uri)?.path) || asString(workspace.cwd) || "";
  return id ? { id, cwd, spaces: workspaceSpaces(workspace.list) } : null;
}

type SessionAgentRead = ObservationAgent &
  Pick<Partial<AgentSnapshot>, "metadata" | "last_title" | "last_outcome" | "suspended" | "step"
    | "pending_config" | "last_call" | "todos" | "permission_policy">;

function projectModel(value: unknown): AgentStatusView["model"] {
  const model = asObject(value);
  if (!model || !asString(model.name)) return null;
  const level = asString(model.thinking_level);
  return {
    id: asText(model.id),
    name: String(model.name),
    provider: asString(model.provider) ?? "",
    ...(level ? { thinking_level: level } : {}),
  };
}

function projectPermission(value: unknown): AgentStatusView["permission"] {
  const permission = asObject(value);
  const presence = permission ? asString(permission.presence) : null;
  const attitude = permission ? asString(permission.attitude) : null;
  if (!permission || !presence || !attitude) return null;
  return {
    preset: asText(permission.preset),
    name: asText(permission.name),
    presence: presence === "unattended" ? "unattended" : "attended",
    attitude: attitude === "proceed" || attitude === "ai_review" ? attitude : "cautious",
  };
}

export function projectAgent(snapshot: AgentSnapshot | SessionAgentRead | undefined): AgentStatusView | null {
  if (!snapshot) return null;
  const stage = asObject(snapshot.stage);
  const stageCallIds = stage ? asArray(stage.call_ids) : [];
  // The engine folds every unread Inbox config in arrival order and sends only this safe
  // summary. Execution state and consumed request identity still belong to the base snapshot.
  const pendingConfig = asObject(snapshot.pending_config);
  const config = pendingConfig ?? snapshot;
  const appliedModel = projectModel(snapshot.model);
  const appliedPermission = projectPermission(snapshot.permission);
  const contextUsage = asObject(snapshot.context_usage);
  // Pending config previews have not changed the actual context or its measured window.
  const displayContext = contextUsage;
  const lastCall = asObject(snapshot.last_call);
  const firstTokenMs = lastCall ? asNumber(lastCall.first_token_ms) : null;
  const textFirstMs = lastCall ? asNumber(lastCall.text_first_ms) : null;
  return {
    inheritedSubagents: projectInheritedSubagents(snapshot.inherited_subagents),
    metadata: asObject(snapshot.metadata),
    rev: snapshot.rev,
    status: snapshot.status === "running" ? "running" : "idle",
    runId: "run_id" in snapshot ? snapshot.run_id : null,
    configRequestId: asString(snapshot.config_request_id),
    pendingConfigRequestId: pendingConfig ? asString(pendingConfig.request_id) : null,
    lastTitle: snapshot.last_title ?? null,
    lastOutcome: snapshot.last_outcome ?? null,
    suspended: snapshot.suspended ?? null,
    step: asNumber(snapshot.step),
    stage: stage && asString(stage.kind) === "tool"
      ? { kind: "tool", callIds: stageCallIds.filter((id): id is string => typeof id === "string") }
      : null,
    toolSources: toolSourceViews(snapshot.tool_sources),
    model: pendingConfig ? projectModel(pendingConfig.model) : appliedModel,
    appliedModel,
    permissionPolicy: snapshot.permission_policy === 'inherit' || snapshot.permission_policy === 'custom' ? snapshot.permission_policy : null,
    permission: pendingConfig ? projectPermission(pendingConfig.permission) : appliedPermission,
    appliedPermission,
    workspace: projectWorkspace(config.workspace),
    appliedWorkspace: projectWorkspace(snapshot.workspace),
    contextUsage: displayContext && typeof displayContext.window === "number"
      ? {
        used: contextUsage ? asNumber(contextUsage.used) : null,
        window: Number(displayContext.window),
        compactAt: asNumber(displayContext.compact_at) ?? 0,
        ...(contextUsage?.basis === "usage" || contextUsage?.basis === "estimate"
          ? { basis: contextUsage.basis } : {}),
        ...(typeof contextUsage?.complete === "boolean" ? { complete: contextUsage.complete } : {}),
      }
      : null,
    runUsage: projectUsage(asObject(snapshot)?.run_usage),
    sessionUsage: projectUsage(asObject(snapshot)?.session_usage),
    lastCall: lastCall
      ? {
        firstTokenMs,
        textFirstMs,
        thoughtMs: firstTokenMs !== null && textFirstMs !== null && textFirstMs >= firstTokenMs
          ? textFirstMs - firstTokenMs
          : null,
        durationMs: asNumber(lastCall.duration_ms) ?? 0,
        completionTokens: asNumber(lastCall.completion_tokens),
        // The three ingredients of the cache hit rate: total input is the denominator, hits and new writes are the two destinations.
        // Older frames lack these keys → null, and the readout hides itself for a "missing denominator" instead of treating it as 0.
        promptTokens: asNumber(lastCall.prompt_tokens),
        cachedTokens: asNumber(lastCall.cached_tokens),
        cacheCreationTokens: asNumber(lastCall.cache_creation_tokens),
        tokensPerS: asNumber(lastCall.tokens_per_s),
      }
      : null,
    todos: todoViews(snapshot.todos),
  };
}

/** Subagent todo vocabulary (the closed values of engine `SubagentTodoItem.state`). */
const SUBAGENT_TODO_STATES = new Set([
  "pending",
  "in_progress",
  "completed",
  "cancelled",
  "failed",
  "abandoned",
]);

/**
 * Subagent todo row projection: translates **the engine's shape** into the shape the card consumes.
 *
 * The two shapes must be aligned here so downstream code does not have to guess:
 * - engine (the `todos` of both the `agent` and `subagents` snapshots share one shape, SV-10):
 *   `{id, content, status}` — the very shape the main agent's task panel consumes;
 * - card (`ActiveSubagentItem.todos` → `runningActivityLine`): `{id, subject, state}`.
 *
 * This code once read `row.subject` / `row.state` directly while the engine sends `content` / `status`,
 * so every row was dropped as "state not in vocabulary" and `todos` was always empty — the todo summary in the subagent list
 * and on the dispatch card therefore did not show at all (not missing data: it read keys that do not exist).
 *
 * An invalid row (unknown state, no id) is always dropped → empty array, and the consumer treats that as "no list created";
 * no placeholder rows are added and no state is guessed.
 */
function subagentTodoViews(value: unknown): SubagentTodoView[] {
  return asArray(value).flatMap((raw) => {
    const row = asObject(raw);
    if (!row) return [];
    const state = asString(row.status);
    if (!state || !SUBAGENT_TODO_STATES.has(state)) return [];
    return [{
      id: asString(row.id) ?? "",
      subject: asString(row.content) ?? "",
      state: state as SubagentTodoView["state"],
    }];
  });
}

/**
 * Frame the engine's `occurred_at` unit (**seconds**, possibly fractional) → millisecond ISO string.
 *
 * The unit must be converted once, here: downstream `formatElapsed` / `formatRelativeTime` and the heartbeat's
 * `serverNow()` all work in **milliseconds**, and treating seconds as milliseconds yields absurd readouts like
 * "running for 50000 minutes". Missing, non-finite and non-positive values all become null ("the engine did not say"; no fake instant is filled in).
 */
function isoFromOccurredAt(value: unknown): string | null {
  const seconds = asNumber(value);
  if (seconds === null || seconds <= 0) return null;
  const ms = seconds * 1000;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function projectSubagentRows(
  agents: readonly ObservationSubagent[],
  pending: readonly PendingView[] = [],
): SubagentView[] {
  const awaitingUser = new Set(pending.filter(pendingNeedsUser).map(item => item.agentId));
  const views: SubagentView[] = [];
  for (const agent of agents) {
    // Read optional directory details without fabricating values for older rows.
    const row = agent as unknown as JsonObject;
    const dispatch = asObject(row.dispatch_run);
    const parentCallId = asString(row.parent_call_id);
    const bound = dispatch && parentCallId && dispatch.parent_call_id === parentCallId && asString(dispatch.trigger_request_id)
      ? dispatch : null;
    views.push({
      agentId: agent.agent_id,
      parentCallId,
      permissionPolicy: row.permission_policy === 'inherit' || row.permission_policy === 'custom' ? row.permission_policy : null,
      dispatchRun: bound ? {
        parentCallId: parentCallId!, triggerRequestId: String(bound.trigger_request_id),
        runId: asString(bound.run_id),
        outcome: bound.outcome === 'completed' || bound.outcome === 'failed' || bound.outcome === 'interrupted' ? bound.outcome : null,
        startedAt: isoFromOccurredAt(bound.started_at), finishedAt: isoFromOccurredAt(bound.finished_at),
      } : null,
      status: agent.status,
      runId: agent.run_id,
      lastTitle: agent.last_title,
      lastOutcome: agent.last_outcome,
      name: agent.name ?? null,
      label: agent.label ?? null,
      // BL-30: read from the row so the view takes the engine's own value and never derives one
      // from the template (the product-local stand-in for a type the installed SDK does not carry yet).
      ownName: asString(row.agent_name) ?? null,
      // The instants are in seconds → convert to millisecond ISO (see isoFromOccurredAt).
      startedAt: isoFromOccurredAt(row.started_at),
      finishedAt: isoFromOccurredAt(row.finished_at),
      // The first-round instants are sent separately (the first run.started / run.ended in the journal):
      // the dispatch card reads them, so a continuation does not rewrite the duration of the round that already finished.
      firstRoundStartedAt: isoFromOccurredAt(row.first_round_started_at),
      firstRoundFinishedAt: isoFromOccurredAt(row.first_round_finished_at),
      lastReason: asText(row.last_reason) ?? "",
      // Directory suspension flags describe execution. Only answerable requests owned by this child need a user.
      awaitsProduct: awaitingUser.has(agent.agent_id),
      todos: subagentTodoViews(row.todos),
      resultPreview: asString(row.result_preview) ?? "",
    });
  }
  return views;
}

/**
 * A structured `{kind|code, params}` pair as the engine declares it. Only those two fields are read: the
 * engine names the closed value (`kind` for the question, `code` for the reason) and the variables that
 * render it. A missing value means the structured half is absent and the caller falls back to the
 * engine's own sentence — it is never reconstructed from a name, a message or a guess.
 */
function structuredOf(value: unknown, field: "kind" | "code"): { value: string; params: JsonObject } | null {
  const row = asObject(value);
  if (!row) return null;
  const named = asString(row[field]);
  if (!named) return null;
  return { value: named, params: asObject(row.params) ?? {} };
}

function projectPendingRows(items: readonly PendingItem[]): PendingView[] {
  return items.map((item) => {
    const block = item.block;
    const row = item as unknown as { agent_id?: string; request?: Record<string, unknown> | null };
    const req = row.request ?? null;
    const reqTool = (req?.tool ?? {}) as Record<string, unknown>;
    const question = structuredOf(req?.question, "kind");
    const basis = structuredOf(req?.basis, "code");
    const request: ApprovalRequestView | null = req
      ? {
        toolName: typeof reqTool.name === "string" ? reqTool.name : "",
        toolTitle: typeof reqTool.title === "string" ? reqTool.title : "",
        arguments: (reqTool.arguments ?? {}) as Record<string, unknown>,
        question: question ? { kind: question.value, params: question.params } : null,
        basis: basis ? { code: basis.value, params: basis.params } : null,
        questionText: asText(req.question_text) ?? "",
        whyText: asText(req.why_text) ?? "",
        escalated: req.escalated === true,
      }
      : null;
    return {
      blockId: item.block_id,
      kind: item.kind === "approval" ? "approval" : "wait",
      callId: item.call_id,
      runId: item.run_id,
      // Sub-attribution (engine SV-12): used to route confirm when a child agent's card is answered on the main agent's observation page.
      agentId: row.agent_id ?? null,
      request,
      deadline: item.deadline,
      reason: item.reason ?? null,
      blockKind: block ? block.kind : null,
      blockPayload: block ? block.payload : null,
    };
  });
}

export function pendingNeedsUser(item: PendingView): boolean {
  // The engine admits only human approvals to pending. A tool wait declares its own block kind.
  return item.kind === "approval" || (item.kind === "wait" && item.blockKind === "question");
}

/** Session snapshots declare whole collections. Their delivery cursor stays in the SDK. */
export function projectSessionObservation(state: ObservationState) {
  const snapshot = state.snapshot;
  const target = snapshot?.agents.find(agent => agent.agent_id === (snapshot.agent_id ?? snapshot.main_agent_id));
  const queued = (snapshot?.queued_inputs ?? []).filter((row): row is InboxItem & typeof row =>
    asObject(row) !== null && Number.isSafeInteger(row.arrival) && typeof row.kind === "string"
    && typeof row.title === "string" && typeof row.content === "string");
  const pending = projectPendingRows((snapshot?.pending_blocks ?? []).filter((row): row is PendingItem & typeof row =>
    asObject(row) !== null && asString(row.agent_id) !== null && asString(row.block_id) !== null
    && asString(row.call_id) !== null && asString(row.run_id) !== null
    && (row.kind === "approval" || row.kind === "wait")
    && (row.deadline === null || asNumber(row.deadline) !== null)));
  return {
    agent: projectAgent(target && { ...target, metadata: snapshot?.metadata ?? null }),
    subagents: projectSubagentRows(snapshot?.subagents ?? [], pending),
    queuedInputs: queued.map(projectInboxItem),
    pending,
    lastCompleted: target?.last_completed ?? null,
  };
}
