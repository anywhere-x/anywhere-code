import { computed, onScopeDispose, shallowReactive, shallowRef, watch } from "vue";
import { appStorage } from "../utils/appStorage";
import { onUserScopeReset, userScopeVersion } from "../utils/userScope";
import { onSessionResourcesClosed } from "../utils/sessionResourceLifecycle";
import { captureDraftScope } from "../utils/useDraftCache";
import { clearComposerDraftState } from "../utils/composerDraftCache";
import { engineNamespaceKey } from "../utils/engineConnections";
import type { SubagentTarget } from "../components/chat/subagentView";
import {
  cancelWorkbenchRestore, closeWorkbenchPanel, ensureWorkbenchPanel, healWorkbenchDevices, moveWorkbenchPanel, openWorkbenchPanel, parseWorkbench, serializeWorkbench, bindWorkbenchSideChat,
  type WorkbenchCleanupTarget, type WorkbenchFileTarget, type WorkbenchPanelContent, type WorkbenchSideChatBinding, type WorkbenchState,
} from "./workbenchPanels";

const boards = shallowReactive(new Map<string, WorkbenchState>());
// Cached fallback boards and their canonical-read fence must have the same lifetime across mounts.
const failedReads = new Set<string>();
// Only opaque panel IDs are retained when canonical cleanup cannot be acknowledged. These
// owner-keyed fences outlive an account reset so a stale layout is never adopted on retry.
const resourceCleanupFences = new Map<string, { closeAll: boolean; targets: WorkbenchCleanupTarget[] }>();
const fileOpenRuntimeId = crypto.randomUUID();
let fileOpenSequence = 0;
onUserScopeReset(() => { boards.clear(); failedReads.clear(); });

function workbenchIdentity(key: string): { owner: string; connectionId: string; productId: string; sessionId: string } | null {
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts.length === 4 && parts.every(part => typeof part === "string" && part)
      ? { owner: parts[0], connectionId: parts[1], productId: parts[2], sessionId: parts[3] } : null;
  } catch { return null; }
}

/** Only panel identities are retained for retry; deleted Sessions never become visible tabs again. */
function clearLocalResourceTargets(key: string, targets: readonly WorkbenchCleanupTarget[]) {
  const identity = workbenchIdentity(key), scope = captureDraftScope();
  const pending: WorkbenchCleanupTarget[] = [], errors: unknown[] = [];
  const unique = new Map(targets.map(target => [JSON.stringify([target.kind, target.id]), target]));
  for (const target of unique.values()) {
    try {
      if (target.kind === "side-chat") clearComposerDraftState(`side-chat:${key}:${target.id}`, scope);
      else if (identity) {
        const engine = engineNamespaceKey({ owner_user_id: identity.owner, connection_id: identity.connectionId, product_id: identity.productId });
        appStorage.removeItem(`anywhere.file-viewer.tabs:${JSON.stringify([identity.owner, engine, identity.sessionId, `${key}:${target.id}`])}`);
      }
    } catch (error) { pending.push(target); errors.push(error); }
  }
  return { pending, errors };
}

function storeCleanupResult(key: string, board: WorkbenchState, targets: readonly WorkbenchCleanupTarget[], removeEmpty: boolean): unknown[] {
  const { pending, errors } = clearLocalResourceTargets(key, targets);
  const { pendingResourceCleanup: _previous, ...base } = board;
  const next: WorkbenchState = { ...base, ...(pending.length ? { pendingResourceCleanup: pending } : {}) };
  boards.set(key, next);
  try {
    if (removeEmpty && !pending.length) appStorage.removeItem(`anywhere.workbench.v1.${key}`);
    else if (appStorage.setItemDurable(`anywhere.workbench.v1.${key}`, serializeWorkbench(next)).status !== "persisted") throw new Error("WORKBENCH_LAYOUT_CLEANUP_FAILED");
    failedReads.delete(key);
    resourceCleanupFences.delete(key);
  } catch (error) {
    failedReads.add(key);
    resourceCleanupFences.set(key, { closeAll: removeEmpty, targets: [...targets] });
    errors.push(error);
  }
  return errors;
}

