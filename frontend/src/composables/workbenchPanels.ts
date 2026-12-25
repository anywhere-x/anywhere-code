import type { SubagentTarget } from "../components/chat/subagentView";
import type { ProcessFocusRequest } from "../components/chat/ProcessesDockPanel.vue";
import type { SideChatSourceAnchorDTO } from "../../../contracts/side-chat";
import { parseSideChatSourceAnchor } from "./sideChatSource";

export interface WorkbenchFileTarget { deviceId: string; path: string; isDir?: boolean }
export interface WorkbenchSideChatBinding { sessionId: string; agentId: string; sourceAnchor?: SideChatSourceAnchorDTO }
export type WorkbenchPanelContent =
  | { kind: "new" }
  | { kind: "files"; target?: WorkbenchFileTarget; openRequestId?: string; location?: WorkbenchFileTarget }
  | { kind: "subagents"; focus?: SubagentTarget }
  | { kind: "processes"; focus?: ProcessFocusRequest }
  | { kind: "terminal" }
  | { kind: "side-chat"; sourceSessionId: string; sourceAgentId: string; sessionId?: string; agentId?: string; sourceAnchor?: SideChatSourceAnchorDTO }
  | { kind: "browser"; tabId: string; guestId: string };
export type WorkbenchPanel = WorkbenchPanelContent & { id: string; title?: string; customTitle?: string };
export interface BrowserPanelLayout { id: string; tabId: string; customTitle?: string }
export interface WorkbenchCleanupTarget { id: string; kind: "side-chat" | "files" }
export interface WorkbenchState {
  panels: WorkbenchPanel[];
  /** Durable local cleanup receipts. These targets are never rendered as resource tabs. */
  pendingResourceCleanup?: WorkbenchCleanupTarget[];
  activeId: string;
  fileViewerHistory?: string[];
  /** Inert UI metadata; only a matching live Main tab can materialize a browser panel. */
  browserLayout?: BrowserPanelLayout[];
  panelOrder?: string[];
  /** A saved browser preference is inert until Main confirms its logical tab. */
  pendingBrowserActiveId?: string;
  /** Only an automatically generated, untouched New tab can be removed during restoration. */
  bootstrapPanelId?: string;
}

/** File viewers own their inner file tabs; current targets are intents, not outer resource identity. */
export function workbenchResourceKey(panel: WorkbenchPanelContent): string | null {
  switch (panel.kind) {
    case "subagents": return "subagents";
    case "processes": return "processes";
    case "browser": return JSON.stringify(["browser", panel.tabId]);
    case "files":
    case "new":
    case "side-chat":
    case "terminal": return null;
  }
}

/** Explicit user intent supersedes a pending saved selection and promotes any visible fallback to a real choice. */
export function cancelWorkbenchRestore(state: WorkbenchState): WorkbenchState {
  if (!state.pendingBrowserActiveId && !state.bootstrapPanelId) return state;
  const { pendingBrowserActiveId: _pending, bootstrapPanelId: _bootstrap, ...current } = state;
  return current;
}

/** Device self-healing for a restored layout.
 *
 * A file panel's `target.deviceId` / `location.deviceId` can name a device the product directory does not know. The known
 * case is the engine's internal local identity (`engine-local-<sha256>`), which older engines stamped onto tool results and
 * which the product then persisted when the user opened such a file. That id is not a product device, so every restore
 * replayed an unusable panel.
 *
 * `resolveDevice` returns the replacement id, or null when the original must be kept. The caller owns the decision of
 * whether the directory is authoritative: it must return null while the directory is still loading, otherwise a legitimate
 * not-yet-listed remote device would be rewritten. Returns the same object when nothing changed, so no write happens then. */
export function healWorkbenchDevices(
  state: WorkbenchState,
  resolveDevice: (deviceId: string) => string | null,
): WorkbenchState {
  const heal = (target: WorkbenchFileTarget): WorkbenchFileTarget => {
    const replacement = target.deviceId ? resolveDevice(target.deviceId) : null;
    return replacement && replacement !== target.deviceId ? { ...target, deviceId: replacement } : target;
  };
  let changed = false;
  const panels = state.panels.map(panel => {
    if (panel.kind !== "files" || (!panel.target && !panel.location)) return panel;
    const target = panel.target ? heal(panel.target) : undefined;
    const location = panel.location ? heal(panel.location) : undefined;
    if (target === panel.target && location === panel.location) return panel;
    changed = true;
    return { ...panel, ...(target ? { target } : {}), ...(location ? { location } : {}) };
  });
  return changed ? { ...state, panels } : state;
}

