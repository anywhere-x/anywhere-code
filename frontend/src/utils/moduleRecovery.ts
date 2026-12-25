import { openModuleRecoveryDialog, type ModuleRecoveryAction, type ModuleRecoveryPrompt } from "./moduleRecoveryDialog";
import { onUserScopeChange, userScopeVersion } from "./userScope";

export type ModuleReloadResult = "reloaded" | "cancelled" | "closed" | "invalidated";

/** Native ESM failure recovery needs a new document. A prompt belongs to one live
 * owner/scope: invalidation closes only that prompt and immediately admits a new owner.
 */
export function createModuleReloadRecovery(deps: {
  open: () => ModuleRecoveryPrompt;
  reload: () => void;
  scopeVersion: () => number;
  onScopeChange?: (listener: () => void) => () => void;
}) {
  type Pending = { owner: AbortSignal; version: number; promise: Promise<ModuleReloadResult>; invalidate: () => void };
  let pending: Pending | null = null;
  return (owner: AbortSignal): Promise<ModuleReloadResult> => {
    if (owner.aborted) return Promise.resolve("invalidated");
    const version = deps.scopeVersion();
    if (pending?.owner === owner && pending.version === version) return pending.promise;
    pending?.invalidate();

    let prompt: ModuleRecoveryPrompt;
    try { prompt = deps.open(); } catch (error) { return Promise.reject(error); }
    let invalidate!: () => void;
    let rejectInvalidation!: (error: unknown) => void;
    const invalidation = new Promise<ModuleRecoveryAction>((resolve, reject) => {
      invalidate = () => resolve("invalidated");
      rejectInvalidation = reject;
    });
    let invalidated = false;
    let unsubscribe = () => {};
    const cleanup = () => { owner.removeEventListener("abort", entry.invalidate); unsubscribe(); };
    const entry: Pending = {
      owner, version,
      promise: Promise.resolve("invalidated"),
      invalidate() {
        if (invalidated) return;
        invalidated = true;
        cleanup();
        if (pending === entry) pending = null;
        try { prompt.close(); invalidate(); } catch (error) { rejectInvalidation(error); }
      },
    };
    entry.promise = (async (): Promise<ModuleReloadResult> => {
      const action = await Promise.race([prompt.result, invalidation]);
      if (action === "invalidated" || invalidated || owner.aborted || version !== deps.scopeVersion()) return "invalidated";
      if (action === "cancel") return "cancelled";
      if (action === "close") return "closed";
      deps.reload();
      return "reloaded";
    })().finally(() => {
      cleanup();
      if (pending === entry) pending = null;
      prompt.close();
    });
    pending = entry;
    owner.addEventListener("abort", entry.invalidate, { once: true });
    unsubscribe = deps.onScopeChange?.(() => { if (version !== deps.scopeVersion()) entry.invalidate(); }) ?? (() => {});
    if (owner.aborted || version !== deps.scopeVersion()) entry.invalidate();
    return entry.promise;
  };
}

export const requestModuleReload = createModuleReloadRecovery({
  open: openModuleRecoveryDialog,
  reload: () => window.location.reload(),
  scopeVersion: userScopeVersion,
  onScopeChange: onUserScopeChange,
});
