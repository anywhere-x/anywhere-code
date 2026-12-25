import { shallowReactive, shallowRef } from "vue";
import type { RewindSessionFromCheckpointResponse } from "@anywhere-x/engine-sdk";
import { sessions } from "../api";
import { storedImagesToRequest } from "../types/userImages";
import { appStorage } from "../utils/appStorage";
import { assertUserScope, onUserScopeChange, userScopeKnown, userScopeOwner, userScopeVersion } from "../utils/userScope";
import { createSendIntents, recoverThrough, type SendIntent, type SendReceipt, type SendSnapshot } from "./sendIntent";
import { draftImages } from "../utils/draftImages";
import { t } from "./useLocale";
import { parseAnnotation, prepareAnnotationRequest } from "../utils/browserAnnotations";
import type { StoredUserImage } from "../types/userImages";

export const EDIT_RESEND_DRAFT_KEY = "anywhere.draft.edit-resends";
type Receipt = SendReceipt & { sessionId: string; requestId: string; newlyAccepted: boolean };
export interface EditResend {
  sourceRequestId: string;
  sourceEntryKey?: string;
  sourceDraftId: string;
  sourceAgentId: string;
  checkpointId?: string;
  /** Old drafts can use this coordinate to match a checkpoint declared by the engine. */
  legacyToSeq?: number;
  rollbackRequestId: string;
  intent: SendIntent;
  rewound: boolean;
  phase: "ready" | "rolling_back" | "sending" | "failed";
  error: string;
  pending?: Promise<Receipt>;
}

/** Cache only the safe selection items the editor actually emits; never cache model connection config or runtime keys. */
function safeSnapshot(snapshot: SendSnapshot): SendSnapshot {
  const runtime = snapshot.overrides.runtime_overrides;
  if (snapshot.images.some(image => !image.location && !image.draftRef)) throw new Error(t("composables.editResend.imageMissingLocation"));
  return {
    sessionId: snapshot.sessionId, sourceText: snapshot.sourceText, content: snapshot.content,
    ...(snapshot.metadata !== undefined ? { metadata: JSON.parse(JSON.stringify(snapshot.metadata)) } : {}),
    selectionVersion: snapshot.selectionVersion, workspaceChoiceVersion: snapshot.workspaceChoiceVersion,
    images: snapshot.images.map(image => ({ id: image.id, name: image.name, media_type: image.media_type, location: image.location ? { ...image.location } : undefined, draftRef: image.draftRef ? { ...image.draftRef } : undefined, ...(parseAnnotation(image.annotation) ? { annotation: parseAnnotation(image.annotation) } : {}) })),
    overrides: {
      model_id: snapshot.overrides.model_id, thinking: snapshot.overrides.thinking,
      ...(runtime ? { runtime_overrides: {
        ...(runtime.permission ? { permission: {
          ...(runtime.permission.preset !== undefined ? { preset: runtime.permission.preset } : {}),
          ...(runtime.permission.name !== undefined ? { name: runtime.permission.name } : {}),
          ...(runtime.permission.paths !== undefined ? { paths: structuredClone(runtime.permission.paths) } : {}),
          ...(runtime.permission.rules !== undefined ? { rules: structuredClone(runtime.permission.rules) } : {}),
          ...(runtime.permission.description !== undefined ? { description: runtime.permission.description } : {}),
          ...(runtime.permission.presence !== undefined ? { presence: runtime.permission.presence } : {}),
          ...(runtime.permission.attitude !== undefined ? { attitude: runtime.permission.attitude } : {}),
        } } : {}),
        ...(runtime.workspaces ? { workspaces: runtime.workspaces.map(workspace => ({ id: workspace.id, device_id: workspace.device_id, path: workspace.path })) } : {}),
        ...(runtime.active_workspace_id ? { active_workspace_id: runtime.active_workspace_id } : {}),
      } } : {}),
      ...(snapshot.overrides.command ? { command: { ...snapshot.overrides.command } } : {}),
    },
  };
}

