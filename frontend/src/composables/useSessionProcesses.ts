import { computed, getCurrentScope, onScopeDispose, ref, shallowRef, unref, watch, type MaybeRef } from "vue";
import type { ProcessDirectoryEntry, ProcessDirectoryOpening } from "@anywhere-x/engine-sdk";
import { sessions, type ActiveProcessItem } from "../api";
import { onEngineSelectionChange } from "../services/engineSelection";
import { onUserScopeChange, onUserScopeReset, userScopeKnown, userScopeOwner, userScopeVersion } from "../utils/userScope";

export interface SessionProcessItem extends ActiveProcessItem {
  active: boolean;
  registered: boolean;
  call_id: string;
}

/** Include the tool call because an agent/device may reuse a process ID. */
export function sessionProcessKey(item: ActiveProcessItem & { call_id?: string }): string {
  return JSON.stringify([item.agent_id, item.device_id, item.process_id, item.call_id ?? ""]);
}

function processInstant(seconds: number | null | undefined): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function processDuration(milliseconds: number | null | undefined): number | null {
  return typeof milliseconds === "number" && Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds : null;
}

function projectEntry(row: ProcessDirectoryEntry): SessionProcessItem {
  return {
    process_id: row.process_id,
    agent_id: row.agent_id,
    device_id: row.device,
    description: row.note,
    call_id: row.call_id,
    state: row.state,
    active: row.active,
    registered: row.registered,
    started_at: processInstant(row.started_at),
    finished_at: processInstant(row.finished_at),
    duration_ms: processDuration(row.duration_ms),
    command: typeof row.command === "string" ? row.command : "",
    cwd: typeof row.cwd === "string" ? row.cwd : "",
  };
}

type PageKind = "registered" | "history";

/**
 * Create once per session view and share its refs with the chip and process dock.
 * Poll committed directory changes and probe currently registered starts for device status.
 * Explicit refreshes during a request coalesce into one immediate trailing read.
 */
