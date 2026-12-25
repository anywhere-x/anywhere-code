import type { WebContents } from "electron";
import { credentialHostMatches } from "./credential-host";
import { scriptAccessibleInfo, scriptElementState, type ScriptFrame, type ScriptInputOperation } from "./script-locator";

/**
 * Session browser CDP control layer (webContents.debugger).
 *
 * Every agent-side operation (arriving through the HTTP bridge) is implemented here: snapshots use an
 * injected script to collect interactive elements (tagged with data-anywhere-ref), clicks and
 * typing use real CDP Input events (trusted events, compatible with React controlled components),
 * and page text/structure is returned to the LLM in one go. Each view gets a serial command queue, so
 * concurrent CDP commands never interleave.
 */

export interface SnapshotElement {
  ref: string;
  tag: string;
  role: string;
  name: string;
  /**Element id and class (locating aid: corresponds to the #id/.cls of a user @element[...] reference). */
  id: string;
  classes: string;
  value?: string;
  href?: string;
  options?: Array<{ value: string; label: string }>;
  rect: { x: number; y: number; width: number; height: number };
  /**Origin of the iframe the element lives in (cross-frame marker; rect is relative to that iframe's viewport). */
  frame?: string;
}

export interface BrowserSnapshot {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  pageHeight: number;
  /**Position of each iframe inside the main frame (lets the model understand iframe element coordinates). */
  frames: Array<{ src: string; rect: { x: number; y: number; width: number; height: number } }>;
  elements: SnapshotElement[];
  text: string;
  truncated: boolean;
  text_truncated: boolean;
}

/**Autofill result; on a miss it carries page diagnostics (input distribution / iframe count). */
export interface FillCredentialsResult {
  filled: boolean;
  usernameFilled: boolean;
  diagnostic?: { inputCount: number; types: Record<string, number>; iframes: number };
}

