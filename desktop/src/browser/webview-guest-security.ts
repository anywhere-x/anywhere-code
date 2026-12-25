import type { BrowserWindow, WebContents, WebPreferences } from "electron";
import fs from "node:fs";
import path from "node:path";
import { installNavigationDenyGuard } from "./network-deny";
import { pageMayNavigateTo, normalizeNavigableInput } from "./navigableUrl";
import { installPermissionHandlers, isDangerousDownloadFilename } from "./permissions";

export interface WebviewGuestIntentIdentity {
  sessionId: string;
  generation: number;
  partition: string;
}

export interface WebviewAttachParams {
  src?: string;
  partition?: string;
  preload?: string;
  nodeintegration?: string;
  nodeintegrationinsubframes?: string;
  disablewebsecurity?: string;
  allowpopups?: string;
  webpreferences?: string;
  [key: string]: string | undefined;
}

/** The renderer argument of will-attach is never trustworthy; only memory partitions already registered by Main are kept. */
export function hardenWebviewPreferences(
  webPreferences: WebPreferences,
  params: WebviewAttachParams,
  intent: WebviewGuestIntentIdentity,
): void {
  webPreferences.sandbox = true;
  webPreferences.contextIsolation = true;
  webPreferences.webSecurity = true;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.webviewTag = false;
  delete webPreferences.preload;

  for (const key of [
    "preload",
    "nodeintegration",
    "nodeintegrationinsubframes",
    "disablewebsecurity",
    "allowpopups",
    "webpreferences",
  ]) {
    delete params[key];
  }
  // With popups fully disabled, target=_blank / window.open is dropped before it reaches the main
  // process and the click does nothing. Main opens it on report; did-attach's setWindowOpenHandler
  // still refuses a new window and only loads the address into the current page.
  params.allowpopups = "true";
  params.src = "about:blank";
  params.partition = intent.partition;
}

export interface WillAttachDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * The fail-closed decision must happen before the guest is created. The initial URL and partition
 * never accept "fix it up and let it through": otherwise an attacker could consume a legitimate
 * intent and the real webview would then fail to attach.
 */
export function validateWebviewAttach(
  params: WebviewAttachParams,
  intent: WebviewGuestIntentIdentity | null,
): WillAttachDecision {
  if (!intent) return { allowed: false, reason: "没有 Main 预登记的 guest intent" };
  if ((params.src ?? "about:blank") !== "about:blank") {
    return { allowed: false, reason: "guest 初始地址必须为 about:blank" };
  }
  if (params.partition !== intent.partition) {
    return { allowed: false, reason: "guest partition 与 intent 不匹配" };
  }
  if (intent.partition.startsWith("persist:")) {
    return { allowed: false, reason: "guest partition 必须是内存 partition" };
  }
  return { allowed: true };
}

export interface GuestSecurityCallbacks {
  onBlocked(info: { url: string; pattern: string; cause?: "document" }): void;
  openInPage(url: string): void;
  onDownload?(info: { intercepted: boolean; filename: string; url: string; savedTo?: string }): void;
}

/** After did-attach, immediately install Anywhere's navigation, permission, popup and download policies on the real guest. */
export function installGuestSecurity(
  wc: WebContents,
  identity: WebviewGuestIntentIdentity,
  callbacks: GuestSecurityCallbacks,
): void {
  installPermissionHandlers(wc.session, `browser-guest:${identity.sessionId}:${identity.generation}`);
  installNavigationDenyGuard(wc, {
    onBlocked: callbacks.onBlocked,
    mayNavigate: pageMayNavigateTo,
    getCurrentUrl: () => wc.getURL(),
    openInPage: (url) => callbacks.openInPage(normalizeNavigableInput(url)),
  });

  wc.session.on("will-download", (_event, item, source) => {
    // The partition is unique per generation, so this listener only serves the current guest and never mishandles downloads of an old Host.
    const raw = item.getFilename().replace(/[\\/\u0000]/g, "_") || "download";
    const sourceUrl = source?.getURL?.() || wc.getURL();
    if (isDangerousDownloadFilename(raw)) {
      item.cancel();
      callbacks.onDownload?.({ intercepted: true, filename: raw, url: sourceUrl });
      return;
    }
    const { app } = require("electron") as typeof import("electron");
    const dir = app.getPath("downloads");
    let target = path.join(dir, raw);
    if (fs.existsSync(target)) {
      const dot = raw.lastIndexOf(".");
      const stem = dot > 0 ? raw.slice(0, dot) : raw;
      const ext = dot > 0 ? raw.slice(dot) : "";
      target = path.join(dir, `${stem}-${Date.now()}${ext}`);
    }
    item.setSavePath(target);
    callbacks.onDownload?.({
      intercepted: false,
      filename: raw,
      url: sourceUrl,
      savedTo: target,
    });
  });
}

export interface GuestHookManager {
  findWillAttachIntent(host: WebContents, partition: string): WebviewGuestIntentIdentity | null;
  claimWillAttach(intent: WebviewGuestIntentIdentity): boolean;
  observeAttachedGuest(host: WebContents, guest: WebContents): void;
}

/** Main-window level hook: any webview without a matching pre-registered intent is blocked before creation. */
export function installWebviewGuestHooks(
  win: BrowserWindow,
  manager: GuestHookManager,
  log: (message: string) => void = console.warn,
): void {
  win.webContents.on("will-attach-webview", (event, preferences, params) => {
    const partition = typeof params.partition === "string" ? params.partition : "";
    const intent = manager.findWillAttachIntent(win.webContents, partition);
    const decision = validateWebviewAttach(params, intent);
    if (!decision.allowed || !intent || !manager.claimWillAttach(intent)) {
      event.preventDefault();
      log(`[browser-guest] 拒绝 webview attach: ${decision.reason ?? "intent 已消费"}`);
      return;
    }
    hardenWebviewPreferences(preferences, params, intent);
  });
  win.webContents.on("did-attach-webview", (_event, guest) => {
    manager.observeAttachedGuest(win.webContents, guest);
  });
}