onSessionResourcesClosed(closure => {
  if (closure.generation !== userScopeVersion()) return;
  const closed = new Set([...closure.sessionIds, ...closure.deletedSessionIds]);
  const deleted = new Set(closure.deletedSessionIds);
  const keys = new Set(boards.keys());
  for (const namespace of closure.namespaces) for (const id of closed) {
    keys.add(JSON.stringify([closure.owner, namespace.connection_id, namespace.product_id, id]));
  }
  const errors: unknown[] = [];
  for (const key of keys) {
    const identity = workbenchIdentity(key);
    if (identity?.owner !== closure.owner) continue;
    const closeWholeBoard = closed.has(identity.sessionId);
    let board = boards.get(key), canonical: WorkbenchState | undefined;
    if (!board || failedReads.has(key)) {
      try { canonical = parseWorkbench(appStorage.getItem(`anywhere.workbench.v1.${key}`)) ?? undefined; }
      catch (error) {
        if (closeWholeBoard) {
          failedReads.add(key);
          resourceCleanupFences.set(key, { closeAll: true, targets: [...(board?.pendingResourceCleanup ?? [])] });
          boards.set(key, { panels: [], activeId: "" });
          errors.push(error);
          continue;
        }
      }
    }
    const allPanels = [...(board?.panels ?? []), ...(canonical?.panels ?? [])];
    board ??= canonical;
    const removed = allPanels.filter(panel => closeWholeBoard
      || panel.kind === "side-chat" && !!panel.sessionId && deleted.has(panel.sessionId));
    const targets: WorkbenchCleanupTarget[] = [...(board?.pendingResourceCleanup ?? []), ...(canonical?.pendingResourceCleanup ?? [])];
    for (const panel of removed) if (panel.kind === "side-chat" || panel.kind === "files") targets.push({ id: panel.id, kind: panel.kind });
    if (!closeWholeBoard && !removed.length && !targets.length) continue;
    const next: WorkbenchState = closeWholeBoard ? { panels: [], activeId: "" } : removed.reduce(
      (state, panel) => closeWorkbenchPanel(state, panel.id), board ?? { panels: [], activeId: "" },
    );
    errors.push(...storeCleanupResult(key, next, targets, closeWholeBoard));
  }
  if (errors.length) throw new AggregateError(errors, "WORKBENCH_RESOURCE_CLEANUP_FAILED");
});

/** Account + engine + product session is supplied by the authorized route, never a URL alone.
 *
 * `resolveDevice` lets the host heal a restored file panel whose device is not a product device (see
 * `healWorkbenchDevices`). It is consulted only when a board is read back; it never runs on live edits.
 * `directoryReady` reports whether the device directory is authoritative yet. A board read before it is ready is read
 * again once it becomes ready, so a stale device is healed on the first launch without waiting for a session switch. */
