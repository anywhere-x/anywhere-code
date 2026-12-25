/** Plain-input drafts are saved per explicit account and session; the caller captures the identity, so a late write cannot change owner. */
import { appStorage } from "./appStorage";
import { userScopeKnown, userScopeOwner, userScopeVersion } from "./userScope";

const DRAFT_PREFIX = "anywhere.draft.private.";
export interface DraftScope { readonly owner: string; readonly generation: number }

export function captureDraftScope(): DraftScope | null {
  const owner = userScopeKnown() ? userScopeOwner() : null;
  return owner ? { owner, generation: userScopeVersion() } : null;
}
function current(scope: DraftScope | null): scope is DraftScope {
  return scope !== null && userScopeKnown() && scope.owner === userScopeOwner()
    && scope.generation === userScopeVersion();
}
function storageKey(scope: DraftScope, key: string): string {
  return DRAFT_PREFIX + JSON.stringify([scope.owner, key]);
}

export function saveDraft(key: string, text: string, scope: DraftScope | null): void {
  if (!current(scope)) return;
  if (!text) { clearDraft(key, scope); return; }
  try { appStorage.setItem(storageKey(scope, key), text); } catch { /* Storage may be unavailable. */ }
}
export function loadDraft(key: string, scope: DraftScope | null): string | null {
  if (!current(scope)) return null;
  try { return appStorage.getItem(storageKey(scope, key)); } catch { return null; }
}
export function migrateDraft(from: string, to: string, scope: DraftScope | null): string | null {
  if (!current(scope)) return null;
  try {
    const existing = appStorage.getItem(storageKey(scope, to));
    if (existing !== null) return existing;
    const previous = appStorage.getItem(storageKey(scope, from));
    if (previous === null) return null;
    if (appStorage.setItemDurable(storageKey(scope, to), previous).status === "persisted") {
      try { appStorage.removeItem(storageKey(scope, from)); } catch { /* The migrated value remains usable. */ }
    }
    return previous;
  } catch { return null; }
}

export function clearDraft(key: string, scope: DraftScope | null): void {
  if (!current(scope)) return;
  try { appStorage.removeItem(storageKey(scope, key)); } catch { /* Storage may be unavailable. */ }
}
