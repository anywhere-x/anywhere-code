/** Viewer drafts stay in memory; storage contains only opened-file identities and selection. */
import { effectScope, ref, watch, type Ref } from "vue";
import { createFileTabs, type FileTabsApi } from "./useFileTabs";
import { onUserScopeReset, userScopeOwner, userScopeVersion } from "../utils/userScope";
import { currentEngineNamespaceKey, onEngineSelectionChange } from "../services/engineSelection";
import { onSessionResourcesClosed } from "../utils/sessionResourceLifecycle";
import { appStorage } from "../utils/appStorage";
import { openTabsPayload, parseOpenTabs } from "../utils/openTabsCache";
import { t } from "./useLocale";

export type FileOpenRequestId = string | number;
interface Entry {
  tabs: FileTabsApi;
  owners: number;
  closed: boolean;
  lastHandledRequestId: Ref<FileOpenRequestId | null>;
  stopDirty: () => void;
  stopMetadata: () => void;
  storageKey: string;
  metadataReadable: boolean;
  metadataPresent: Ref<boolean>;
  metadataError: Ref<unknown | null>;
}
const instances = new Map<string, Entry>();
// Keep only failed metadata deletion identities for an explicit lifecycle retry, never file bodies.
const pendingMetadataDeletes = new Map<string, string>();
const dirtyEntries = new Set<Entry>();
let guardedWindow: Window | null = null;
function onBeforeUnload(event: BeforeUnloadEvent) {
  if (!dirtyEntries.size) return;
  event.preventDefault(); event.returnValue = "";
}
function syncUnloadGuard() {
  const target = dirtyEntries.size && typeof window !== "undefined" ? window : null;
  if (target === guardedWindow) return;
  guardedWindow?.removeEventListener("beforeunload", onBeforeUnload);
  guardedWindow = target;
  guardedWindow?.addEventListener("beforeunload", onBeforeUnload);
}
function metadataPayload(entry: Entry) {
  return JSON.stringify({ tabs: openTabsPayload(entry.tabs.files.value, entry.tabs.activeLocation.value), lastHandledRequestId: entry.lastHandledRequestId.value });
}
function restoreMetadata(entry: Entry): boolean {
  if (entry.closed) return false;
  let raw: string | null;
  try { raw = appStorage.getItem(entry.storageKey); }
  catch (error) { entry.metadataReadable = false; entry.metadataError.value = error; return false; }
  entry.metadataPresent.value = raw !== null;
  let saved: { tabs?: string; lastHandledRequestId?: unknown } | null = null;
  try { saved = JSON.parse(raw || "null"); } catch { /* Invalid JSON is distinct from a canonical read failure. */ }
  entry.metadataReadable = false;
  const metadata = parseOpenTabs(saved?.tabs || null), active = entry.tabs.activeLocation.value;
  if (metadata) {
    for (const file of metadata.files) entry.tabs.openLazy(file.deviceId, file.path);
    entry.tabs.activeLocation.value = active ?? metadata.activeLocation ?? metadata.files[0] ?? null;
  }
  if (entry.lastHandledRequestId.value === null && (typeof saved?.lastHandledRequestId === "string" || (typeof saved?.lastHandledRequestId === "number" && Number.isFinite(saved.lastHandledRequestId)))) entry.lastHandledRequestId.value = saved.lastHandledRequestId;
  entry.metadataReadable = true; entry.metadataError.value = null;
  return true;
}
function removeEntry(key: string, entry: Entry, discard = false) {
  if (entry.closed) return;
  entry.closed = true;
  entry.stopDirty(); entry.stopMetadata();
  dirtyEntries.delete(entry);
  if (instances.get(key) === entry) instances.delete(key);
  try {
    if (discard && entry.metadataReadable) appStorage.removeItem(entry.storageKey);
  } finally {
    entry.tabs.dispose(); syncUnloadGuard();
  }
}
function belongsToClosedSession(key: string, generation: number, sessionIds: ReadonlySet<string>) {
  try {
    const identity: unknown = JSON.parse(key);
    return Array.isArray(identity) && identity[0] === generation && typeof identity[2] === "string" && sessionIds.has(identity[2]);
  } catch { return false; }
}
onSessionResourcesClosed(closure => {
  if (closure.owner !== userScopeOwner() || closure.generation !== userScopeVersion()) return;
  const sessionIds = new Set(closure.sessionIds);
  const errors: unknown[] = [];
  for (const [key, entry] of instances) {
    if (!belongsToClosedSession(key, closure.generation, sessionIds)) continue;
    pendingMetadataDeletes.set(key, entry.storageKey);
    // Stop all watchers and requests before removing metadata; mounted leases cannot write it back.
    try { removeEntry(key, entry); } catch (error) { errors.push(error); }
  }
  for (const [key, storageKey] of pendingMetadataDeletes) {
    if (!belongsToClosedSession(key, closure.generation, sessionIds)) continue;
    try { appStorage.removeItem(storageKey); pendingMetadataDeletes.delete(key); }
    catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, t("chat.sideChat.cleanupFailed"));
});
onUserScopeReset(() => {
  pendingMetadataDeletes.clear();
  for (const [key, entry] of instances) {
    entry.stopMetadata();
    entry.tabs.closeAll();
    if (!entry.owners && instances.get(key) === entry) removeEntry(key, entry);
  }
  syncUnloadGuard();
});
onEngineSelectionChange(() => {
  for (const entry of instances.values()) entry.tabs.invalidateRequests();
});