export interface KeyDescriptor {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const MAX_ELEMENTS = 500;
/** Serialized element records share one budget; names are never sliced into false exact matches. */
const MAX_ELEMENT_STRING_LENGTH = 100000;
const MAX_TEXT_LENGTH = 30000;
const REF_ATTR = "data-anywhere-ref";
const REF_PATTERN = /^(?:f\d+:)?e\d+$/;

/** Lookup boundary matching the snapshot: the current document and all open shadow roots, never
 * piercing closed roots. Used by the embedded page-operation script so it stays self-contained. */
function queryOpenRoots(selector: string): Element[] {
  const result: Element[] = [];
  const visit = (root: Document | ShadowRoot): void => {
    result.push(...Array.from(root.querySelectorAll(selector)));
    for (const element of Array.from(root.querySelectorAll("*"))) {
      if (element.shadowRoot) visit(element.shadowRoot);
    }
  };
  visit(document);
  return result;
}
const OPEN_ROOT_QUERY = `const queryOpenRoots = ${queryOpenRoots.toString()};`;

/** In-page collection script: marks interactive elements and returns a structured snapshot (serialised
 * back with returnByValue). Coverage: open Shadow DOM, tables/labels/onclick/media elements, long text. */
const COLLECTOR = `(() => {
  const scriptAccessibleInfo = ${scriptAccessibleInfo.toString()};
  const ATTR = ${JSON.stringify(REF_ATTR)};
  const MAX = ${MAX_ELEMENTS};
  const interactiveSelector = [
    "a[href]", "button", "input", "select", "textarea", "summary", "label",
    "h1", "h2", "h3", "h4", "h5", "h6", "img", "table", "video", "audio",
    "[onclick]", "[tabindex]:not([tabindex='-1'])", "[role]", "[contenteditable=true]",
  ].join(",");
  const frameworkClickableSelector = [
    "[class*='SearchResultBox_item']", "[class*='search-result']", "[class*='searchResult']",
    "[class*='dropdown-item']", "[class*='select-option']", "[class*='option-item']",
  ].join(",");

  // Clear old ref marks (including inside shadow roots) so refs cannot drift across snapshots.
  const clearOld = (root) => {
    try {
      root.querySelectorAll("[" + ATTR + "]").forEach((el) => el.removeAttribute(ATTR));
      root.querySelectorAll("*").forEach((el) => { if (el.shadowRoot) clearOld(el.shadowRoot); });
    } catch (_) {}
  };
  clearOld(document);

  const elements = [];
  let truncated = false;
  let remainingElementStrings = ${MAX_ELEMENT_STRING_LENGTH};
  let elementStringBudgetExhausted = false;

  const visit = (el) => {
    if (elements.length >= MAX || elementStringBudgetExhausted) { truncated = true; return; }
    const accessible = scriptAccessibleInfo(el);
    if (accessible.hidden) return;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 && rect.height < 2) return;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return;
    const tag = el.tagName.toLowerCase();
    const { role, name } = accessible;
    const ref = "e" + elements.length;
    const item = {
      ref, tag, role, name,
      id: el.id || "",
      classes: (typeof el.className === "string" ? el.className : "").split(/\\s+/).filter(Boolean).slice(0, 4).join(" "),
      rect: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
    };
    if (tag === "input" || tag === "textarea") {
      item.value = el.type === "password" ? "********" : String(el.value || "").slice(0, 120);
    }
    if (tag === "a") item.href = el.href.slice(0, 300);
    if (tag === "table") {
      // Table data summary: row/column counts + first-row header + text of the first few rows (data the model can read).
      const rows = el.rows ? el.rows.length : 0;
      const cols = rows && el.rows[0] && el.rows[0].cells ? el.rows[0].cells.length : 0;
      item.table = {
        rows, cols,
        preview: (el.innerText || "").replace(/[ \\t]+/g, " ").replace(/\\n{2,}/g, "\\n").trim().slice(0, 1500),
      };
    }
    if (tag === "select") {
      item.options = Array.from(el.options).slice(0, 20).map((o) => ({ value: String(o.value).slice(0, 100), label: String(o.label || o.value).slice(0, 100) }));
    }
    const stringCost = JSON.stringify(item).length;
    if (stringCost > remainingElementStrings) {
      truncated = true;
      elementStringBudgetExhausted = true;
      return;
    }
    remainingElementStrings -= stringCost;
    el.setAttribute(ATTR, ref);
    elements.push(item);
  };

  // Recursive collection: document + every open shadowRoot (closed ones cannot be pierced — a known limitation).
  const collect = (root) => {
    let frameworkCandidates;
    let baseCandidates;
    try {
      // Framework clickable nodes (search results / dropdown items / pointer cursor) are few and most
      // likely the click target, so they are queued first — otherwise a flood of basic controls fills
      // the MAX quota and refs are lost. Deduplicated with a Set: one node can match both a framework
      // class and the pointer probe.
      frameworkCandidates = new Set(root.querySelectorAll(frameworkClickableSelector));
      const pointerNodes = root.querySelectorAll("div,span,li");
      for (let i = 0; i < pointerNodes.length && i < 3000; i++) {
        const el = pointerNodes[i];
        // textContent does not trigger layout: filter out text-less nodes fast, then check the computed cursor.
        const raw = (el.textContent || "").replace(/\\s+/g, " ").trim();
        if (raw && raw.length <= 200 && getComputedStyle(el).cursor === "pointer") frameworkCandidates.add(el);
      }
      baseCandidates = root.querySelectorAll(interactiveSelector);
    } catch (_) {}
    const seen = new Set();
    for (const el of [...frameworkCandidates, ...baseCandidates]) {
      if (elements.length >= MAX || elementStringBudgetExhausted) { truncated = true; break; }
      if (seen.has(el)) continue;
      seen.add(el);
      visit(el);
    }
    if (elements.length >= MAX || elementStringBudgetExhausted) { truncated = true; return; }
    let all;
    try { all = root.querySelectorAll("*"); } catch (_) { return; }
    for (const el of all) {
      if (el.shadowRoot) collect(el.shadowRoot);
      if (elements.length >= MAX || elementStringBudgetExhausted) { truncated = true; return; }
    }
  };
  collect(document);

  const rawText = (document.body ? document.body.innerText : "").replace(/\\n{3,}/g, "\\n\\n");
  const text_truncated = rawText.length > ${MAX_TEXT_LENGTH};
  const text = rawText.slice(0, ${MAX_TEXT_LENGTH});
  return {
    url: location.href,
    title: document.title,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    pageHeight: document.documentElement.scrollHeight,
    elements, text, truncated, text_truncated,
  };
})()`;

/**Common key names -> CDP key descriptors. */
const KEY_TABLE: Record<string, KeyDescriptor> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

function keyDescriptor(name: string): KeyDescriptor | null {
  const lower = name.toLowerCase();
  if (KEY_TABLE[lower]) return KEY_TABLE[lower];
  if (name.length === 1) {
    return {
      key: name,
      code: name === " " ? "Space" : `Key${name.toUpperCase()}`,
      keyCode: name.toUpperCase().charCodeAt(0),
      text: name,
    };
  }
  return null;
}

export interface ElementLocator {
  /** CSS selector evaluated in every frame. */
  selector?: string;
  /** Normalized visible text; exact match is preferred, then substring match. */
  text?: string;
}

export interface BrowserOps {
  snapshot(): Promise<BrowserSnapshot>;
  click(ref: string, locator?: ElementLocator): Promise<{ clicked: boolean; tag?: string; frame?: string; trusted?: boolean }>;
  type(ref: string, text: string, submit?: boolean): Promise<{ typed: boolean; submitted: boolean }>;
  pressKey(key: string): Promise<{ pressed: boolean }>;
  scroll(direction: "up" | "down", amount?: number): Promise<void>;
  evaluate(expression: string): Promise<unknown>;
  /**Evaluate in every frame context of the page (cross-origin iframes included), returning results per frame. */
  evaluateAll(expression: string): Promise<Array<{ frame: string; value: unknown }>>;
  /** Script API uses immutable CDP context identities; failures are never silently omitted. */
  scriptEvaluateMain(expression: string, signal?: AbortSignal): Promise<unknown>;
  scriptEvaluateAll(expression: string, signal?: AbortSignal): Promise<ScriptFrame[]>;
  scriptEvaluate(frame: string, expression: string, signal?: AbortSignal): Promise<unknown>;
  /** Resolve a real DOM node, then use trusted CDP input in its target session. */
  scriptInput(frame: string, elementExpression: string, operation: ScriptInputOperation, value?: string, signal?: AbortSignal): Promise<void>;
  /**Autofill: write into the page's username/password fields (native setter + input/change events). */
  fillCredentials(username: string, password: string, urlPattern: string): Promise<FillCredentialsResult>;
  /**Hover: dispatch mouseMoved at the element centre (trusted; inside an iframe it is a JS mouseover). */
  hover(ref: string): Promise<{ hovered: boolean }>;
  /**Dropdown select: pick options by values (a multi-select applies all of them). */
  selectOption(ref: string, values: string[]): Promise<{ selected: boolean; applied: string[] }>;
  /**Wait: until text appears in some frame's body (default <=10s) or a plain delay of time ms. */
  waitFor(text: string | undefined, time: number | undefined): Promise<{ matched: boolean }>;
  /**Page console log ring (last 100 entries, uncaught exceptions included). */
  consoleMessages(): Promise<Array<{ type: string; text: string; time: string }>>;
  /**Network request ring (last 200 entries: method/url/status/type). */
  networkRequests(): Promise<Array<{ method: string; url: string; status: number; type: string }>>;
  /**Element inspection: info for the element at a viewport coordinate (tag/selector/rect/key styles). */
  inspectAt(x: number, y: number): Promise<InspectHit | null>;
  /**
   * Capture one JPEG frame. Reads the guest's own page bitmap: a debugger-protocol screenshot of a
   * nearly transparent webview would capture the host window behind it.
   */
  captureJpeg(opts?: { maxEdge?: number; quality?: number }): Promise<{
    dataBase64: string;
    width: number;
    height: number;
  }>;
  dispose(): void;
}

export interface InspectHit {
  tag: string;
  id: string;
  classes: string;
  role: string;
  text: string;
  /**URL of the iframe hit (used for frame routing). */
  src?: string;
  /**Origin of the iframe the element lives in (cross-frame hit marker). */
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


/** Element inspection probe script (runs in the given frame context; on an iframe hit it returns src for routing). */
function inspectProbeScript(x: number, y: number): string {
  return `(() => {
    const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const tag = el.tagName.toLowerCase();
    return {
      tag,
      id: el.id || "",
      classes: (typeof el.className === "string" ? el.className : "").slice(0, 120),
      role: el.getAttribute("role") || "",
      text: (el.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 60),
      src: tag === "iframe" || tag === "frame" ? (el.currentSrc || el.getAttribute("src") || "") : "",
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      styles: {
        display: cs.display, position: cs.position,
        fontSize: cs.fontSize, color: cs.color, backgroundColor: cs.backgroundColor,
        margin: cs.margin, padding: cs.padding,
      },
    };
  })()`;
}

/** Re-check the current frame origin and then find and fill the form, all within one synchronous execution. */
function buildFillScript(payloadJson: string, trustedOrigin: string): string {
  return `
    (() => {
      // This script only runs in the isolated world created by the product; the page cannot replace the native getters here.
      const originGetter = Object.getOwnPropertyDescriptor(globalThis, "origin")?.get;
      if (!originGetter || originGetter.call(globalThis) !== ${JSON.stringify(trustedOrigin)}) {
        return { filled: false, usernameFilled: false };
      }
      const cred = ${payloadJson};
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
      const setNative = (el, value) => {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, "value");
        if (desc && desc.set) desc.set.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      const collectInputs = (root, out) => {
        try { root.querySelectorAll("input").forEach((el) => out.push(el)); } catch (_) {}
        try {
          root.querySelectorAll("*").forEach((el) => { if (el.shadowRoot) collectInputs(el.shadowRoot, out); });
        } catch (_) {}
      };
      const inputs = [];
      collectInputs(document, inputs);
      const isPassword = (el) => {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
        return t === "password" || ac === "current-password" || ac === "new-password";
      };
      const pws = inputs.filter((el) => isPassword(el) && visible(el));
      if (!pws.length) {
        const types = {};
        inputs.forEach((el) => {
          const t = (el.getAttribute("type") || "text").toLowerCase();
          types[t] = (types[t] || 0) + 1;
        });
        return {
          filled: false, usernameFilled: false,
          diagnostic: { inputCount: inputs.length, types, iframes: document.querySelectorAll("iframe").length },
        };
      }
      const pw = pws[pws.length - 1];
      const scopeInputs = [];
      const scopeHost = pw.closest("form");
      if (scopeHost) collectInputs(scopeHost, scopeInputs);
      else collectInputs(document, scopeInputs);
      const textInputs = scopeInputs.filter((el) => {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        return t !== "password" && !["hidden", "submit", "button", "checkbox", "radio", "file", "image"].includes(t) && visible(el);
      });
      const user = textInputs.find((el) => !el.value) || textInputs[0];
      let usernameFilled = false;
      if (user) { setNative(user, cred.username); usernameFilled = true; }
      setNative(pw, cred.password);
      pw.dispatchEvent(new Event("blur", { bubbles: true }));
      return { filled: true, usernameFilled };
    })()
  `;
}

export function createBrowserOps(wc: WebContents): BrowserOps {
  let attached = false;
  let queue: Promise<unknown> = Promise.resolve();
  /** Cross-frame ref routing of the last snapshot (external ref -> context + in-iframe ref). */
  const refFrames = new Map<string, { contextId: number; sessionId?: string; inner: string }>();
  /** All CDP commands are serialised: one view runs one command at a time, so interleaving is impossible. */
  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // Every default execution context of the page (main frame + each iframe).
  // Contexts of same-origin iframes show up directly in the main session's Runtime events; a
  // cross-origin iframe is an OOPIF (separate process/target) and only emits events on its own
  // sessionId after Target.setAutoAttach(flatten) attaches it automatically — both paths land in
  // this one registry.
  interface CtxEntry {
    key: string; // `${sessionId}:${contextId}`
    contextId: number;
    sessionId?: string; // omitted = main session
    frameId?: string;
    origin: string;
    url: string;
    isMain?: boolean;
  }
  const frameContexts = new Map<string, CtxEntry>();
  const executionIdentities = new Map<string, string>();
  let contextListener: ((_e: unknown, method: unknown, params: unknown, sessionId: unknown) => void) | null = null;

  // console/network log rings (Playwright MCP alignment: browser_console_messages / browser_network_requests)
  const consoleRing: Array<{ type: string; text: string; time: string }> = [];
  const networkMap = new Map<string, { method: string; url: string; status: number; type: string }>();
  const networkOrder: string[] = [];

  function ensureDebugger(): void {
    if (attached) return;
    wc.debugger.attach("1.3");
    attached = true;
    contextListener = (_e, method, params, sessionId) => {
      const m = method as string;
      const sid = typeof sessionId === "string" ? sessionId : "";
      const p = params as
        | {
            context?: { id: number; uniqueId?: string; origin?: string; name?: string; auxData?: { isDefault?: boolean; frameId?: string } };
            executionContextId?: number;
            sessionId?: string;
            targetInfo?: { type?: string };
          }
        | undefined;
      if (m === "Runtime.executionContextCreated" && p?.context) {
        const key = `${sid}:${p.context.id}`;
        if (p.context.uniqueId) executionIdentities.set(key, p.context.uniqueId);
        if (p.context.auxData?.isDefault) frameContexts.set(key, {
          key,
          contextId: p.context.id,
          sessionId: sid || undefined,
          frameId: p.context.auxData.frameId,
          origin: p.context.origin || "",
          url: p.context.name || "",
        });
      } else if (m === "Runtime.executionContextDestroyed" && typeof p?.executionContextId === "number") {
        frameContexts.delete(`${sid}:${p.executionContextId}`);
        executionIdentities.delete(`${sid}:${p.executionContextId}`);
      } else if (m === "Runtime.executionContextsCleared") {
        for (const k of [...frameContexts.keys()]) if (k.startsWith(`${sid}:`)) frameContexts.delete(k);
        for (const k of [...executionIdentities.keys()]) if (k.startsWith(`${sid}:`)) executionIdentities.delete(k);
      } else if (m === "Target.attachedToTarget" && p?.targetInfo?.type === "iframe" && typeof p.sessionId === "string") {
        // OOPIF already attached: enable Runtime on its session and harvest that frame's execution contexts.
        void send("Runtime.enable", {}, p.sessionId).catch(() => {});
      } else if (m === "Target.detachedFromTarget" && typeof p?.sessionId === "string") {
        for (const k of [...frameContexts.keys()]) if (k.startsWith(`${p.sessionId}:`)) frameContexts.delete(k);
        for (const k of [...executionIdentities.keys()]) if (k.startsWith(`${p.sessionId}:`)) executionIdentities.delete(k);
      } else if (m === "Runtime.consoleAPICalled" && !sid) {
        const args = ((params as { args?: Array<{ value?: unknown; description?: string }> })?.args) || [];
        const text = args.map((a) => String(a.value ?? a.description ?? "")).join(" ").slice(0, 500);
        consoleRing.push({ type: String((params as { type?: string })?.type || "log"), text, time: new Date().toISOString() });
        if (consoleRing.length > 100) consoleRing.shift();
      } else if (m === "Runtime.exceptionThrown" && !sid) {
        const det = ((params as { exceptionDetails?: { text?: string; exception?: { description?: string } } })?.exceptionDetails) || {};
        const text = String(det.exception?.description || det.text || "").slice(0, 500);
        if (text) {
          consoleRing.push({ type: "error", text, time: new Date().toISOString() });
          if (consoleRing.length > 100) consoleRing.shift();
        }
      } else if (m === "Network.requestWillBeSent" && !sid) {
        const q = params as { requestId?: string; request?: { method?: string; url?: string }; type?: string };
        if (q.requestId && q.request?.url && !q.request.url.startsWith("data:")) {
          networkMap.set(q.requestId, { method: String(q.request.method || "GET"), url: q.request.url, status: 0, type: String(q.type || "Other") });
          networkOrder.push(q.requestId);
          if (networkOrder.length > 200) networkMap.delete(networkOrder.shift() as string);
        }
      } else if (m === "Network.responseReceived" && !sid) {
        const q = params as { requestId?: string; response?: { status?: number } };
        const hit = q.requestId ? networkMap.get(q.requestId) : undefined;
        if (hit && q.response?.status) hit.status = q.response.status;
      }
    };
    try {
      wc.debugger.on("message", contextListener as never);
    } catch {
      /* Attach failures are handled by send */
    }
    void send("Runtime.enable").catch(() => {});
    void send("Network.enable").catch(() => {});
    // Auto-attach cross-origin iframe (OOPIF) targets: flatten mode routes commands by sessionId.
    void send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
  }

  function send<T = unknown>(method: string, params?: object, sessionId?: string): Promise<T> {
    ensureDebugger();
    return wc.debugger.sendCommand(method, params ?? {}, sessionId) as Promise<T>;
  }

  /** One JPEG frame. guest.capturePage returns page pixels even when the page is nearly transparent, so Anywhere never shows through. */
  async function captureViaCdp(opts?: {
    maxEdge?: number;
    quality?: number;
  }): Promise<{
    dataBase64: string;
    width: number;
    height: number;
  }> {
    const maxEdge = Math.max(80, Math.min(3840, Math.round(opts?.maxEdge ?? 1568)));
    const quality = Math.max(30, Math.min(100, Math.round(opts?.quality ?? 85)));
    let image = await wc.capturePage();
    if (image.isEmpty()) throw new Error("截图为空");
    let size = image.getSize();
    const long = Math.max(size.width, size.height);
    if (long > maxEdge) {
      const scale = maxEdge / long;
      image = image.resize({
        width: Math.max(1, Math.round(size.width * scale)),
        height: Math.max(1, Math.round(size.height * scale)),
      });
      size = image.getSize();
    }
    return {
      dataBase64: image.toJPEG(quality).toString("base64"),
      width: size.width,
      height: size.height,
    };
  }

  async function evalScript<T>(expression: string): Promise<T> {
    const r = await send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description || d.text || "页面脚本执行失败");
    }
    return r.result?.value as T;
  }

