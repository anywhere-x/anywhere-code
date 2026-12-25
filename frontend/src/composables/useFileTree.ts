/**
 * Device file tree data domain:
 * directory loading / expansion persistence / silent refresh / subtree refresh / reveal / polling.
 */
import { computed, nextTick, ref, watch, type Ref } from "vue";
import * as api from "../api";
import { onUserScopeReset, userScopeVersion } from "../utils/userScope";
import { currentEngineNamespaceKey, onEngineSelectionChange } from "../services/engineSelection";
import { appStorage } from "../utils/appStorage";
import { isDeviceLevelLoadError } from "../utils/fileReadError";

export interface TreeNode {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number | null;
  depth: number;
  children?: TreeNode[];
  loaded?: boolean;
  /** Git status declared by the listing's producer; absent = clean/ignored/no repository. */
  gitModified?: boolean;
  gitUntracked?: boolean;
}

const DRIVE_ROOT = /^[A-Za-z]:[\\/]/;
const UNC_ROOT = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?=[\\/]|$)/;

function splitTreePath(path: string) {
  const drive = path.match(DRIVE_ROOT);
  const unc = path.match(UNC_ROOT);
  if (drive) return { root: drive[0].slice(0, 2).toUpperCase(), parts: path.slice(3).split(/[\\/]/) };
  if (unc) return { root: `//${unc[1]}/${unc[2]}`, parts: path.slice(unc[0].length).split(/[\\/]/) };
  if (path.startsWith("/")) return { root: "/", parts: path.split("/") };
  return null;
}

/** Compare path components on the same device. Look up the resulting names in the actual tree. */
export function treeRelativeParts(rootPath: string, targetPath: string): string[] | null {
  const root = splitTreePath(rootPath);
  const target = splitTreePath(targetPath);
  if (!root || !target || root.root !== target.root) return null;
  const isName = (part: string) => part !== "" && part !== ".";
  const base = root.parts.filter(isName);
  const path = target.parts.filter(isName);
  if (!base.every((part, index) => part === path[index])) return null;
  const relative = path.slice(base.length);
  return relative.includes("..") ? null : relative;
}

export function absoluteTreeRoot(path: string): string {
  const raw = path.trim();
  if (!splitTreePath(raw)) return "";
  return /^[A-Za-z]:\/+$/u.test(raw) ? raw.slice(0, 3) : raw.replace(/\/+$/, "") || "/";
}

export interface FileTreeDeps {
  /** Current device id (a getter over props.deviceId, read at call time). */
  deviceId: () => string;
  /** The panel list root (an absolute path supplied by the caller, trailing slash already stripped). */
  panelWorkspace: Ref<string>;
  /** The currently selected node (shared with the panel; maintained during pruning/reveal). */
  selectedNode: Ref<TreeNode | null>;
  /** Independent panel namespace; omitted by legacy file browsers. */
  storageNamespace?: string;
  /** Host visibility authority. Legacy resource browsers remain enabled by default. */
  enabled?: () => boolean;
  /** Ask the backend for per-entry git status in listings (the file tree panel opts in). */
  gitAnnotations?: () => boolean;
}

/** One lightweight visibility/focus observer for every mounted file browser. */
const pageVisible = ref(true);
const focusRevision = ref(0);
let pageUsers = 0;
let releasePageEvents: (() => void) | undefined;
function acquirePageActivity() {
  if (pageUsers++ === 0) {
    const doc = typeof document === "undefined" ? undefined : document;
    const win = typeof window === "undefined" ? undefined : window;
    pageVisible.value = doc?.visibilityState !== "hidden";
    let restoredByVisibility = false;
    const visibility = () => {
      const visible = doc?.visibilityState !== "hidden";
      restoredByVisibility = visible && !pageVisible.value;
      pageVisible.value = visible;
    };
    const blur = () => { restoredByVisibility = false; };
    const focus = () => {
      if (!pageVisible.value) return;
      // Browsers commonly send visibilitychange then focus for the same restoration.
      if (!restoredByVisibility) focusRevision.value++;
      restoredByVisibility = false;
    };
    doc?.addEventListener?.("visibilitychange", visibility);
    win?.addEventListener?.("blur", blur);
    win?.addEventListener?.("focus", focus);
    releasePageEvents = () => {
      doc?.removeEventListener?.("visibilitychange", visibility);
      win?.removeEventListener?.("blur", blur);
      win?.removeEventListener?.("focus", focus);
    };
  }
  return () => { if (--pageUsers === 0) { releasePageEvents?.(); releasePageEvents = undefined; } };
}