/** The edited draft is independent of the timeline and the bottom draft; further writes are only allowed after the fallback progress has been persisted. */
export function createEditResends(deps: {
  storage: Pick<typeof appStorage, "getItem" | "setItemDurable" | "removeItem">;
  requestId(): string;
  rollback(sessionId: string, checkpointId: string, requestId: string): Promise<RewindSessionFromCheckpointResponse>;
  send(intent: SendIntent, beforePost?: (intent: SendIntent) => void): Promise<Receipt>;
  prepare?(intent: SendIntent): Promise<void>;
  media?: Pick<typeof draftImages, "save" | "load" | "remove">;
}) {
  const operations = shallowRef<EditResend[]>([]);
  const storageError = shallowRef<Error | null>(null);
  const pendingStorageAction = shallowRef<"restore" | "clear" | null>(null);
  let initialized = false;
  let owner: string | null = null;

  function rememberStorageError(error: unknown): Error {
    const failure = error instanceof Error ? error : new Error(t("composables.editResend.saveFailed"));
    storageError.value = failure;
    return failure;
  }
  function clearStoredDraft(): boolean {
    pendingStorageAction.value = "clear";
    try {
      deps.storage.removeItem(EDIT_RESEND_DRAFT_KEY);
      pendingStorageAction.value = null;
      storageError.value = null;
      return true;
    } catch (error) {
      rememberStorageError(error);
      return false;
    }
  }
  function restoreStoredDraft(): boolean {
    try {
      const raw = deps.storage.getItem(EDIT_RESEND_DRAFT_KEY);
      if (raw === null) { pendingStorageAction.value = null; return true; }
      const saved = JSON.parse(raw);
      if (!saved || typeof saved.owner !== "string" || !Array.isArray(saved.operations)) throw new Error("Invalid draft record");
      // A confirmed foreign owner is an explicit privacy clear, never a fallback for unreadable data.
      if (saved.owner !== owner) return clearStoredDraft();
      const restored = saved.operations.map((record: EditResend & { toSeq?: number }) => {
        const checkpointId = record?.checkpointId;
        const legacyToSeq = record?.toSeq;
        if (!record || typeof record.sourceRequestId !== "string" || typeof record.sourceDraftId !== "string"
          || typeof record.sourceAgentId !== "string" || !record.sourceAgentId
          || (checkpointId !== undefined && (typeof checkpointId !== "string" || !checkpointId.trim()))
          || (checkpointId === undefined && (typeof legacyToSeq !== "number" || !Number.isSafeInteger(legacyToSeq) || legacyToSeq < 0))
          || typeof record.rollbackRequestId !== "string"
          || typeof record.rewound !== "boolean" || typeof record.intent?.requestId !== "string"
          || typeof record.intent.createRequestId !== "string" || !Number.isInteger(record.intent.revision)
          || typeof record.intent.snapshot?.sessionId !== "string" || typeof record.intent.snapshot.sourceText !== "string"
          || typeof record.intent.snapshot.content !== "string" || !Array.isArray(record.intent.snapshot.images)) throw new Error("Invalid draft record");
        const snapshot = safeSnapshot(record.intent.snapshot);
        return shallowReactive({
          sourceRequestId: record.sourceRequestId, sourceDraftId: record.sourceDraftId, sourceAgentId: record.sourceAgentId,
          ...(typeof record.sourceEntryKey === "string" ? { sourceEntryKey: record.sourceEntryKey } : {}),
          ...(checkpointId === undefined ? { legacyToSeq } : { checkpointId }),
          rollbackRequestId: record.rollbackRequestId, rewound: record.rewound,
          intent: { requestId: record.intent.requestId, createRequestId: record.intent.createRequestId,
            revision: record.intent.revision, snapshot, sessionId: snapshot.sessionId,
            scopeVersion: userScopeVersion(), phase: "failed" as const, preparedImages: null,
            // Only an explicitly persisted `true` counts: an older record without the field keeps the plain retry.
            ...(record.intent.attempted === true ? { attempted: true } : {}) },
          phase: "failed" as const, error: t("composables.editResend.previousUnconfirmed"),
        });
      });
      operations.value = restored;
      pendingStorageAction.value = null;
      return true;
    } catch (error) {
      pendingStorageAction.value = "restore";
      rememberStorageError(error);
      return false;
    }
  }
  function syncScope(): void {
    if (!userScopeKnown()) return;
    const nextOwner = userScopeOwner();
    if (!initialized || owner !== nextOwner) {
      const firstLoad = !initialized;
      initialized = true;
      owner = nextOwner;
      // Clear private memory before any storage work; listener failures cannot interrupt other owners.
      operations.value = [];
      pendingStorageAction.value = firstLoad && owner ? "restore" : "clear";
    }
    if (pendingStorageAction.value === "restore") restoreStoredDraft();
    else if (pendingStorageAction.value === "clear") clearStoredDraft();
  }
  function retryStorage(): boolean {
    syncScope();
    return pendingStorageAction.value === null;
  }
  function requireStorageReady(): void {
    syncScope();
    if (pendingStorageAction.value) throw storageError.value ?? new Error(t("composables.editResend.saveFailed"));
  }
  function persist(): void {
    if (!owner || owner !== userScopeOwner()) throw new DOMException("Signed-in identity changed", "AbortError");
    requireStorageReady();
    if (!operations.value.length) {
      if (!clearStoredDraft()) throw storageError.value;
      return;
    }
    try {
      const text = JSON.stringify({ owner, operations: operations.value.filter(operation => operation.intent.snapshot.images.every(image => image.location || image.draftRef)).map(operation => ({
        sourceRequestId: operation.sourceRequestId, sourceDraftId: operation.sourceDraftId, sourceAgentId: operation.sourceAgentId,
        ...(operation.sourceEntryKey !== undefined ? { sourceEntryKey: operation.sourceEntryKey } : {}),
        ...(operation.checkpointId === undefined ? { toSeq: operation.legacyToSeq } : { checkpointId: operation.checkpointId }),
        rollbackRequestId: operation.rollbackRequestId, rewound: operation.rewound,
        intent: { requestId: operation.intent.requestId, createRequestId: operation.intent.createRequestId,
          revision: operation.intent.revision, snapshot: safeSnapshot(operation.intent.snapshot),
          // Persisted so a reload knows this logical send may already be in the engine (retry observes, never reposts).
          ...(operation.intent.attempted === true ? { attempted: true } : {}) },
      })) });
      const acknowledgement = deps.storage.setItemDurable(EDIT_RESEND_DRAFT_KEY, text);
      if (acknowledgement.status !== "persisted") throw new Error(t("composables.editResend.saveFailed"));
      storageError.value = null;
    } catch (error) { throw rememberStorageError(error); }
  }
  const dispose = onUserScopeChange(syncScope);
  syncScope();

  function capture(sourceRequestId: string, sourceDraftId: string, sourceAgentId: string, checkpointId: string, intent: SendIntent, sourceEntryKey?: string): EditResend {
    requireStorageReady();
    assertUserScope(intent.scopeVersion);
    if (!userScopeKnown() || !owner || !intent.sessionId || !sourceAgentId) throw new Error(t("composables.editResend.identityNotReady"));
    if (typeof checkpointId !== "string" || !checkpointId.trim()) throw new Error(t("chat.noRewindBoundary"));
    const operation = shallowReactive<EditResend>({ sourceRequestId, sourceEntryKey, sourceDraftId, sourceAgentId, checkpointId,
      rollbackRequestId: deps.requestId(), intent, rewound: false, phase: "ready", error: "" });
    operations.value = [...operations.value, operation];
    if (intent.snapshot.images.every(image => image.location || image.draftRef)) persist();
    return operation;
  }

  function attachCheckpoint(operation: EditResend, boundary: {
    sourceRequestId: string;
    sourceAgentId: string;
    sessionId: string;
    rewindToSeq: number;
    rewindCheckpointId: string;
  }): boolean {
    assertUserScope(operation.intent.scopeVersion);
    requireStorageReady();
    if (!operations.value.includes(operation) || operation.pending || operation.rewound
      || operation.checkpointId !== undefined || operation.legacyToSeq === undefined
      || boundary.sourceRequestId !== operation.sourceRequestId || boundary.sourceAgentId !== operation.sourceAgentId
      || boundary.sessionId !== operation.intent.sessionId || boundary.rewindToSeq !== operation.legacyToSeq
      || typeof boundary.rewindCheckpointId !== "string" || !boundary.rewindCheckpointId.trim()) return false;
    operation.checkpointId = boundary.rewindCheckpointId;
    try {
      persist();
    } catch (error) {
      operation.checkpointId = undefined;
      throw error;
    }
    operation.legacyToSeq = undefined;
    return true;
  }

  function send(operation: EditResend, options: {
    afterRollback?: () => Promise<unknown> | undefined;
    beforePost?: (intent: SendIntent) => void;
  } = {}): Promise<Receipt> {
    if (operation.pending) return operation.pending;
    const pending = (async () => {
      assertUserScope(operation.intent.scopeVersion);
      requireStorageReady();
      if (!operations.value.includes(operation)) throw new Error(t("composables.editResend.closed"));
      const checkpointId = operation.checkpointId;
      if (!operation.rewound && checkpointId === undefined) throw new Error(t("chat.noRewindBoundary"));
      operation.error = "";
      const media = deps.media ?? draftImages;
      const recovering = operation.rewound && operation.intent.attempted === true;
      if (recovering) operation.phase = "sending";
      else {
        for (let i = 0; i < operation.intent.snapshot.images.length; i++) {
          const image = operation.intent.snapshot.images[i];
          operation.intent.snapshot.images[i] = image.draftRef ? await media.load(image) : await media.load(await media.save(image));
          assertUserScope(operation.intent.scopeVersion);
        }
        persist();
        // Validate/freeze annotation image associations before destructive rewind; send reuses this payload.
        await deps.prepare?.(operation.intent);
        assertUserScope(operation.intent.scopeVersion);
        if (!operation.rewound && checkpointId !== undefined) {
          operation.phase = "rolling_back";
          const result = await deps.rollback(operation.intent.sessionId!, checkpointId, operation.rollbackRequestId);
          assertUserScope(operation.intent.scopeVersion);
          if (result?.status !== "rewound" || result.request_id !== operation.rollbackRequestId
            || result.session_id !== operation.intent.sessionId || Object.keys(result).length !== 3) {
            throw new Error(t("composables.editResend.rollbackNotConfirmed"));
          }
          operation.rewound = true;
          persist();
        }
        operation.phase = "sending";
        await options.afterRollback?.();
      }
      assertUserScope(operation.intent.scopeVersion);
      const receipt = await deps.send(operation.intent, intent => {
        options.beforePost?.(intent);
        // Save the attempt before sending so a reload recovers the same request.
        if (!recovering) persist();
      });
      assertUserScope(operation.intent.scopeVersion);
      operations.value = operations.value.filter(item => item !== operation);
      persist();
      await Promise.all(operation.intent.snapshot.images.map(image => media.remove(image).catch(() => {})));
      return receipt;
    })().catch(error => {
      if (operation.intent.scopeVersion === userScopeVersion() && operations.value.includes(operation)) {
        operation.phase = "failed";
        operation.error = error instanceof Error ? error.message : t("composables.editResend.failed");
      }
      throw error;
    }).finally(() => { if (operation.pending === pending) operation.pending = undefined; });
    operation.pending = pending;
    return pending;
  }

  function dismiss(operation: EditResend): void {
    if (operation.pending) return;
    assertUserScope(operation.intent.scopeVersion);
    requireStorageReady();
    operations.value = operations.value.filter(item => item !== operation);
    persist();
    void Promise.all(operation.intent.snapshot.images.map(image => (deps.media ?? draftImages).remove(image))).catch(() => {});
  }
  async function preview(operation: EditResend): Promise<StoredUserImage[]> {
    const images = await Promise.all(operation.intent.snapshot.images.map(image => (deps.media ?? draftImages).load(image)));
    assertUserScope(operation.intent.scopeVersion);
    return images;
  }
  return { operations, storageError, pendingStorageAction, retryStorage, capture, attachCheckpoint, send, dismiss, dispose, preview };
}

const sends = createSendIntents({
  requestId: () => crypto.randomUUID(), create: sessions.create, images: storedImagesToRequest, prepare: prepareAnnotationRequest, chat: sessions.chat,
  // Observe-only recovery of a lost chat response (shared mapping with the ordinary send entries).
  recover: recoverThrough(sessions),
});
export const editResends = createEditResends({ storage: appStorage, requestId: () => crypto.randomUUID(), rollback: sessions.rollback, prepare: sends.prepare, send: sends.send });