/** Automatic empty-state preparation is not a new user selection. */
export function ensureWorkbenchPanel(state: WorkbenchState, id: string): WorkbenchState {
  if (!state.panels.length) return { ...state, panels: [{ kind: "new", id }], activeId: id,
    ...(state.pendingBrowserActiveId ? { bootstrapPanelId: id } : {}),
  };
  return state.activeId ? state : { ...state, activeId: state.panels[0]!.id };
}

/** Resource links reuse stable identity; launcher actions may replace only their own New tab. */
export function openWorkbenchPanel(
  state: WorkbenchState, content: WorkbenchPanelContent, id: string,
  options: { duplicate?: boolean; activate?: boolean; title?: string; replaceId?: string } = {},
): WorkbenchState {
  const key = workbenchResourceKey(content);
  const singleton = content.kind === "subagents" || content.kind === "processes";
  const existing = (singleton || !options.duplicate) && key !== null
    ? state.panels.find(panel => workbenchResourceKey(panel) === key) : undefined;
  const replacement = state.panels.find(panel => panel.id === options.replaceId && panel.kind === "new");
  if (options.replaceId && !replacement) return state;
  const saved = content.kind === "browser" && !existing
    ? state.browserLayout?.find(item => item.tabId === content.tabId && !state.panels.some(panel => panel.id === item.id)) : undefined;
  const selectedId = existing?.id ?? replacement?.id ?? saved?.id ?? id;
  // Singleton reuse keeps its own label. A fresh browser may already have arrived through
  // Main's passive projection before its originating New tab is converted.
  const customTitle = existing
    ? existing.customTitle ?? (singleton ? undefined : replacement?.customTitle)
    : replacement?.customTitle ?? saved?.customTitle;
  // Navigation carries identity only. Rich dispatch requests may arrive structurally, but their
  // historical status/name/result must never become the detail's source of truth or durable data.
  const currentContent = content.kind === "subagents"
    ? { kind: content.kind, ...(content.focus ? { focus: {
      childAgentId: content.focus.childAgentId, toolCallId: content.focus.toolCallId,
    } } : {}) } : content;
  const panel: WorkbenchPanel = { ...currentContent, id: selectedId, title: options.title ?? existing?.title,
    ...(customTitle ? { customTitle } : {}),
  };
  let panels = existing
    ? state.panels.filter(item => item.id !== replacement?.id).map(item => item.id === selectedId ? panel : item)
    : replacement ? state.panels.map(item => item.id === replacement.id ? panel : item) : [...state.panels, panel];
  if (saved && !replacement && state.panelOrder) {
    const ranks = new Map(state.panelOrder.map((value, index) => [value, index]));
    panels = [...panels].sort((a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity));
  }
  if (options.activate === false && content.kind === "browser" && state.pendingBrowserActiveId === selectedId) {
    return { ...cancelWorkbenchRestore(state),
      panels: panels.filter(item => item.id !== state.bootstrapPanelId || item.kind !== "new"), activeId: selectedId,
    };
  }
  const current = options.activate === false ? state : cancelWorkbenchRestore(state);
  return { ...current, panels, activeId: options.activate === false ? state.activeId : selectedId };
}

/** Bind creation once without replacing the tab, its order, or its UI name. */
export function bindWorkbenchSideChat(state: WorkbenchState, id: string, binding: WorkbenchSideChatBinding): WorkbenchState {
  const panel = state.panels.find(item => item.id === id);
  if (panel?.kind !== "side-chat" || !binding.sessionId || !binding.agentId
    || binding.sessionId === panel.sourceSessionId
    || (panel.sessionId && (panel.sessionId !== binding.sessionId || panel.agentId !== binding.agentId))) return state;
  const anchor = parseSideChatSourceAnchor(binding.sourceAnchor);
  const sourceAnchor = anchor?.session_id === panel.sourceSessionId && anchor.agent_id === panel.sourceAgentId
    ? anchor : panel.sourceAnchor;
  if (panel.sessionId === binding.sessionId && panel.agentId === binding.agentId
    && JSON.stringify(panel.sourceAnchor) === JSON.stringify(sourceAnchor)) return state;
  return { ...state, panels: state.panels.map(item => item.id === id
    ? { ...panel, sessionId: binding.sessionId, agentId: binding.agentId, ...(sourceAnchor ? { sourceAnchor } : {}) }
    : item) };
}

export function closeWorkbenchPanel(state: WorkbenchState, id: string): WorkbenchState {
  const index = state.panels.findIndex(panel => panel.id === id);
  if (index < 0) return state;
  const panels = state.panels.filter(panel => panel.id !== id);
  return {
    ...cancelWorkbenchRestore(state), panels,
    activeId: state.activeId === id ? panels[Math.min(index, panels.length - 1)]?.id ?? "" : state.activeId,
    ...(state.browserLayout ? { browserLayout: state.browserLayout.filter(item => item.id !== id) } : {}),
    ...(state.panelOrder ? { panelOrder: state.panelOrder.filter(item => item !== id) } : {}),
  };
}

