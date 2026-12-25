/**
  * Product-level facade for built-in browser settings plus browser-MCP mutual exclusion.
 *
  * - The deployment-shape and master-switch check moved to `browser-feature.ts` (a low-level module that only depends
  *   on db, so low-level consumers like the resource list can use it without a cycle); it is re-exported here so
  * - Mutual exclusion: on a desktop deployment with the built-in browser on, ordinary browser-type MCPs (playwright/
  *   puppeteer/browser*…) are forced to look disabled (three layers: list projection, enable interception, chat
  *   injection filtering); web deployments are not constrained (no built-in browser there).
 *
  * Turning the master switch off: the anywhere-browser MCP is not injected (so its tools simply do not exist),
  * browser guidance is not injected, the browser manual skill leaves the resource list, and the frontend hides the browser tab.
 */

import { browserFeatureActive } from "./browser-feature";
import { listMcp } from "./resource-service";

export {
  BROWSER_SETTINGS_KEY,
  BROWSER_GUIDE_SKILL_NAME,
  isDesktopDeployment,
  loadBrowserSettings,
  saveBrowserSettings,
  browserFeatureActive,
} from "./browser-feature";
export type { BrowserSettings } from "./browser-feature";

/**
  * Heuristic for recognizing a browser-type MCP: the name / command / URL hits a keyword (lowercase substring).
  * Both shapes are supported: McpItem (nested config) and EngineMcpConfig (flat command/url).
 */
const BROWSER_MCP_KEYWORDS = [
  "playwright",
  "puppeteer",
  "browser",
  "chrome",
  "chromium",
  "selenium",
  "stagehand",
  "browserbase",
  "devtools",
  "chrome-remote",
  "cdp",
];

export function isBrowserMcpItem(item: {
  name?: string;
  command?: string;
  url?: string;
  config?: { command?: string; url?: string };
}): boolean {
  const config = (item.config ?? {}) as { command?: string; url?: string };
  const haystack = [
    item.name || "",
    item.command || "",
    item.url || "",
    config.command || "",
    config.url || "",
  ]
    .join(" ")
    .toLowerCase();
  return BROWSER_MCP_KEYWORDS.some((kw) => haystack.includes(kw));
}

/** Whether the exclusion applies: desktop deployment && built-in browser on. */
export function browserMcpLocked(): boolean {
  return browserFeatureActive();
}

export interface BrowserMcpSummary {
  name: string;
  state_key: string;
  enabled: boolean;
}

/** Every browser-type MCP (for the frontend to list as a hint; `enabled` is the projected value while excluded). */
export function listBrowserMcps(): BrowserMcpSummary[] {
  const locked = browserMcpLocked();
  return listMcp()
    .filter(isBrowserMcpItem)
    .map((item) => ({
      name: item.name,
      state_key: item.state_key,
      enabled: locked ? false : item.enabled,
    }));
}

type BrowserLifecycleOperation = "destroy" | "suspend" | "restore";
const BROWSER_LIFECYCLE = {
  destroy: { method: "DELETE", suffix: "", confirmation: "destroyed", code: "BROWSER_CLEANUP_FAILED" },
  suspend: { method: "POST", suffix: "/suspend", confirmation: "suspended", code: "BROWSER_SUSPEND_FAILED" },
  restore: { method: "POST", suffix: "/restore", confirmation: "restored", code: "BROWSER_RESTORE_FAILED" },
} as const;

async function updateDesktopBrowserLifecycle(
  sessionId: string,
  operation: BrowserLifecycleOperation,
  options: { required?: boolean },
): Promise<void> {
  const base = (process.env.ANYWHERE_DESKTOP_BROWSER_BRIDGE || "").replace(/\/+$/, "");
  // A web deployment has no desktop resources to release or restore.
  if (!base) return;
  const token = process.env.ANYWHERE_DESKTOP_BROWSER_TOKEN || "";
  const action = BROWSER_LIFECYCLE[operation];
  try {
    if (!token || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw new Error("Invalid desktop browser lifecycle configuration");
    const response = await fetch(`${base}/internal/session/${sessionId}/browser${action.suffix}`, {
      method: action.method,
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`Desktop browser ${operation} was rejected`);
    const confirmation = await response.json() as Record<string, unknown>;
    if (confirmation?.[action.confirmation] !== true) throw new Error(`Desktop browser ${operation} was not confirmed`);
  } catch (error) {
    if (options.required) throw Object.assign(new Error(`Desktop browser ${operation} failed`, { cause: error }), { status: 502, code: action.code, retryable: true });
    /* Best-effort callers may rely on idle reclamation; lifecycle transitions require confirmation. */
  }
}

/** Permanently retire a deleted session. An explicit restore can never undo this operation. */
export async function destroyDesktopBrowser(sessionId: string, options: { required?: boolean } = {}): Promise<void> {
  await updateDesktopBrowserLifecycle(sessionId, "destroy", options);
}

/** After engine archive confirmation, close every page and reject scripts until an explicit restore. */
export async function suspendDesktopBrowser(sessionId: string, options: { required?: boolean } = {}): Promise<void> {
  await updateDesktopBrowserLifecycle(sessionId, "suspend", options);
}

/** After engine unarchive confirmation and before product unarchive, allow new pages without restoring old resources. */
export async function restoreDesktopBrowser(sessionId: string, options: { required?: boolean } = {}): Promise<void> {
  await updateDesktopBrowserLifecycle(sessionId, "restore", options);
}
