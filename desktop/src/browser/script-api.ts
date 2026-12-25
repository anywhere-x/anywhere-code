import type { BrowserScriptTransport } from "./script-contract";
import type { LocatorStep, TextMatcher } from "./script-locator";

type MatchOptions = { exact?: boolean };
type RoleOptions = MatchOptions & { name?: string | RegExp };
type TimeoutOptions = { timeoutMs?: number; timeout?: number };
type EvaluateFunction = string | ((...args: any[]) => unknown);

/** JSON is the only argument format accepted across the Worker/page boundary. */
export function scriptJson(value: unknown): unknown {
  const seen = new Set<object>();
  const visit = (item: unknown): unknown => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item !== "object" || !item) throw new Error("evaluate arguments must be explicit JSON values");
    if (seen.has(item)) throw new Error("evaluate arguments must not contain cycles");
    seen.add(item);
    let result: unknown;
    if (Array.isArray(item)) result = Array.from(item, visit);
    else {
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== null && (!Object.prototype.hasOwnProperty.call(prototype, "constructor") || typeof prototype.constructor !== "function" || Function.prototype.toString.call(prototype.constructor) !== "function Object() { [native code] }")) {
        throw new Error("evaluate arguments must be plain JSON objects");
      }
      if (Object.getOwnPropertySymbols(item).length) throw new Error("evaluate arguments must not contain symbol keys");
      result = Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, visit(entry)]));
    }
    seen.delete(item);
    return result;
  };
  return visit(value);
}

function matcher(value: string | RegExp): TextMatcher {
  if (typeof value === "string") return value;
  if (Object.prototype.toString.call(value) === "[object RegExp]") return { source: value.source, flags: value.flags };
  throw new Error("Expected a string or RegExp");
}
function evaluation(fn: EvaluateFunction, arg?: unknown): { source: string; arg?: unknown } {
  if (typeof fn !== "function" && typeof fn !== "string") throw new Error("evaluate expects a function or expression string");
  const source = typeof fn === "function" ? Function.prototype.toString.call(fn) : `() => (${fn})`;
  return { source, ...(arg === undefined ? {} : { arg: scriptJson(arg) }) };
}
function timeout(options?: TimeoutOptions, extraKeys: string[] = []): number | undefined {
  if (options && Object.keys(options).some((key) => !["timeoutMs", "timeout", ...extraKeys].includes(key))) throw new Error("Unsupported operation option");
  const ms = options?.timeoutMs ?? options?.timeout;
  if (ms !== undefined && (!Number.isFinite(ms) || ms < 0 || ms > 3000)) throw new Error("timeout must be between 0 and 3000 ms");
  return ms;
}
function matchOptions(options: MatchOptions = {}): MatchOptions {
  if (Object.keys(options).some((key) => key !== "exact")) throw new Error("Unsupported locator option");
  if (options.exact !== undefined && typeof options.exact !== "boolean") throw new Error("exact must be boolean");
  return options.exact === undefined ? {} : { exact: options.exact };
}

