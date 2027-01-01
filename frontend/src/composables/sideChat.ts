import { htmlActionText, type HtmlAction } from "../../../backend/src/services/html-action";
import type { SessionChatOverrides, SessionConfig, SessionWorkspaceBindingDTO } from "../api";
import type { StoredUserImage } from "../types/userImages";
import type { AgentStatusView } from "../services/timeline/viewTypes";
import { isKnownPermissionGroupId, permissionForGroup, permissionSelectionId } from "../utils/permissionGroup";
import { batchFailureMessage, resolveBatchDeleteOutcome, resolveBatchUpdateOutcome } from "../utils/batchResults";
import { onSessionResourcesClosed } from "../utils/sessionResourceLifecycle";
import { assertUserScope, onUserScopeReset, userScopeOwner, userScopeVersion } from "../utils/userScope";
import { createSendIntents, type SendIntent } from "./sendIntent";
import { t } from "./useLocale";

export interface SideChatBinding {
  sessionId: string;
  agentId: string;
}
export interface SideChatMessage {
  captured?: SessionChatOverrides;
  sourceText: string;
  content: string;
  images: StoredUserImage[];
  revision: number;
  title: string;
  draftId?: string;
  metadata?: Record<string, unknown>;
  overrides?: SessionChatOverrides;
  htmlAction?: HtmlAction;
}
type SendQueue = ReturnType<typeof createSendIntents>;
type Receipt = Awaited<ReturnType<SendQueue["send"]>>;
type ChoiceField = "model" | "thinking" | "permission" | "workspace";
type ChoiceVersions = Record<ChoiceField, number>;
type Operation = { intent: SendIntent & { draftId?: string }; captured?: SessionChatOverrides; prepared: boolean; versions: ChoiceVersions };

/** Ordinary product selections only: permission keys and workspace identities, never credentials. */
export function mergeSideChatChoices(base: SessionChatOverrides, changed: SessionChatOverrides = {}): SessionChatOverrides {
  const runtime = { ...base.runtime_overrides, ...changed.runtime_overrides };
  const permission = permissionSelectionId(runtime.permission);
  return {
    ...(changed.model_id !== undefined || base.model_id !== undefined ? { model_id: changed.model_id ?? base.model_id } : {}),
    ...(changed.thinking !== undefined || base.thinking !== undefined ? { thinking: changed.thinking ?? base.thinking } : {}),
    runtime_overrides: {
      ...(permission ? { permission: permissionForGroup(permission) } : {}),
      ...(runtime.workspaces ? { workspaces: runtime.workspaces.map(({ id, device_id, path, name, type }) => ({ id, device_id, path, ...(name !== undefined ? { name } : {}), ...(type !== undefined ? { type } : {}) })) } : {}),
      ...(runtime.active_workspace_id !== undefined ? { active_workspace_id: runtime.active_workspace_id } : {}),
    },
    ...(changed.command ? { command: { ...changed.command } } : {}),
  };
}
function assertSendChoices(choices: SessionChatOverrides) {
  if (!choices.model_id || !choices.thinking || !permissionSelectionId(choices.runtime_overrides?.permission)
    || !isKnownPermissionGroupId(permissionSelectionId(choices.runtime_overrides?.permission))) {
    throw new Error(t("chat.sideChat.reselectIntents"));
  }
}
export interface SideChatState {
  binding: SideChatBinding | null;
  choices: SessionChatOverrides;
  operation: Operation | null;
  accepted: Operation["intent"] | null;
  title: string;
  phase: "draft" | "preparing" | "creating" | "sending" | "ready" | "failed" | "closing" | "archived" | "closed";
  busy: boolean;
  closing: boolean;
  archived: boolean;
  serverClosed: boolean;
  creationUncertain: boolean;
  error: unknown;
}
export interface SideChatDependencies extends Omit<Parameters<typeof createSendIntents>[0], "create" | "prepare" | "recover"> {
  prepareMessage?: Parameters<typeof createSendIntents>[0]["prepare"];
  recover: NonNullable<Parameters<typeof createSendIntents>[0]["recover"]>;
  create(config: SessionConfig): Promise<{ id: string; agent_id: string } & Partial<SessionWorkspaceBindingDTO>>;
  archive(ids: string[]): Promise<unknown>;
  delete(ids: string[]): Promise<unknown>;
}
const cancelled = () => new DOMException("Side chat delivery suspended", "AbortError");