/** Move only ordered identities; objects, selection and resource lifetimes remain unchanged. */
export function moveWorkbenchPanel(state: WorkbenchState, sourceId: string, targetId: string): WorkbenchState {
  const from = state.panels.findIndex(panel => panel.id === sourceId);
  const to = state.panels.findIndex(panel => panel.id === targetId);
  if (from < 0 || to < 0 || from === to) return state;
  const panels = [...state.panels];
  const [panel] = panels.splice(from, 1);
  panels.splice(to, 0, panel!);
  const ids = panels.map(item => item.id);
  return { ...cancelWorkbenchRestore(state), panels, panelOrder: [...ids, ...(state.panelOrder ?? []).filter(id => !ids.includes(id))] };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function fileTarget(value: unknown): WorkbenchFileTarget | undefined {
  const raw = record(value);
  return raw && typeof raw.deviceId === "string" && raw.deviceId && typeof raw.path === "string" && raw.path
    ? { deviceId: raw.deviceId, path: raw.path, ...(raw.isDir === true ? { isDir: true } : {}) } : undefined;
}

/** Store UI locators and layout. Browser URLs/guests and old file-open commands are not restored as facts. */
export function serializeWorkbench(state: WorkbenchState): string {
  const browserLayout = new Map((state.browserLayout ?? []).map(item => [item.tabId, item]));
  for (const panel of state.panels) if (panel.kind === "browser") {
    browserLayout.set(panel.tabId, { id: panel.id, tabId: panel.tabId, ...(panel.customTitle ? { customTitle: panel.customTitle } : {}) });
  }
  const bootstrapId = state.pendingBrowserActiveId ? state.bootstrapPanelId : undefined;
  const panels = state.panels.filter(panel => panel.kind !== "browser" && panel.id !== bootstrapId).map(panel => {
    if (panel.kind === "files") {
      const { openRequestId: _openRequestId, ...viewer } = panel;
      return viewer;
    }
    if (panel.kind === "subagents" && panel.focus) {
      return { id: panel.id, kind: panel.kind, title: panel.title, customTitle: panel.customTitle, focus: {
        childAgentId: panel.focus.childAgentId, toolCallId: panel.focus.toolCallId,
      } };
    }
    if (panel.kind === "processes" && panel.focus) {
      const process = panel.focus.process;
      return { id: panel.id, kind: panel.kind, title: panel.title, customTitle: panel.customTitle, focus: { seq: 0, process: {
        agent_id: process.agent_id, device_id: process.device_id, process_id: process.process_id,
        call_id: process.call_id, description: process.description, state: "unknown",
      } } };
    }
    return panel;
  });
  const order = [...new Set([...(state.panelOrder ?? []), ...state.panels.map(panel => panel.id)])].filter(id => id !== bootstrapId);
  return JSON.stringify({ version: 1, panels, activeId: state.pendingBrowserActiveId ?? state.activeId,
    ...(state.pendingResourceCleanup?.length ? { pendingResourceCleanup: state.pendingResourceCleanup } : {}),
    ...(state.fileViewerHistory?.length ? { fileViewerHistory: state.fileViewerHistory } : {}),
    ...(browserLayout.size ? { browserLayout: [...browserLayout.values()], panelOrder: order } : state.panelOrder ? { panelOrder: order } : {}),
  });
}

export function parseWorkbench(raw: string | null): WorkbenchState | null {
  if (!raw) return null;
  try {
    const parsed = record(JSON.parse(raw));
    if (parsed?.version !== 1 || !Array.isArray(parsed.panels)) return null;
    const panels: WorkbenchPanel[] = [];
    const ids = new Set<string>();
    for (const value of parsed.panels) {
      const item = record(value);
      if (!item || typeof item.id !== "string" || !item.id || ids.has(item.id)) continue;
      const base = { id: item.id, ...(typeof item.title === "string" ? { title: item.title } : {}),
        ...(typeof item.customTitle === "string" && item.customTitle.trim() ? { customTitle: item.customTitle.trim() } : {}),
      };
      let panel: WorkbenchPanel | undefined;
      if (item.kind === "files") {
        const target = fileTarget(item.target), location = fileTarget(item.location);
        if ((item.target !== undefined && !target) || (item.location !== undefined && !location)) continue;
        panel = { ...base, kind: "files", ...(target ? { target } : {}), ...(location ? { location } : {}) };
      } else if (item.kind === "terminal" || item.kind === "new") panel = { ...base, kind: item.kind };
      else if (item.kind === "side-chat") {
        if (typeof item.sourceSessionId !== "string" || !item.sourceSessionId
          || typeof item.sourceAgentId !== "string" || !item.sourceAgentId) continue;
        const bound = typeof item.sessionId === "string" && !!item.sessionId
          && typeof item.agentId === "string" && !!item.agentId && item.sessionId !== item.sourceSessionId;
        if ((item.sessionId !== undefined || item.agentId !== undefined) && !bound) continue;
        const anchor = parseSideChatSourceAnchor(item.sourceAnchor);
        const sourceAnchor = anchor?.session_id === item.sourceSessionId && anchor.agent_id === item.sourceAgentId ? anchor : undefined;
        panel = { ...base, kind: "side-chat", sourceSessionId: item.sourceSessionId, sourceAgentId: item.sourceAgentId,
          ...(bound ? { sessionId: item.sessionId as string, agentId: item.agentId as string } : {}),
          ...(sourceAnchor ? { sourceAnchor } : {}),
        };
      }
      else if (item.kind === "subagents") {
        const focus = record(item.focus);
        if (!focus) panel = { ...base, kind: "subagents" };
        else if (typeof focus.childAgentId === "string" && typeof focus.toolCallId === "string"
          && (focus.childAgentId || focus.toolCallId)) {
          // Older records contain entry display facts. Adopt only their stable locator.
          panel = { ...base, kind: "subagents", focus: {
            childAgentId: focus.childAgentId, toolCallId: focus.toolCallId,
          } };
        }
      } else if (item.kind === "processes") {
        const focus = record(item.focus), process = record(focus?.process);
        if (!focus) panel = { ...base, kind: "processes" };
        else if (process && typeof process.agent_id === "string" && typeof process.device_id === "string"
          && typeof process.process_id === "string" && typeof process.call_id === "string") {
          panel = { ...base, kind: "processes", focus: { seq: 0, process: {
            agent_id: process.agent_id, device_id: process.device_id, process_id: process.process_id,
            call_id: process.call_id, description: typeof process.description === "string" ? process.description : "", state: "unknown", started_at: null,
          } } };
        }
      }
      if (panel) {
        if ((panel.kind === "subagents" || panel.kind === "processes") && panels.some(existing => existing.kind === panel.kind)) continue;
        panels.push(panel); ids.add(panel.id);
      }
    }
    const activeId = typeof parsed.activeId === "string" && ids.has(parsed.activeId) ? parsed.activeId : panels[0]?.id ?? "";
    const pendingResourceCleanup: WorkbenchCleanupTarget[] = [];
    if (Array.isArray(parsed.pendingResourceCleanup)) for (const value of parsed.pendingResourceCleanup) {
      const target = record(value);
      if (!target || typeof target.id !== "string" || !target.id || (target.kind !== "side-chat" && target.kind !== "files")
        || pendingResourceCleanup.some(item => item.id === target.id && item.kind === target.kind)) continue;
      pendingResourceCleanup.push({ id: target.id, kind: target.kind });
    }
    const viewerIds = new Set(panels.filter(panel => panel.kind === "files").map(panel => panel.id));
    const history = Array.isArray(parsed.fileViewerHistory)
      ? [...new Set(parsed.fileViewerHistory.filter((id): id is string => typeof id === "string" && viewerIds.has(id)))] : [];
    const browserLayout: BrowserPanelLayout[] = [];
    const tabs = new Set<string>();
    if (Array.isArray(parsed.browserLayout)) for (const value of parsed.browserLayout) {
      const item = record(value);
      if (!item || typeof item.id !== "string" || !item.id || ids.has(item.id) || typeof item.tabId !== "string" || !item.tabId || tabs.has(item.tabId)) continue;
      browserLayout.push({ id: item.id, tabId: item.tabId, ...(typeof item.customTitle === "string" && item.customTitle.trim() ? { customTitle: item.customTitle.trim() } : {}) });
      ids.add(item.id); tabs.add(item.tabId);
    }
    const order = Array.isArray(parsed.panelOrder)
      ? [...new Set(parsed.panelOrder.filter((id): id is string => typeof id === "string" && ids.has(id)))] : [];
    const pendingBrowserActiveId = typeof parsed.activeId === "string" && browserLayout.some(item => item.id === parsed.activeId)
      ? parsed.activeId : undefined;
    return { panels, activeId, ...(history.length ? { fileViewerHistory: history } : {}),
      ...(pendingResourceCleanup.length ? { pendingResourceCleanup } : {}),
      ...(browserLayout.length ? { browserLayout } : {}), ...(order.length ? { panelOrder: order } : {}),
      ...(pendingBrowserActiveId ? { pendingBrowserActiveId } : {}),
    };
  } catch { return null; }
}
