/**
 * Open-file state management.
 *
 * Architecture: the left directory tree browses by the current deviceId + workspace; every file
 * opened on the right carries its own {deviceId, path} (switching the tree's device does not affect
 * already-open files). The chat page caches the open list keyed by **session** (a refresh or
 * switching back to a session reopens them): switching device/workspace inside a session only swaps
 * the tree and leaves the tabs alone, and each session has its own set.
 *
 * - createFileTabs(): an independent instance per call (skill dialogs and so on, so the chat tabs
 *   are not polluted)
 * - useFileTabs(): the chat page's global singleton (compatible with SESSION_BUS_EVENTS.openFile)
 */

import { computed, reactive, ref, type Ref } from "vue";
import * as api from "../api";
import { authedFetch } from "../api";
import { fileTabKey } from "../utils/openTabsCache";
import { onUserScopeReset, userScopeVersion } from "../utils/userScope";
import { fileCategory, isTextCategory, bytesLookBinary, textLooksBinary, type FileCategory } from "../utils/fileType";

/** One open file — carries its own deviceId (the device the file belongs to, unrelated to the directory tree's current device). */
export interface OpenFile {
  path: string;
  name: string;
  /** The device the file belongs to (fixed when opened; switching the tree's device does not affect it). */
  deviceId: string;
  content: string;
  originalContent: string;
  /** Category decided by name + size when opened; large/binary files keep only the category without reading the full text, to avoid blowing up. */
  category: FileCategory;
  /** Whether the content has been read from disk. A lazily restored tab (from cache) is a placeholder first and is read only when selected. */
  loaded: boolean;
  /** The most recent load failure; the failure placeholder stays non-editable and is cleared after an explicit successful retry. */
  loadError?: string;
  /** Preserve the declared category so the UI can localize an existing failure after a language switch. */
  loadErrorCode?: string;
  /** Scroll position remembered before unloading an unmodified tab's content when switching away; restored when switching back. */
  scrollTop: number;
}

export interface FileTabsApi {
  files: Ref<OpenFile[]>;
  activeLocation: Ref<api.FileLocation | null>;
  activePath: Readonly<Ref<string>>;
  openFile: (deviceId: string, path: string, opts?: { activate?: boolean; isCurrent?: () => boolean }) => Promise<void>;
  /** Lazy open: register only the tab placeholder (category guessed from the file name) without reading content; loaded when selected. */
  openLazy: (deviceId: string, path: string) => void;
  /** Unload an unmodified tab's content (called when switching away): keep only the scroll position and re-read the disk when switching back. */
  unloadIfClean: (f: OpenFile) => void;
  closeFile: (location: api.FileLocation) => void;
  closeOthers: (location: api.FileLocation) => void;
  closeLeft: (location: api.FileLocation) => void;
  closeRight: (location: api.FileLocation) => void;
  closeAll: () => void;
  /** When an independent panel unmounts, retire the instance and unregister its account listeners; a retired instance no longer reads or writes files. */
  dispose: () => void;
  /** Retire in-flight reads/saves while preserving drafts and tab metadata. */
  invalidateRequests: () => void;
  selectFile: (location: api.FileLocation) => void;
  reorder: (fromIdx: number, toIdx: number) => void;
  updateContent: (location: api.FileLocation, content: string) => void;
  isDirty: (location: api.FileLocation) => boolean;
  activeFile: () => OpenFile | null;
  saveActive: () => Promise<void>;
  reloadActive: (options?: { isCurrent?: () => boolean }) => Promise<void>;
}