/** Owns only the write lifecycle. A timeline remains the sole owner of reads for its identity. */
export function createSideChat(options: {
  sourceSessionId: string;
  sourceAgentId: string;
  binding?: SideChatBinding;
  choices?: SessionChatOverrides;
  deps: SideChatDependencies;
}) {
  const scope = userScopeVersion(), owner = userScopeOwner();
  const versions: ChoiceVersions = { model: 0, thinking: 0, permission: 0, workspace: 0 };
  const touched = new Set<ChoiceField>(options.choices && !options.binding ? ["model", "thinking", "permission", "workspace"] : []);
  const submitted = new Map<string, ChoiceVersions>();
  const state: SideChatState = {
    binding: options.binding ? { ...options.binding } : null, choices: mergeSideChatChoices(options.choices ?? {}), operation: null,
    accepted: null, title: "", phase: options.binding ? "ready" : "draft", busy: false, closing: false,
    archived: false, serverClosed: false, creationUncertain: false, error: null,
  };
  const listeners = new Set<() => void>();
  let deliveryVersion = 0;
  // Composer revisions may restart after route remount; new submissions still need fresh IDs.
  let submissionSequence = 0;
  let pending: Promise<Receipt> | undefined;
  let closing: Promise<boolean> | undefined;
  let disposed = false;
  const notify = () => { for (const listener of listeners) listener(); };
  const assertScope = () => {
    assertUserScope(scope);
    if (disposed || state.phase === "closed") throw cancelled();
  };
  const assertDelivery = (version: number) => {
    assertScope();
    if (version !== deliveryVersion || state.closing || state.archived) throw cancelled();
  };
  function finishClosed(serverClosed = false) {
    deliveryVersion++;
    state.serverClosed = serverClosed;
    state.phase = "closed";
    state.busy = false;
    state.closing = false;
    state.creationUncertain = false;
    state.operation = null;
    state.accepted = null;
    state.error = null;
    stopResources(); stopOwnerReset();
    notify();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    deliveryVersion++;
    stopResources(); stopOwnerReset();
    listeners.clear();
  }
  const stopResources = onSessionResourcesClosed(closure => {
    if (disposed || state.phase === "closed" || closure.owner !== owner || closure.generation !== scope || scope !== userScopeVersion()) return;
    if (closure.sessionIds.includes(options.sourceSessionId)
      || state.binding && closure.deletedSessionIds.includes(state.binding.sessionId)) {
      // The server already owns deletion. Invalidate in-flight work without starting another mutation.
      finishClosed(true);
    } else if (state.binding && closure.sessionIds.includes(state.binding.sessionId) && !state.archived) {
      state.archived = true;
      deliveryVersion++;
      // Self-archive is an intermediate step of beforeClose; its existing delete must continue.
      if (!state.closing) state.phase = "archived";
      notify();
    }
  });
  const stopOwnerReset = onUserScopeReset(dispose);
  function updateChoices(changed: SessionChatOverrides) {
    assertScope();
    const fields: ChoiceField[] = [];
    if (changed.model_id !== undefined) fields.push("model");
    if (changed.thinking !== undefined) fields.push("thinking");
    if (changed.runtime_overrides?.permission !== undefined) fields.push("permission");
    if (changed.runtime_overrides?.workspaces !== undefined || changed.runtime_overrides?.active_workspace_id !== undefined) fields.push("workspace");
    for (const field of fields) { versions[field]++; touched.add(field); }
    state.choices = mergeSideChatChoices(state.choices, changed);
    delete state.choices.command;
    notify();
  }
  function applyAgentChoices(agent: AgentStatusView) {
    if (disposed || state.phase === "closed" || !state.binding || scope !== userScopeVersion()) return;
    const requestId = agent.pendingConfigRequestId ?? agent.configRequestId;
    const acknowledged = requestId ? submitted.get(requestId) : undefined;
    if (acknowledged) {
      for (const field of Object.keys(versions) as ChoiceField[]) if (acknowledged[field] === versions[field]) touched.delete(field);
      submitted.delete(requestId!);
    }
    const changed: SessionChatOverrides = {};
    if (!touched.has("model") && agent.model?.id) changed.model_id = agent.model.id;
    if (!touched.has("thinking") && agent.model) changed.thinking = agent.model.thinking_level ?? "off";
    const permission = permissionSelectionId(agent.permission);
    if (!touched.has("permission") && permission) changed.runtime_overrides = { permission: permissionForGroup(permission) };
    if (!touched.has("workspace") && agent.workspace) {
      const workspaces = agent.workspace.spaces.flatMap(space => space.device && space.cwd
        ? [{ id: space.id, device_id: space.device, path: space.id === agent.workspace!.id ? agent.workspace!.cwd : space.cwd, ...(space.name ? { name: space.name } : {}) }] : []);
      const active = workspaces.find(space => space.id === agent.workspace!.id);
      changed.runtime_overrides = { ...changed.runtime_overrides, workspaces: active ? workspaces : [], active_workspace_id: active?.id ?? "" };
    }
    const next = mergeSideChatChoices(state.choices, changed);
    if (JSON.stringify(next) !== JSON.stringify(state.choices)) { state.choices = next; notify(); }
  }
  const queue = createSendIntents({
    requestId: options.deps.requestId,
    images: options.deps.images,
    chat: options.deps.chat,
    recover: options.deps.recover,
    prepare: options.deps.prepareMessage,
    create: async config => {
      state.phase = "creating";
      // A transport failure cannot establish that the server did not create the session.
      state.creationUncertain = true;
      notify();
      const captured = currentOperation?.captured;
      const withSide = state.binding || !captured ? config : {
        ...config,
        side_chat_source: { session_id: options.sourceSessionId },
        side_chat_captured: captured,
        model_id: captured.model_id,
        generate_title: !!currentOperation?.intent.snapshot.sourceText.trim(),
        title: currentOperation?.intent.snapshot.sourceText.trim() || config.title,
      };
      const result = await options.deps.create(withSide);
      assertScope();
      if (!result.id || !result.agent_id || result.id === options.sourceSessionId) throw new Error(t("chat.sideChat.invalidBinding"));
      state.binding = { sessionId: result.id, agentId: result.agent_id };
      state.creationUncertain = false;
      // Publish before image preparation or chat: a failed first delivery still owns a real session.
      notify();
      return result;
    },
  });

  let currentOperation: Operation | null = null;
  function run(operation: Operation): Promise<Receipt> {
    if (pending) return pending;
    currentOperation = operation;
    try {
      assertScope();
      if (state.closing || state.archived) throw cancelled();
    } catch (error) { return Promise.reject(error); }
    const version = ++deliveryVersion;
    state.busy = true;
    state.error = null;
    const task = (async () => {
      if (!operation.prepared) {
        // The panel made no request before this send: the create below is the first Side Chat call.
        // The captured choices initialize the Side Chat; they ride the create request itself.
        if (operation.captured) {
          operation.intent.snapshot.overrides = mergeSideChatChoices(operation.captured, operation.intent.snapshot.overrides);
          state.choices = mergeSideChatChoices(operation.captured, state.choices);
          delete state.choices.command;
        }
        state.phase = "creating";
        notify();
        operation.prepared = true;
      }
      assertDelivery(version);
      assertSendChoices(operation.intent.snapshot.overrides);
      const receipt = await queue.send(operation.intent, () => {
        assertDelivery(version);
        // The complete submitted selection owns its UI until this request's config ACK arrives.
        for (const field of Object.keys(versions) as ChoiceField[]) touched.add(field);
        submitted.set(operation.intent.requestId, { ...operation.versions });
        state.phase = "sending";
        notify();
      });
      assertScope();
      if (!operation.intent.snapshot.overrides.html_action) state.accepted = operation.intent;
      state.operation = null;
      state.phase = state.archived ? "archived" : "ready";
      return receipt;
    })().catch(error => {
      if (!disposed && state.phase !== "closed" && scope === userScopeVersion()) {
        state.error = (error as { name?: string } | null)?.name === "AbortError" ? null : error;
        state.phase = state.archived ? "archived" : "failed";
      }
      throw error;
    }).finally(() => {
      if (pending === task) pending = undefined;
      state.busy = false;
      notify();
    });
    pending = task;
    notify();
    return task;
  }

  function send(message: SideChatMessage, capturedArg?: SessionChatOverrides): Promise<Receipt> {
    if (pending) return pending;
    if (state.operation) return run(state.operation);
    const captured = capturedArg ?? message.captured;
    let overrides: SessionChatOverrides;
    try {
      assertScope();
      if (state.closing || state.archived) throw cancelled();
      overrides = mergeSideChatChoices(state.choices, message.overrides);
      // A card belongs to this one input only, never to future composer choices.
      if (message.htmlAction) overrides.html_action = message.htmlAction;
      if (state.binding) assertSendChoices(overrides);
      if (message.overrides) updateChoices(message.overrides);
    } catch (error) { return Promise.reject(error); }
    const intent: Operation["intent"] = queue.capture("side-chat", ++submissionSequence, {
      sessionId: state.binding?.sessionId ?? null,
      sourceText: message.sourceText, content: message.content, images: message.images,
      ...(message.metadata !== undefined ? { metadata: message.metadata } : {}),
      selectionVersion: message.revision, workspaceChoiceVersion: 0,
      overrides, create: state.binding ? undefined : { title: message.title },
    });
    intent.draftId = message.draftId;
    const capturedChoices = captured ? mergeSideChatChoices(captured, overrides) : undefined;
    if (capturedChoices) delete capturedChoices.command;
    if (!state.binding) state.title = message.title;
    state.operation = { intent, captured: capturedChoices, prepared: !!state.binding, versions: { ...versions } };
    return run(state.operation);
  }
  function retry(): Promise<Receipt> {
    if (!state.operation) return Promise.reject(new Error(t("chat.sideChat.noPendingSend")));
    return run(state.operation);
  }

  function beforeClose(confirm: (binding: SideChatBinding) => Promise<boolean>): Promise<boolean> {
    try { assertUserScope(scope); if (disposed) throw cancelled(); } catch { return Promise.resolve(false); }
    if (state.phase === "closed") return Promise.resolve(true);
    if (closing) return closing;
    // Invalidate the delivery immediately, including a create/image response still in flight.
    deliveryVersion++;
    state.closing = true;
    state.error = null;
    notify();
    const task = (async () => {
      await pending?.catch(() => undefined);
      assertScope();
      if (!state.binding) {
        if (state.creationUncertain) throw new Error(t("chat.sideChat.creationUnknown"));
        finishClosed();
        return true;
      }
      if (!await confirm({ ...state.binding })) return state.serverClosed;
      assertScope();
      state.phase = "closing";
      notify();
      const id = state.binding.sessionId;
      if (!state.archived) {
        const archived = resolveBatchUpdateOutcome(await options.deps.archive([id]), [id], true);
        assertScope();
        if (!archived.updated.includes(id)) throw new Error(batchFailureMessage(archived.failed));
        state.archived = true;
        state.phase = "archived";
        notify();
      }
      const deleted = resolveBatchDeleteOutcome(await options.deps.delete([id]), [id]);
      assertScope();
      if (!deleted.deleted.includes(id)) throw new Error(batchFailureMessage(deleted.failed) || t("chat.sideChat.deleteUnconfirmed"));
      finishClosed();
      return true;
    })().catch(error => {
      if (state.serverClosed && scope === userScopeVersion()) return true;
      if (!disposed && scope === userScopeVersion()) state.error = error;
      return false;
    }).finally(() => {
      if (closing === task) closing = undefined;
      state.closing = false;
      if (state.phase === "closing") state.phase = state.archived ? "archived" : "failed";
      notify();
    });
    closing = task;
    return task;
  }

  return {
    state, send, retry, beforeClose, updateChoices, applyAgentChoices,
    async sendHtmlAnswer(sessionId: string, action: HtmlAction) {
      if (state.binding?.sessionId !== sessionId || state.operation || state.busy || state.closing || state.archived) return false;
      const receipt = await send({ sourceText: "", content: htmlActionText(action), htmlAction: action,
        images: [], revision: 0, title: state.title });
      return receipt.sessionId === sessionId;
    },
    choiceTouched(field: ChoiceField) { return touched.has(field); },
    acknowledgeAccepted(requestId: string) {
      if (state.accepted?.requestId === requestId) { state.accepted = null; notify(); }
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    /** Navigation/unmount cancels future delivery, never archival or deletion. Hidden tabs need no call. */
    suspend() { deliveryVersion++; },
    dispose,
  };
}
export type SideChat = ReturnType<typeof createSideChat>;

// A tab's unresolved create/send identity must survive source-route unmounts. Draft bytes use the
// existing private composer cache; this registry contains only each live tab's small write lifecycle.
const instances = new Map<string, SideChat>();
export function retainedSideChat(instanceId: string, create: () => SideChat): SideChat {
  const key = JSON.stringify([userScopeVersion(), instanceId]);
  let instance = instances.get(key);
  if (!instance) {
    instance = create();
    instances.set(key, instance);
    const retained = instance;
    const stop = retained.subscribe(() => {
      // Manual deletion stays retained until the component confirms durable draft cleanup.
      if (retained.state.phase !== "closed" || !retained.state.serverClosed) return;
      if (instances.get(key) === retained) instances.delete(key);
      stop();
    });
  }
  return instance;
}
export function forgetSideChat(instanceId: string): void {
  const key = JSON.stringify([userScopeVersion(), instanceId]);
  instances.get(key)?.dispose();
  instances.delete(key);
}
onUserScopeReset(() => { for (const instance of instances.values()) instance.dispose(); instances.clear(); });