export function useSessionProcesses(
  sessionId: MaybeRef<string | null>,
  enabled: MaybeRef<boolean> = true,
  observing: MaybeRef<boolean> = false,
) {
  const entries = shallowRef(new Map<string, { revision: number; item: SessionProcessItem }>());
  const items = computed(() => Array.from(entries.value.values(), entry => entry.item));
  const activeItems = computed(() => items.value.filter(item => item.active && item.state === "running"));
  const loading = ref(false);
  /** A successful snapshot has landed, including an authoritative empty list. */
  const loaded = ref(false);
  const error = shallowRef<Error | null>(null);
  const page = typeof document === "undefined" ? null : document;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let observer: AbortController | null = null;
  let observationBlocked = false;
  let generation = 0;
  let directoryGeneration = 0;
  let observationCursor: string | null = null;
  const before = ref<Record<PageKind, string | null>>({ registered: null, history: null });
  const hasMoreRegistered = computed(() => before.value.registered !== null);
  const hasMoreHistory = computed(() => before.value.history !== null);
  const pageRequests = new Map<PageKind, AbortController>();
  let disposed = false;
  let active: { controller: AbortController; promise: Promise<void>; dirty: boolean; trailing: boolean } | null = null;

  function canRead() {
    return !disposed && !!unref(sessionId) && unref(enabled)
      && page?.visibilityState !== "hidden"
      && (!userScopeKnown() || userScopeOwner() !== null);
  }
  function stopTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }
  function stopObserver() {
    const previous = observer;
    observer = null;
    previous?.abort();
  }
  function ensureObserver() {
    const cursor = observationCursor;
    if (observer || observationBlocked || cursor === null || !unref(observing) || !canRead()) return;
    const controller = new AbortController();
    observer = controller;
    const id = unref(sessionId)!;
    const current = () => observer === controller && canRead() && unref(observing);
    void (async () => {
      let connection: Awaited<ReturnType<typeof sessions.streamProcessDirectory>> | undefined;
      let restart = false;
      try {
        connection = await sessions.streamProcessDirectory(id, cursor, controller.signal);
        if (!current()) return;
        for await (const frame of connection.events) {
          if (!current()) break;
          if (frame.event === "reset") {
            invalidate(false);
            resetDirectory();
            restart = true;
            break;
          }
          if (frame.event === "closed") {
            if (frame.data.reason !== "engine_unavailable") {
              observationBlocked = true;
              invalidate(false);
              resetDirectory();
              entries.value = new Map();
              error.value = new Error(frame.data.reason);
            }
            break;
          }
          entries.value = mergeRows(frame.data.entries);
          observationCursor = frame.data.observation_cursor;
          connection.acknowledge(frame);
          error.value = null;
          if (frame.data.entries.some(row => row.registered)) void refresh();
        }
      } catch (cause) {
        if (current()) {
          error.value = cause instanceof Error ? cause : new Error(String(cause));
        }
      } finally {
        await connection?.close().catch(() => {});
        if (observer === controller) {
          observer = null;
          schedule();
        }
        if (restart) void refresh();
      }
    })();
  }
  function mergeRows(
    rows: readonly ProcessDirectoryEntry[],
    refreshStatus = false,
    previousEntries = entries.value,
  ) {
    let next: typeof entries.value | undefined;
    for (const row of rows) {
      const item = projectEntry(row);
      const key = sessionProcessKey(item);
      const previous = (next ?? previousEntries).get(key);
      if (previous && (previous.revision > row.revision
        || (previous.revision === row.revision && !refreshStatus))) continue;
      next ??= new Map(previousEntries);
      next.set(key, { revision: row.revision, item });
    }
    return next ?? previousEntries;
  }
  function cancelPages() {
    for (const controller of pageRequests.values()) controller.abort();
    pageRequests.clear();
  }
  function resetDirectory() {
    directoryGeneration++;
    observationCursor = null;
    before.value = { registered: null, history: null };
  }
  function invalidate(clear: boolean) {
    generation++;
    stopTimer();
    stopObserver();
    const previous = active;
    active = null;
    previous?.controller.abort();
    cancelPages();
    loading.value = false;
    if (clear) {
      observationBlocked = false;
      resetDirectory();
      entries.value = new Map();
      error.value = null;
      loaded.value = false;
    }
  }
  function applyOpening(opening: ProcessDirectoryOpening) {
    const registered = mergeRows(opening.registered.entries, true, new Map());
    entries.value = mergeRows(opening.history.entries, false, registered);
    before.value = { registered: opening.registered.before, history: opening.history.before };
    observationCursor = opening.observation_cursor;
  }
  function schedule() {
    stopTimer();
    if (canRead() && !observationBlocked) timer = setTimeout(() => { timer = undefined; void refresh(); }, 5000);
  }
  function refresh(): Promise<void> {
    if (!canRead() || observationBlocked) return Promise.resolve();
    stopTimer();
    if (active) {
      if (!active.trailing) active.dirty = true;
      return active.promise;
    }
    const id = unref(sessionId)!;
    const version = userScopeVersion();
    const epoch = generation;
    const request = { controller: new AbortController(), promise: Promise.resolve(), dirty: false, trailing: false };
    active = request;
    loading.value = true;
    const current = () => !disposed && generation === epoch && userScopeVersion() === version && active === request;
    // Begin on a microtask so active.promise is installed even if a transport throws synchronously.
    request.promise = Promise.resolve().then(async () => {
      do {
        if (!current()) return;
        request.dirty = false;
        try {
          const signal = request.controller.signal;
          if (observationCursor !== null && !unref(observing)) {
            const result = await sessions.readProcessDirectoryChanges(id, observationCursor, signal);
            if (!current()) return;
            if ("reset" in result) {
              cancelPages();
              resetDirectory();
            } else {
              entries.value = mergeRows(result.entries);
              observationCursor = result.observation_cursor;
            }
          }
          if (observationCursor === null) {
            const opening = await sessions.openProcessDirectory(id, signal);
            if (!current()) return;
            applyOpening(opening);
          } else if (items.value.some(item => item.registered)) {
            // The opening probes Device status. Keep the observation position until it
            // accounts for every change, including those outside the opening pages.
            const opening = await sessions.openProcessDirectory(id, signal);
            if (!current()) return;
            entries.value = mergeRows(opening.registered.entries, true);
          }
          error.value = null;
          loaded.value = true;
          ensureObserver();
        } catch (cause) {
          if (!current()) return;
          error.value = cause instanceof Error ? cause : new Error(String(cause));
        }
        if (!current() || !request.dirty || request.trailing || !canRead()) break;
        request.trailing = true;
      } while (current());
    }).finally(() => {
      if (!current()) return;
      active = null;
      loading.value = false;
      schedule();
    });
    return request.promise;
  }

  async function loadMore(kind: PageKind): Promise<void> {
    const cursor = before.value[kind];
    if (cursor === null || !canRead() || pageRequests.has(kind)) return;
    const controller = new AbortController();
    const epoch = generation;
    const scope = userScopeVersion();
    const directory = directoryGeneration;
    pageRequests.set(kind, controller);
    const current = () => generation === epoch && directoryGeneration === directory && userScopeVersion() === scope
      && pageRequests.get(kind) === controller;
    try {
      const result = await sessions.readProcessDirectoryPage(unref(sessionId)!, cursor, controller.signal);
      if (!current()) return;
      if ("reset" in result) {
        invalidate(false);
        resetDirectory();
        await refresh();
        return;
      }
      entries.value = mergeRows(result.page.entries, kind === "registered");
      before.value[kind] = result.page.before;
      error.value = null;
    } catch (cause) {
      if (current()) error.value = cause instanceof Error ? cause : new Error(String(cause));
    } finally {
      if (pageRequests.get(kind) === controller) pageRequests.delete(kind);
    }
  }

  const stopBinding = watch(() => [unref(sessionId), unref(enabled)] as const, () => {
    invalidate(true);
    void refresh();
  }, { flush: "sync" });
  const stopObserving = watch(() => unref(observing), visible => {
    observationBlocked = false;
    invalidate(false);
    if (visible) ensureObserver();
    void refresh();
  }, { flush: "sync" });
  const stopReset = onUserScopeReset(() => invalidate(true));
  // Runs after all identity resetters, so no previous-account engine state is reused.
  const stopOwnerChange = onUserScopeChange(() => { void refresh(); });
  const stopEngine = onEngineSelectionChange(() => { invalidate(true); void refresh(); });
  function visibilityChanged() {
    if (page?.visibilityState === "hidden") invalidate(false);
    else void refresh();
  }
  page?.addEventListener("visibilitychange", visibilityChanged);
  function dispose() {
    if (disposed) return;
    disposed = true;
    invalidate(true);
    stopBinding(); stopObserving(); stopReset(); stopOwnerChange(); stopEngine();
    page?.removeEventListener("visibilitychange", visibilityChanged);
  }
  if (getCurrentScope()) onScopeDispose(dispose);
  void refresh();
  return {
    items, activeItems, loading, loaded, error, hasMoreHistory, hasMoreRegistered, refresh, dispose,
    loadMoreHistory: () => loadMore("history"),
    loadMoreRegistered: () => loadMore("registered"),
  };
}
