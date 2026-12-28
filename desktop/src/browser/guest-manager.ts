import { browserDiagnostic } from "./diagnostic";
import { randomUUID } from "node:crypto";
import type { BrowserWindow, WebContents } from "electron";
import { createBrowserOps, type BrowserOps } from "./ops";
import {
  isNavigableUrl,
  NAVIGABLE_URL_ERROR,
  normalizeNavigableInput,
} from "./navigableUrl";
import {
  installGuestSecurity,
  type GuestSecurityCallbacks,
  type WebviewGuestIntentIdentity,
} from "./webview-guest-security";
import { isBenignBrowserTeardownError } from "./teardown";

export interface BrowserUserScope { userId: string | null; scopeId: string }

export interface BrowserTab {
  /** Product session owner, never inferred from the opaque guest key. */
  sessionId: string;
  tabId: string;
  guestId: string;
  url: string;
  title: string;
  /** Main-observed page favicon; renderer falls back when it cannot load this value. */
  favicon: string | null;
  status?: "handoff" | "deliverable";
}

export interface BrowserGuestIntent extends WebviewGuestIntentIdentity {
  scopeId: string;
  /** sessionId inherited above is an opaque guest key at this layer. */
  productSessionId: string;
  tabId: string;
  guestId: string;
  src: "about:blank";
}

export interface BrowserGuestAttachRequest {
  sessionId: string;
  generation: number;
  partition: string;
  webContentsId: number;
}

export interface BrowserGuestReady {
  sessionId: string;
  generation: number;
  webContentsId: number;
  ready: true;
}

export interface BrowserGuestDetached {
  sessionId: string;
  generation: number;
  unloadAllowed: true;
}

export type BrowserGuestControl = "back" | "forward" | "reload" | "devtools";

export interface BrowserGuestViewportSize {
  width: number;
  height: number;
}

export interface BrowserGuestSurfaceLease {
  sessionId: string;
  generation: number;
  leaseId: string;
  requestId: number;
  kind: "preview" | "agent";
  viewport: BrowserGuestViewportSize;
  persistent?: boolean;
}

export interface BrowserGuestPreviewFrame {
  type: "frame";
  sessionId: string;
  generation: number;
  leaseId: string;
  kind: "preview";
  frame: {
    data: string;
    timestamp: number;
    width: number;
    height: number;
  };
}

export interface BrowserGuestSurfaceStable {
  sessionId: string;
  generation: number;
  requestId: number;
  leaseId: string | null;
  kind: "panel" | "preview" | "agent";
  /** Only a user changing the viewport control may take over a persistent Agent size. */
  takeover?: boolean;
  viewport: BrowserGuestViewportSize;
}

export interface BrowserGuestLifetimeEvent {
  type: "scope-changed" | "session-destroyed" | "session-suspended" | "session-restored";
  sessionId?: string;
}
interface BrowserSessionLifecycle {
  state: "active" | "suspended" | "deleted";
  cleanup?: Promise<void>;
}

export interface ManualBrowserDnsFailure {
  code: "ERR_NAME_NOT_RESOLVED";
  url: string;
  failedHostname?: string;
}

export interface BrowserGuestState {
  sessionId: string;
  generation: number;
  url: string;
  title: string;
  favicon: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  crashed: boolean;
  loadError: string | null;
  manualDnsFailure: ManualBrowserDnsFailure | null;
  devtools: boolean;
}

export interface BrowserGuestCapture {
  sessionId: string;
  generation: number;
  dataBase64: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  /** Logical guest viewport captured before the image was resized to maxEdge. */
  viewport: BrowserGuestViewportSize;
}

export type BrowserGuestEvent = { scopeId: string } & (
  | { type: "tab-focus"; sessionId: string; tabId: string }
  | { type: "guest-intent"; sessionId: string; intent: BrowserGuestIntent }
  | { type: "state"; sessionId: string; state: BrowserGuestState }
  | {
      type: "destroyed";
      sessionId: string;
      generation?: number;
      reason?: "manual" | "session" | "auto-idle";
    }
  | { type: "download"; sessionId: string; filename: string; savedTo: string }
  | { type: "download-intercepted"; sessionId: string; filename: string; url: string }
  | {
      type: "navigation-blocked";
      sessionId: string;
      url: string;
      pattern: string;
      cause?: "document";
    }
  | BrowserGuestPreviewFrame
  | {
      type: "guest-surface-request";
      sessionId: string;
      request: BrowserGuestSurfaceLease;
    }
  | {
      type: "guest-surface-release";
      sessionId: string;
      generation: number;
      leaseId: string;
      requestId: number;
    }
 );

class PreviewCancelledError extends Error {
  constructor() { super("Preview cancelled"); }
}