export function useWorkbenchPanels(scope: () => string | null, options: { resolveDevice?: (deviceId: string) => string | null; directoryReady?: () => boolean } = {}) {
  const currentScope = shallowRef<string | null>(null);
  const empty: WorkbenchState = { panels: [], activeId: "" };
  const state = computed(() => currentScope.value ? boards.get(currentScope.value) ?? empty : empty);
  const panels = computed(() => state.value.panels);
  const activeId = computed({
    get: () => state.value.activeId,
    set: (id: string) => {
      if (id && !panels.value.some(panel => panel.id === id)) return;
      update({ ...cancelWorkbenchRestore(state.value), activeId: id });
    },
  });
  function update(next: WorkbenchState) {
    const key = currentScope.value;
    if (!key || key !== scope() || !boards.has(key)) return;
    const previous = boards.get(key);
    const activeViewer = next.panels.find(panel => panel.id === next.activeId && panel.kind === "files");
    const previousViewer = previous?.panels.find(panel => panel.id === previous.activeId && panel.kind === "files");
    const viewerIds = new Set(next.panels.filter(panel => panel.kind === "files").map(panel => panel.id));
    const history = [...new Set([activeViewer?.id, previousViewer?.id, ...(next.fileViewerHistory ?? previous?.fileViewerHistory ?? [])])]
      .filter((id): id is string => !!id && viewerIds.has(id));
    const { fileViewerHistory: _previousHistory, ...base } = next;
    const current: WorkbenchState = { ...base, ...(history.length ? { fileViewerHistory: history } : {}) };
    boards.set(key, current);
    if (!failedReads.has(key)) appStorage.setItem(`anywhere.workbench.v1.${key}`, serializeWorkbench(current));
  }
  function readBoard(key: string): boolean {
    const ownerVersion = userScopeVersion();
    const current = () => ownerVersion === userScopeVersion() && scope() === key;
    try {
      let saved = parseWorkbench(appStorage.getItem(`anywhere.workbench.v1.${key}`));
      if (!current()) return false;
      const fence = resourceCleanupFences.get(key);
      if (fence) {
        const targets = [...fence.targets, ...(saved?.pendingResourceCleanup ?? [])];
        if (fence.closeAll) for (const panel of saved?.panels ?? []) {
          if (panel.kind === "side-chat" || panel.kind === "files") targets.push({ id: panel.id, kind: panel.kind });
        }
        const next: WorkbenchState = fence.closeAll ? { panels: [], activeId: "" } : fence.targets.reduce(
          (state, target) => closeWorkbenchPanel(state, target.id), saved ?? { panels: [], activeId: "" },
        );
        const errors = storeCleanupResult(key, next, targets, fence.closeAll);
        if (errors.length) throw new AggregateError(errors, "WORKBENCH_RESOURCE_CLEANUP_FAILED");
        saved = boards.get(key) ?? null;
      } else if (saved?.pendingResourceCleanup?.length) {
        const errors = storeCleanupResult(key, saved, saved.pendingResourceCleanup, !saved.panels.length);
        if (errors.length) throw new AggregateError(errors, "WORKBENCH_RESOURCE_CLEANUP_FAILED");
        saved = boards.get(key) ?? null;
      }
      const restored: WorkbenchState = saved ?? { panels: [], activeId: "" };
      const healed = options.resolveDevice ? healWorkbenchDevices(restored, options.resolveDevice) : restored;
      boards.set(key, healed);
      failedReads.delete(key);
      // Persist the correction so the stale record is gone for good; an untouched board is not rewritten on read.
      if (healed !== restored) appStorage.setItem(`anywhere.workbench.v1.${key}`, serializeWorkbench(healed));
      return true;
    } catch {
      if (!current()) return false;
      failedReads.add(key);
      if (!boards.has(key)) boards.set(key, { panels: [], activeId: "" });
      return false;
    }
  }
  watch(scope, key => {
    if (!key) { currentScope.value = null; return; }
    const ownerVersion = userScopeVersion();
    // Prepare canonical state or its failed-read fence before synchronous consumers can see this key.
    if (!boards.has(key) || boards.get(key)?.pendingResourceCleanup?.length) readBoard(key);
    if (ownerVersion === userScopeVersion() && scope() === key && boards.has(key)) currentScope.value = key;
  }, { immediate: true, flush: "sync" });
  if (options.resolveDevice && options.directoryReady) {
    // Heal once the directory can judge device ids; the first read may have happened while it was still empty.
    // This corrects the board that is already in memory instead of re-reading storage: an in-memory board can hold
    // state storage deliberately does not persist yet (a bootstrap New tab awaiting a saved browser page), and
    // replacing it with the stored copy would drop that panel and make the host collapse the whole workbench.
    watch(options.directoryReady, (ready, was) => {
      const key = currentScope.value;
      if (!ready || was || !key || scope() !== key || !boards.has(key)) return;
      const current = boards.get(key)!;
      const healed = healWorkbenchDevices(current, options.resolveDevice!);
      if (healed !== current) update(healed);
    }, { flush: "sync" });
  }
  const stopReset = onUserScopeReset(() => { currentScope.value = null; });
  onScopeDispose(stopReset);
  return {
    panels, activeId, scope: currentScope,
    ensurePanel() {
      const next = ensureWorkbenchPanel(state.value, crypto.randomUUID());
      if (next !== state.value) update(next);
    },
    cancelRestore() {
      const next = cancelWorkbenchRestore(state.value);
      if (next !== state.value) update(next);
    },
    /** Explicit recovery re-reads canonical state; failed retries never permit persistence. */
    reload() {
      const key = currentScope.value;
      return !!key && key === scope() && readBoard(key);
    },
    open(content: WorkbenchPanelContent, options: { duplicate?: boolean; activate?: boolean; title?: string; replaceId?: string } = {}) {
      const next = openWorkbenchPanel(state.value, content, crypto.randomUUID(), options);
      update(next);
      return next.panels.find(panel => options.activate === false
        ? panel.id === next.panels[next.panels.length - 1]?.id : panel.id === next.activeId);
    },
    /** External file intent: current viewer, then this scope's MRU viewer, otherwise a fresh instance. */
    openFile(target?: WorkbenchFileTarget, options: { location?: WorkbenchFileTarget } = {}) {
      if (!currentScope.value) return;
      const active = panels.value.find(panel => panel.id === activeId.value);
      const viewer = active?.kind === "files" ? active
        : (state.value.fileViewerHistory ?? []).map(id => panels.value.find(panel => panel.id === id && panel.kind === "files")).find(Boolean)
          ?? panels.value.find(panel => panel.kind === "files");
      const fileOpenRequestId = target ? `${fileOpenRuntimeId}:${++fileOpenSequence}` : undefined;
      if (viewer?.kind === "files") {
        const next = { ...viewer, ...(target ? { target: { ...target }, openRequestId: fileOpenRequestId } : {}) };
        update({ ...cancelWorkbenchRestore(state.value), activeId: viewer.id, panels: panels.value.map(panel => panel.id === viewer.id ? next : panel) });
        return next;
      }
      const replaceId = active?.kind === "new" ? active.id : undefined;
      const next = openWorkbenchPanel(state.value, { kind: "files",
        ...(target ? { target: { ...target }, openRequestId: fileOpenRequestId } : {}),
        ...(options.location ? { location: { ...options.location } } : {}),
      }, crypto.randomUUID(), { replaceId });
      update(next);
      return next.panels.find(panel => panel.id === next.activeId);
    },
    location(id: string, location: WorkbenchFileTarget) {
      if (!location.deviceId || !location.path || !panels.value.some(panel => panel.id === id && panel.kind === "files")) return;
      update({ ...state.value, panels: panels.value.map(panel => panel.id === id && panel.kind === "files" ? { ...panel, location: { ...location, isDir: true } } : panel) });
    },
    bindSideChat(id: string, binding: WorkbenchSideChatBinding) {
      const next = bindWorkbenchSideChat(state.value, id, binding);
      if (next !== state.value) update(next);
    },
    /** List/detail selection belongs to this existing panel; it never opens or activates a tab. */
    focusSubagent(id: string, target: SubagentTarget | null) {
      const panel = panels.value.find(item => item.id === id);
      if (panel?.kind !== "subagents") return;
      const focus = target && (target.childAgentId || target.toolCallId)
        ? { childAgentId: target.childAgentId, toolCallId: target.toolCallId } : undefined;
      if (panel.focus?.childAgentId === focus?.childAgentId && panel.focus?.toolCallId === focus?.toolCallId) return;
      const { focus: _previous, ...base } = panel;
      update({ ...state.value, panels: panels.value.map(item => item.id === id ? { ...base, ...(focus ? { focus } : {}) } : item) });
    },
    move(sourceId: string, targetId: string) { update(moveWorkbenchPanel(state.value, sourceId, targetId)); },
    close(id: string) { update(closeWorkbenchPanel(state.value, id)); },
    title(id: string, title: string) {
      if (!panels.value.some(panel => panel.id === id && !panel.customTitle && panel.title !== title)) return;
      update({ ...state.value, panels: panels.value.map(panel => panel.id === id ? { ...panel, title } : panel) });
    },
    rename(id: string, title: string) {
      const customTitle = title.trim();
      if (!customTitle || !panels.value.some(panel => panel.id === id)) return;
      update({ ...cancelWorkbenchRestore(state.value), panels: panels.value.map(panel => panel.id === id ? { ...panel, customTitle } : panel) });
    },
  };
}
