import type { SessionChatInput, SessionChatOverrides, SessionChatReceipt, SessionConfig, SessionImageInput, SessionWorkspaceBindingDTO } from "../api";
import type { StoredUserImage } from "../types/userImages";
import { assertUserScope, userScopeVersion } from "../utils/userScope";
import { t } from "./useLocale";

export interface SendSnapshot {
  sourceText: string;
  selectionVersion: number;
  sessionId: string | null;
  content: string;
  metadata?: Record<string, unknown>;
  images: StoredUserImage[];
  overrides: SessionChatOverrides;
  create?: SessionConfig;
  workspaceChoiceVersion: number;
}
export type SendReceipt = SessionChatReceipt;
export interface SendIntent {
  requestId: string;
  createRequestId: string;
  revision: number;
  scopeVersion: number;
  snapshot: SendSnapshot;
  sessionId: string | null;
  phase: "captured" | "sending" | "failed" | "accepted";
  preparedImages: SessionImageInput[] | null;
  /** Prepared once after image restoration; retries reuse the exact content/metadata/image ordering. */
  preparedRequest?: SessionChatInput;
  /** Creation is idempotent; its concrete binding survives first-message retries with the intent. */
  createdWorkspaceBinding?: SessionWorkspaceBindingDTO;
  pending?: Promise<SendReceipt & { sessionId: string; requestId: string; newlyAccepted: boolean }>;
  receipt?: SendReceipt & { sessionId: string; requestId: string; newlyAccepted: boolean };
  /**
   * Set the moment the chat POST is issued and never cleared: "this logical send may already be in the engine".
   * A retry of an attempted intent without a receipt goes through `recover` (observe only) instead of posting
   * again — the same-generation input entry dedupes a request_id only while it is still queued.
   */
  attempted?: boolean;
}