interface PreviewLease extends BrowserGuestSurfaceLease {
  kind: "preview";
  opts: { maxEdge: number; quality: number };
  stopped: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

interface SurfaceWaiter {
  lease: BrowserGuestSurfaceLease;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CaptureJob<T = unknown> {
  priority: "agent" | "preview";
  run: () => Promise<T>;
  signal?: AbortSignal;
  started?: boolean;
  onAbort?: () => void;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

type GuestPhase = "intent" | "will-attached" | "observed" | "attaching" | "ready" | "retiring";

interface GuestEntry extends BrowserGuestIntent {
  phase: GuestPhase;
  host: WebContents;
  guest?: WebContents;
  ops?: BrowserOps;
  queue: Promise<unknown>;
  /** Physical loss cancels queue receipts even when a native/CDP call never settles. */
  physicalLifetime: AbortController;
  retirement?: Promise<void>;
  pendingOps: number;
  captureJobs: CaptureJob<any>[];
  captureRunning: boolean;
  captureIdleWaiters: Array<() => void>;
  preview?: PreviewLease;
  previewRequest?: AbortController;
  previewStarting?: Promise<BrowserGuestSurfaceLease | null>;
  capturePriority?: "agent" | "preview";
  surfaceRequestId: number;
  surfaceWaiter?: SurfaceWaiter;
  stableSurface?: BrowserGuestSurfaceStable;
  persistentSurface?: BrowserGuestSurfaceLease;
  readyWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }>;
  lastUrl: string;
  /** A replacement's bootstrap blank is not a new logical document while restoration is pending. */
  restoringUrl?: string;
  /** Explicit new-tab destination, retained only until its first real document is observed. */
  pendingInitialUrl?: string;
  title: string;
  favicon: string | null;
  /** Favicon events have no document URL; only accept them after the current main-frame navigation commits. */
  documentCommitted: boolean;
  documentUrl: string | null;
  loading: boolean;
  loadError: string | null;
  manualDnsFailure: ManualBrowserDnsFailure | null;
  latestManualNavigation?: symbol;
  manualNavigationActive?: boolean;
  crashed: boolean;
  lastActivity: number;
  panelActive: boolean;
}

export interface BrowserGuestManagerDeps {
  getMainWindow(): BrowserWindow | null;
  webContentsFromId(id: number): WebContents | null;
  createOps(wc: WebContents): BrowserOps;
  installSecurity(
    wc: WebContents,
    identity: WebviewGuestIntentIdentity,
    callbacks: GuestSecurityCallbacks,
  ): void;
  makePartition(sessionId: string, generation: number): string;
  partitionMatches(wc: WebContents, partition: string): boolean;
  emit(event: BrowserGuestEvent): void;
  setTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimer(timer: ReturnType<typeof setTimeout>): void;
}

function defaultDeps(getMainWindow: () => BrowserWindow | null): BrowserGuestManagerDeps {
  return {
    getMainWindow,
    webContentsFromId: (id) => {
      const { webContents } = require("electron") as typeof import("electron");
      return webContents.fromId(id) ?? null;
    },
    createOps: createBrowserOps,
    installSecurity: installGuestSecurity,
    makePartition: (sessionId, generation) =>
      `anywhere-browser-${sessionId}-${generation}-${randomUUID()}`,
    partitionMatches: (wc, partition) => {
      const { session } = require("electron") as typeof import("electron");
      return wc.session === session.fromPartition(partition);
    },
    emit: (event) => {
      const win = getMainWindow();
      if (
        win
        && !win.isDestroyed()
        && typeof win.webContents.send === "function"
      ) {
        win.webContents.send("anywhere:browser:event", event);
      }
    },
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: (timer) => clearTimeout(timer),
  };
}

function guestHost(wc: WebContents): WebContents | undefined {
  return (wc as WebContents & { hostWebContents?: WebContents }).hostWebContents;
}

const MAX_FAVICON_URL_LENGTH = 4096;
const MAX_FAVICON_DATA_LENGTH = 128 * 1024;
const SAFE_FAVICON_DATA = /^data:image\/(?:png|jpeg|jpg|gif|webp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/]+={0,2}$/i;

/** Keep page favicon facts bounded and exclude active content before crossing into renderer UI. */
export function normalizeBrowserFavicon(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const favicon = value.trim();
  if (!favicon || favicon.length > MAX_FAVICON_URL_LENGTH) return null;
  if (favicon.startsWith("data:")) {
    if (favicon.length > MAX_FAVICON_DATA_LENGTH || !SAFE_FAVICON_DATA.test(favicon)) return null;
    const comma = favicon.indexOf(",");
    const payload = favicon.slice(comma + 1).replace(/=+$/, "");
    if (!payload || payload.length * 3 / 4 > 96 * 1024) return null;
    return favicon;
  }
  try {
    const parsed = new URL(favicon);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * The single Main-side owner of webview guests. The renderer only keeps the DOM node mounted
 * stably; intent, generation, CDP, navigation, screenshots and retirement all converge here.
 */
export class BrowserGuestManager {
  private readonly deps: BrowserGuestManagerDeps;
  private readonly generations = new Map<string, number>();
  private readonly current = new Map<string, GuestEntry>();
  private readonly recoverUrls = new Map<string, string>();
  /** Survives guest generation replacement, but is cleared on tab close/account change. */
  private readonly tabs = new Map<string, { sessionId: string; tabId: string; guestId: string; status?: "handoff" | "deliverable" }>();
  private readonly lifetimeListeners = new Set<(event: BrowserGuestLifetimeEvent) => void>();
  /** Lifecycle tombstones survive account switches; only an authorized restore clears suspension. */
  private readonly sessionLifecycles = new Map<string, BrowserSessionLifecycle>();
  /** Retain historical ownership so account changes and earlier tab closes cannot hide old guest keys. */
  private readonly guestOwners = new Map<string, string>();
  /** Failed native closes remain reachable for cleanup retries after authority indexes are cleared. */
  private readonly sessionRetiringGuests = new Map<string, GuestEntry>();
  /** Archive/delete permanently retire physical guest keys, even after the product session is restored. */
  private readonly retiredGuestIds = new Set<string>();
  private readonly selectedTabs = new Map<string, string>();
  private readonly guestTabs = new Map<string, string>();
  private userScope: BrowserUserScope = { userId: null, scopeId: randomUUID() };
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly attachTimeoutMs = 8_000;
  private readonly surfaceTimeoutMs = 3_000;

  constructor(
    getMainWindow: () => BrowserWindow | null,
    deps?: Partial<BrowserGuestManagerDeps>,
  ) {
    this.deps = { ...defaultDeps(getMainWindow), ...deps };
  }

  scope(): BrowserUserScope { return { ...this.userScope }; }

  onLifetime(listener: (event: BrowserGuestLifetimeEvent) => void): () => void {
    this.lifetimeListeners.add(listener);
    return () => { this.lifetimeListeners.delete(listener); };
  }

  private emitLifetime(event: BrowserGuestLifetimeEvent): void {
    for (const listener of this.lifetimeListeners) listener(event);
  }

  assertScopeId(scopeId: unknown): void {
    if (!this.userScope.userId || scopeId !== this.userScope.scopeId) throw new Error("浏览器账号scope已失效");
  }

  assertUserScope(userId: string, scopeId?: string): { userId: string; scopeId: string } {
    if (!userId || userId !== this.userScope.userId || (scopeId !== undefined && scopeId !== this.userScope.scopeId)) throw new Error("浏览器调用账号已失效");
    return { userId, scopeId: this.userScope.scopeId };
  }

  async setUserScope(sender: WebContents, userId: string | null): Promise<BrowserUserScope> {
    this.assertMainSender(sender);
    if (this.userScope.userId === userId) return this.scope();
    const previous = [...this.current.values()];
    this.userScope = { userId, scopeId: randomUUID() };
    this.emitLifetime({ type: "scope-changed" });
    const scope = this.scope();
    // Fence the old commands first, then clear the authority index; retiring events only carry the old scope and can never impersonate a new account.
    const retiring = previous.map((entry) => this.retireEntry(entry));
    this.current.clear();
    this.recoverUrls.clear();
    this.tabs.clear();
    this.selectedTabs.clear();
    this.guestTabs.clear();
    for (const entry of previous) {
      entry.ops?.dispose();
      entry.ops = undefined;
      try { entry.guest?.close(); } catch { /* 已销毁。 */ }
    }
    await Promise.all(retiring);
    return scope;
  }

  private assertMainSender(sender: WebContents): BrowserWindow {
    const win = this.deps.getMainWindow();
    if (!win || win.isDestroyed() || win.webContents !== sender) {
      throw new Error("guest IPC 只接受当前主窗口 renderer");
    }
    return win;
  }

  createIntent(sender: WebContents, sessionId: string): BrowserGuestIntent {
    this.assertMainSender(sender);
    const intent = this.ensureIntent(sessionId, sender);
    // After a renderer reload the event subscription is new; existing entries must be re-sent with Main's authoritative intent too.
    this.deps.emit({ scopeId: intent.scopeId, type: "guest-intent", sessionId, intent });
    return intent;
  }

  /** Only this registry resolves product owners to opaque guest keys for agent operations. */
  resolveTab(productSessionId: string, tabId?: string): string {
    this.assertScopeId(this.userScope.scopeId);
    this.assertSessionActive(productSessionId);
    if (tabId !== undefined) {
      const tab = this.tabs.get(tabId);
      if (!tab || tab.sessionId !== productSessionId) throw new Error("tab 不属于当前产品会话或已关闭");
      return tab.guestId;
    }
    const selected = this.selectedTabs.get(productSessionId);
    const tab = selected ? this.tabs.get(selected) : undefined;
    if (tab?.sessionId === productSessionId) return tab.guestId;
    const existing = [...this.tabs.values()].find((item) => item.sessionId === productSessionId);
    if (existing) return existing.guestId;
    // Compatibility primary uses the product ID as its guest key. A fabricated product ID
    // matching another owner's opaque key must never adopt that guest.
    const collisionId = this.guestTabs.get(productSessionId);
    const collision = collisionId ? this.tabs.get(collisionId) : undefined;
    if (collision && collision.sessionId !== productSessionId) throw new Error("guest key 不属于当前产品会话");
    if (this.sessionLifecycles.has(productSessionId)) return this.createTab(productSessionId).guestId;
    return this.ensureIntent(productSessionId).sessionId;
  }

  listTabs(productSessionId: string): BrowserTab[] {
    this.assertScopeId(this.userScope.scopeId);
    return [...this.tabs.values()].filter((tab) => tab.sessionId === productSessionId).map((tab) => {
      const state = this.state(tab.guestId);
      return {
        ...tab,
        url: state?.url ?? this.recoverUrls.get(tab.guestId) ?? "about:blank",
        title: state?.title ?? "",
        favicon: state?.favicon ?? null,
      };
    });
  }

  createTab(productSessionId: string, url?: string): BrowserTab {
    this.assertScopeId(this.userScope.scopeId);
    this.assertSessionActive(productSessionId);
    const target = url === undefined ? undefined : normalizeNavigableInput(url);
    if (target !== undefined && !isNavigableUrl(target)) throw new Error(NAVIGABLE_URL_ERROR);
    const hasTabs = [...this.tabs.values()].some((item) => item.sessionId === productSessionId);
    const tabId = `tab_${randomUUID()}`;
    // A manually closed primary may reuse its compatibility key with a fresh generation.
    // An archived session always gets new opaque keys, so old renderer intents cannot return.
    const guestId = !hasTabs && !this.sessionLifecycles.has(productSessionId) && !this.retiredGuestIds.has(productSessionId)
      && !this.guestTabs.has(productSessionId) && !this.current.has(productSessionId) ? productSessionId : tabId;
    const tab = { sessionId: productSessionId, tabId, guestId };
    this.tabs.set(tabId, tab);
    this.guestTabs.set(guestId, tabId);
    if (!this.selectedTabs.has(productSessionId)) this.selectedTabs.set(productSessionId, tabId);
    if (target) this.recoverUrls.set(guestId, target);
    this.ensureIntent(guestId);
    return this.listTabs(productSessionId).find((item) => item.tabId === tabId)!;
  }

  selectTab(productSessionId: string, tabId: string): BrowserTab {
    this.resolveTab(productSessionId, tabId);
    this.selectedTabs.set(productSessionId, tabId);
    return this.listTabs(productSessionId).find((tab) => tab.tabId === tabId)!;
  }

  selectedTabId(productSessionId: string): string | undefined {
    this.assertScopeId(this.userScope.scopeId);
    return this.selectedTabs.get(productSessionId);
  }

  /** Explicit API selection requests a UI reveal; ordinary guest/state events never do. */
  requestTabFocus(productSessionId: string, tabId: string): void {
    this.resolveTab(productSessionId, tabId);
    this.selectedTabs.set(productSessionId, tabId);
    this.deps.emit({ type: "tab-focus", scopeId: this.userScope.scopeId, sessionId: productSessionId, tabId });
  }

  finalizeTabs(productSessionId: string, keep: Array<{ tabId: string; status: "handoff" | "deliverable" }>): void {
    // Validate the entire request before applying any status, and never close omitted pages.
    for (const item of keep) this.resolveTab(productSessionId, item.tabId);
    for (const item of keep) this.tabs.get(item.tabId)!.status = item.status;
  }

  async closeTab(productSessionId: string, tabId: string): Promise<boolean> {
    const guestId = this.resolveTab(productSessionId, tabId);
    await this.destroy(guestId, "manual");
    return true;
  }

  private assertSessionActive(productSessionId: string): void {
    const state = this.sessionLifecycles.get(productSessionId)?.state;
    if (state === "deleted") throw new Error("产品会话已删除，不能重新创建浏览器页面");
    if (state === "suspended") throw new Error("产品会话已归档，需明确恢复后才能运行浏览器");
  }

  private async clearSessionTabs(productSessionId: string): Promise<void> {
    const guestIds = new Set([...this.tabs.values()].filter(tab => tab.sessionId === productSessionId).map(tab => tab.guestId));
    this.retiredGuestIds.add(productSessionId);
    for (const [guestId, owner] of this.guestOwners) {
      if (owner !== productSessionId) continue;
      this.retiredGuestIds.add(guestId);
      if (this.current.has(guestId) || this.sessionRetiringGuests.has(guestId)) guestIds.add(guestId);
    }
    await Promise.all([...guestIds].map(guestId => this.destroy(guestId, "session")));
  }

  /** Permanent deletion is irreversible for this browser host, including across account round trips. */
  async destroySession(productSessionId: string): Promise<void> {
    const lifecycle: BrowserSessionLifecycle = { state: "deleted" };
    this.sessionLifecycles.set(productSessionId, lifecycle);
    this.emitLifetime({ type: "session-destroyed", sessionId: productSessionId });
    lifecycle.cleanup = this.clearSessionTabs(productSessionId);
    await lifecycle.cleanup;
  }

  /** Archive releases every resource and closes admission until the product confirms an unarchive. */
  async suspendSession(productSessionId: string): Promise<void> {
    if (this.sessionLifecycles.get(productSessionId)?.state === "deleted") {
      throw Object.assign(new Error("产品会话已永久删除，不能归档或恢复浏览器"), { status: 409 });
    }
    const lifecycle: BrowserSessionLifecycle = { state: "suspended" };
    this.sessionLifecycles.set(productSessionId, lifecycle);
    this.emitLifetime({ type: "session-suspended", sessionId: productSessionId });
    lifecycle.cleanup = this.clearSessionTabs(productSessionId);
    await lifecycle.cleanup;
  }

  /** Called only by the administrator bridge after engine unarchive confirmation; never restores old tabs. */
  async restoreSession(productSessionId: string): Promise<void> {
    const lifecycle = this.sessionLifecycles.get(productSessionId);
    if (lifecycle?.state === "deleted") throw Object.assign(new Error("产品会话已永久删除，不能恢复浏览器"), { status: 409 });
    if (lifecycle?.state === "active") return;
    await lifecycle?.cleanup;
    if (this.sessionLifecycles.get(productSessionId) !== lifecycle) {
      throw Object.assign(new Error("浏览器会话生命周期已变化，请重试恢复"), { status: 409 });
    }
    this.sessionLifecycles.set(productSessionId, { state: "active" });
    this.emitLifetime({ type: "session-restored", sessionId: productSessionId });
  }

  private ensureIntent(sessionId: string, host?: WebContents, recovered?: GuestEntry): BrowserGuestIntent {
    this.assertScopeId(this.userScope.scopeId);
    if (this.retiredGuestIds.has(sessionId)) throw new Error("guest session/generation 已失效，不能恢复旧页面");
    const tabId = this.guestTabs.get(sessionId);
    this.assertSessionActive((tabId ? this.tabs.get(tabId)?.sessionId : undefined) ?? sessionId);
    const existing = this.current.get(sessionId);
    if (existing) return this.publicIntent(this.refreshEntry(existing));
    const owner = host ?? this.deps.getMainWindow()?.webContents;
    if (!owner) throw new Error("主窗口尚未就绪");
    const generation = (this.generations.get(sessionId) ?? 0) + 1;
    this.generations.set(sessionId, generation);
    const registeredTabId = this.guestTabs.get(sessionId);
    let tab = registeredTabId ? this.tabs.get(registeredTabId) : undefined;
    if (!tab) {
      tab = { sessionId, tabId: `tab_${randomUUID()}`, guestId: sessionId };
      this.tabs.set(tab.tabId, tab);
      this.guestTabs.set(sessionId, tab.tabId);
      if (!this.selectedTabs.has(sessionId)) this.selectedTabs.set(sessionId, tab.tabId);
    }
    const entry: GuestEntry = {
      scopeId: this.userScope.scopeId,
      sessionId,
      productSessionId: tab.sessionId,
      tabId: tab.tabId,
      guestId: tab.guestId,
      generation,
      partition: this.deps.makePartition(sessionId, generation),
      src: "about:blank",
      phase: "intent",
      host: owner,
      queue: Promise.resolve(),
      physicalLifetime: new AbortController(),
      pendingOps: 0,
      captureJobs: [],
      captureRunning: false,
      captureIdleWaiters: [],
      surfaceRequestId: 0,
      readyWaiters: [],
      lastUrl: recovered?.lastUrl ?? "about:blank",
      restoringUrl: recovered && recovered.lastUrl !== "about:blank" ? recovered.lastUrl : undefined,
      pendingInitialUrl: recovered ? recovered.pendingInitialUrl : this.recoverUrls.get(sessionId),
      title: recovered?.title ?? "",
      // A replacement generation starts with the default icon until its own page event arrives.
      favicon: null,
      documentCommitted: false,
      documentUrl: null,
      loading: false,
      loadError: recovered?.loadError ?? null,
      manualDnsFailure: null,
      crashed: recovered?.crashed ?? false,
      lastActivity: recovered?.lastActivity ?? Date.now(),
      panelActive: recovered?.panelActive ?? false,
    };
    if (!entry.partition || entry.partition.startsWith("persist:")) {
      throw new Error("guest partition 必须是非持久内存 partition");
    }
    this.guestOwners.set(sessionId, tab.sessionId);
    this.current.set(sessionId, entry);
    const intent = this.publicIntent(entry);
    this.deps.emit({ scopeId: intent.scopeId, type: "guest-intent", sessionId, intent });
    return intent;
  }

  snapshot(): {
    scopeId: string;
    intents: BrowserGuestIntent[];
    states: BrowserGuestState[];
    surfaceRequests: BrowserGuestSurfaceLease[];
  } {
    // A renderer reload can request its snapshot before Electron delivers destroyed.
    // Reconcile first so intents, state and leases all describe the same live generation.
    for (const entry of [...this.current.values()]) this.refreshEntry(entry);
    const entries = [...this.current.values()];
    return {
      scopeId: this.userScope.scopeId,
      intents: entries.map((entry) => this.publicIntent(entry)),
      states: entries.map((entry) => this.buildState(entry)),
      surfaceRequests: entries.flatMap((entry) =>
        entry.surfaceWaiter
          ? [this.publicLease(entry.surfaceWaiter.lease)]
          : entry.persistentSurface
            ? [this.publicLease(entry.persistentSurface)]
            : []),
    };
  }

  private publicIntent(entry: GuestEntry): BrowserGuestIntent {
    return {
      scopeId: entry.scopeId,
      sessionId: entry.sessionId,
      productSessionId: entry.productSessionId,
      tabId: entry.tabId,
      guestId: entry.guestId,
      generation: entry.generation,
      partition: entry.partition,
      src: "about:blank",
    };
  }

  findWillAttachIntent(host: WebContents, partition: string): BrowserGuestIntent | null {
    for (const entry of this.current.values()) {
      if (entry.phase === "intent" && entry.host === host && entry.partition === partition) {
        return this.publicIntent(entry);
      }
    }
    return null;
  }

  claimWillAttach(intent: WebviewGuestIntentIdentity): boolean {
    const entry = this.current.get(intent.sessionId);
    if (
      !entry
      || entry.phase !== "intent"
      || entry.generation !== intent.generation
      || entry.partition !== intent.partition
    ) {
      return false;
    }
    entry.phase = "will-attached";
    return true;
  }

  observeAttachedGuest(host: WebContents, guest: WebContents): void {
    if (guest.isDestroyed?.()) return;
    const entry = [...this.current.values()].find(
      (candidate) =>
        candidate.phase === "will-attached"
        && candidate.host === host
        && this.deps.partitionMatches(guest, candidate.partition),
    );
    if (
      !entry
      || guest.isDestroyed?.()
      || guest.getType() !== "webview"
      || guestHost(guest) !== host
    ) {
      try {
        guest.close();
      } catch {
        /* An illegal guest is already destroyed, nothing left to handle. */
      }
      return;
    }
    entry.guest = guest;
    entry.phase = "observed";
    this.deps.installSecurity(guest, entry, {
      onBlocked: (info) => {
        if (!this.isCurrent(entry) || entry.phase === "retiring") return;
        console.warn(browserDiagnostic("guest-navigation-denied", info.url));
        this.deps.emit({ scopeId: entry.scopeId, type: "navigation-blocked", sessionId: entry.sessionId, ...info });
      },
      openInPage: (url) => {
        // Popup handling creates a background tab under the same product owner. It never
        // changes the source document or requests a foreground dock selection.
        this.deps.setTimer(() => {
          if (!this.isCurrent(entry) || entry.phase === "retiring") return;
          try { this.createTab(entry.productSessionId, url); }
          catch { console.warn(browserDiagnostic("guest-popup-failed", url)); }
        }, 0);
      },
      onDownload: (info) => {
        if (!this.isCurrent(entry) || entry.phase === "retiring") return;
        this.deps.emit(info.intercepted
          ? {
              type: "download-intercepted",
              scopeId: entry.scopeId,
              sessionId: entry.sessionId,
              filename: info.filename,
              url: info.url,
            }
          : {
              type: "download",
              scopeId: entry.scopeId,
              sessionId: entry.sessionId,
              filename: info.filename,
              savedTo: info.savedTo ?? "",
            });
      },
    });
    const push = () => this.pushState(entry);
    const active = () => this.isCurrent(entry) && entry.phase !== "retiring";
    const on = typeof guest.on === "function" ? guest.on.bind(guest) : null;
    on?.("did-start-navigation", (...args: any[]) => {
      const isInPlace = args[2];
      const isMainFrame = args[3];
      // In-place/hash navigation keeps the same document and favicon. Electron's generic
      // did-start-loading has no frame identity, so it cannot be trusted to clear page facts.
      if (!active() || isMainFrame === false || isInPlace === true) return;
      entry.documentCommitted = false;
      entry.documentUrl = null;
      entry.favicon = null;
      entry.loading = true;
      entry.loadError = null;
      entry.manualDnsFailure = null;
      push();
    });
    on?.("did-stop-loading", () => {
      if (!active()) return;
      entry.loading = false;
      push();
    });
    on?.("did-finish-load", () => {
      if (!active()) return;
      entry.documentCommitted = true;
      entry.documentUrl = typeof guest.getURL === "function" ? guest.getURL() || null : entry.documentUrl;
      entry.loading = false;
      entry.loadError = null;
      this.syncDocumentState(entry);
    });
    on?.("did-navigate", (...args: any[]) => {
      const url = args[1];
      const isMainFrame = args[4];
      if (!active() || isMainFrame === false) return;
      entry.documentCommitted = true;
      entry.documentUrl = typeof url === "string" ? url : (typeof guest.getURL === "function" ? guest.getURL() || null : null);
      entry.favicon = null;
      this.syncDocumentState(entry);
    });
    on?.("did-navigate-in-page", (...args: any[]) => {
      const url = args[1];
      const isMainFrame = args[2];
      if (!active() || isMainFrame === false) return;
      // Hash/SPA navigation stays on the same document; keep its current icon.
      if (typeof url === "string" && url) entry.documentUrl = url;
      entry.documentCommitted = true;
      this.syncDocumentState(entry);
    });
    on?.("page-favicon-updated", (_event, favicons: unknown) => {
      // Electron does not include documentURL here. During a pending main-frame navigation, drop
      // the event; after did-navigate commits the document, a new event may update the tab icon.
      if (!active() || !entry.documentCommitted || !entry.documentUrl || entry.documentUrl === "about:blank" || !Array.isArray(favicons)) return;
      const favicon = favicons.map(normalizeBrowserFavicon).find((value): value is string => value !== null) ?? null;
      if (entry.favicon === favicon) return;
      entry.favicon = favicon;
      push();
    });
    on?.("page-title-updated", (_event, title) => {
      if (!active()) return;
      entry.title = title;
      push();
    });
    on?.("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || !active()) return;
      if (errorCode === -105 && (entry.manualNavigationActive || entry.manualDnsFailure)) return;
      entry.loading = false;
      entry.loadError = errorDescription?.trim() || `页面加载失败（${errorCode}）`;
      push();
    });
    on?.("devtools-opened", push);
    on?.("devtools-closed", push);
    guest.once("destroyed", () => {
      // Renderer account isolation can remove the native guest before its scope IPC reaches Main.
      // Recovery synchronously retires its preview/ops before any in-flight capture settles;
      // scope/current checks inside recovery also fence late callbacks from older generations.
      if (entry.guest !== guest) return;
      this.recoverUnavailable(entry);
    });
    guest.once("render-process-gone", () => {
      if (!active()) return;
      entry.crashed = true;
      this.recoverUnavailable(entry);
    });
  }

  async attachReady(
    sender: WebContents,
    request: BrowserGuestAttachRequest,
  ): Promise<BrowserGuestReady> {
    this.assertMainSender(sender);
    const entry = this.requireIdentity(request);
    const guest = this.deps.webContentsFromId(request.webContentsId);
    const sameGuest = !!guest
      && !guest.isDestroyed?.()
      && request.partition === entry.partition
      && guest === entry.guest
      && guest.getType() === "webview"
      && guestHost(guest) === sender
      && this.deps.partitionMatches(guest, entry.partition);
    // Navigation after about:blank dispatches dom-ready again. A repeated attach for the same
    // guest must succeed unchanged; an already-ready generation must not be misjudged as an identity failure.
    if (sameGuest && entry.phase === "attaching") await entry.queue;
    const phase = entry.phase as GuestPhase;
    if (sameGuest && phase === "ready" && guest && entry.guest === guest) {
      return {
        sessionId: entry.sessionId,
        generation: entry.generation,
        webContentsId: guest.id,
        ready: true,
      };
    }
    if (!guest || phase !== "observed" || !sameGuest) {
      throw new Error("guest 身份、owner 或 partition 校验失败");
    }
    entry.phase = "attaching";
    const ops = this.deps.createOps(guest);
    entry.ops = ops;
    const attaching = this.untilUnavailable(entry, ops.evaluate("void 0"));
    entry.queue = attaching.then(() => undefined, () => undefined);
    try {
      // Run a side-effect-free expression on about:blank to force createBrowserOps to complete the debugger attach.
      await attaching;
    } catch (error) {
      if ((entry.phase as GuestPhase) !== "retiring") {
        ops.dispose();
        entry.ops = undefined;
        entry.phase = "observed";
      }
      throw error;
    }
    this.refreshEntry(entry);
    if (!this.isCurrent(entry) || entry.phase !== "attaching") {
      if ((entry.phase as GuestPhase) !== "retiring") ops.dispose();
      throw new Error("guest attach 完成时 generation 已失效");
    }
    entry.phase = "ready";
    entry.crashed = false;
    entry.lastActivity = Date.now();
    // Attachment succeeds independently from the first document navigation. Queue
    // initial loading before releasing waiters, but never strand ready receipts on
    // a DNS/network failure (or on a slow document). Failures remain page state.
    const initialUrl = this.recoverUrls.get(entry.sessionId);
    if (initialUrl && initialUrl !== "about:blank") {
      void this.navigateCurrent(entry, initialUrl).catch((error: unknown) => {
        if (!this.isCurrent(entry) || entry.phase !== "ready") return;
        entry.loading = false;
        entry.loadError ||= error instanceof Error ? error.message : "页面加载失败";
        this.pushState(entry);
      });
    }
    // The session owns production; rendering a thumbnail is never a prerequisite.
    for (const waiter of entry.readyWaiters.splice(0)) waiter.resolve();
    this.pushState(entry);
    return {
      sessionId: entry.sessionId,
      generation: entry.generation,
      webContentsId: guest.id,
      ready: true,
    };
  }

  async navigateFromRenderer(
    sender: WebContents,
    sessionId: string,
    generation: number,
    input: string,
  ): Promise<void> {
    this.assertMainSender(sender);
    const entry = this.requireIdentity({ sessionId, generation });
    await this.navigateCurrent(entry, input, undefined, true);
  }

  async navigateFromScript(sessionId: string, generation: number, input: string, assertActive: () => void): Promise<void> {
    assertActive();
    await this.navigateCurrent(this.requireIdentity({ sessionId, generation }), input, assertActive);
    assertActive();
  }

  private async navigateCurrent(
    entry: GuestEntry,
    input: string,
    assertActive: () => void = () => {},
    manual = false,
  ): Promise<void> {
    const target = normalizeNavigableInput(input);
    if (!isNavigableUrl(target)) throw new Error(NAVIGABLE_URL_ERROR);
    const guest = entry.guest;
    if (!guest || entry.phase !== "ready") throw new Error("guest 尚未 attach-ready");
    const attempt = manual ? Symbol() : undefined;
    if (attempt) entry.latestManualNavigation = attempt;
    await this.enqueue(entry, async () => {
      assertActive();
      entry.lastActivity = Date.now();
      if (entry.manualDnsFailure) {
        entry.manualDnsFailure = null;
        entry.loadError = null;
        this.pushState(entry);
      }
      // An explicit blank navigation is allowed to replace a pending recovery document.
      if (target === "about:blank") {
        entry.restoringUrl = undefined;
        entry.pendingInitialUrl = undefined;
      }
      entry.manualNavigationActive = !!attempt;
      try {
        await guest.loadURL(target);
      } catch (error: unknown) {
        // Only the native rejection of this manual load can produce its error page.
        if (!attempt || !(error instanceof Error) || !("errno" in error) || error.errno !== -105) throw error;
        if (entry.latestManualNavigation === attempt && this.isCurrent(entry) && entry.phase === "ready") {
          const failedUrl = "url" in error && typeof error.url === "string" ? URL.parse(error.url) : null;
          entry.manualDnsFailure = {
            code: "ERR_NAME_NOT_RESOLVED",
            url: target,
            ...(failedUrl?.hostname ? { failedHostname: failedUrl.hostname } : {}),
          };
          this.pushState(entry);
        }
      } finally {
        entry.manualNavigationActive = false;
      }
    }).catch((error: unknown) => {
      if (!isBenignBrowserTeardownError(error)) throw error;
    });
  }

  async ensure(sessionId: string, initialUrl?: string): Promise<BrowserGuestState> {
    const intent = this.ensureIntent(sessionId);
    const current = this.requireIdentity(intent);
    await this.waitUntilReady(current);
    if (initialUrl) await this.navigateCurrent(current, initialUrl);
    return this.buildState(current);
  }

  async navigate(sessionId: string, input: string): Promise<void> {
    const target = normalizeNavigableInput(input);
    if (!isNavigableUrl(target)) throw new Error(NAVIGABLE_URL_ERROR);
    const entry = this.current.get(sessionId);
    if (!entry || entry.phase !== "ready") await this.ensure(sessionId);
    await this.navigateCurrent(this.requireCurrentReady(sessionId), target);
  }

  async withOps<T>(
    sessionId: string,
    command: (ops: BrowserOps) => Promise<T>,
  ): Promise<T> {
    const entry = this.current.get(sessionId);
    if (!entry || entry.phase !== "ready") await this.ensure(sessionId);
    const ready = this.requireCurrentReady(sessionId);
    ready.lastActivity = Date.now();
    return this.runWithOps(sessionId, ready.generation, command);
  }

  state(sessionId: string): BrowserGuestState | null {
    const entry = this.current.get(sessionId);
    return entry ? this.buildState(this.refreshEntry(entry)) : null;
  }

  /** Keep authenticated tool use alive without changing the renderer's selected panel. */
  recordToolActivity(sessionId: string): void {
    this.assertScopeId(this.userScope.scopeId);
    const entry = this.current.get(sessionId);
    if (entry) entry.lastActivity = Date.now();
  }

  async goBack(sessionId: string): Promise<void> {
    await this.controlCurrent(sessionId, "back");
  }

  async goForward(sessionId: string): Promise<void> {
    await this.controlCurrent(sessionId, "forward");
  }

  async resize(sessionId: string, width: number, height: number, assertActive: () => void = () => {}, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const entry = this.current.get(sessionId);
    if (!entry || entry.phase !== "ready") await this.ensure(sessionId);
    assertActive();
    const current = this.requireCurrentReady(sessionId);
    current.lastActivity = Date.now();
    await this.enqueueCapture(current, "agent", async () => {
      assertActive();
      const lease = {
        ...this.newSurfaceLease(current, "agent", { width, height }),
        persistent: true,
      };
      let stable = false;
      try {
        await this.requestStableSurface(current, lease, signal);
        stable = true;
        assertActive();
        this.requireReady(current);
        const previous = current.persistentSurface;
        current.persistentSurface = lease;
        if (previous) this.releaseSurfaceLease(current, previous);
        current.lastActivity = Date.now();
      } catch (error) { if (stable) this.releaseSurfaceLease(current, lease); throw error; }
    });
  }

  private async controlCurrent(sessionId: string, action: BrowserGuestControl): Promise<void> {
    const entry = this.current.get(sessionId);
    if (!entry || entry.phase !== "ready") await this.ensure(sessionId);
    const current = this.requireCurrentReady(sessionId);
    await this.controlEntry(current, action);
  }

  async runWithOps<T>(
    sessionId: string,
    generation: number,
    command: (ops: BrowserOps) => Promise<T>,
  ): Promise<T> {
    const entry = this.requireIdentity({ sessionId, generation });
    if (entry.phase === "retiring") throw new Error("guest generation 正在 retiring");
    if (entry.phase !== "ready" || !entry.ops) throw new Error("guest 尚未 attach-ready");
    entry.lastActivity = Date.now();
    return this.enqueue(entry, () => command(entry.ops!));
  }

  async control(
    sender: WebContents,
    sessionId: string,
    generation: number,
    control: BrowserGuestControl,
  ): Promise<void> {
    this.assertMainSender(sender);
    const entry = this.requireReady({ sessionId, generation });
    await this.controlEntry(entry, control);
  }

  async controlFromScript(sessionId: string, generation: number, control: BrowserGuestControl, assertActive: () => void): Promise<void> {
    assertActive();
    await this.controlEntry(this.requireReady({ sessionId, generation }), control, assertActive);
    assertActive();
  }

  private async controlEntry(
    entry: GuestEntry,
    control: BrowserGuestControl,
    assertActive: () => void = () => {},
  ): Promise<void> {
    const guest = entry.guest!;
    entry.lastActivity = Date.now();
    if (control === "back" || control === "forward") entry.latestManualNavigation = undefined;
    await this.enqueue(entry, async () => {
      assertActive();
      if (control === "back") {
        if (guest.navigationHistory.canGoBack()) guest.navigationHistory.goBack();
      } else if (control === "forward") {
        if (guest.navigationHistory.canGoForward()) guest.navigationHistory.goForward();
      } else if (control === "reload") {
        guest.reload();
      } else if (guest.isDevToolsOpened()) {
        guest.closeDevTools();
      } else {
        guest.openDevTools({ mode: "detach" });
      }
    });
  }

  async inspectAt(
    sender: WebContents,
    sessionId: string,
    generation: number,
    x: number,
    y: number,
  ): Promise<unknown> {
    this.assertMainSender(sender);
    return this.runWithOps(sessionId, generation, (ops) => ops.inspectAt(x, y));
  }

  surfaceStable(
    sender: WebContents,
    stable: BrowserGuestSurfaceStable,
  ): boolean {
    this.assertMainSender(sender);
    const entry = this.requireReady(stable);
    if (
      stable.viewport.width <= 0
      || stable.viewport.height <= 0
      || !Number.isFinite(stable.viewport.width)
      || !Number.isFinite(stable.viewport.height)
    ) {
      throw new Error("surface stable viewport 非法");
    }
    if (stable.kind === "panel") {
      if (stable.takeover === true && entry.surfaceWaiter) return false;
      // Layout reports are observations. Only an explicit user viewport change can
      // release the Agent's persistent logical viewport.
      if (stable.takeover && !entry.surfaceWaiter) {
        const persistent = entry.persistentSurface;
        if (persistent) this.releaseSurfaceLease(entry, persistent);
        entry.persistentSurface = undefined;
      }
      if (!entry.surfaceWaiter && (!entry.persistentSurface || stable.takeover)) {
        entry.stableSurface = stable;
      }
      return true;
    }
    const waiter = entry.surfaceWaiter;
    if (
      !waiter
      || waiter.lease.requestId !== stable.requestId
      || waiter.lease.leaseId !== stable.leaseId
      || waiter.lease.kind !== stable.kind
      || !this.sameViewport(waiter.lease.viewport, stable.viewport)
    ) {
      return false;
    }
    entry.stableSurface = stable;
    entry.surfaceWaiter = undefined;
    this.deps.clearTimer(waiter.timer);
    waiter.resolve();
    return true;
  }

  setPanelActive(
    sender: WebContents,
    sessionId: string,
    generation: number,
    active: boolean,
  ): void {
    this.assertMainSender(sender);
    // Panel visibility is a pure observation of the generation the renderer is showing. A stale
    // report is expected whenever that generation was just replaced: the native page died and
    // `refreshEntry` healed a new generation, or the generation was retired while the report was
    // in flight. Rejecting it only surfaced as a red error bar for a no-op. Resolving without
    // reconcile, and ignoring an identity that no longer matches the current entry, keeps the
    // observation from ever affecting a newer generation.
    const entry = this.current.get(sessionId);
    if (!entry || entry.generation !== generation) return;
    entry.panelActive = active;
    if (active) {
      const tab = this.tabs.get(entry.tabId);
      if (tab?.guestId === entry.sessionId && tab.sessionId === entry.productSessionId) this.selectedTabs.set(tab.sessionId, tab.tabId);
      entry.lastActivity = Date.now();
    }
  }

  async previewStart(
    sender: WebContents,
    sessionId: string,
    generation: number,
    opts: { maxEdge?: number; quality?: number } = {},
  ): Promise<BrowserGuestSurfaceLease | null> {
    this.assertMainSender(sender);
    const entry = this.requireIdentity({ sessionId, generation });
    if (entry.phase === "ready") return this.publicLease(this.ensurePreview(entry, opts));
    if (entry.previewStarting) return entry.previewStarting;
    const request = new AbortController();
    entry.previewRequest = request;
    const starting = (async () => {
      try {
        await this.waitUntilReady(entry, request.signal);
        request.signal.throwIfAborted();
        this.requireReady({ sessionId, generation });
        return this.publicLease(this.ensurePreview(entry, opts));
      } catch (error) {
        if (error instanceof PreviewCancelledError) return null;
        throw error;
      } finally {
        if (entry.previewRequest === request) {
          entry.previewRequest = undefined;
          entry.previewStarting = undefined;
        }
      }
    })();
    entry.previewStarting = starting;
    return starting;
  }

  private ensurePreview(
    entry: GuestEntry,
    opts: { maxEdge?: number; quality?: number } = {},
  ): PreviewLease {
    if (entry.preview) return entry.preview;
    this.requireReady(entry);
    const preview: PreviewLease = {
      // This identity gates frames only; it is never a surface/viewport request.
      sessionId: entry.sessionId,
      generation: entry.generation,
      leaseId: randomUUID(),
      requestId: 0,
      kind: "preview",
      viewport: { ...entry.stableSurface?.viewport ?? { width: 0, height: 0 } },
      opts: {
        maxEdge: Math.min(640, Math.max(80, Math.round(opts.maxEdge ?? 400))),
        quality: Math.min(92, Math.max(30, Math.round(opts.quality ?? 70))),
      },
      stopped: false,
      timer: null,
    };
    entry.preview = preview;
    this.schedulePreview(entry, preview, 0);
    return preview;
  }

  async previewStop(
    sender: WebContents,
    sessionId: string,
    generation: number,
    leaseId?: string,
  ): Promise<void> {
    this.assertMainSender(sender);
    const entry = this.requireIdentity({ sessionId, generation });
    if (leaseId && entry.preview?.leaseId !== leaseId) return;
    this.stopPreview(entry);
    await this.waitCaptureIdle(entry);
  }

  /**
   * Agent single-frame screenshot facade. MCP migrates in the cutover Todo; for now the point is to
   * pin every screenshot onto the same priority queue and to require viewport changes to go through
   * the renderer stable handshake first.
   */
  async captureJpeg(
    sessionId: string,
    generation: number,
    opts: {
      maxEdge?: number;
      quality?: number;
      viewport?: BrowserGuestViewportSize;
    } = {},
    assertActive: () => void = () => {},
    signal?: AbortSignal,
  ): Promise<{ dataBase64: string; width: number; height: number }> {
    const result = await this.captureJpegWithViewport(sessionId, generation, opts, assertActive, signal, false);
    return result.shot;
  }

  /** Trusted host-renderer capture: fixed quality/bound, no viewport ownership takeover, exact generation. */
  async captureForRenderer(sender: WebContents, sessionId: string, generation: number): Promise<BrowserGuestCapture> {
    this.assertMainSender(sender);
    this.requireReady({ sessionId, generation });
    const deadline = new AbortController();
    const timer = this.deps.setTimer(() => deadline.abort(new Error("renderer capture 超时")), 10_000);
    try {
      const result = await this.captureJpegWithViewport(
        sessionId,
        generation,
        { maxEdge: 1568, quality: 90 },
        () => {
          this.assertMainSender(sender);
          this.requireReady({ sessionId, generation });
        },
        deadline.signal,
        true,
      );
      this.assertMainSender(sender);
      this.requireReady({ sessionId, generation });
      if (!result.viewport) throw new Error("guest surface 尚未稳定");
      return {
        sessionId,
        generation,
        dataBase64: result.shot.dataBase64,
        mimeType: "image/jpeg",
        width: result.shot.width,
        height: result.shot.height,
        viewport: result.viewport,
      };
    } finally {
      this.deps.clearTimer(timer);
    }
  }

  private async captureJpegWithViewport(
    sessionId: string,
    generation: number,
    opts: { maxEdge?: number; quality?: number; viewport?: BrowserGuestViewportSize },
    assertActive: () => void,
    signal: AbortSignal | undefined,
    requireStableViewport: boolean,
  ): Promise<{ shot: { dataBase64: string; width: number; height: number }; viewport?: BrowserGuestViewportSize }> {
    signal?.throwIfAborted();
    assertActive();
    const entry = this.requireReady({ sessionId, generation });
    entry.lastActivity = Date.now();
    return this.enqueueCapture(entry, "agent", async () => {
      signal?.throwIfAborted();
      assertActive();
      const requested = opts.viewport;
      const previous = entry.stableSurface;
      let capturedStable: BrowserGuestSurfaceStable | undefined;
      let capturedViewport: BrowserGuestViewportSize | undefined;
      let lease: BrowserGuestSurfaceLease | null = null;
      if (requested && (!previous || !this.sameViewport(previous.viewport, requested))) {
        lease = this.newSurfaceLease(entry, "agent", requested);
        await this.requestStableSurface(entry, lease, signal);
      }
      try {
        const shot = await this.enqueue(
          entry,
          async () => {
            assertActive();
            if (requireStableViewport) {
              const stable = entry.stableSurface;
              if (!stable || entry.surfaceWaiter) throw new Error("guest viewport 在截图前未稳定");
              capturedStable = {
                ...stable,
                viewport: { ...stable.viewport },
              };
              capturedViewport = { ...stable.viewport };
            }
            return entry.ops!.captureJpeg(opts);
          },
          true,
          signal,
        );
        if (requireStableViewport && (
          !capturedStable
          || !!entry.surfaceWaiter
          || !this.sameStableSurface(entry.stableSurface, capturedStable)
        )) {
          throw new Error("截图期间 guest viewport 发生变化，请重试");
        }
        return { shot, ...(capturedViewport ? { viewport: capturedViewport } : {}) };
      } finally {
        if (lease) {
          this.releaseSurfaceLease(entry, lease);
          if (signal?.aborted && this.isCurrent(entry)) entry.stableSurface = previous;
          if (!signal?.aborted && previous && this.isCurrent(entry) && entry.phase === "ready") {
            const persistent = entry.persistentSurface;
            const restore = {
              ...this.newSurfaceLease(entry, "agent", previous.viewport),
              ...(persistent ? { persistent: true } : {}),
            };
            await this.requestStableSurface(entry, restore);
            if (persistent) {
              entry.persistentSurface = restore;
              this.releaseSurfaceLease(entry, persistent);
            } else {
              this.releaseSurfaceLease(entry, restore);
            }
          }
        }
        entry.lastActivity = Date.now();
      }
    }, signal);
  }

  private newSurfaceLease(
    entry: GuestEntry,
    kind: "preview" | "agent",
    viewport: BrowserGuestViewportSize,
  ): BrowserGuestSurfaceLease {
    return {
      sessionId: entry.sessionId,
      generation: entry.generation,
      leaseId: randomUUID(),
      requestId: ++entry.surfaceRequestId,
      kind,
      viewport: {
        width: Math.max(1, Math.round(viewport.width)),
        height: Math.max(1, Math.round(viewport.height)),
      },
    };
  }

  private publicLease(lease: BrowserGuestSurfaceLease): BrowserGuestSurfaceLease {
    return {
      sessionId: lease.sessionId,
      generation: lease.generation,
      leaseId: lease.leaseId,
      requestId: lease.requestId,
      kind: lease.kind,
      viewport: { ...lease.viewport },
      ...(lease.persistent ? { persistent: true } : {}),
    };
  }

  private requestStableSurface(
    entry: GuestEntry,
    lease: BrowserGuestSurfaceLease,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!this.isCurrent(entry) || entry.phase !== "ready") return Promise.reject(new Error("guest generation 已失效或正在 retiring"));
    entry.surfaceWaiter?.reject(new Error("surface 请求已被新 lease 取代"));
    let resolvePromise!: () => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
    let settled = false;
    let waiter!: SurfaceWaiter;
    const cleanup = () => {
      if (entry.surfaceWaiter === waiter) entry.surfaceWaiter = undefined;
      this.deps.clearTimer(waiter.timer);
      signal?.removeEventListener("abort", aborted);
    };
    const rejectWaiter = (error: Error) => {
      if (settled) return;
      settled = true; cleanup(); this.releaseSurfaceLease(entry, lease); rejectPromise(error);
    };
    const aborted = () => rejectWaiter(signal?.reason instanceof Error ? signal.reason : new Error("surface 请求已取消"));
    const timer = this.deps.setTimer(() => {
      if (entry.surfaceWaiter !== waiter) return;
      console.warn(`[browser-capture] surface stable 超时 session=${entry.sessionId} kind=${lease.kind} viewport=${lease.viewport.width}x${lease.viewport.height}`);
      rejectWaiter(new Error("等待 renderer surface stable 超时"));
    }, this.surfaceTimeoutMs);
    waiter = {
      lease, promise, timer,
      resolve: () => { if (!settled) { settled = true; cleanup(); resolvePromise(); } },
      reject: rejectWaiter,
    };
    entry.surfaceWaiter = waiter;
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted) aborted();
    else this.deps.emit({ scopeId: entry.scopeId, type: "guest-surface-request", sessionId: entry.sessionId, request: this.publicLease(lease) });
    return promise;
  }

