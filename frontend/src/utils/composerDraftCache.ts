import { mergeComposerDraftState, type ComposerDraft, type ComposerDraftState } from "../composables/useComposerDrafts";
import type { StoredUserImage } from "../types/userImages";
import { appStorage } from "./appStorage";
import { draftImages } from "./draftImages";
import { type DraftScope } from "./useDraftCache";
import { onUserScopeChange, userScopeKnown, userScopeOwner, userScopeVersion } from "./userScope";

const mediaWrites = new Map<string, { data: string; result: Promise<StoredUserImage> }>();
onUserScopeChange(() => mediaWrites.clear());

const PREFIX = "anywhere.composer.private.";
const revisions = new Map<string, number>();
const queues = new Map<string, Promise<unknown>>();
const clears = new Map<string, number>();
// Detached withdrawal receipts must survive snapshots captured before the page has observed them.
const unobservedRecoveries = new Map<string, Map<string, ComposerDraft>>();
interface StoredWithdrawal { key: string; draft: ComposerDraft; scope: DraftScope }
const recoveryListeners = new Set<(recovery: StoredWithdrawal) => void>();
/** A mounted composer can observe a receipt that arrived after its previous view unmounted. */
export function onWithdrawnDraftStored(listener: (recovery: StoredWithdrawal) => void): () => void {
  recoveryListeners.add(listener);
  return () => { recoveryListeners.delete(listener); };
}
function enqueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(operation);
  queues.set(key, result);
  void result.finally(() => { if (queues.get(key) === result) queues.delete(key); }).catch(() => undefined);
  return result;
}
const storageKey = (key: string, scope: DraftScope) => PREFIX + JSON.stringify([scope.owner, key]);
const current = (scope: DraftScope | null): scope is DraftScope => !!scope && userScopeKnown()
  && scope.owner === userScopeOwner() && scope.generation === userScopeVersion();
function advance(key: string): number {
  const revision = (revisions.get(key) ?? 0) + 1;
  revisions.set(key, revision);
  return revision;
}
function parse(text: string | null): ComposerDraftState | null {
  if (!text) return null;
  try {
    const state = JSON.parse(text);
    if (state?.version !== 1 || !Array.isArray(state.drafts) || !state.drafts.length
      || typeof state.activeId !== "string") return null;
    const ids = new Set<string>();
    for (const draft of state.drafts) {
      if (!draft || typeof draft.id !== "string" || !draft.id || ids.has(draft.id)
        || typeof draft.text !== "string" || !Array.isArray(draft.images)
        || draft.images.some((image: StoredUserImage) => !image || typeof image !== "object" || image.data
          || (!image.draftRef && !image.location))) return null;
      ids.add(draft.id);
    }
    if (!ids.has(state.activeId)) return null;
    return { drafts: state.drafts, activeId: state.activeId };
  } catch { return null; }
}
function encode(state: ComposerDraftState): string {
  return JSON.stringify({ version: 1, ...state });
}
function clone(state: ComposerDraftState): ComposerDraftState {
  const result = JSON.parse(JSON.stringify(state)) as ComposerDraftState;
  for (const draft of result.drafts) {
    // A draft needs selection identities, never provider URLs, headers or credentials.
    if (draft.intent) {
      const { model_id, thinking, permission } = draft.intent;
      draft.intent = { model_id, thinking, permission };
    }
  }
  return result;
}
async function storeImages(state: ComposerDraftState, scope: DraftScope): Promise<ComposerDraftState> {
  const result = clone(state);
  for (const draft of result.drafts) {
    draft.images = await Promise.all(draft.images.map(async image => {
      if (image.draftRef || image.location && !image.data) {
        const { data: _data, ...metadata } = image;
        return metadata;
      }
      if (!current(scope)) throw new Error("Draft account changed before image storage");
      const cacheKey = JSON.stringify([scope.owner, image.id ?? image.name ?? "", image.media_type]);
      let cached = mediaWrites.get(cacheKey);
      if (!cached || cached.data !== image.data) {
        const result = draftImages.save(image);
        cached = { data: image.data ?? "", result };
        mediaWrites.set(cacheKey, cached);
        void result.catch(() => { if (mediaWrites.get(cacheKey)?.result === result) mediaWrites.delete(cacheKey); });
        if (mediaWrites.size > 64) mediaWrites.delete(mediaWrites.keys().next().value!);
      }
      const saved = await cached.result;
      const { data: _data, ...metadata } = saved;
      return { ...metadata, annotation: image.annotation };
    }));
  }
  return result;
}