/** Shared authority for tree work and the host's lazy document reads. */
export function useFilePanelActivity(enabled: () => boolean) {
  const release = acquirePageActivity();
  let disposed = false;
  return {
    active: computed(() => enabled() && pageVisible.value),
    focusRevision,
    dispose() { if (!disposed) { disposed = true; release(); } },
  };
}

/** In-memory server snapshots only; file bodies never belong to the tree cache. */
interface TreeSnapshot { nodes: TreeNode[]; expanded: Record<string, boolean>; scrollTop: number; selected: TreeNode | null }
const treeSnapshots = new Map<string, TreeSnapshot>();
const TREE_SNAPSHOT_LIMIT = 64;
onUserScopeReset(() => treeSnapshots.clear());
function copyNodes(nodes: TreeNode[]): TreeNode[] {
  return nodes.map(node => ({ ...node, children: node.children ? copyNodes(node.children) : undefined }));
}

/** Keep expanded descendants visible while the refreshed directory entries are reconciled. */
function retainLoadedBranches(nodes: TreeNode[], previous: TreeNode[]): TreeNode[] {
  if (!previous.length) return nodes;
  const byPath = new Map(previous.map(node => [node.path, node]));
  return nodes.map(node => {
    const old = byPath.get(node.path);
    return node.type === "directory" && old?.children
      ? { ...node, children: old.children, loaded: false } : node;
  });
}

/** Persist expanded directories by deviceId + workspace. */
const EXPANDED_STORAGE_PREFIX = "anywhere.file-browser.expanded";

/** Attach a listing's git statuses onto its entries (producer-declared names only; no inference). */
function gitFlagsOf(git: api.GitListStatus | undefined): Map<string, { modified: boolean; untracked: boolean }> {
  const flags = new Map<string, { modified: boolean; untracked: boolean }>();
  if (!git?.entries) return flags;
  for (const entry of git.entries) flags.set(entry.name, { modified: entry.modified, untracked: entry.untracked });
  return flags;
}