  private schedulePreview(entry: GuestEntry, lease: PreviewLease, delayMs: number): void {
    if (lease.stopped || entry.preview !== lease || !this.isCurrent(entry)) return;
    if (lease.timer) this.deps.clearTimer(lease.timer);
    lease.timer = this.deps.setTimer(() => {
      lease.timer = null;
      void this.enqueueCapture(entry, "preview", async () => {
        if (lease.stopped || entry.preview !== lease) return;
        const shot = await this.enqueue(entry, () => entry.ops!.captureJpeg(lease.opts), false);
        if (lease.stopped || entry.preview !== lease || !this.isCurrent(entry)) return;
        this.deps.emit({
          scopeId: entry.scopeId,
          type: "frame",
          sessionId: entry.sessionId,
          generation: entry.generation,
          leaseId: lease.leaseId,
          kind: "preview",
          frame: {
            data: shot.dataBase64,
            timestamp: Date.now(),
            width: shot.width,
            height: shot.height,
          },
        });
      }).catch(() => {
        if (!lease.stopped) console.warn(browserDiagnostic("guest-preview-failed", entry.lastUrl));
      }).finally(() => {
        this.schedulePreview(entry, lease, entry.panelActive ? 2_000 : 15_000);
      });
    }, delayMs);
  }

