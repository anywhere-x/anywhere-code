/** Serialize committed runtime edits so slower requests cannot overwrite newer choices. */
export interface RuntimeConfigPayload {
  context_config: Record<string, unknown>;
  limit_config: Record<string, unknown>;
}
export interface RuntimeConfigPatch {
  context_config?: Record<string, unknown>;
  limit_config?: Record<string, unknown>;
}
export type RuntimeSaveState = "idle" | "saving" | "saved" | "error";

export function createRuntimeAutosave(options: {
  read: () => RuntimeConfigPayload;
  write: (payload: RuntimeConfigPayload) => Promise<unknown>;
  confirmed: (payload: RuntimeConfigPayload) => void;
  status: (state: RuntimeSaveState, error?: unknown) => void;
}) {
  let pending: RuntimeConfigPatch | null = null;
  let active: Promise<boolean> | null = null;
  function save(patch: RuntimeConfigPatch): Promise<boolean> {
    pending = {
      context_config: { ...pending?.context_config, ...patch.context_config },
      limit_config: { ...pending?.limit_config, ...patch.limit_config },
    };
    if (active) return active;
    options.status("saving");
    active = (async () => {
      // Yield once so even synchronous write failures clear the assigned active promise.
      await Promise.resolve();
      try {
        while (pending) {
          const next = pending;
          pending = null;
          const base = options.read();
          const payload = {
            context_config: { ...base.context_config, ...next.context_config },
            // Undefined patches clear optional controls instead of persisting product defaults.
            limit_config: Object.fromEntries(Object.entries({ ...base.limit_config, ...next.limit_config }).filter(([, value]) => value !== undefined)),
          };
          await options.write(payload);
          options.confirmed(payload);
        }
        options.status("saved");
        return true;
      } catch (error) {
        pending = null;
        options.status("error", error);
        return false;
      } finally {
        active = null;
      }
    })();
    return active;
  }
  return { save };
}