/** Create an independent file tab state (skill dialogs and similar). */
export function createFileTabs(options: { isCurrent?: () => boolean; retainCleanContent?: boolean } = {}): FileTabsApi {
  const files = ref<OpenFile[]>([]);
  const activeLocation = ref<api.FileLocation | null>(null);
  const activePath = computed(() => activeLocation.value?.path ?? "");
  // Saves are serialized per login identity + device + path; verified the body still belongs to the tab instance that started the request.
  const saveQueues = new Map<string, Promise<void>>();
  const savingContents = reactive(new Map<OpenFile, string[]>());
  let lifecycle = 0;
  let disposed = false;
  const fileVersions = new WeakMap<OpenFile, number>();
  const stopScopeReset = onUserScopeReset(closeAll);
  function requestIsCurrent(started: number, scope: number): boolean {
    return !disposed && options.isCurrent?.() !== false && lifecycle === started && userScopeVersion() === scope;
  }
  function changed(f: OpenFile) {
    fileVersions.set(f, (fileVersions.get(f) ?? 0) + 1);
  }

  function matches(f: api.FileLocation, location: api.FileLocation | null): boolean {
    return !!location && f.deviceId === location.deviceId && f.path === location.path;
  }
  function activate(f: api.FileLocation | null) {
    activeLocation.value = f ? { deviceId: f.deviceId, path: f.path } : null;
  }
  function activeFile(): OpenFile | null {
    return files.value.find((f) => matches(f, activeLocation.value)) ?? null;
  }

  /**
   * Probe and guard before opening a file: stat for the size first → decide the category by name +
   * size → then decide whether to read the full text.
   * Only text categories (editable/markdown/html/svg) read the full text; binary/large return empty
   * content but keep their category (the panel uses it to show the "unsupported / too large" hint),
   * and image also returns empty text (the panel uses a blob URL).
   * For a binary with an uncovered extension: peek first, then sniff in full, so it is not rewritten
   * and wrongly marked dirty once inside the editor.
   */
  async function peekLooksBinary(deviceId: string, path: string, current: () => boolean): Promise<boolean | null> {
    if (!current()) return null;
    try {
      const resp = await authedFetch(api.files.get({ deviceId, path }, { offset: 0, length: 800 }));
      if (!current()) return null;
      if (!resp.ok) return false;
      const bytes = new Uint8Array(await resp.arrayBuffer());
      return current() ? bytesLookBinary(bytes) : null;
    } catch {
      return current() ? false : null;
    }
  }

  async function readFileContent(
    deviceId: string, path: string, name: string, isCurrent?: () => boolean,
  ): Promise<{ content: string; category: FileCategory } | null> {
    const started = lifecycle, scope = userScopeVersion();
    const current = () => requestIsCurrent(started, scope) && isCurrent?.() !== false;
    if (!current()) return null;
    let size: number | null = null, statOk = false;
    try {
      const stat = await api.files.stat({ deviceId, path });
      if (!current()) return null;
      size = stat?.size ?? null; statOk = true;
    } catch (error) {
      if (!current()) return null;
      // Definitive path/permission errors still reject; unknown stat errors retain the category fallback.
      if (error instanceof api.ApiError && ['PATH_NOT_FOUND', 'PERMISSION_DENIED', 'NOT_A_FILE', 'NOT_A_DIRECTORY'].includes(error.code || '')) throw error;
    }
    const category = fileCategory(name, size);
    if (!statOk && category === "image") return { content: "", category: "large" };
    if (!isTextCategory(category)) return { content: "", category };
    const binary = await peekLooksBinary(deviceId, path, current);
    if (binary === null) return null;
    if (binary) return { content: "", category: "binary" };
    try {
      if (!current()) return null;
      const content = await api.files.read({ deviceId, path });
      if (!current()) return null;
      return { content, category: textLooksBinary(content) ? "binary" : category };
    } catch (error) {
      if (current()) throw error;
      return null;
    }
  }

  async function openFile(deviceId: string, path: string, opts?: { activate?: boolean; isCurrent?: () => boolean }) {
    const started = lifecycle, scope = userScopeVersion();
    if (!requestIsCurrent(started, scope)) return;
    const existing = files.value.find((f) => f.path === path && f.deviceId === deviceId);
    if (!existing) {
      const name = path.split("/").pop()?.split("\\").pop() || path;
      const result = await readFileContent(deviceId, path, name, opts?.isCurrent);
      if (!result || !requestIsCurrent(started, scope)) return;
      const { content, category } = result;
      if (!files.value.some((f) => matches(f, { deviceId, path }))) {
        files.value.push({ path, name, deviceId, content, originalContent: content, category, loaded: true, scrollTop: 0 });
      }
    } else if (!existing.loaded) {
      // A lazy placeholder tab being opened again (directory tree click / session bus push): the
      // content must be read, otherwise an empty placeholder becomes active → blank panel. Read
      // failures are rethrown (openPath shows a hint and does not activate) — the old version
      // swallowed them silently and then activated the empty placeholder, which is exactly where
      // "select shows blank, reselect shows content" came from.
      await ensureLoaded(existing, opts?.isCurrent);
    }
    // Restore mode (activate:false): load without activating — activating one by one while
    // restoring several tabs would walk activePath from the first to the last, showing up as "the
    // selection scrolls from the first file to the last".
    if (opts?.activate === false || !requestIsCurrent(started, scope) || !files.value.some((f) => matches(f, { deviceId, path }))) return;
    activate({ deviceId, path });
  }

  /**
   * Lazy open: when restoring cached tabs, register placeholders only (category guessed from the
   * file name, for icons/hints) without reading content — switching project loads only the currently
   * active file, and the other tabs are truly read when clicked.
   */
  function openLazy(deviceId: string, path: string) {
    if (disposed) return;
    if (files.value.some((f) => f.path === path && f.deviceId === deviceId)) return;
    const name = path.split("/").pop()?.split("\\").pop() || path;
    files.value.push({
      path,
      name,
      deviceId,
      content: "",
      originalContent: "",
      category: fileCategory(name),
      loaded: false,
      scrollTop: 0,
    });
  }

  const loadingFiles = new WeakMap<OpenFile, { current: () => boolean; promise: Promise<void> }>();
  function ensureLoaded(f: OpenFile, isCurrent?: () => boolean): Promise<void> {
    const pending = loadingFiles.get(f);
    if (pending?.current()) return pending.promise;
    const started = lifecycle, scope = userScopeVersion();
    const current = () => requestIsCurrent(started, scope) && isCurrent?.() !== false;
    const task = { current, promise: hydrateFile(f, current) };
    loadingFiles.set(f, task);
    void task.promise.finally(() => { if (loadingFiles.get(f) === task) loadingFiles.delete(f); }).catch(() => {});
    return task.promise;
  }
  /** Hydrate a restored placeholder once; inactive background reads stop before the next I/O. */
  async function hydrateFile(f: OpenFile, isCurrent: () => boolean): Promise<void> {
    if (f.loaded || disposed || !isCurrent()) return;
    const started = lifecycle, scope = userScopeVersion();
    const location = { deviceId: f.deviceId, path: f.path };
    const version = fileVersions.get(f) ?? 0;
    f.loadError = undefined;
    f.loadErrorCode = undefined;
    let result;
    try {
      result = await readFileContent(location.deviceId, location.path, f.name, isCurrent);
    } catch (error) {
      if (isCurrent() && requestIsCurrent(started, scope) && files.value.includes(f) && matches(f, location)) {
        f.loadError = error instanceof Error ? error.message : String(error);
        f.loadErrorCode = error instanceof api.ApiError ? error.code : undefined;
      }
      throw error;
    }
    if (!result || !isCurrent() || !requestIsCurrent(started, scope) || !files.value.includes(f) || !matches(f, location)
      || f.loaded || version !== (fileVersions.get(f) ?? 0)) return;
    const { content, category } = result;
    f.content = content;
    f.originalContent = content;
    f.category = category;
    f.loaded = true;
    f.loadError = undefined;
    f.loadErrorCode = undefined;
    changed(f);
  }

  /**
   * Unload an unmodified tab's content (called when switching away): the content is destroyed and
   * only the scroll position is kept; switching back re-reads the disk via ensureLoaded and
   * CodeEditor's initialScrollTop restores the viewport.
   * Dirty tabs are not unloaded — the draft exists only in memory, so unloading loses it.
   */
  function unloadIfClean(f: OpenFile): void {
    if (!f.loaded || !isTextCategory(f.category)) return;
    if (f.content !== f.originalContent || savingContents.has(f)) return;
    f.content = "";
    f.originalContent = "";
    f.loaded = false;
    changed(f);
  }

  function closeFile(location: api.FileLocation) {
    const idx = files.value.findIndex((f) => matches(f, location));
    if (idx < 0) return;
    const wasActive = matches(files.value[idx], activeLocation.value);
    files.value.splice(idx, 1);
    if (wasActive) activate(files.value[idx] ?? files.value[idx - 1] ?? null);
    const next = activeFile();
    if (next) void ensureLoaded(next).catch(() => {});
  }

  function keepOrFallback(kept: OpenFile[], preferred: api.FileLocation) {
    const prev = activeLocation.value;
    files.value = kept;
    if (!kept.some((f) => matches(f, prev))) {
      activate(kept.find((f) => matches(f, preferred)) ?? kept[0] ?? null);
    }
    const next = activeFile();
    if (next) void ensureLoaded(next).catch(() => {});
  }
  function closeOthers(location: api.FileLocation) {
    keepOrFallback(files.value.filter((f) => matches(f, location)), location);
  }
  function closeLeft(location: api.FileLocation) {
    const idx = files.value.findIndex((f) => matches(f, location));
    if (idx > 0) keepOrFallback(files.value.slice(idx), location);
  }
  function closeRight(location: api.FileLocation) {
    const idx = files.value.findIndex((f) => matches(f, location));
    if (idx >= 0) keepOrFallback(files.value.slice(0, idx + 1), location);
  }
  function closeAll() {
    lifecycle++;
    files.value = [];
    savingContents.clear();
    activate(null);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    closeAll();
    saveQueues.clear();
    stopScopeReset();
  }
  function selectFile(location: api.FileLocation) {
    if (disposed) return;
    const f = files.value.find((f) => matches(f, location));
    if (!f) return;
    const prev = activeFile();
    if (prev && !matches(prev, location) && !options.retainCleanContent) unloadIfClean(prev);
    activate(f);
    void ensureLoaded(f).catch(() => {});
  }

  function reorder(fromIdx: number, toIdx: number) {
    if (fromIdx < 0 || fromIdx >= files.value.length) return;
    if (toIdx < 0 || toIdx >= files.value.length) return;
    const [moved] = files.value.splice(fromIdx, 1);
    files.value.splice(toIdx, 0, moved);
  }

  function updateContent(location: api.FileLocation, content: string) {
    if (disposed) return;
    const f = files.value.find((x) => matches(x, location));
    if (f?.loaded && f.content !== content) { f.content = content; changed(f); }
  }

  function isDirty(location: api.FileLocation): boolean {
    const f = files.value.find((x) => matches(x, location));
    // Non-text never entered the editor and content is often an empty string; a string inequality must not be used to mark dirty.
    return !!f && isTextCategory(f.category) && (f.content !== f.originalContent
      || !!savingContents.get(f)?.some((content) => content !== f.content));
  }

  async function saveActive() {
    const f = activeFile();
    if (!f || disposed || !f.loaded || !isTextCategory(f.category)) return;
    const started = lifecycle, scope = userScopeVersion();
    const location = { deviceId: f.deviceId, path: f.path };
    const content = f.content;
    const snapshots = savingContents.get(f) ?? [];
    savingContents.set(f, [...snapshots, content]);
    const key = JSON.stringify([scope, location.deviceId, location.path]);
    const previous = saveQueues.get(key);
    const pending = (async () => {
      if (previous) await previous.catch(() => {});
      if (!requestIsCurrent(started, scope) || !files.value.includes(f) || fileTabKey(f) !== fileTabKey(location)) return;
      await api.files.save(location, content, true);
      if (requestIsCurrent(started, scope) && files.value.includes(f) && fileTabKey(f) === fileTabKey(location)) {
        f.originalContent = content;
        changed(f);
      }
    })();
    saveQueues.set(key, pending);
    try { await pending; }
    finally {
      const snapshots = savingContents.get(f) ?? [];
      snapshots.splice(snapshots.indexOf(content), 1);
      if (!snapshots.length) savingContents.delete(f);
      if (saveQueues.get(key) === pending) saveQueues.delete(key);
    }
  }

  async function reloadActive(options?: { isCurrent?: () => boolean }) {
    const f = activeFile();
    if (!f || !requestIsCurrent(lifecycle, userScopeVersion()) || options?.isCurrent?.() === false || isDirty(f)) return;
    if (!f.loaded) { await ensureLoaded(f, options?.isCurrent); return; }
    if (!isTextCategory(f.category)) return;
    const started = lifecycle, scope = userScopeVersion();
    const location = { deviceId: f.deviceId, path: f.path };
    const before = f.content, original = f.originalContent;
    const version = fileVersions.get(f) ?? 0;
    const current = () => requestIsCurrent(started, scope) && options?.isCurrent?.() !== false && files.value.includes(f)
      && matches(f, location) && f.loaded && version === (fileVersions.get(f) ?? 0)
      && f.content === before && f.originalContent === original && !savingContents.has(f);
    let category = f.category;
    try {
      const stat = await api.files.stat(location);
      if (!current()) return;
      if (stat?.size != null) category = fileCategory(f.name, stat.size);
    } catch {
      if (!current()) return;
      /* A stat failure for the same account: continue with the original category, do not block the refresh. */
    }
    if (!current()) return;
    if (!isTextCategory(category)) {
      f.category = category;
      changed(f);
      return;
    }
    try {
      const content = await api.files.read(location);
      if (!current()) return;
      f.category = category;
      f.content = content;
      f.originalContent = content;
      changed(f);
    } catch (error) {
      if (current()) throw error;
    }
  }

  return {
    files,
    activePath,
    activeLocation,
    openFile,
    closeFile,
    closeOthers,
    closeLeft,
    closeRight,
    closeAll,
    dispose,
    invalidateRequests: () => { lifecycle++; },
    selectFile,
    reorder,
    updateContent,
    isDirty,
    activeFile,
    saveActive,
    reloadActive,
    openLazy,
    unloadIfClean,
  };
}

/** The chat page's global singleton. */
const globalTabs = createFileTabs();

/** Open-file state — a single global cache on the chat side; loading/persisting is bucketed by session (see FileBrowserPanel). */
export function useFileTabs(): FileTabsApi {
  return globalTabs;
}