  private stopPreview(entry: GuestEntry): void {
    entry.previewRequest?.abort(new PreviewCancelledError());
    entry.previewRequest = undefined;
    entry.previewStarting = undefined;
    const preview = entry.preview;
    if (!preview) return;
    preview.stopped = true;
    if (preview.timer) this.deps.clearTimer(preview.timer);
    preview.timer = null;
    entry.preview = undefined;
  }

  private releaseSurfaceLease(entry: GuestEntry, lease: BrowserGuestSurfaceLease): void {
    this.deps.emit({
      scopeId: entry.scopeId,
      type: "guest-surface-release",
      sessionId: entry.sessionId,
      generation: entry.generation,
      leaseId: lease.leaseId,
      requestId: lease.requestId,
    });
  }

  private enqueueCapture<T>(
    entry: GuestEntry,
    priority: "agent" | "preview",
    run: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let job!: CaptureJob<T>;
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const rejectOnce = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const resolveOnce = (value: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const onAbort = () => {
        if (job.started) {
          signal?.removeEventListener("abort", onAbort);
          return;
        }
        const index = entry.captureJobs.indexOf(job);
        if (index >= 0) entry.captureJobs.splice(index, 1);
        rejectOnce(signal?.reason ?? new Error("capture 已取消"));
      };
      job = {
        priority,
        run,
        signal,
        resolve: resolveOnce,
        reject: rejectOnce,
        onAbort,
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.captureJobs.push(job);
      void this.drainCaptureJobs(entry);
    });
  }

