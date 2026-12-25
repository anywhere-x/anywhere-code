/**
 * List resource cache (following CacheResource's hit / in-flight dedupe approach).
 *
 * Use: directory data such as models, sessions and projects — "fetch one list, read it in many
 * places". It does not replace the conversation runtime store (sessionId / streaming / device
 * binding).
 *
 * Note: items/value deliberately do not wrap Vue readonly() — DeepReadonly collides with CRUD
 * callback parameter types. Writes go through set()/patch()/invalidate(); callers must not mutate the
 * snapshot in place.
 */

import { ref, type Ref } from "vue";

export interface ListCacheOptions<T = unknown> {
  /** Cache TTL (ms); 0 = in-flight dedupe only, never expires until invalidate. Defaults to 60s. */
  expireMs?: number;
  /** Reconcile a fetched catalog with orthogonal fields updated while the request was in flight. */
  reconcile?: (current: T[], incoming: T[]) => T[];
}

export interface ListCache<T> {
  /** Current cache snapshot (reactive; [] when never loaded). */
  readonly items: Ref<T[]>;
  /** Whether a load is in progress. */
  readonly loading: Ref<boolean>;
  /** Get the list: return the cache directly when it is unexpired; concurrent requests are merged. */
  get(force?: boolean): Promise<T[]>;
  /** Write the local snapshot (optimistic update / external assignment) and refresh the expiry. */
  set(items: T[]): void;
  /** Update orthogonal fields without cancelling metadata fetches or extending their TTL. */
  patch(update: (items: T[]) => T[]): void;
  /** Invalidate the cache; the next get refetches. */
  invalidate(): void;
  /** Clear the snapshot and invalidate. */
  clear(): void;
}

/**
 * Create a list cache.
 * @param name debug name
 * @param fetcher the function that actually fetches
 */
export function createListCache<T>(
  name: string,
  fetcher: (publish: (items: T[]) => void) => Promise<T[]>,
  opts?: ListCacheOptions<T>,
): ListCache<T> {
  const expireMs = opts?.expireMs ?? 60_000;
  const items = ref<T[]>([]) as Ref<T[]>;
  const loading = ref(false);
  let expiresAt = 0;
  let inflight: Promise<T[]> | null = null;
  let generation = 0;

  async function get(force = false): Promise<T[]> {
    if (!force && expiresAt > Date.now()) {
      return items.value;
    }
    if (inflight) return inflight;

    loading.value = true;
    const token = generation;
    let fetched: ReturnType<typeof fetcher>;
    const publish = (next: T[]) => {
      // Streaming catalog pages obey the same generation fence as the final snapshot.
      if (token !== generation) throw new DOMException("Cache request superseded", "AbortError");
      items.value = opts?.reconcile ? opts.reconcile(items.value, next) : next;
    };
    try { fetched = fetcher(publish); } catch (error) { fetched = Promise.reject(error); }
    const pending = (async () => {
      try {
        const next = await fetched;
        if (token !== generation) throw new DOMException("Cache request superseded", "AbortError");
        const merged = opts?.reconcile ? opts.reconcile(items.value, next) : next;
        items.value = merged;
        expiresAt = expireMs > 0 ? Date.now() + expireMs : Number.POSITIVE_INFINITY;
        return merged;
      } catch (err) {
        if (token !== generation) throw new DOMException("Cache request superseded", "AbortError");
        console.error(`[listCache:${name}] load failed:`, err);
        throw err;
      }
    })().finally(() => {
      if (token === generation && inflight === pending) {
        loading.value = false;
        inflight = null;
      }
    });
    inflight = pending;
    return pending;
  }

  function set(next: T[]) {
    invalidate();
    items.value = next;
    expiresAt = expireMs > 0 ? Date.now() + expireMs : Number.POSITIVE_INFINITY;
  }

  function invalidate() {
    generation += 1;
    loading.value = false;
    expiresAt = 0;
    inflight = null;
  }

  function clear() {
    items.value = [];
    invalidate();
  }

  return {
    items,
    loading,
    get,
    set,
    patch: (update) => { items.value = update(items.value); },
    invalidate,
    clear,
  };
}

  /** Whole-value cache (such as modelPolicy — an array of records, read and written as a whole). */
export function createValueCache<T>(
  name: string,
  fetcher: () => Promise<T>,
  empty: T,
  opts?: Pick<ListCacheOptions, "expireMs">,
) {
  const expireMs = opts?.expireMs ?? 60_000;
  const value = ref(empty) as Ref<T>;
  const loading = ref(false);
  let expiresAt = 0;
  let inflight: Promise<T> | null = null;
  let generation = 0;

  async function get(force = false): Promise<T> {
    if (!force && expiresAt > Date.now()) return value.value;
    if (inflight) return inflight;
    loading.value = true;
    const token = generation;
    let fetched: ReturnType<typeof fetcher>;
    try { fetched = fetcher(); } catch (error) { fetched = Promise.reject(error); }
    const pending = (async () => {
      try {
        const next = await fetched;
        if (token !== generation) throw new DOMException("Cache request superseded", "AbortError");
        value.value = next;
        expiresAt = expireMs > 0 ? Date.now() + expireMs : Number.POSITIVE_INFINITY;
        return next;
      } catch (err) {
        if (token !== generation) throw new DOMException("Cache request superseded", "AbortError");
        console.error(`[valueCache:${name}] load failed:`, err);
        throw err;
      }
    })().finally(() => {
      if (token === generation && inflight === pending) {
        loading.value = false;
        inflight = null;
      }
    });
    inflight = pending;
    return pending;
  }

  function set(next: T) {
    invalidate();
    value.value = next;
    expiresAt = expireMs > 0 ? Date.now() + expireMs : Number.POSITIVE_INFINITY;
  }

  function invalidate() {
    generation += 1;
    loading.value = false;
    expiresAt = 0;
    inflight = null;
  }

  function clear() {
    invalidate();
    value.value = empty;
  }

  return {
    value,
    loading,
    get,
    set,
    invalidate,
    clear,
  };
}