function toTreeNodes(entries: api.DeviceFileEntry[], base: string, depth: number, git?: api.GitListStatus): TreeNode[] {
  const flags = gitFlagsOf(git);
  return entries
    .map((e) => {
      const flag = flags.get(e.name);
      return {
        name: e.name,
        path: `${base}/${e.name}`,
        type: e.type,
        size: e.size,
        depth,
        ...(flag?.modified ? { gitModified: true } : {}),
        ...(flag?.untracked ? { gitUntracked: true } : {}),
      } satisfies TreeNode;
    })
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

export function useFileTree(deps: FileTreeDeps) {
  const { deviceId, panelWorkspace, selectedNode } = deps;

  const treeNodes = ref<TreeNode[]>([]);
  const treeLoading = ref(false);
  const treeRefreshing = ref(false);
  /** Last root-load failure rendered in place (device offline, missing directory, denied). */
  const treeError = ref<unknown>(null);
  const expanded = ref<Record<string, boolean>>({});
  const treeListRef = ref<HTMLElement | null>(null);
  const TREE_POLL_MS = 4000;
  /** While the device is unreachable the periodic refresh backs off to this interval instead of stopping outright, so the
   *  tree comes back on its own when the device returns. */
  const TREE_OFFLINE_RETRY_MS = 30_000;
  const sourceScope = userScopeVersion(), sourceEngine = currentEngineNamespaceKey();
  const observedEngine = ref(sourceEngine);
  const stopEngine = onEngineSelectionChange(() => { observedEngine.value = currentEngineNamespaceKey(); });
  const activity = useFilePanelActivity(() => (deps.enabled?.() ?? true) && observedEngine.value === sourceEngine);
  const { active } = activity;
  let hasServerSnapshot = false, restoredScrollTop = 0;
  function cacheKey() {
    return deps.storageNamespace && sourceScope === userScopeVersion()
      ? JSON.stringify([sourceScope, sourceEngine, deps.storageNamespace, deviceId(), panelWorkspace.value]) : null;
  }
  let snapshotKey = cacheKey();
  function rememberSnapshot() {
    if (!snapshotKey || sourceScope !== userScopeVersion() || !hasServerSnapshot) return;
    treeSnapshots.delete(snapshotKey);
    treeSnapshots.set(snapshotKey, {
      nodes: copyNodes(treeNodes.value), expanded: { ...expanded.value },
      scrollTop: treeListRef.value?.scrollTop ?? restoredScrollTop,
      selected: selectedNode.value ? { ...selectedNode.value, children: undefined } : null,
    });
    while (treeSnapshots.size > TREE_SNAPSHOT_LIMIT) treeSnapshots.delete(treeSnapshots.keys().next().value!);
  }
  function restoreSnapshot() {
    const saved = snapshotKey ? treeSnapshots.get(snapshotKey) : undefined;
    if (!saved) return;
    treeNodes.value = copyNodes(saved.nodes); expanded.value = { ...saved.expanded };
    selectedNode.value = saved.selected ? { ...saved.selected } : null;
    restoredScrollTop = saved.scrollTop; hasServerSnapshot = true;
    if (treeListRef.value) treeListRef.value.scrollTop = restoredScrollTop;
  }
  restoreSnapshot();
  const stopScrollRestore = watch(treeListRef, element => { if (element) element.scrollTop = restoredScrollTop; }, { flush: "post" });
  let lifecycle = 0, disposed = false, rootRefresh = 0, silentRefresh = 0, activation = 0;
  let revealScrollRevision = 0;
  let pollTimer: number | null = null;
  let pollingRequested = false;
  /** True while the periodic refresh runs at the offline interval because the device reported a device-level failure. */
  let pollBackedOff = false;
  const requests = new Map<string, number>();
  let rootPending: { target: ReturnType<typeof capture>; id: number; promise: Promise<void> } | null = null;
  const directoryReads = new Set<symbol>();
  function capture() { return { deviceId: deviceId(), root: panelWorkspace.value, scope: userScopeVersion(), lifecycle, activation }; }
  function current(target: ReturnType<typeof capture>) {
    return !disposed && active.value && target.activation === activation
      && target.lifecycle === lifecycle && target.scope === sourceScope && sourceScope === userScopeVersion()
      && target.deviceId === deviceId() && target.root === panelWorkspace.value;
  }
  function cancelled(error: unknown) { return error instanceof Error && error.name === "AbortError"; }
  function issue(path: string) { const id = (requests.get(path) ?? 0) + 1; requests.set(path, id); return id; }
  function retire(stop = true) {
    lifecycle++; rootRefresh++; silentRefresh++; requests.clear(); directoryReads.clear();
    treeNodes.value = []; expanded.value = {}; selectedNode.value = null;
    hasServerSnapshot = false; restoredScrollTop = 0;
    treeLoading.value = false; treeRefreshing.value = false; treeError.value = null; if (stop) stopPolling();
  }
  const stopReset = onUserScopeReset(() => { snapshotKey = null; retire(); });
  const stopBinding = watch(() => [deviceId(), panelWorkspace.value], () => {
    rememberSnapshot();
    retire(false);
    snapshotKey = cacheKey(); restoreSnapshot();
    clearPollTimer(); pollBackedOff = false;
    if (pollingRequested) startPolling();
  }, { flush: "sync" });
  const stopActivity = watch(active, () => {
    // Retire reads without retiring the tree, expansion, selection or any file drafts.
    activation++; rootRefresh++; silentRefresh++; requests.clear(); directoryReads.clear();
    treeLoading.value = false; treeRefreshing.value = false;
    clearPollTimer(); pollBackedOff = false;
    if (active.value && pollingRequested) startPolling();
  }, { flush: "sync" });
  function dispose() {
    if (!disposed) {
      rememberSnapshot();
      disposed = true; retire(); stopReset(); stopBinding(); stopActivity(); stopScrollRestore(); stopEngine(); activity.dispose();
    }
  }

  function expandedStorageKey(): string {
    const namespace = deps.storageNamespace ? `:${deps.storageNamespace}` : "";
    return `${EXPANDED_STORAGE_PREFIX}${namespace}:${deviceId()}:${panelWorkspace.value}`;
  }

  let expandedStorageReadable = true;
  function saveExpanded() {
    if (!expandedStorageReadable) return;
    const paths = Object.keys(expanded.value).filter((p) => expanded.value[p]);
    if (!paths.length) {
      appStorage.removeItem(expandedStorageKey());
      return;
    }
    appStorage.setItem(expandedStorageKey(), JSON.stringify(paths));
  }

  function restoreExpanded() {
    let raw: string | null;
    try { raw = appStorage.getItem(expandedStorageKey()); }
    catch { expandedStorageReadable = false; return; }
    expandedStorageReadable = true;
    if (!raw) return;
    try {
      const paths = JSON.parse(raw) as string[];
      if (!Array.isArray(paths)) return;
      const restored: Record<string, boolean> = {};
      for (const p of paths) restored[p] = true;
      expanded.value = restored;
    } catch {
      /* ignore parse failures */
    }
  }

  const childReads = new WeakMap<TreeNode, { target: ReturnType<typeof capture>; promise: Promise<void> }>();
  function loadChildren(node: TreeNode): Promise<void> {
    const pending = childReads.get(node);
    if (pending && current(pending.target)) return pending.promise;
    const target = capture();
    const promise = loadDir(node.path, node.depth + 1).then(children => {
      if (!current(target)) throw new DOMException("Directory location superseded", "AbortError");
      node.children = retainLoadedBranches(children, node.children ?? []);
      node.loaded = true;
    }).finally(() => {
      if (childReads.get(node)?.promise === promise) childReads.delete(node);
    });
    childReads.set(node, { target, promise });
    return promise;
  }

  /** Restore expanded branches, sharing child reads with explicit reveals. */
  async function loadExpandedChildren(nodes: TreeNode[]): Promise<void> {
    const target = capture(); if (!current(target)) return;
    for (const node of nodes) {
      if (!current(target)) return;
      if (node.type !== "directory" || !expanded.value[node.path]) continue;
      try {
        if (!node.loaded) await loadChildren(node);
        if (current(target) && expanded.value[node.path] && node.children) await loadExpandedChildren(node.children);
      } catch (error) {
        if (!current(target) || cancelled(error)) return;
        expanded.value[node.path] = false;
      }
    }
  }

  async function loadDir(path: string, depth = 0): Promise<TreeNode[]> {
    const target = capture(), id = issue(path);
    if (!current(target) || !target.deviceId) throw new DOMException("Directory location unavailable or superseded", "AbortError");
    const read = Symbol(path);
    directoryReads.add(read);
    try {
      const result = await api.files.list(target.deviceId, path, deps.gitAnnotations?.() ?? false);
      if (!current(target) || requests.get(path) !== id) throw new DOMException("Directory request superseded", "AbortError");
      const base = result.path.replace(/\/+$/, "");
      return toTreeNodes(result.entries || [], base, depth, result.git);
    } finally {
      directoryReads.delete(read);
    }
  }

  async function refresh(options?: { coalesce?: boolean }) {
    if (options?.coalesce && rootPending && rootPending.id === rootRefresh && current(rootPending.target)) return rootPending.promise;
    const target = capture(), id = ++rootRefresh;
    const valid = () => current(target) && id === rootRefresh;
    if (!valid() || !target.root) return;
    const operation = (async () => {
      // A returning viewer displays its server snapshot while reconciling the current root.
      treeLoading.value = !hasServerSnapshot;
      treeRefreshing.value = hasServerSnapshot;
      try {
        const nodes = await loadDir(target.root, 0);
        if (!valid()) return;
        treeNodes.value = retainLoadedBranches(nodes, treeNodes.value);
        hasServerSnapshot = true;
        treeError.value = null;
      } catch (err) {
        if (!valid() || cancelled(err)) return;
        // Rendered in place by the panel (device status dot / inline error row), never a global toast.
        treeError.value = err;
        if (!hasServerSnapshot) { treeNodes.value = []; expanded.value = {}; }
      } finally {
        if (valid()) { treeLoading.value = false; treeRefreshing.value = false; }
      }
    })();
    const pending = { target, id, promise: operation };
    rootPending = pending;
    const finished = () => { if (rootPending === pending) rootPending = null; };
    void operation.then(finished, finished);
    return operation;
  }

  async function silentRefreshTree() {
    const target = capture();
    const root = panelWorkspace.value;
    if (!current(target) || !target.deviceId || !root || treeLoading.value || treeRefreshing.value || directoryReads.size) return;
    const id = ++silentRefresh;
    const valid = () => current(target) && id === silentRefresh;
    const did = target.deviceId;
    const el = treeListRef.value;
    const scrollTop = el?.scrollTop ?? 0;
    const scrollRevision = revealScrollRevision;
    treeRefreshing.value = true;
    try {
      const wanted = [root];
      function collectExpanded(nodes: TreeNode[]) {
        for (const n of nodes) {
          if (n.type === "directory" && expanded.value[n.path]) {
            wanted.push(n.path);
            if (n.children) collectExpanded(n.children);
          }
        }
      }
      collectExpanded(treeNodes.value);
      const issued = new Map(wanted.map((path) => [path, issue(path)]));
      const resp = await api.files.batchList(did, wanted, deps.gitAnnotations?.() ?? false);
      if (!valid()) return;
      const entriesByPath = new Map<string, NonNullable<(typeof resp.results)[number]["entries"]>>();
      const gitByPath = new Map<string, api.GitListStatus | undefined>();
      // Only this response decides the outcome: `treeError` may still hold the previous poll's failure, which must not
      // make a later successful refresh look like it failed too.
      let rootFailure: { code: string; message: string } | undefined;
      for (const r of resp.results) {
        if (!issued.has(r.path) || requests.get(r.path) !== issued.get(r.path)) continue;
        if (r.entries) { entriesByPath.set(r.path, r.entries); gitByPath.set(r.path, r.git); }
        else if (r.path === root && r.error) treeError.value = rootFailure = r.error;
      }
      // A device-level failure (offline, unreachable, not installed) will not heal within one poll interval: polling a
      // device that cannot answer is wasted work and keeps logging the same failure. The tree keeps its stale content
      // and the panel already renders the device as unavailable. Polling is resumed by the normal lifecycle once the
      // device is reachable again, so the user's intent to poll is left untouched.
      if (rootFailure && isDeviceLevelLoadError(rootFailure)) {
        // Leave the 4-second cadence: only keep a slow probe so the tree recovers by itself when the device is back.
        if (valid() && !pollBackedOff) { clearPollTimer(); pollBackedOff = true; if (pollingRequested) startPolling(); }
        return;
      }
      function buildChildren(path: string, depth: number): TreeNode[] {
        const entries = entriesByPath.get(path) || [];
        const base = path.replace(/\/+$/, "");
        return toTreeNodes(entries, base, depth, gitByPath.get(path));
      }
      const existing = new Map<string, TreeNode>();
      function remember(nodes: TreeNode[]) { for (const node of nodes) { existing.set(node.path, node); if (node.children) remember(node.children); } }
      remember(treeNodes.value);
      function hydrate(nodes: TreeNode[]): TreeNode[] {
        const out: TreeNode[] = [];
        for (const node of nodes) {
          const previous = existing.get(node.path);
          const rebuilt: TreeNode = previous && !entriesByPath.has(node.path)
            ? { ...node, children: previous.children, loaded: previous.loaded } : { ...node };
          if (
            rebuilt.type === "directory" &&
            expanded.value[rebuilt.path] &&
            entriesByPath.has(rebuilt.path)
          ) {
            rebuilt.children = hydrate(buildChildren(rebuilt.path, rebuilt.depth + 1));
            rebuilt.loaded = true;
          }
          out.push(rebuilt);
        }
        return out;
      }
      if (!entriesByPath.has(root)) return;
      const nextRoot = buildChildren(root, 0);
      treeNodes.value = hydrate(nextRoot);
      hasServerSnapshot = true;
      treeError.value = null;
      // The device answered again: return to the normal cadence.
      if (pollBackedOff) { pollBackedOff = false; if (valid() && pollingRequested) { clearPollTimer(); startPolling(); } }
      // Finish restoring nested directories before pruning the saved expansion state.
      await loadExpandedChildren(treeNodes.value);
      if (!valid()) return;
      pruneExpandedToExisting();
      await nextTick();
      if (!valid()) return;
      if (el && scrollRevision === revealScrollRevision) el.scrollTop = scrollTop;
    } catch (err) {
      if (!valid() || cancelled(err)) return;
      if (isDeviceLevelLoadError(err)) {
        // The whole batch was refused for a device-level reason: back off the periodic refresh instead of retrying every 4s.
        treeError.value = err;
        if (!pollBackedOff) { clearPollTimer(); pollBackedOff = true; if (pollingRequested) startPolling(); }
        return;
      }
      console.error("[FileBrowserPanel] silentRefreshTree failed, keep stale tree:", err);
    } finally {
      if (valid()) treeRefreshing.value = false;
    }
  }

  function collectPaths(nodes: TreeNode[], into: Set<string>) {
    for (const n of nodes) {
      into.add(n.path);
      if (n.children?.length) collectPaths(n.children, into);
    }
  }

  function pruneExpandedToExisting() {
    const existing = new Set<string>();
    collectPaths(treeNodes.value, existing);
    for (const path of Object.keys(expanded.value)) {
      if (!existing.has(path)) delete expanded.value[path];
    }
    saveExpanded();
    if (selectedNode.value && !existing.has(selectedNode.value.path)) {
      selectedNode.value = null;
    }
  }

  async function toggleExpand(node: TreeNode) {
    const target = capture(); if (!current(target)) return;
    if (node.type !== "directory") return;
    const isOpen = !expanded.value[node.path];
    expanded.value[node.path] = isOpen;
    if (isOpen && !node.loaded) {
      try {
        await loadChildren(node);
        if (!current(target)) return;
      } catch (error) {
        if (!current(target) || cancelled(error)) return;
        expanded.value[node.path] = false;
      }
    }
    saveExpanded();
  }

  /** Load the exact target's branch before changing selection or expansion. */
  async function revealNode(targetPath: string, type: TreeNode["type"], isLatest: () => boolean): Promise<boolean> {
    const target = capture();
    const valid = () => current(target) && isLatest();
    const parts = treeRelativeParts(target.root, targetPath);
    if (!valid() || !parts || (!parts.length && type === "file")) return false;
    if (!hasServerSnapshot || rootPending) await refresh({ coalesce: true });
    if (!valid() || !hasServerSnapshot || treeError.value) return false;
    if (!parts.length) {
      // The root is already shown in the header. It has no row in the tree.
      selectedNode.value = null;
      return true;
    }
    const branch: TreeNode[] = [];
    const stillAttached = () => branch.every((node, index) =>
      (index === 0 ? treeNodes.value : branch[index - 1].children)?.includes(node));
    let children = treeNodes.value;
    for (const [index, name] of parts.entries()) {
      const nodeType = index === parts.length - 1 ? type : "directory";
      const node = children.find(candidate => candidate.name === name && candidate.type === nodeType);
      if (!node) return false;
      branch.push(node);
      if (node.type !== "directory") break;
      try {
        if (!node.loaded) await loadChildren(node);
      } catch (error) {
        if (type === "directory" && valid() && stillAttached() && !cancelled(error)) throw error;
        return false;
      }
      if (!valid() || !stillAttached()) return false;
      children = node.children || [];
    }
    const node = branch[branch.length - 1];
    if (!valid() || !stillAttached()) return false;
    for (const item of branch) if (item.type === "directory") expanded.value[item.path] = true;
    selectedNode.value = node;
    revealScrollRevision++;
    saveExpanded();
    await nextTick();
    if (!valid() || !stillAttached() || selectedNode.value?.path !== node.path) return false;
    treeListRef.value?.querySelector(".wp-node.selected")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    return true;
  }

  function revealFile(path: string, isLatest: () => boolean = () => true): Promise<boolean> {
    return revealNode(path, "file", isLatest);
  }

  function locateDir(path: string, isLatest: () => boolean = () => true): Promise<boolean> {
    return revealNode(path, "directory", isLatest);
  }

  async function refreshSubtree(dirPath: string) {
    const target = capture(); if (!current(target)) return;
    const root = target.root;
    if (root && dirPath === root.replace(/\/+$/, "")) { await refresh(); return; }
    function find(nodes: TreeNode[]): TreeNode | null {
      for (const node of nodes) {
        if (node.path === dirPath && node.type === "directory") return node;
        const nested = node.children && find(node.children); if (nested) return nested;
      }
      return null;
    }
    const node = find(treeNodes.value);
    if (!node) { await refresh(); return; }
    try {
      const children = await loadDir(node.path, node.depth + 1);
      if (!current(target)) return;
      node.children = children; node.loaded = true;
    } catch (error) { if (current(target) && !cancelled(error)) throw error; }
  }

  function startPolling() {
    pollingRequested = true;
    if (disposed || !active.value || !deviceId() || !panelWorkspace.value || pollTimer != null) return;
    pollTimer = window.setInterval(() => {
      void silentRefreshTree();
    }, pollBackedOff ? TREE_OFFLINE_RETRY_MS : TREE_POLL_MS);
  }
  function clearPollTimer() {
    if (pollTimer != null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }
  function stopPolling() {
    pollingRequested = false;
    clearPollTimer();
  }

  return {
    active,
    focusRevision,
    treeNodes,
    dispose,
    treeLoading,
    treeRefreshing,
    treeError,
    expanded,
    treeListRef,
    saveExpanded,
    restoreExpanded,
    loadExpandedChildren,
    loadDir,
    refresh,
    silentRefreshTree,
    pruneExpandedToExisting,
    toggleExpand,
    locateDir,
    revealFile,
    refreshSubtree,
    startPolling,
    stopPolling,
  };
}