  private async drainCaptureJobs(entry: GuestEntry): Promise<void> {
    if (entry.captureRunning) return;
    entry.captureRunning = true;
    try {
      while (entry.captureJobs.length) {
        const agentIndex = entry.captureJobs.findIndex((job) => job.priority === "agent");
        const [job] = entry.captureJobs.splice(agentIndex >= 0 ? agentIndex : 0, 1);
        try {
          job.started = true;
          job.onAbort?.();
          job.onAbort = undefined;
          entry.capturePriority = job.priority;
          this.refreshEntry(entry);
          if (!this.isCurrent(entry) || entry.phase !== "ready") throw new Error("guest generation 已失效或正在 retiring");
          job.signal?.throwIfAborted();
          job.resolve(await this.untilUnavailable(entry, job.run(), job.signal));
        } catch (error) {
          job.reject(error);
        } finally {
          entry.capturePriority = undefined;
        }
      }
    } finally {
      entry.captureRunning = false;
      if (!entry.captureJobs.length) {
        for (const resolve of entry.captureIdleWaiters.splice(0)) resolve();
      }
    }
  }

  private waitCaptureIdle(entry: GuestEntry, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!entry.captureRunning && entry.captureJobs.length === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => {
        signal?.removeEventListener("abort", aborted);
        resolve();
      };
      const aborted = () => {
        const index = entry.captureIdleWaiters.indexOf(done);
        if (index >= 0) entry.captureIdleWaiters.splice(index, 1);
        signal?.removeEventListener("abort", aborted);
        reject(signal?.reason);
      };
      entry.captureIdleWaiters.push(done);
      signal?.addEventListener("abort", aborted, { once: true });
    });
  }

  private sameViewport(left: BrowserGuestViewportSize, right: BrowserGuestViewportSize): boolean {
    return left.width === right.width && left.height === right.height;
  }

  private sameStableSurface(left: BrowserGuestSurfaceStable | undefined, right: BrowserGuestSurfaceStable): boolean {
    return !!left
      && left.kind === right.kind
      && left.requestId === right.requestId
      && left.leaseId === right.leaseId
      && this.sameViewport(left.viewport, right.viewport);
  }

  private untilUnavailable<T>(entry: GuestEntry, pending: Promise<T>, extraSignal?: AbortSignal): Promise<T> {
    const physicalSignal = entry.physicalLifetime.signal;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        physicalSignal.removeEventListener("abort", onPhysicalAbort);
        extraSignal?.removeEventListener("abort", onExtraAbort);
      };
      const rejectOnce = (reason: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(reason);
      };
      const resolveOnce = (value: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const onPhysicalAbort = () => rejectOnce(physicalSignal.reason);
      const onExtraAbort = () => rejectOnce(extraSignal?.reason ?? new Error("capture 已取消"));
      if (physicalSignal.aborted) onPhysicalAbort();
      else physicalSignal.addEventListener("abort", onPhysicalAbort, { once: true });
      if (extraSignal?.aborted) onExtraAbort();
      else extraSignal?.addEventListener("abort", onExtraAbort, { once: true });
      // Always observe native promise, including a rejection arriving after physical/deadline loss.
      pending.then(resolveOnce, rejectOnce);
    });
  }

  private enqueue<T>(entry: GuestEntry, command: () => Promise<T>, activity = true, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    this.refreshEntry(entry);
    if (!this.isCurrent(entry) || entry.phase !== "ready") {
      return Promise.reject(new Error("guest generation 已失效或正在 retiring"));
    }
    if (activity) entry.pendingOps += 1;
    const run = entry.queue.then(async () => {
      signal?.throwIfAborted();
      this.refreshEntry(entry);
      signal?.throwIfAborted();
      if (!this.isCurrent(entry) || entry.phase !== "ready") {
        throw new Error("guest generation 已失效或正在 retiring");
      }
      const result = await this.untilUnavailable(entry, command(), signal);
      this.refreshEntry(entry);
      if (!this.isCurrent(entry) || entry.phase !== "ready") {
        throw new Error("旧 generation 命令结果已丢弃");
      }
      return result;
    }).finally(() => {
      if (activity) {
        entry.pendingOps -= 1;
        entry.lastActivity = Date.now();
      }
    });
    entry.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async detach(
    sender: WebContents,
    sessionId: string,
    generation: number,
  ): Promise<BrowserGuestDetached> {
    this.assertMainSender(sender);
    // Intentional unload must retire the exact generation, even if its destroyed event is late.
    const entry = this.requireIdentity({ sessionId, generation }, false);
    await this.retireEntry(entry);
    return { sessionId, generation, unloadAllowed: true };
  }

  async destroyAll(): Promise<void> {
    this.tabs.clear();
    this.selectedTabs.clear();
    this.guestTabs.clear();
    this.recoverUrls.clear();
    await Promise.all([...this.current.values()].map((entry) => this.retireEntry(entry)));
  }

  async destroy(
    sessionId: string,
    reason: "manual" | "session" | "auto-idle" = "manual",
  ): Promise<void> {
    const entry = this.current.get(sessionId) ?? (reason === "session" ? this.sessionRetiringGuests.get(sessionId) : undefined);
    const generation = entry?.generation;
    const scopeId = entry?.scopeId ?? this.userScope.scopeId;
    const tabId = this.guestTabs.get(sessionId);
    const tab = tabId ? this.tabs.get(tabId) : undefined;
    if (tabId) this.tabs.delete(tabId);
    this.guestTabs.delete(sessionId);
    if (tab && this.selectedTabs.get(tab.sessionId) === tab.tabId) {
      this.selectedTabs.delete(tab.sessionId);
      const remaining = [...this.tabs.values()].find((item) => item.sessionId === tab.sessionId);
      if (remaining) this.selectedTabs.set(tab.sessionId, remaining.tabId);
    }
    if (entry) {
      // Session archive/delete revokes the physical lifetime before awaiting native queues.
      // A hung CDP operation or a delayed renderer unmount must not preserve old resources.
      if (reason === "session") this.sessionRetiringGuests.set(sessionId, entry);
      const retirement = this.retireEntry(entry, reason === "session");
      if (reason === "session" && entry.guest && !entry.guest.isDestroyed?.()) {
        try { entry.guest.close(); }
        catch (error) {
          if (!isBenignBrowserTeardownError(error) || !entry.guest.isDestroyed?.()) throw error;
        }
      }
      await retirement;
      if (this.sessionRetiringGuests.get(sessionId) === entry) this.sessionRetiringGuests.delete(sessionId);
    }
    if (reason !== "auto-idle") this.recoverUrls.delete(sessionId);
    this.deps.emit({ scopeId, type: "destroyed", sessionId, generation, reason });
  }

  startIdleSweep(): void {
    if (this.idleTimer) return;
    const sweep = () => {
      this.idleTimer = this.deps.setTimer(() => {
        const now = Date.now();
        for (const entry of this.current.values()) {
          const active = entry.panelActive
            || entry.pendingOps > 0
            || entry.capturePriority === "agent"
            || entry.captureJobs.some(job => job.priority === "agent")
            || entry.readyWaiters.length > 0
            || !!entry.surfaceWaiter
            || entry.phase === "attaching";
          if (!active && now - entry.lastActivity >= 5 * 60 * 60 * 1000) {
            void this.destroy(entry.sessionId, "auto-idle");
          }
        }
        sweep();
      }, 60_000);
    };
    sweep();
  }

  stopIdleSweep(): void {
    if (this.idleTimer) this.deps.clearTimer(this.idleTimer);
    this.idleTimer = null;
  }

  private retireEntry(entry: GuestEntry, physicalLoss = false): Promise<void> {
    entry.phase = "retiring";
    if (physicalLoss || entry.guest?.isDestroyed?.()) {
      // Dead native calls cannot be drained. Fence their receipts and release debugger state
      // synchronously, including destruction during an otherwise graceful retirement.
      entry.physicalLifetime.abort(new Error("guest physical generation 已失效"));
      entry.ops?.dispose();
      entry.ops = undefined;
    }
    if (entry.retirement) return entry.retirement;
    this.stopPreview(entry);
    if (entry.persistentSurface) {
      this.releaseSurfaceLease(entry, entry.persistentSurface);
      entry.persistentSurface = undefined;
    }
    if (entry.surfaceWaiter) {
      entry.surfaceWaiter.reject(new Error("guest generation 正在 retiring"));
    }
    entry.surfaceWaiter = undefined;
    entry.stableSurface = undefined;
    for (const job of entry.captureJobs.splice(0)) {
      job.reject(new Error("guest generation 正在 retiring"));
    }
    for (const waiter of entry.readyWaiters.splice(0)) {
      waiter.reject(new Error("guest generation 正在 retiring"));
    }
    entry.retirement = (async () => {
      await entry.queue.catch(() => {});
      await this.waitCaptureIdle(entry);
      // Graceful detach still drains live commands before allowing the DOM to unload.
      entry.ops?.dispose();
      entry.ops = undefined;
      if (this.isCurrent(entry)) this.current.delete(entry.sessionId);
    })();
    return entry.retirement;
  }

  private requireIdentity(identity: { sessionId: string; generation: number }, reconcile = true): GuestEntry {
    const found = this.current.get(identity.sessionId);
    const entry = found && reconcile ? this.refreshEntry(found) : found;
    if (!entry || entry.generation !== identity.generation) {
      throw new Error("guest session/generation 不匹配");
    }
    return entry;
  }

  private requireReady(identity: { sessionId: string; generation: number }): GuestEntry {
    const entry = this.requireIdentity(identity);
    if (entry.phase !== "ready" || !entry.guest) throw new Error("guest 尚未 attach-ready");
    return entry;
  }

  private requireCurrentReady(sessionId: string): GuestEntry {
    const found = this.current.get(sessionId);
    const entry = found ? this.refreshEntry(found) : undefined;
    if (!entry || entry.phase !== "ready" || !entry.guest || !entry.ops) {
      throw new Error("guest 尚未 attach-ready");
    }
    return entry;
  }

  private waitUntilReady(entry: GuestEntry, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (entry.phase === "ready") return Promise.resolve();
    if (entry.phase === "retiring") return Promise.reject(new Error("guest generation 正在 retiring"));
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        this.deps.clearTimer(timer);
        signal?.removeEventListener("abort", aborted);
        const index = entry.readyWaiters.indexOf(waiter);
        if (index >= 0) entry.readyWaiters.splice(index, 1);
      };
      const waiter = {
        resolve: () => { cleanup(); resolve(); },
        reject: (error: Error) => { cleanup(); reject(error); },
      };
      const aborted = () => waiter.reject(signal!.reason);
      const timer = this.deps.setTimer(() => {
        waiter.reject(new Error("等待 renderer 挂载 browser guest 超时"));
        if (this.isCurrent(entry)) {
          void this.retireEntry(entry).then(() => {
            if (entry.scopeId === this.userScope.scopeId && this.tabs.has(entry.tabId) && !this.current.has(entry.sessionId)) this.ensureIntent(entry.sessionId);
          });
        }
      }, this.attachTimeoutMs);
      entry.readyWaiters.push(waiter);
      signal?.addEventListener("abort", aborted, { once: true });
    });
  }

  private syncDocumentState(entry: GuestEntry): void {
    if (!this.isCurrent(entry) || entry.phase === "retiring") return;
    if (this.refreshEntry(entry) !== entry || !entry.guest) return;
    entry.crashed = false;
    this.pushState(entry);
  }

  private buildState(entry: GuestEntry): BrowserGuestState {
    // typeof nativeMethod is insufficient: destroyed Electron wrappers still expose methods.
    const guest = entry.guest && !entry.guest.isDestroyed?.() ? entry.guest : undefined;
    if (guest) {
      const url = typeof guest.getURL === "function" ? guest.getURL() : "";
      if (url && !(entry.restoringUrl && url === "about:blank")) {
        entry.lastUrl = url;
        entry.restoringUrl = undefined;
        if (url !== "about:blank") entry.pendingInitialUrl = undefined;
        if (entry.phase === "ready" && !entry.pendingInitialUrl) this.recoverUrls.set(entry.sessionId, url);
      }
      if (typeof guest.getTitle === "function") entry.title = guest.getTitle();
      if (typeof guest.isLoading === "function") entry.loading = guest.isLoading();
    }
    const history = guest?.navigationHistory;
    return {
      sessionId: entry.sessionId,
      generation: entry.generation,
      url: entry.lastUrl,
      title: entry.title,
      favicon: entry.favicon,
      loading: entry.loading,
      canGoBack: history?.canGoBack?.() ?? false,
      canGoForward: history?.canGoForward?.() ?? false,
      crashed: entry.crashed,
      loadError: entry.loadError,
      manualDnsFailure: entry.manualDnsFailure,
      devtools: guest && typeof guest.isDevToolsOpened === "function"
        ? guest.isDevToolsOpened()
        : false,
    };
  }

  private pushState(entry: GuestEntry): void {
    if (!this.isCurrent(entry) || entry.phase === "retiring" || this.refreshEntry(entry) !== entry) return;
    this.deps.emit({
      scopeId: entry.scopeId,
      type: "state",
      sessionId: entry.sessionId,
      state: this.buildState(entry),
    });
  }

  /** Synchronous reconciliation also covers IPC arriving before Electron's destroyed event. */
  private refreshEntry(entry: GuestEntry): GuestEntry {
    if (this.isCurrent(entry) && entry.guest?.isDestroyed?.()) this.recoverUnavailable(entry);
    return this.current.get(entry.sessionId) ?? entry;
  }

  private recoverUnavailable(entry: GuestEntry): void {
    if (entry.phase === "retiring") {
      void this.retireEntry(entry, true);
      return;
    }
    if (!this.isCurrent(entry)) return;
    const tab = this.tabs.get(entry.tabId);
    const win = this.deps.getMainWindow();
    // Keep logical ownership and observed page facts, but never carry physical leases/ops.
    // Retirement fences the old callbacks before a new generation becomes observable.
    void this.retireEntry(entry, true);
    if (this.current.get(entry.sessionId) === entry) this.current.delete(entry.sessionId);
    if (!tab || tab.guestId !== entry.sessionId || tab.sessionId !== entry.productSessionId
      || entry.scopeId !== this.userScope.scopeId || !win || win.isDestroyed()) return;
    this.recoverUrls.set(entry.sessionId, entry.pendingInitialUrl ?? entry.lastUrl);
    const intent = this.ensureIntent(entry.sessionId, win.webContents, entry);
    const replacement = this.current.get(entry.sessionId);
    if (replacement?.generation === intent.generation) this.pushState(replacement);
    // render-process-gone may leave a live wrapper. Its debugger has already been disposed.
    if (entry.guest && !entry.guest.isDestroyed?.()) {
      try { entry.guest.close(); } catch { /* Native teardown raced the close. */ }
    }
  }

  private isCurrent(entry: GuestEntry): boolean {
    return entry.scopeId === this.userScope.scopeId && this.current.get(entry.sessionId) === entry
      && this.generations.get(entry.sessionId) === entry.generation;
  }
}
