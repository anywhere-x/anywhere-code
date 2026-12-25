/**
 * Factory for MarkdownRenderer's file operation handlers — wraps api.files.* into FileHandlers for the
 * MarkdownRenderer component to inject via props (the component never imports api directly).
 *
 * There is only one implementation of this logic: statCache dedupe plus batchStat batching are managed
 * here in one place.
 */
import * as api from "../api";
import type { FileHandlers } from "../components/chat/MarkdownRenderer.vue";
import CacheResource from "../utils/cacheResource";

/** location → cache key (a separator that can appear in neither deviceId nor path). */
function locKey(loc: api.FileLocation): string {
  return `${loc.deviceId}\u0000${loc.path}`;
}
/** key → location (reverse parsing, used when stat-ing each item in the batch callback). */
function keyToLoc(key: string): api.FileLocation {
  const [deviceId, ...rest] = key.split("\u0000");
  return { deviceId, path: rest.join("\u0000") };
}

/**
 * File stat cache (CacheResource): merges the duplicate stats from the getFileDescription and
 * fileComponent callbacks, dedupes concurrent requests within the 50ms window and hits the 5s cache.
 * The batch callback calls the real batch endpoint /files/batch-stat — N different files arriving
 * within 50ms merge into a single HTTP request (an individual failure does not block the batch; the
 * failed item rejects).
 */
const statCache = new CacheResource<api.DeviceStat>("file-stat", async (keys) => {
  const locs = keys.map(keyToLoc);
  const { results } = await api.files.batchStat(locs);
  const map = new Map<string, api.DeviceStat>();
  for (const r of results) {
    if (r.stat) map.set(locKey(r.location), r.stat);
  }
  return map;
});

/** Cached stat: returns DeviceStat after hit/dedupe; rejects when the file does not exist (each caller catches). */
export function cachedStat(loc: api.FileLocation): Promise<api.DeviceStat> {
  return statCache.getResource(locKey(loc));
}

/**
 * Create the FileHandlers MarkdownRenderer needs.
 *
 * statCache is a module-level singleton (dedupe shared across component instances) and fileHandlers
 * itself is a stateless wrapper.
 */
export function useMarkdownFileHandlers(): FileHandlers {
  return {
    batchStat: (locations: api.FileLocation[]) => api.files.batchStat(locations),
    read: (location: api.FileLocation) => api.files.read(location),
    getUrl: (location: api.FileLocation) => api.files.get(location),
  };
}