  /** Evaluate in the given execution context (routed across sessions); null while an exception or navigation is in flight. */
  async function evalInContext<T>(
    expression: string,
    info: { contextId: number; sessionId?: string; uniqueId?: string },
  ): Promise<T | null> {
    try {
      const r = await send<{ result?: { value?: T } }>(
        "Runtime.evaluate",
        {
          expression,
          returnByValue: true,
          awaitPromise: true,
          ...(info.uniqueId ? { uniqueContextId: info.uniqueId } : { contextId: info.contextId }),
        },
        info.sessionId,
      );
      return (r.result?.value as T) ?? null;
    } catch {
      return null;
    }
  }

  /** All default page contexts, main frame first; isMain/URL are measured once and then cached. */
  async function activeContexts(): Promise<CtxEntry[]> {
    ensureDebugger();
    // Wait for the event only when the registry is empty (debugger just attached / page cleared); the hot
    // path waits 0 ms — the previous unconditional 150ms sleep added a fixed 150ms to every cold hover probe.
    if (frameContexts.size === 0) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const out: CtxEntry[] = [];
    for (const info of frameContexts.values()) {
      if (info.isMain === undefined) {
        // Probe the main frame marker + page URL in one go: an event's name/origin is often empty or only
        // carries the scheme and cannot be correlated with iframe.src, so it has to be measured.
        const probe = await evalInContext<[boolean, string] | null>("[window.top === window, location.href]", info);
        if (Array.isArray(probe) && probe.length === 2) {
          info.isMain = probe[0] === true;
          info.url = String(probe[1] || "") || info.url;
        } else {
          info.isMain = false;
        }
      }
      out.push(info);
    }
    out.sort((a, b) => Number(b.isMain === true) - Number(a.isMain === true));
    return out;
  }

