import { computed, reactive, shallowRef } from "vue";
import type { EngineConnectionDTO } from "../../../contracts/engine-connections";
import { createEngineConnectionDraft, createEngineWindowState, type EngineConnectionDraft } from "../utils/engineConnections";

export interface EngineDirectoryAPI { list(): Promise<{ connections: EngineConnectionDTO[] }> }
export interface EngineDirectoryError { code: string; retryable: boolean }
/** Store only classified errors: remote exception text may contain supplied credential material. */
export function engineDirectoryError(error: unknown): EngineDirectoryError {
  const e = error as { code?: unknown; retryable?: unknown } | null;
  return { code: typeof e?.code === "string" && /^[A-Z][A-Z0-9_]{0,80}$/.test(e.code) ? e.code : "ENGINE_CONNECTION_FAILED", retryable: e?.retryable === true || error instanceof TypeError };
}

/** Scoped factory, not a singleton. The UI owner disposes it on account/window teardown. */
export function createEngineDirectoryState(ownerUserId: string, windowId: string, api: EngineDirectoryAPI, storage?: Parameters<typeof createEngineWindowState>[2], legacyStorage?: Parameters<typeof createEngineWindowState>[3]) {
  const windowState = createEngineWindowState(ownerUserId, windowId, storage, legacyStorage);
  const items = shallowRef<readonly Readonly<EngineConnectionDTO>[]>([]);
  const status = shallowRef<"idle" | "loading" | "ready" | "error">("idle");
  const error = shallowRef<EngineDirectoryError | null>(null);
  const draft = shallowRef<EngineConnectionDraft | null>(null);
  const selected = shallowRef<Readonly<EngineConnectionDTO> | null>(null);
  // The selected record can stay identical while openSession/select advances the window revision.
  // Project that existing capture revision reactively; do not invent a second selection counter.
  const selectionRevision = shallowRef<string | null>(null);
  function syncSelection() {
    selected.value = windowState.selection();
    selectionRevision.value = selected.value ? windowState.capture().selection_revision : null;
  }
  let requestGeneration = 0;
  let mutationSequence = 0;
  const accepted = new Map<string, { sequence: number; connection: Readonly<EngineConnectionDTO> }>();
  let disposed = false;
  function closeDraft() { draft.value?.clear(); draft.value = null; }
  function reset() {
    requestGeneration++; closeDraft(); windowState.reset(); accepted.clear(); items.value = []; syncSelection(); error.value = null; status.value = "idle";
  }
  return {
    items, status, error, draft, selected, selectionRevision,
    empty: computed(() => status.value === "ready" && items.value.length === 0),
    async load() {
      if (disposed) return;
      const generation = ++requestGeneration;
      const mutationAtStart = mutationSequence;
      status.value = "loading"; error.value = null;
      try {
        const result = await api.list();
        if (disposed || generation !== requestGeneration) return;
        // Owner filtering is defensive display isolation; server authorization remains mandatory.
        const next = new Map(result.connections.filter(c => c.owner_user_id === ownerUserId).map(c => [c.connection_id, Object.freeze({ ...c })]));
        for (const [id, mutation] of accepted) {
          const incoming = next.get(id);
          if (mutation.sequence > mutationAtStart || incoming && BigInt(incoming.connection_revision) < BigInt(mutation.connection.connection_revision)) next.set(id, mutation.connection);
        }
        const records = [...next.values()];
        windowState.setConnections(records);
        items.value = records;
        syncSelection();
        status.value = "ready";
      } catch (e) {
        if (disposed || generation !== requestGeneration) return;
        error.value = engineDirectoryError(e); status.value = "error";
      }
    },
    select(connectionId: string) { windowState.select(connectionId); syncSelection(); },
    acceptConnection(connection: EngineConnectionDTO) {
      if (disposed) return false;
      if (connection.owner_user_id !== ownerUserId) throw new Error("ENGINE_OWNER_MISMATCH");
      const previous = items.value.find(item => item.connection_id === connection.connection_id);
      if (previous && previous.product_id !== connection.product_id) throw new Error("ENGINE_BINDING_MISMATCH");
      if (previous && BigInt(previous.connection_revision) > BigInt(connection.connection_revision)) return false;
      const next = Object.freeze({ ...connection });
      accepted.set(next.connection_id, { sequence: ++mutationSequence, connection: next });
      const records = previous ? items.value.map(item => item.connection_id === connection.connection_id ? next : item) : [...items.value, next];
      windowState.setConnections(records);
      items.value = records;
      syncSelection();
      return true;
    },
    capture: windowState.capture,
    captureCreationTarget: windowState.captureCreationTarget,
    newSessionSelection: windowState.newSessionSelection,
    isCurrent: windowState.isCurrent,
    openDraft(connection?: EngineConnectionDTO) {
      closeDraft();
      draft.value = reactive(createEngineConnectionDraft(connection));
      return draft.value;
    },
    closeDraft,
    reset,
    dispose() { disposed = true; reset(); },
  };
}