/** Save every tab and the active identity. Image bytes belong in private media storage, never localStorage. */
export async function saveComposerDraftState(key: string, state: ComposerDraftState, scope: DraftScope | null): Promise<boolean> {
  if (!current(scope)) return false;
  const target = storageKey(key, scope), clearVersion = clears.get(target) ?? 0;
  const snapshot = clone(state);
  advance(target);
  return enqueue(target, async () => {
    try {
      if (!current(scope) || (clears.get(target) ?? 0) !== clearVersion) return false;
      const prepared = await storeImages(snapshot, scope);
      if (!current(scope) || (clears.get(target) ?? 0) !== clearVersion) return false;
      const recovered = unobservedRecoveries.get(target);
      for (const [requestId, draft] of recovered ?? []) {
        if (prepared.drafts.some(item => item.sourceRequestId === requestId)) recovered?.delete(requestId);
        else prepared.drafts.push(clone({ drafts: [draft], activeId: draft.id }).drafts[0]);
      }
      return appStorage.setItemDurable(target, encode(prepared)).status === "persisted";
    } catch { return false; }
  });
}

export async function loadComposerDraftState(key: string, scope: DraftScope | null): Promise<ComposerDraftState | null> {
  if (!current(scope)) return null;
  const target = storageKey(key, scope);
  await queues.get(target)?.catch(() => undefined);
  if (!current(scope)) return null;
  const revision = revisions.get(target) ?? 0;
  const state = parse(appStorage.getItem(target));
  if (!state) return null;
  for (const draft of state.drafts) draft.images = await Promise.all(draft.images.map(async image => {
    try {
      const { restoreError: _error, ...loaded } = await draftImages.load(image);
      return loaded;
    } catch (error) {
      return { ...image, restoreError: error instanceof Error ? error.message : String(error) };
    }
  }));
  if (!current(scope) || (revisions.get(target) ?? 0) !== revision) return null;
  return state;
}

/** Finish saving an edit captured during restoration after its view has navigated away.
 * Read the original owner's metadata inside the queue; never read another account's active composer. */
export async function mergeDetachedComposerDraftState(key: string, captured: ComposerDraftState, scope: DraftScope | null): Promise<boolean> {
  if (!scope?.owner) return false;
  const target = storageKey(key, scope), snapshot = clone(captured);
  advance(target);
  return enqueue(target, async () => {
    try {
      const local = await storeImages(snapshot, scope);
      const stored = parse(appStorage.getItem(target));
      const merged = stored ? mergeComposerDraftState(stored, local) : local;
      return appStorage.setItemDurable(target, encode(merged)).status === "persisted";
    } catch { return false; }
  });
}

export function acknowledgeComposerDraftState(key: string, state: ComposerDraftState, scope: DraftScope | null): void {
  if (!current(scope)) return;
  const recovered = unobservedRecoveries.get(storageKey(key, scope));
  for (const draft of state.drafts) if (draft.sourceRequestId) recovered?.delete(draft.sourceRequestId);
}

export function clearComposerDraftState(key: string, scope: DraftScope | null): void {
  if (!current(scope)) return;
  const target = storageKey(key, scope);
  // A failed canonical delete must not discard the in-memory recovery receipts.
  appStorage.removeItem(target);
  advance(target);
  clears.set(target, (clears.get(target) ?? 0) + 1);
  unobservedRecoveries.delete(target);
}

/** A successful withdrawal owns its captured account, even after navigation/logout.
 * Merge only its retrieved draft into that account's latest saved tabs; never replace another draft. */
export async function appendWithdrawnDraft(key: string, draft: ComposerDraft, scope: DraftScope | null): Promise<boolean> {
  if (!scope?.owner || draft.origin !== "withdrawn" || !draft.sourceRequestId) return false;
  const target = storageKey(key, scope), snapshot = clone({ drafts: [draft], activeId: draft.id });
  const clearVersion = clears.get(target) ?? 0;
  advance(target);
  return enqueue(target, async () => {
    try {
      if ((clears.get(target) ?? 0) !== clearVersion) return false;
      const prepared = (await storeImages(snapshot, scope)).drafts[0];
      if ((clears.get(target) ?? 0) !== clearVersion) return false;
      const state = parse(appStorage.getItem(target)) ?? { drafts: [], activeId: prepared.id };
      if (state.drafts.some(item => item.sourceRequestId === prepared.sourceRequestId)) return true;
      state.drafts.push(prepared);
      state.activeId = prepared.id;
      const persisted = appStorage.setItemDurable(target, encode(state)).status === "persisted";
      if (persisted) {
        const recovered = unobservedRecoveries.get(target) ?? new Map<string, ComposerDraft>();
        recovered.set(prepared.sourceRequestId!, prepared);
        unobservedRecoveries.set(target, recovered);
        for (const listener of recoveryListeners) listener({ key, draft: prepared, scope });
      }
      return persisted;
    } catch { return false; }
  });
}