  /** In-iframe element click script (JS click — no main-viewport coordinate conversion needed across frames). */
  function frameClickScript(innerRef: string): string {
    return `(() => {
      ${OPEN_ROOT_QUERY}
      const el = queryOpenRoots('[${REF_ATTR}=${JSON.stringify(innerRef)}]')[0];
      if (!el) return null;
      try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (_) {}
      el.click();
      return { tag: el.tagName.toLowerCase() };
    })()`;
  }

  interface LocatorMatch {
    count: number;
    exactCount: number;
    tooMany?: boolean;
    hitOk?: boolean;
    candidate?: {
      tag: string;
      text: string;
      rect: { x: number; y: number; width: number; height: number };
    };
  }

  function locatorProbeScript(locator: ElementLocator, action: "probe" | "locate" | "click"): string {
    const payload = JSON.stringify({
      selector: (locator.selector || "*").slice(0, 1000),
      text: (locator.text || "").replace(/\s+/g, " ").trim().slice(0, 500),
      action,
    });
    return `(() => {
      ${OPEN_ROOT_QUERY}
      const arg = ${payload};
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width >= 2 && r.height >= 2 && cs.display !== "none" && cs.visibility !== "hidden";
      };
      const normalized = (el) => (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
      let nodes;
      try { nodes = queryOpenRoots(arg.selector); } catch (_) {
        return { count: -1, exactCount: 0 };
      }
      nodes = nodes.filter(visible);
      if (arg.text) {
        const exact = nodes.filter((el) => normalized(el) === arg.text);
        if (exact.length) nodes = exact;
        else nodes = nodes.filter((el) => normalized(el).includes(arg.text));
      }
      // Filter by text first, then guard on count: a broad selector with exact text is legitimate, so only
      // an excess after filtering is refused (prevents a huge-DOM synchronous walk from hanging).
      if (nodes.length > 2000) return { count: nodes.length, exactCount: 0, tooMany: true };
      const target = nodes.length === 1 ? nodes[0] : null;
      if (target && arg.action !== "probe") {
        try { target.scrollIntoView({ block: "center", inline: "center" }); } catch (_) {}
        if (arg.action === "click") target.click();
      }
      const rect = target ? target.getBoundingClientRect() : null;
      // Main-frame hit check: elementFromPoint at the centre must hit the target or one of its ancestors,
      // otherwise it is covered by an overlay/sticky header and the click is refused (no accidental overlay clicks).
      let hitOk = true;
      if (target && rect && arg.action === "locate") {
        const cx = Math.round(rect.x + rect.width / 2), cy = Math.round(rect.y + rect.height / 2);
        let hit = document.elementFromPoint(cx, cy);
        while (hit && hit.shadowRoot) {
          const inner = hit.shadowRoot.elementFromPoint(cx, cy);
          if (!inner || inner === hit) break;
          hit = inner;
        }
        hitOk = !!hit && (hit === target || target.contains(hit) || (hit.contains && hit.contains(target)));
      }
      return {
        count: nodes.length,
        exactCount: arg.text ? nodes.filter((el) => normalized(el) === arg.text).length : 0,
        hitOk,
        candidate: target && rect ? {
          tag: target.tagName.toLowerCase(),
          text: normalized(target).slice(0, 200),
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        } : undefined,
      };
    })()`;
  }

