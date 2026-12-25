/**
 * 内置浏览器（仅桌面模式）前端类型——与主进程 host.ts/bridge.ts 的载荷契约一致。
 *
 * web 部署（无 Electron 壳）下 window.anywhereDesktop 不存在，所有类型仅用于
 * 桌面分支；组件层以 isDesktop 门控，不引入运行时依赖。
 */

/** Main确认的当前账号与浏览器生命周期编号；账号切换时scopeId更换。 */
export interface BrowserUserScope { userId: string | null; scopeId: string }

export interface BrowserTab {
  /** Owning product session, distinct from the internal guest key. */
  sessionId: string;
  tabId: string;
  guestId: string;
  url: string;
  title: string;
  /** Main-observed page favicon; the dock falls back when this image fails to load. */
  favicon: string | null;
}

export interface BrowserGuestIntent {
  scopeId: string;
  /** Internal opaque guest key; use BrowserTab.sessionId for product ownership. */
  sessionId: string;
  /** Optional only for legacy preload/fixture migration. Main always supplies these. */
  productSessionId?: string;
  tabId?: string;
  guestId?: string;
  generation: number;
  partition: string;
  src: "about:blank";
}

export type BrowserGuestSurfacePhase =
  | "preparing"
  | "ready"
  | "hidden-preview"
  | "crashed"
  | "failed";

export interface BrowserGuestSurfaceState {
  sessionId: string;
  generation: number;
  phase: BrowserGuestSurfacePhase;
  requestId: number;
  url: string;
  title: string;
  /** Optional for BrowserGuestSurface's local pre-Main state; Main events always provide null/string. */
  favicon?: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  devtools: boolean;
  crashed?: boolean;
  cssSize?: { w: number; h: number };
  loadError?: string | null;
  manualDnsFailure?: { code: "ERR_NAME_NOT_RESOLVED"; url: string; failedHostname?: string } | null;
}

export interface BrowserGuestCapture {
  sessionId: string;
  generation: number;
  dataBase64: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  /** Logical guest viewport captured before image resizing. */
  viewport: { width: number; height: number };
}

export type BrowserGuestViewport =
  | { kind: "adaptive" }
  | { kind: "fixed"; width: number; height: number; scale: number };

export interface BrowserGuestSurfaceLease {
  sessionId: string;
  generation: number;
  leaseId: string;
  requestId: number;
  kind: "preview" | "agent";
  viewport: { width: number; height: number };
  persistent?: boolean;
}

/** A superseded or stopped preview resolves normally without a lease. */
export type BrowserGuestPreviewStartResult = BrowserGuestSurfaceLease | null;

export interface BrowserGuestSnapshot {
  scopeId: string;
  intents: BrowserGuestIntent[];
  states: BrowserGuestSurfaceState[];
  surfaceRequests: BrowserGuestSurfaceLease[];
}

export interface BrowserGuestSurfaceStable {
  sessionId: string;
  generation: number;
  requestId: number;
  leaseId: string | null;
  kind: "panel" | "preview" | "agent";
  takeover?: boolean;
  viewport: { width: number; height: number };
}

export type EmbeddedBrowserEvent = { scopeId: string } & (
  /** sessionId is the product session; tabId is the stable logical page ID. */
  | { type: "tab-focus"; sessionId: string; tabId: string }
  | { type: "guest-intent"; sessionId: string; intent: BrowserGuestIntent }
  | { type: "state"; sessionId: string; state: BrowserGuestSurfaceState }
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
  | {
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

/**元素审查命中（视口坐标处的元素信息）。 */
export interface EmbeddedBrowserInspectHit {
  tag: string;
  id: string;
  classes: string;
  role: string;
  text: string;
  /**元素所在 iframe 的 origin（跨 frame 选中时标记）。 */
  frame?: string;
  rect: { x: number; y: number; width: number; height: number };
  styles: {
    display: string;
    position: string;
    fontSize: string;
    color: string;
    backgroundColor: string;
    margin: string;
    padding: string;
  };
}

/**凭据脱敏视图（Electron safeStorage 保险箱，密码永不回传 renderer）。 */
export interface BrowserCredentialView {
  id: string;
  label: string;
  urlPattern: string;
  username: string;
  updatedAt: number;
}