export function acquireInstanceFileTabs(sessionId: string | null | undefined, instanceId: string) {
  const scope = userScopeVersion(), engine = currentEngineNamespaceKey();
  const key = JSON.stringify([scope, engine, sessionId || "", instanceId]);
  let entry = instances.get(key);
  if (!entry) {
    const storageKey = `anywhere.file-viewer.tabs:${JSON.stringify([userScopeOwner(), engine, sessionId || "", instanceId])}`;
    const tabs = createFileTabs({ retainCleanContent: true, isCurrent: () => scope === userScopeVersion() && engine === currentEngineNamespaceKey() });
    entry = { tabs, owners: 0, closed: false, storageKey, lastHandledRequestId: ref(null), metadataReadable: false, metadataPresent: ref(false), metadataError: ref(null), stopDirty() {}, stopMetadata() {} };
    restoreMetadata(entry);
    instances.set(key, entry);
    const tracked = entry;
    const dirtyScope = effectScope(true), metadataScope = effectScope(true);
    entry.stopDirty = () => dirtyScope.stop(); entry.stopMetadata = () => metadataScope.stop();
    dirtyScope.run(() => watch(
      () => tracked.tabs.files.value.some(file => tracked.tabs.isDirty(file)),
      dirty => {
        if (dirty) dirtyEntries.add(tracked);
        else {
          dirtyEntries.delete(tracked);
          if (!tracked.owners) { removeEntry(key, tracked); return; }
        }
        syncUnloadGuard();
      }, { flush: "sync" },
    ));
    metadataScope.run(() => watch(
      () => metadataPayload(tracked),
      payload => { if (!tracked.closed && tracked.metadataReadable) { appStorage.setItem(storageKey, payload); tracked.metadataPresent.value = true; } },
      { flush: "sync" },
    ));
  }
  entry.owners++; syncUnloadGuard();
  const owned = entry;
  let released = false;
  return {
    tabs: owned.tabs,
    lastHandledRequestId: owned.lastHandledRequestId,
    storageNamespace: owned.storageKey,
    metadataError: owned.metadataError,
    metadataPresent: owned.metadataPresent,
    retryMetadataRestore() {
      if (owned.closed || scope !== userScopeVersion() || engine !== currentEngineNamespaceKey() || !restoreMetadata(owned)) return false;
      appStorage.setItem(owned.storageKey, metadataPayload(owned));
      return true;
    },
    release(discard = false) {
      if (released) return;
      released = true; owned.owners--;
      if (owned.closed || owned.owners || (!discard && owned.tabs.files.value.some(file => owned.tabs.isDirty(file)))) return;
      removeEntry(key, owned, discard);
    },
  };
}