  async function clickLocator(locator: ElementLocator): Promise<{ clicked: boolean; tag?: string; frame?: string; trusted?: boolean }> {
    const selector = (locator.selector || "").trim();
    const text = (locator.text || "").replace(/\s+/g, " ").trim();
    if (!selector && !text) return { clicked: false };
    const contexts = await activeContexts();
    const matches: Array<{ ctx: CtxEntry; result: LocatorMatch }> = [];
    for (const ctx of contexts) {
      const result = await evalInContext<LocatorMatch>(locatorProbeScript({ selector: selector || "*", text }, "probe"), ctx);
      if (!result) continue;
      if (result.count < 0) throw new Error(`非法 CSS selector: ${selector}`);
      if (result.count > 0) matches.push({ ctx, result });
    }
    const exactMatches = matches.filter((match) => match.result.exactCount > 0);
    const effectiveMatches = exactMatches.length ? exactMatches : matches;
    const total = effectiveMatches.reduce(
      (sum, match) => sum + (exactMatches.length ? match.result.exactCount : match.result.count),
      0,
    );
    if (total === 0) return { clicked: false };
    if (total !== 1) throw new Error(`元素定位不唯一：${total} 个元素匹配 selector=${JSON.stringify(selector || "*")} text=${JSON.stringify(text)}`);
    const match = effectiveMatches[0];
    if (match.ctx.isMain) {
      const located = await evalInContext<LocatorMatch>(locatorProbeScript({ selector: selector || "*", text }, "locate"), match.ctx);
      if (!located?.candidate) return { clicked: false };
      if (located.hitOk === false) {
        throw new Error(`元素中心点被其他元素遮挡（遮罩/浮层/固定头部），拒绝点击：selector=${JSON.stringify(selector || "*")} text=${JSON.stringify(text)}`);
      }
      const rect = located.candidate.rect;
      await dispatchClick(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { clicked: true, tag: located.candidate.tag, frame: "main", trusted: true };
    }
    const clicked = await evalInContext<LocatorMatch>(locatorProbeScript({ selector: selector || "*", text }, "click"), match.ctx);
    if (!clicked?.candidate) return { clicked: false };
    return {
      clicked: true,
      tag: clicked.candidate.tag,
      frame: match.ctx.origin || match.ctx.url || "iframe",
      trusted: false,
    };
  }

  /** In-iframe element typing script (native setter + form submit/Enter dispatch). */
  function frameTypeScript(innerRef: string, text: string, submit: boolean): string {
    const payload = JSON.stringify({ text, submit });
    return `(() => {
      ${OPEN_ROOT_QUERY}
      const el = queryOpenRoots('[${REF_ATTR}=${JSON.stringify(innerRef)}]')[0];
      if (!el) return { typed: false, submitted: false };
      const arg = ${payload};
      try { el.scrollIntoView({ block: "center" }); } catch (_) {}
      el.focus();
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc && desc.set) desc.set.call(el, arg.text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      let submitted = false;
      if (arg.submit) {
        const form = el.closest("form");
        if (form && form.requestSubmit) {
          try { form.requestSubmit(); submitted = true; } catch (_) {}
        }
        if (!submitted) {
          for (const type of ["keydown", "keyup"]) {
            el.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
          }
          submitted = true;
        }
      }
      return { typed: true, submitted };
    })()`;
  }

  /** Geometry of this main frame's iframes (explains the coordinate system of an iframe element's rect). */
  const FRAMES_PROBE = `(() => {
    ${OPEN_ROOT_QUERY}
    return queryOpenRoots("iframe").map((f) => {
      const r = f.getBoundingClientRect();
      return { src: (f.getAttribute("src") || "").slice(0, 200), rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } };
    });
  })()`;

  /** Find the element by ref: scroll it to the centre of the viewport and return the centre coordinates (used to locate clicks/typing). */
  async function locateRef(ref: string): Promise<{ x: number; y: number; tag: string } | null> {
    if (!REF_PATTERN.test(ref)) throw new Error(`非法元素引用: ${ref}`);
    return evalScript<{ x: number; y: number; tag: string } | null>(`
      (() => {
        ${OPEN_ROOT_QUERY}
        const el = queryOpenRoots('[${REF_ATTR}="${ref}"]')[0];
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        const r = el.getBoundingClientRect();
        if (r.width < 2 && r.height < 2) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName.toLowerCase() };
      })()
    `);
  }

  async function dispatchClick(x: number, y: number): Promise<void> {
    const base = { x: Math.round(x), y: Math.round(y), button: "left", buttons: 1, clickCount: 1 };
    await send("Input.dispatchMouseEvent", { ...base, type: "mousePressed" });
    await new Promise((r) => setTimeout(r, 30));
    await send("Input.dispatchMouseEvent", { ...base, type: "mouseReleased" });
  }

  async function pressDescriptor(d: KeyDescriptor): Promise<void> {
    const base = {
      key: d.key,
      code: d.code,
      windowsVirtualKeyCode: d.keyCode,
      nativeVirtualKeyCode: d.keyCode,
    };
    await send("Input.dispatchKeyEvent", { ...base, type: "keyDown", ...(d.text ? { text: d.text, unmodifiedText: d.text } : {}) });
    await send("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
  }

  function assertScriptActive(signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error("Browser page command cancelled");
    if (wc.isDestroyed()) throw new Error("Browser page is destroyed");
  }

  function scriptFrameId(ctx: CtxEntry): string {
    const identity = executionIdentities.get(ctx.key);
    if (!identity) throw new Error("Frame has no stable execution context identity");
    return JSON.stringify([ctx.key, identity]);
  }

  function resolveScriptFrame(id: string): CtxEntry & { uniqueId: string } {
    const entry = [...frameContexts.values()].find((ctx) => {
      const identity = executionIdentities.get(ctx.key);
      return identity && JSON.stringify([ctx.key, identity]) === id;
    });
    if (!entry) throw new Error("Frame execution context expired; read a fresh snapshot");
    return { ...entry, uniqueId: executionIdentities.get(entry.key)! };
  }

  /** Aborting a pending CDP promise releases the host queue; late replies cannot dispatch more input. */
  async function awaitScript<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return pending;
    let cancel: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new Error("Browser page command cancelled"));
      if (signal.aborted) cancel(); else signal.addEventListener("abort", cancel, { once: true });
    });
    try { return await Promise.race([pending, aborted]); }
    finally { if (cancel) signal.removeEventListener("abort", cancel); }
  }

  async function scriptEvaluateInFrame(id: string, expression: string, signal?: AbortSignal): Promise<unknown> {
    assertScriptActive(signal);
    if (!expression.trim() || expression.length > 200000) throw new Error("Invalid script expression length");
    const ctx = resolveScriptFrame(id);
    const result = await awaitScript(send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true, uniqueContextId: ctx.uniqueId,
    }, ctx.sessionId), signal);
    assertScriptActive(signal);
    resolveScriptFrame(id);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Page script failed");
    return result.result?.value;
  }

  async function scriptInputInFrame(id: string, expression: string, operation: ScriptInputOperation, value?: string, signal?: AbortSignal): Promise<void> {
    assertScriptActive(signal);
    const ctx = resolveScriptFrame(id);
    const guardedSend = async <T = unknown>(method: string, params: object): Promise<T> => {
      assertScriptActive(signal);
      resolveScriptFrame(id);
      const result = await awaitScript(send<T>(method, params, ctx.sessionId), signal);
      assertScriptActive(signal);
      resolveScriptFrame(id);
      return result;
    };
    const remote = await guardedSend<{ result?: { objectId?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.evaluate", {
      expression, returnByValue: false, uniqueContextId: ctx.uniqueId,
    });
    if (remote.exceptionDetails) throw new Error(remote.exceptionDetails.exception?.description || remote.exceptionDetails.text || "Element resolution failed");
    const objectId = remote.result?.objectId;
    if (!objectId) throw new Error("Locator no longer resolves to an element");
    try {
      const prepare = await guardedSend<{ result?: { value?: boolean }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.callFunctionOn", {
        objectId, returnByValue: true,
        functionDeclaration: `function() {
          if (!this.isConnected) throw new Error("Element was detached");
          const state = (${scriptElementState.toString()})(this);
          if (!state.visible || (${JSON.stringify(operation)} !== "hover" && !state.enabled)) throw new Error("Element is hidden or disabled");
          this.scrollIntoView({block:"center",inline:"center"});
          const rect = this.getBoundingClientRect();
          let hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
          while (hit && hit.shadowRoot) { const inner = hit.shadowRoot.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2); if (!inner || inner === hit) break; hit = inner; }
          if (!hit || !(hit === this || this.contains(hit))) throw new Error("Element is covered by another element");
          if (${JSON.stringify(operation)} === "fill") {
            if (this.readOnly || this.getAttribute("aria-readonly") === "true") throw new Error("Element is readonly");
            if (this instanceof HTMLInputElement && !["text","search","email","url","tel","password","number"].includes(this.type)) throw new Error("Input type does not support fill");
            if (!(this instanceof HTMLInputElement) && !(this instanceof HTMLTextAreaElement) && !this.isContentEditable) throw new Error("Element is not editable");
            this.focus();
            if (this.isContentEditable) { const range = document.createRange(); range.selectNodeContents(this); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); }
            else { try { this.select(); } catch { throw new Error("Input does not support text selection"); } }
          }
          return true;
        }`,
      });
      if (prepare.exceptionDetails) throw new Error(prepare.exceptionDetails.exception?.description || prepare.exceptionDetails.text || "Element is not actionable");
      if (operation === "click" || operation === "hover") {
        const result = await guardedSend<{ quads?: number[][] }>("DOM.getContentQuads", { objectId });
        const quad = result.quads?.[0];
        if (!quad || quad.length !== 8) throw new Error("Element has no clickable content quad");
        const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
        const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
        if (operation === "hover") await guardedSend("Input.dispatchMouseEvent", { x, y, button: "none", buttons: 0, type: "mouseMoved" });
        else {
          const base = { x, y, button: "left", clickCount: 1 };
          await guardedSend("Input.dispatchMouseEvent", { ...base, buttons: 1, type: "mousePressed" });
          await guardedSend("Input.dispatchMouseEvent", { ...base, buttons: 0, type: "mouseReleased" });
        }
      } else {
        await guardedSend("DOM.focus", { objectId });
        if (operation === "fill") {
          if (value) await guardedSend("Input.insertText", { text: value });
          else {
            const d = KEY_TABLE.backspace;
            await guardedSend("Input.dispatchKeyEvent", { type: "keyDown", key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode });
            await guardedSend("Input.dispatchKeyEvent", { type: "keyUp", key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode });
          }
        } else {
          const parts = (value || "").split("+");
          const key = parts.pop() || "+";
          let modifiers = 0;
          for (const modifier of parts) {
            const bit = ({ Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8, ControlOrMeta: process.platform === "darwin" ? 4 : 2 } as Record<string, number>)[modifier];
            if (!bit) throw new Error(`Unsupported key modifier: ${modifier}`);
            modifiers |= bit;
          }
          const d = keyDescriptor(key);
          if (!d) throw new Error(`Unsupported key: ${key}`);
          const base = { key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, modifiers };
          await guardedSend("Input.dispatchKeyEvent", { ...base, type: "keyDown", ...(d.text && !modifiers ? { text: d.text } : {}) });
          await guardedSend("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
        }
      }
    } finally {
      await send("Runtime.releaseObject", { objectId }, ctx.sessionId).catch(() => {});
    }
  }

  return {
    scriptEvaluateMain: (expression, signal) => enqueue(async () => {
      assertScriptActive(signal);
      const main = (await activeContexts()).find((ctx) => ctx.isMain);
      if (!main) throw new Error("Main frame is unavailable");
      return scriptEvaluateInFrame(scriptFrameId(main), expression, signal);
    }),
    scriptEvaluateAll: (expression, signal) => enqueue(async () => {
      assertScriptActive(signal);
      const contexts = await activeContexts();
      if (!contexts.some((ctx) => ctx.isMain)) throw new Error("Main frame is unavailable");
      const result: ScriptFrame[] = [];
      for (const ctx of contexts) {
        const id = scriptFrameId(ctx);
        result.push({ id, main: ctx.isMain === true, value: await scriptEvaluateInFrame(id, expression, signal) });
      }
      return result;
    }),
    scriptEvaluate: (frame, expression, signal) => enqueue(() => scriptEvaluateInFrame(frame, expression, signal)),
    scriptInput: (frame, expression, operation, value, signal) => enqueue(() => scriptInputInFrame(frame, expression, operation, value, signal)),
    snapshot: () =>
      enqueue(async () => {
        const ctxs = await activeContexts();
        refFrames.clear();
        const merged: SnapshotElement[] = [];
        const textParts: string[] = [];
        let main: BrowserSnapshot | null = null;
        let truncated = false;
        let textTruncated = false;
        for (let ci = 0; ci < ctxs.length; ci++) {
          const ctx = ctxs[ci];
          const snap = await evalInContext<BrowserSnapshot>(COLLECTOR, ctx);
          if (!snap || !Array.isArray(snap.elements)) continue;
          truncated = truncated || !!snap.truncated;
          textTruncated = textTruncated || !!snap.text_truncated;
          if (ctx.isMain) {
            main = snap;
            textParts.push(snap.text || "");
            merged.push(...snap.elements);
            continue;
          }
          // iframe (cross-origin included): an external ref prefixed with f{n}: routes to its own context; rect
          // stays relative to the iframe viewport (the frames list gives the iframe's own position).
          for (const el of snap.elements) {
            const inner = el.ref;
            el.ref = `f${ci}:${inner}`;
            el.frame = ctx.origin || snap.url || "iframe";
            refFrames.set(el.ref, { contextId: ctx.contextId, sessionId: ctx.sessionId, inner });
            merged.push(el);
          }
          if (snap.text) textParts.push(`\n\n--- iframe ${ctx.origin || snap.url} ---\n${snap.text}`);
        }
        if (!main) throw new Error("页面快照收集失败（页面可能正在导航）");
        const frames = (await evalInContext<BrowserSnapshot["frames"]>(FRAMES_PROBE, ctxs[0])) ?? [];
        if (merged.length > MAX_ELEMENTS) {
          merged.length = MAX_ELEMENTS;
          truncated = true;
        }
        // Apply the same budget after adding cross-frame metadata and merging all documents.
        let remainingElementStrings = MAX_ELEMENT_STRING_LENGTH;
        for (let index = 0; index < merged.length; index++) {
          const cost = JSON.stringify(merged[index]).length;
          if (cost > remainingElementStrings) {
            merged.length = index;
            truncated = true;
            break;
          }
          remainingElementStrings -= cost;
        }
        return {
          url: main.url,
          title: main.title,
          viewport: main.viewport,
          pageHeight: main.pageHeight,
          frames,
          elements: merged,
          text: textParts.join(""),
          truncated,
          text_truncated: textTruncated,
        };
      }),

    click: (ref, locator) =>
      enqueue(async () => {
        if (ref) {
          const route = refFrames.get(ref);
          if (route) {
            const r = await evalInContext<{ tag: string } | null>(frameClickScript(route.inner), route);
            return r ? { clicked: true, tag: r.tag, frame: "iframe", trusted: false } : { clicked: false };
          }
          const loc = await locateRef(ref);
          if (loc) {
            await dispatchClick(loc.x, loc.y);
            return { clicked: true, tag: loc.tag, frame: "main", trusted: true };
          }
        }
        return clickLocator(locator || {});
      }),

    type: (ref, text, submit) =>
      enqueue(async () => {
        const route = refFrames.get(ref);
        if (route) {
          return (await evalInContext(frameTypeScript(route.inner, text, !!submit), route))
            ?? { typed: false, submitted: false };
        }
        const loc = await locateRef(ref);
        if (!loc) return { typed: false, submitted: false };
        await dispatchClick(loc.x, loc.y);
        await new Promise((r) => setTimeout(r, 50));
        // insertText is a native editing command, so React/Vue controlled components receive the input event too.
        await send("Input.insertText", { text });
        if (submit) {
          await pressDescriptor(KEY_TABLE.enter);
          return { typed: true, submitted: true };
        }
        return { typed: true, submitted: false };
      }),

    pressKey: (key) =>
      enqueue(async () => {
        const d = keyDescriptor(key);
        if (!d) throw new Error(`不支持的按键: ${key}`);
        await pressDescriptor(d);
        return { pressed: true };
      }),

    scroll: (direction, amount = 400) =>
      enqueue(async () => {
        // The wheel lands at the viewport centre (avoiding hover menus, fixed headers and other sensitive areas).
        const center = await evalScript<{ x: number; y: number } | null>(`
          (() => ({ x: Math.floor(window.innerWidth / 2), y: Math.floor(window.innerHeight / 2) }))()
        `);
        const x = Math.max(1, center?.x ?? 100);
        const y = Math.max(1, center?.y ?? 100);
        await send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x,
          y,
          deltaX: 0,
          deltaY: direction === "down" ? amount : -amount,
        });
      }),

    evaluate: (expression) =>
      enqueue(async () => {
        if (!expression.trim()) throw new Error("表达式为空");
        if (expression.length > 100_000) throw new Error("表达式过长");
        return evalScript<unknown>(expression);
      }),

    evaluateAll: (expression) =>
      enqueue(async () => {
        if (!expression.trim()) throw new Error("表达式为空");
        if (expression.length > 100_000) throw new Error("表达式过长");
        const ctxs = await activeContexts();
        const out: Array<{ frame: string; value: unknown }> = [];
        for (const ctx of ctxs) {
          const value = await evalInContext<unknown>(expression, ctx);
          out.push({ frame: ctx.isMain ? "main" : ctx.origin || ctx.url || "iframe", value });
        }
        return out;
      }),

    captureJpeg: (opts) => enqueue(async () => captureViaCdp(opts)),

    fillCredentials: (username, password, urlPattern) =>
      enqueue(async () => {
        // CDP's security origin can override an inherited srcdoc / about:blank origin; the URL alone cannot
        // represent the security principal. Filling only runs in an isolated world, so the page cannot fake the origin getter.
        const ctxs = (await activeContexts()).filter((ctx) => {
          try {
            const origin = new URL(ctx.origin);
            return !!ctx.frameId && (origin.protocol === "https:" || origin.protocol === "http:")
              && credentialHostMatches(urlPattern, origin.hostname);
          } catch {
            return false;
          }
        });
        let diagnostic: FillCredentialsResult | null = null;
        for (const ctx of ctxs) {
          const world = await send<{ executionContextId: number }>("Page.createIsolatedWorld", {
            frameId: ctx.frameId,
            worldName: "anywhere-autofill",
            grantUniveralAccess: false,
          }, ctx.sessionId).catch(() => null);
          if (!world) continue;
          const uniqueId = executionIdentities.get(`${ctx.sessionId ?? ""}:${world.executionContextId}`);
          if (!uniqueId) continue; // Without a stable identity, refuse — never fall back to a contextId that may be reused.
          const script = buildFillScript(JSON.stringify({ username, password }), ctx.origin);
          const result = await evalInContext<FillCredentialsResult>(script, {
            contextId: world.executionContextId, sessionId: ctx.sessionId, uniqueId,
          });
          if (result?.filled) return result;
          if (!diagnostic && result?.diagnostic) diagnostic = result;
        }
        return diagnostic ?? { filled: false, usernameFilled: false };
      }),


    hover: (ref) =>
      enqueue(async () => {
        const route = refFrames.get(ref);
        if (route) {
          // iframe: synthesise mouseover/mousemove in JS (there are no main-viewport coordinates).
          const r = await evalInContext<{ hovered: boolean }>(
            `(() => {
              ${OPEN_ROOT_QUERY}
              const el = queryOpenRoots('[${REF_ATTR}=${JSON.stringify(route.inner)}]')[0];
              if (!el) return { hovered: false };
              try { el.scrollIntoView({ block: "center" }); } catch (_) {}
              el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
              el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
              return { hovered: true };
            })()`,
            route,
          );
          return r ?? { hovered: false };
        }
        const loc = await locateRef(ref);
        if (!loc) return { hovered: false };
        await send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: Math.round(loc.x),
          y: Math.round(loc.y),
          button: "none",
          buttons: 0,
          clickCount: 0,
        });
        return { hovered: true };
      }),

    selectOption: (ref, values) =>
      enqueue(async () => {
        const build = (inner: string) => `(() => {
          ${OPEN_ROOT_QUERY}
          const el = queryOpenRoots('[${REF_ATTR}=${JSON.stringify(inner)}]')[0];
          if (!el || el.tagName !== "SELECT") return null;
          const wanted = ${JSON.stringify(values)};
          const applied = [];
          for (const opt of Array.from(el.options)) {
            const hit = wanted.includes(String(opt.value)) || wanted.includes(String(opt.label));
            opt.selected = hit;
            if (hit) applied.push(String(opt.value));
          }
          if (!applied.length) return { selected: false, applied: [] };
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { selected: true, applied };
        })()`;
        const route = refFrames.get(ref);
        if (route) {
          const r = await evalInContext<{ selected: boolean; applied: string[] } | null>(build(route.inner), route);
          return r ?? { selected: false, applied: [] };
        }
        const r = await evalScript<{ selected: boolean; applied: string[] } | null>(build(ref));
        return r ?? { selected: false, applied: [] };
      }),

    waitFor: async (text, time) => {
      const deadline = Date.now() + Math.max(1, Math.min(30000, time ?? (text ? 10000 : 1000)));
      if (!text) {
        // A plain delay does not occupy the CDP queue; viewport restore, screenshots and user actions still run immediately.
        await new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now())));
        return { matched: true };
      }
      while (Date.now() < deadline) {
        // Only the single probe is serialised; the 300ms wait stays outside the queue and contexts are re-fetched each round after navigation.
        const found = await enqueue(async () => {
          const ctxs = await activeContexts();
          for (const ctx of ctxs) {
            if (
              await evalInContext<boolean>(
                `document.body ? document.body.innerText.includes(${JSON.stringify(text)}) : false`,
                ctx,
              )
            ) {
              return true;
            }
          }
          return false;
        });
        if (found) return { matched: true };
        await new Promise((r) => setTimeout(r, 300));
      }
      return { matched: false };
    },

    consoleMessages: () => enqueue(async () => [...consoleRing]),

    networkRequests: () =>
      enqueue(async () => networkOrder.map((id) => networkMap.get(id)).filter((x): x is NonNullable<typeof x> => !!x)),

    inspectAt: (x, y) =>
      enqueue(async () => {
        // Cross-frame recursion: when the main frame's elementFromPoint hits an iframe, match its execution
        // context by URL, convert the coordinates into iframe viewport local coordinates and keep probing (<=3
        // levels); the returned rect is converted back to absolute main-viewport coordinates, so the overlay
        // needs no frame awareness.
        const ctxs = await activeContexts();
        const mainCtx = ctxs.find((c) => c.isMain);
        if (!mainCtx) return null;
        let ctx = mainCtx;
        let lx = Math.round(x);
        let ly = Math.round(y);
        let ox = 0;
        let oy = 0;
        for (let depth = 0; depth < 3; depth++) {
          const hit: InspectHit | null = await evalInContext<InspectHit | null>(inspectProbeScript(lx, ly), ctx);
          if (!hit) return null;
          const local = { ...hit.rect };
          hit.rect = { ...hit.rect, x: hit.rect.x + ox, y: hit.rect.y + oy };
          const isFrame = hit.tag === "iframe" || hit.tag === "frame";
          if (!isFrame || depth === 2 || !hit.src) {
            if (!ctx.isMain) hit.frame = ctx.origin || ctx.url || "iframe";
            return hit;
          }
          const next = ctxs.find((c) => !c.isMain && c.url && c.url === hit.src);
          if (!next) {
            hit.frame = hit.src;
            return hit; // context unreachable (closed / not loaded) -> return the iframe element itself
          }
          lx = Math.round(x) - ox - local.x;
          ly = Math.round(y) - oy - local.y;
          ox += local.x;
          oy += local.y;
          ctx = next;
        }
        return null;
      }),

    dispose: () => {
      frameContexts.clear();
      executionIdentities.clear();
      refFrames.clear();
      if (contextListener !== null) {
        try {
          wc.debugger.removeListener("message", contextListener as never);
        } catch {
          /* Already destroyed, ignore */
        }
        contextListener = null;
      }
      if (attached) {
        try {
          wc.debugger.detach();
        } catch {
          /* Not attached / already destroyed, ignore */
        }
        attached = false;
      }
    },
  };
}