function freezePayload<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezePayload(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * The one `recover` dep every ordinary send entry wires into createSendIntents. UNDETERMINED (409) means
 * "not known" → null → the intent stays failed and retryable WITHOUT reposting. Any other failure
 * (SUBMISSION_REJECTED, network, ownership) propagates as-is so the UI shows the definite outcome.
 */
export function recoverThrough(api: { recover(sessionId: string, requestId: string): Promise<SendReceipt> }):
  (sessionId: string, requestId: string) => Promise<SendReceipt | null> {
  return async (sessionId, requestId) => {
    try { return await api.recover(sessionId, requestId); }
    catch (error) { if ((error as { code?: unknown }).code === "SUBMISSION_UNDETERMINED") return null; throw error; }
  };
}

/** The UI produces one immutable send intent; retries, image preparation and partial success of creation/delivery all share its identity. */
export function createSendIntents(deps: {
  requestId(): string;
  create(input: SessionConfig): Promise<{ id: string } & Partial<SessionWorkspaceBindingDTO>>;
  images(images: StoredUserImage[]): Promise<SessionImageInput[]>;
  prepare?(snapshot: SendSnapshot, images: SessionImageInput[]): Promise<Omit<SessionChatInput, "request_id">>;
  chat(sessionId: string, input: SessionChatInput, overrides: SessionChatOverrides): Promise<SendReceipt>;
  /** Observe-only recovery of a lost chat response (POST /sessions/chat {recover}); null = undetermined. */
  recover?(sessionId: string, requestId: string): Promise<SendReceipt | null>;
}) {
  const drafts = new Map<string, SendIntent>();
  function matching(draft: string, revision: number, sourceText: string): SendIntent | undefined {
    const previous = drafts.get(draft);
    if (previous && previous.revision === revision && previous.snapshot.sourceText === sourceText
      && previous.scopeVersion === userScopeVersion()) return previous;
  }
  function capture(draft: string, revision: number, snapshot: SendSnapshot): SendIntent {
    const previous = matching(draft, revision, snapshot.sourceText);
    if (previous) return previous;
    const intent: SendIntent = {
      requestId: deps.requestId(), createRequestId: deps.requestId(), revision, scopeVersion: userScopeVersion(),
      snapshot: JSON.parse(JSON.stringify(snapshot)), sessionId: snapshot.sessionId,
      phase: "captured", preparedImages: null,
    };
    drafts.set(draft, intent);
    return intent;
  }
  async function prepare(intent: SendIntent): Promise<void> {
    assertUserScope(intent.scopeVersion);
    if (intent.preparedRequest) return;
    if (intent.preparedImages === null) intent.preparedImages = await deps.images(intent.snapshot.images);
    assertUserScope(intent.scopeVersion);
    const prepared = deps.prepare ? await deps.prepare(intent.snapshot, intent.preparedImages) : {
      content: intent.snapshot.content,
      ...(intent.snapshot.metadata !== undefined ? { metadata: intent.snapshot.metadata } : {}),
      ...(intent.preparedImages.length ? { images: intent.preparedImages } : {}),
    };
    assertUserScope(intent.scopeVersion);
    intent.preparedRequest = freezePayload(JSON.parse(JSON.stringify({ ...prepared, request_id: intent.requestId })));
    intent.preparedImages = intent.preparedRequest!.images ?? [];
  }
  function send(intent: SendIntent, beforePost?: (intent: SendIntent) => void): Promise<SendReceipt & { sessionId: string; requestId: string; newlyAccepted: boolean }> {
    try { assertUserScope(intent.scopeVersion); } catch (error) { return Promise.reject(error); }
    if (intent.pending) return intent.pending;
    if (intent.receipt) return Promise.resolve({ ...intent.receipt, newlyAccepted: false });
    intent.phase = "sending";
    const pending = (async () => {
      assertUserScope(intent.scopeVersion);
      if (!intent.sessionId) {
        if (!intent.snapshot.create) throw new Error(t("composables.sendIntent.missingCreate"));
        const created = await deps.create({ ...intent.snapshot.create, request_id: intent.createRequestId });
        assertUserScope(intent.scopeVersion);
        intent.sessionId = created.id;
        if (created.workspaces && created.active_workspace_id) intent.createdWorkspaceBinding = {
          workspaces: created.workspaces.map(workspace => ({ ...workspace })),
          active_workspace_id: created.active_workspace_id,
        };
      }
      // Lost-response contract: an intent that was already posted once and has no receipt is NOT posted again.
      // Observe instead (bounded opening screen on the product); a confirmed fact restores the receipt without
      // new activity, an undetermined outcome keeps the intent failed and retryable — never a blind resubmit.
      if (intent.attempted && deps.recover) {
        beforePost?.(intent);
        const recovered = await deps.recover(intent.sessionId, intent.requestId);
        assertUserScope(intent.scopeVersion);
        if (recovered) {
          intent.phase = "accepted";
          intent.receipt = { ...recovered, sessionId: intent.sessionId, requestId: intent.requestId, newlyAccepted: false };
          return intent.receipt;
        }
        throw new Error(t("composables.sendIntent.submissionUndetermined"));
      }
      await prepare(intent);
      assertUserScope(intent.scopeVersion);
      const alreadyAttempted = intent.attempted;
      intent.attempted = true;
      try { beforePost?.(intent); }
      catch (error) {
        intent.attempted = alreadyAttempted;
        throw error;
      }
      const receipt = await deps.chat(intent.sessionId, intent.preparedRequest!, intent.snapshot.overrides);
      assertUserScope(intent.scopeVersion);
      if (receipt.status !== "delivered" && receipt.status !== "already_delivered") throw new Error(t("composables.sendIntent.receiptNotConfirmed"));
      intent.phase = "accepted";
      intent.receipt = { ...receipt, sessionId: intent.sessionId, requestId: intent.requestId, newlyAccepted: receipt.status === "delivered" };
      return intent.receipt;
    })().catch((error) => { intent.phase = "failed"; throw error; }).finally(() => { if (intent.pending === pending) intent.pending = undefined; });
    intent.pending = pending;
    return pending;
  }
  return { capture, matching, prepare, send, latest: (draft: string) => drafts.get(draft) };
}
