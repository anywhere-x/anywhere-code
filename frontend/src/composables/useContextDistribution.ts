import { onScopeDispose, shallowRef, watch } from "vue";
import { sessions, type ContextDistributionIdentity, type ContextTokenDistribution } from "../api";
import { t } from "./useLocale";

async function readDistribution(identity: ContextDistributionIdentity): Promise<ContextTokenDistribution | null> {
  const detail = await sessions.contextDistribution(identity.sessionId, identity.agentId);
  return detail.token_distribution ?? null;
}

/** Reads while enabled. Revisions schedule another read without invalidating a useful in-flight response. */
export function useContextDistribution(
  identity: () => ContextDistributionIdentity | null | undefined,
  enabled: () => boolean,
  fetcher = readDistribution,
) {
  const { result, ...state } = useContextRead(identity, enabled, fetcher, () => t("composables.contextDistribution.readFailed"));
  return { distribution: result, ...state };
}

/** Shared single-flight reader for the ring and the authorized overview. */
export function useContextRead<T>(
  identity: () => ContextDistributionIdentity | null | undefined,
  enabled: () => boolean,
  fetcher: (identity: ContextDistributionIdentity) => Promise<T | null>,
  failure: () => string,
) {
  const result = shallowRef<T | null>(null);
  const loading = shallowRef(false);
  const error = shallowRef("");
  let disposed = false;

  function batch() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  type Batch = ReturnType<typeof batch>;
  type Context = {
    key: string;
    sessionId: string;
    agentId: string;
    running?: Batch;
    pending?: Batch;
  };
  // Keep request occupancy across identity switches, independently of which
  // display generation may publish. Only current or in-flight records survive.
  const contexts = new Map<string, Context>();
  let context: Context | undefined;
  let generation = 0;

  function releaseIdle(current: Context) {
    if (current !== context && !current.running) contexts.delete(current.key);
  }

  // Settle callers on cancellation even if the injected fetcher never completes.
  function invalidate(current: Context) {
    generation += 1;
    current.running?.resolve();
    current.pending?.resolve();
    current.pending = undefined;
  }

  function start(current: Context, request: Batch) {
    const snapshot = { ...identity()! };
    const requestGeneration = generation;
    current.running = request;
    loading.value = true;
    error.value = "";
    const canPublish = () => !disposed && context === current && enabled() && generation === requestGeneration;
    void (async () => {
      try {
        const next = await fetcher(snapshot);
        if (canPublish()) result.value = next;
      } catch {
        if (canPublish()) error.value = failure();
      } finally {
        current.running = undefined;
        request.resolve();
        if (!disposed && context === current) {
          const pending = current.pending;
          current.pending = undefined;
          if (enabled() && pending) start(current, pending);
          else loading.value = false;
        }
        releaseIdle(current);
      }
    })();
  }

  // A call during a read waits for the single coalesced follow-up, not an unbounded
  // stream of future revisions. Cancellation also settles its promise.
  function refresh(): Promise<void> {
    if (disposed || !enabled() || !context) return Promise.resolve();
    if (context.running) {
      context.pending ??= batch();
      loading.value = true;
      return context.pending.promise;
    }
    const request = batch();
    start(context, request);
    return request.promise;
  }

  watch([
    enabled,
    () => identity()?.sessionId,
    () => identity()?.agentId,
    () => identity()?.revision,
  ] as const, ([visible, sessionId, agentId]) => {
    if (context?.sessionId !== sessionId || context?.agentId !== agentId) {
      const previous = context;
      if (previous) invalidate(previous);
      if (sessionId && agentId) {
        const key = JSON.stringify([sessionId, agentId]);
        context = contexts.get(key) ?? { key, sessionId, agentId };
        contexts.set(key, context);
      } else context = undefined;
      if (previous) releaseIdle(previous);
      result.value = null;
      error.value = "";
      loading.value = false;
    }
    if (!visible) {
      if (context) invalidate(context);
      loading.value = false;
      return;
    }
    void refresh();
  }, { immediate: true, flush: "sync" });

  function onVisible() {
    if (!document.hidden && enabled()) void refresh();
  }
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  onScopeDispose(() => {
    disposed = true;
    if (context) invalidate(context);
    context = undefined;
    contexts.clear();
    loading.value = false;
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
  });
  return { result, loading, error, refresh };
}