export function createBrowserScriptAPI(transport: BrowserScriptTransport) {
  const send = async (action: string, tabId?: string, params: Record<string, unknown> = {}) =>
    (await transport({ action, ...(tabId ? { tabId } : {}), params })).value;
  const documentation = (name?: string) => send("documentation", undefined, name === undefined ? {} : { name });

  function locator(tabId: string, steps: LocatorStep[]) {
    const run = (operation: string, args: unknown[] = [], options?: TimeoutOptions) => {
      const ms = timeout(options, operation === "waitFor" ? ["state"] : []);
      return send("locator", tabId, { steps, operation, args, ...(ms === undefined ? {} : { timeoutMs: ms }) });
    };
    return {
      ...selectors(tabId, steps),
      click: (options?: TimeoutOptions) => run("click", [], options),
      hover: (options?: TimeoutOptions) => run("hover", [], options),
      fill: (value: string, options?: TimeoutOptions) => run("fill", [value], options),
      press: (key: string, options?: TimeoutOptions) => run("press", [key], options),
      selectOption: (values: string | { value?: string; label?: string; index?: number } | Array<string | { value?: string; label?: string; index?: number }>, options?: TimeoutOptions) => run("selectOption", [scriptJson(values)], options),
      check: (options?: TimeoutOptions) => run("check", [], options),
      uncheck: (options?: TimeoutOptions) => run("uncheck", [], options),
      count: () => run("count") as Promise<number>,
      textContent: (options?: TimeoutOptions) => run("textContent", [], options) as Promise<string | null>,
      innerText: (options?: TimeoutOptions) => run("innerText", [], options) as Promise<string>,
      allTextContents: () => run("allTextContents") as Promise<string[]>,
      getAttribute: (name: string, options?: TimeoutOptions) => run("getAttribute", [name], options) as Promise<string | null>,
      isVisible: () => run("isVisible") as Promise<boolean>,
      isEnabled: () => run("isEnabled") as Promise<boolean>,
      waitFor: (options: TimeoutOptions & { state?: "attached" | "detached" | "visible" | "hidden" } = {}) => run("waitFor", [options.state ?? "visible"], options),
      evaluate: (fn: EvaluateFunction, arg?: unknown) => run("evaluate", [evaluation(fn, arg)]),
    };
  }
  function selectors(tabId: string, prefix: LocatorStep[] = []) {
    const add = (step: LocatorStep): ReturnType<typeof locator> => locator(tabId, [...prefix, step]);
    return {
      locator: (selector: string) => add({ kind: "css", value: selector }),
      getByRole: (role: string, options: RoleOptions = {}) => {
        if (Object.keys(options).some((key) => key !== "name" && key !== "exact")) throw new Error("Unsupported role option");
        return add({ kind: "role", value: role, ...matchOptions({ exact: options.exact }), ...(options.name === undefined ? {} : { name: matcher(options.name) }) });
      },
      getByText: (text: string | RegExp, options?: MatchOptions) => add({ kind: "text", value: matcher(text), ...matchOptions(options) }),
      getByLabel: (text: string | RegExp, options?: MatchOptions) => add({ kind: "label", value: matcher(text), ...matchOptions(options) }),
      getByPlaceholder: (text: string | RegExp, options?: MatchOptions) => add({ kind: "placeholder", value: matcher(text), ...matchOptions(options) }),
      getByTestId: (text: string | RegExp) => add({ kind: "testId", value: matcher(text), exact: true }),
    };
  }
  function tab(id: string) {
    return {
      id,
      goto: (url: string) => send("navigate", id, { url }),
      url: () => send("page_evaluate", id, { source: "() => location.href" }) as Promise<string>,
      title: () => send("page_evaluate", id, { source: "() => document.title" }) as Promise<string>,
      reload: () => send("page_evaluate", id, { source: "() => { location.reload(); }" }),
      close: () => send("tabs_close", id),
      back: () => send("navigate_back", id),
      forward: () => send("navigate_forward", id),
      setViewportSize: (size: { width: number; height: number }) => send("resize", id, { width: size.width, height: size.height }),
      viewportSize: async () => {
        const value = await send("snapshot_raw", id);
        const viewport = (value as { viewport?: { width: number; height: number } })?.viewport;
        if (!viewport || typeof viewport.width !== "number" || typeof viewport.height !== "number") throw new Error("Snapshot has no viewport size");
        return { width: viewport.width, height: viewport.height };
      },
      credentials: {
        list: () => send("list_credentials", id),
        autofill: (options: { credentialId?: string } = {}) => send("autofill", id, options.credentialId === undefined ? {} : { credential_id: options.credentialId }),
      },
      consoleMessages: () => send("console_messages", id),
      networkRequests: () => send("network_requests", id),
      screenshot: async () => {
        const image = (await transport({ action: "take_screenshot", tabId: id, params: {} })).images?.[0];
        if (!image) throw new Error("Screenshot returned no image");
        return { data: image.data, mimeType: image.mimeType };
      },
      playwright: {
        ...selectors(id),
        domSnapshot: () => send("snapshot", id),
        evaluate: (fn: EvaluateFunction, arg?: unknown) => send("page_evaluate", id, evaluation(fn, arg)),
        waitForLoadState: (stateOrOptions: "load" | "domcontentloaded" | (TimeoutOptions & { state?: "load" | "domcontentloaded" }) = {}, options?: TimeoutOptions) => {
          const state = typeof stateOrOptions === "string" ? stateOrOptions : stateOrOptions.state ?? "load";
          const ms = timeout(typeof stateOrOptions === "string" ? options : stateOrOptions, ["state"]);
          return send("wait_load_state", id, { state, ...(ms === undefined ? {} : { timeoutMs: ms }) });
        },
        waitForURL: (url: string | RegExp, options?: TimeoutOptions) => send("wait_url", id, { url: matcher(url), ...(timeout(options) === undefined ? {} : { timeoutMs: timeout(options) }) }),
      },
    };
  }
  type TabInfo = { id: string; url: string; title: string; active: boolean };
  const list = async (): Promise<TabInfo[]> => {
    const value = await send("tabs_list");
    if (!Array.isArray(value)) throw new Error("Invalid tabs_list response");
    return value.map((item) => {
      if (!item || typeof item.tabId !== "string") throw new Error("Invalid host tab ID");
      return { id: item.tabId, url: String(item.url ?? ""), title: String(item.title ?? ""), active: item.active === true };
    });
  };
  const get = async (id: string) => {
    if (!(await list()).some((item) => item.id === id)) throw new Error(`Unknown browser tab: ${id}`);
    await send("tabs_select", id);
    return tab(id);
  };
  const create = async (url?: string) => {
    const result = await send("tabs_new", undefined, url === undefined ? {} : { url });
    const id = (result as { tabId?: unknown })?.tabId;
    if (typeof id !== "string" || !id) throw new Error("Invalid tabs_new response");
    return tab(id);
  };
  const browser = {
    id: "iab", browserId: "iab", type: "iab",
    documentation: () => documentation(),
    tabs: {
      list, get, new: create,
      selected: async () => { const selected = (await list()).find((item) => item.active); return selected ? tab(selected.id) : null; },
      finalize: async (options: { keep: Array<{ tab: string | { id: string }; status: "handoff" | "deliverable" }> }) => {
        const keep = options.keep.map((item) => {
          if (!item || !["handoff", "deliverable"].includes(item.status)) throw new Error("Invalid finalize status");
          return { tabId: typeof item.tab === "string" ? item.tab : item.tab.id, status: item.status };
        });
        const current = await list();
        if (keep.some((entry) => !current.some((item) => item.id === entry.tabId))) throw new Error("finalize keep contains an unknown tab");
        if (new Set(keep.map((item) => item.tabId)).size !== keep.length) throw new Error("finalize keep contains duplicate tabs");
        return send("tabs_finalize", undefined, { keep });
      },
    },
  };
  const validateUrl = (url: string) => {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Browser URL must use http or https");
    return parsed;
  };
  return {
    agent: {
      documentation: { get: documentation },
      browsers: {
        list: async () => [{ id: "iab", name: "Anywhere", type: "iab" }],
        get: async (id: string) => { if (id !== "iab") throw new Error(`Unsupported browser: ${id}`); return browser; },
        getDefault: async () => browser,
        getForUrl: async (url: string) => { validateUrl(url); return browser; },
        open: async (url: string) => {
          const target = validateUrl(url);
          const existing = (await list()).find((item) => { try { return new URL(item.url).hostname === target.hostname; } catch { return false; } });
          if (!existing) return create(url);
          const selected = await get(existing.id);
          await selected.goto(url);
          return selected;
        },
      },
    },
  };
}
