/**
 * Request cache + merge dedupe (ported from the previous explorer's CacheResource).
 *
 * Solves "a burst of duplicate requests for the same resource" — the typical case: a markdown
 * files block listing N files, where the renderer's getFileDescription and fileComponent callbacks
 * each stat once, so N files means 2N requests.
 *
 * Three capabilities stacked:
 * 1. **Cache hit**: the same key within 5s returns the cached result without refetching.
 * 2. **In-flight dedupe**: concurrent requests for the same key (while the first has not returned)
 *    merge into one network request, and the result fans out to every waiter.
 * 3. **50ms window batching**: different keys arriving within 50ms are collected and handed to the
 *    batch callback at once. The Anywhere backend has no batch endpoint yet, so the batch
 *    callback degrades to Promise.all over individual requests — capabilities 1 and 2 still apply
 *    in full, avoiding duplicate requests and concurrency storms. If the backend gains a batch
 *    endpoint, only the batch callback needs replacing to get a true single request.
 */

interface PendingRequest<T> {
  resolves: ((value: T) => void)[];
  rejects: ((error: Error) => void)[];
}

interface CachedResource<T> {
  promise: Promise<T>;
  expiresAt: number;
}

/** Default cache TTL of 5 seconds (file metadata is reused briefly; longer would read stale facts). */
const DEFAULT_EXPIRE_MS = 5000;
/** 50ms collection window: requests arriving within it are merged into one batch. */
const WINDOW_MS = 50;

export default class CacheResource<T> {
  private readonly resourceName: string;
  /** Batch callback: receives a batch of keys and returns a key→result Map. Without backend batching it degrades to individual requests. */
  private readonly getResources: (ids: string[]) => Promise<Map<string, T>>;
  private readonly caches: Record<string, CachedResource<T>> = {};
  private readonly expireMs: number;
  private waiting = false;
  private requests: Record<string, PendingRequest<T>> = {};

  constructor(
    resourceName: string,
    getResources: (ids: string[]) => Promise<Map<string, T>>,
    expireMs = DEFAULT_EXPIRE_MS,
  ) {
    this.resourceName = resourceName;
    this.getResources = getResources;
    this.expireMs = expireMs;
  }

  /** Get a single resource: hit the cache or join the pending queue of the current 50ms window. */
  getResource(id: string): Promise<T> {
    const cached = this.caches[id];
    if (cached && cached.expiresAt > Date.now()) return cached.promise;
    if (cached) delete this.caches[id];

    const promise = new Promise<T>((resolve, reject) => {
      let request = this.requests[id];
      if (!request) {
        request = this.requests[id] = { resolves: [], rejects: [] };
      }
      request.resolves.push(resolve);
      request.rejects.push(reject);

      // A pending window already exists: this request only enqueues and waits for that window to fire.
      if (this.waiting) return;
      this.waiting = true;

      // All keys arriving within 50ms merge into one batch callback.
      setTimeout(() => {
        const keys = Object.keys(this.requests);
        const requests = this.requests;
        this.requests = {};
        this.waiting = false;

        this.getResources(keys)
          .then((resultMap) => {
            for (const key of keys) {
              const request = requests[key];
              if (!request) continue;
              const resource = resultMap.get(key);
              if (!resource) {
                // Resource missing: clear the cache and reject every waiter.
                delete this.caches[key];
                for (const reject of request.rejects) {
                  reject(new Error(`${this.resourceName} resource not found: ${key}`));
                }
                continue;
              }
              for (const resolve of request.resolves) {
                resolve(resource);
              }
            }
          })
          .catch((err: Error) => {
            for (const key of keys) {
              const request = requests[key];
              if (!request) continue;
              delete this.caches[key];
              for (const reject of request.rejects) {
                reject(err);
              }
            }
          });
      }, WINDOW_MS);
    });

    this.caches[id] = { promise, expiresAt: Date.now() + this.expireMs };
    return promise;
  }

  /** Clear the whole cache (called after a file change, so stale metadata is never read). */
  clear(): void {
    for (const key of Object.keys(this.caches)) delete this.caches[key];
  }
}
