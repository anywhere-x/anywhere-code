/**
 * Git facts for the current workspace. Refreshes retain confirmed facts; only a change of
 * account, engine, device or directory clears them. Display lives in workspaceGitView.ts.
 *
 * Poll while visible, and refresh on focus, run completion or a badge click. Read failures
 * (including an unavailable device) leave the last confirmed facts intact for the next retry.
 */

import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";

import * as api from "../api";
import { onEngineSelectionChange } from "../services/engineSelection";
import { createValueCache } from "../utils/listCache";
import { onUserScopeReset } from "../utils/userScope";

/** Focus + visibilitychange usually fire as a pair. */
const WAKE_COOLDOWN_MS = 2000;
const POLL_INTERVAL_MS = 5000;

export interface WorkspaceGitOptions {
  deviceId: Ref<string>;
  /** Empty means the session's workspace is unresolved: do not ask. */
  path: Ref<string>;
  /** Pause reads while the device/workspace binding is being restored. */
  enabled?: Ref<boolean>;
  /** Refresh when a run goes from running back to idle. */
  busy?: Ref<boolean>;
  /** Product backend by default; tests can inject a stand-in. */
  load?: (deviceId: string, path: string) => Promise<api.WorkspaceGitStatus>;
}

export interface WorkspaceGitState {
  status: Ref<api.WorkspaceGitStatus | null>;
  loading: Ref<boolean>;
  error: Ref<string>;
  refresh: () => void;
}

export function useWorkspaceGit(options: WorkspaceGitOptions): WorkspaceGitState {
  const load = options.load ?? api.git.status;
  const enabled = computed(() => options.enabled?.value ?? true);
  const path = computed(() => (options.path.value || "").trim());
  const identity = computed(() => options.deviceId.value && path.value
    ? JSON.stringify([options.deviceId.value, path.value]) : "");
  const scopeRevision = ref(0);
  const error = ref("");
  let disposed = false;
  let lastFetchAt = 0;
  let pollTimer: number | undefined;

  // Reuse the cache's in-flight dedupe and generation fence. Refresh never clears its value;
  // invalidate cancels a read without discarding the last confirmed snapshot.
  const confirmed = ref<api.WorkspaceGitStatus | null>(null);
  const cache = createValueCache<api.WorkspaceGitStatus | null>("workspaceGit", async () => {
    const next = await load(options.deviceId.value, path.value);
    if (next.state === "unavailable" && confirmed.value) return confirmed.value;
    if (next.state === "repo") confirmed.value = next;
    return next;
  }, null, { expireMs: POLL_INTERVAL_MS });

  function invalidate(clear: boolean): void {
    if (clear) {
      confirmed.value = null;
      error.value = "";
      cache.clear();
    } else cache.invalidate();
    lastFetchAt = 0;
  }

  async function fetchNow(): Promise<void> {
    if (disposed || !enabled.value || !identity.value || cache.loading.value) return;
    lastFetchAt = Date.now();
    try {
      error.value = "";
      await cache.get(true);
    } catch (reason) {
      // No confirmed update. Keep the snapshot and expose the transport failure for diagnosis.
      error.value = reason instanceof Error ? reason.message : String(reason);
    }
  }

  // Invalidate synchronously so a late response cannot land between a prop change and Vue's
  // queued fetch watcher. Queue the actual read to avoid asking an intermediate device/path pair.
  watch(identity, () => invalidate(true), { flush: "sync" });
  watch(enabled, () => invalidate(false), { flush: "sync" });
  watch([identity, enabled, scopeRevision], () => { void fetchNow(); }, { immediate: true });
  const stopUserScope = onUserScopeReset(() => invalidate(true));
  const stopEngineScope = onEngineSelectionChange(() => {
    invalidate(true);
    scopeRevision.value++;
  });

  function onWake(): void {
    if (document.visibilityState === "hidden") return;
    if (Date.now() - lastFetchAt < WAKE_COOLDOWN_MS) return;
    void fetchNow();
  }

  if (options.busy) {
    watch(options.busy, (now, before) => {
      if (before && !now) void fetchNow();
    });
  }

  onMounted(() => {
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    pollTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") void fetchNow();
    }, POLL_INTERVAL_MS);
  });

  onBeforeUnmount(() => {
    disposed = true;
    invalidate(false);
    stopUserScope();
    stopEngineScope();
    if (pollTimer !== undefined) window.clearInterval(pollTimer);
    window.removeEventListener("focus", onWake);
    document.removeEventListener("visibilitychange", onWake);
  });

  return { status: cache.value, loading: cache.loading, error, refresh: () => void fetchNow() };
}
