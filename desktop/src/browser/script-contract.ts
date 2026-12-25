/** The only message surface between an ephemeral script Worker and the browser owner. */
export interface BrowserScriptCommand {
  action: string;
  tabId?: string;
  params?: Record<string, unknown>;
}
export interface BrowserScriptImage {
  data: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
}
export interface BrowserScriptResult {
  value?: unknown;
  images?: BrowserScriptImage[];
}
export type BrowserScriptTransport = (command: BrowserScriptCommand) => Promise<BrowserScriptResult>;
export interface BrowserActionRecord {
  action: "navigate" | "open" | "select" | "close" | "click" | "fill" | "key" | "scroll" | "hover" | "select_option" | "wait" | "read" | "screenshot" | "autofill" | "other";
  tab_id?: string;
  detail?: Record<string, unknown>;
}
export interface BrowserScriptOutput {
  content: Array<{ type: "text"; text: string } | ({ type: "image" } & BrowserScriptImage)>;
  isError?: boolean;
  presentation?: { type: "browser_actions"; actions: BrowserActionRecord[] };
}
