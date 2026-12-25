import { z } from "zod";
import type { BrowserOps } from "./ops";
import type { BrowserScriptCommand, BrowserScriptResult } from "./script-contract";
import { locatorExpression, scriptElementState, type LocatorStep, type ScriptFrame, type TextMatcher } from "./script-locator";

const textMatcher = z.union([z.string().max(10000), z.object({ source: z.string().max(10000), flags: z.string().max(10) }).strict().superRefine((value, ctx) => {
  try { new RegExp(value.source, value.flags); } catch { ctx.addIssue({ code: "custom", message: "Invalid regular expression" }); }
})]);
const stepSchema = z.object({
  kind: z.enum(["css", "role", "text", "label", "placeholder", "testId"]), value: textMatcher,
  exact: z.boolean().optional(), name: textMatcher.optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.kind === "css" || value.kind === "role") && typeof value.value !== "string") ctx.addIssue({ code: "custom", message: "CSS and role require strings" });
  if (value.name !== undefined && value.kind !== "role") ctx.addIssue({ code: "custom", message: "name is only supported for role locators" });
});
const timeoutSchema = z.number().finite().min(0).max(3000).optional();
const evaluationSchema = z.object({ source: z.string().min(1).max(100000), arg: z.json().optional() }).strict();
const operationSchema = z.enum(["click", "hover", "fill", "press", "selectOption", "check", "uncheck", "count", "textContent", "innerText", "allTextContents", "getAttribute", "isVisible", "isEnabled", "waitFor", "evaluate"]);
const selectValue = z.union([z.string(), z.object({ value: z.string() }).strict(), z.object({ label: z.string() }).strict(), z.object({ index: z.number().int().nonnegative() }).strict()]);
const locatorParamsSchema = z.object({
  steps: z.array(stepSchema).min(1).max(32), operation: operationSchema, args: z.array(z.unknown()).max(1).default([]), timeoutMs: timeoutSchema,
}).strict().superRefine((value, ctx) => {
  const argsSchema = value.operation === "fill" || value.operation === "press" || value.operation === "getAttribute" ? z.tuple([z.string()])
    : value.operation === "waitFor" ? z.tuple([z.enum(["attached", "detached", "visible", "hidden"])])
      : value.operation === "evaluate" ? z.tuple([evaluationSchema])
        : value.operation === "selectOption" ? z.tuple([z.union([selectValue, z.array(selectValue)])]) : z.tuple([]);
  if (!argsSchema.safeParse(value.args).success) ctx.addIssue({ code: "custom", message: `Invalid arguments for ${value.operation}` });
});
export const browserPageCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("locator"), tabId: z.string().min(1).optional(), params: locatorParamsSchema }).strict(),
  z.object({ action: z.literal("wait_load_state"), tabId: z.string().min(1).optional(), params: z.object({ state: z.enum(["load", "domcontentloaded"]), timeoutMs: timeoutSchema }).strict() }).strict(),
  z.object({ action: z.literal("wait_url"), tabId: z.string().min(1).optional(), params: z.object({ url: textMatcher, timeoutMs: timeoutSchema }).strict() }).strict(),
  z.object({ action: z.literal("page_evaluate"), tabId: z.string().min(1).optional(), params: evaluationSchema }).strict(),
]);
export function parseBrowserPageCommand(command: BrowserScriptCommand) { return browserPageCommandSchema.parse(command); }

function assertActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Browser page command cancelled");
}
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  assertActive(signal);
  return new Promise((resolve, reject) => {
    const done = () => { signal?.removeEventListener("abort", cancel); resolve(); };
    const timer = setTimeout(done, ms);
    const cancel = () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); reject(new Error("Browser page command cancelled")); };
    signal?.addEventListener("abort", cancel, { once: true });
  });
}
async function poll<T>(probe: () => Promise<{ done: boolean; value: T }>, timeoutMs = 3000, signal?: AbortSignal): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    assertActive(signal);
    const result = await probe();
    assertActive(signal);
    if (result.done) return result.value;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Browser condition timed out after ${timeoutMs} ms`);
    await delay(Math.min(50, remaining), signal);
  }
}
function callSource(payload: { source: string; arg?: unknown }, element?: string): string {
  return `(${payload.source})(${element ? `${element},` : ""}${JSON.stringify(payload.arg ?? null)})`;
}
function singleExpression(steps: LocatorStep[], body: string): string {
  return `(() => { const matches = ${locatorExpression(steps)}; if (matches.length !== 1) throw new Error('Locator changed or is not unique: ' + matches.length); const el = matches[0]; ${body} })()`;
}
interface Probe { count: number; states: Array<{ visible: boolean; enabled: boolean; checked: boolean | null }>; texts?: string[] }
function urlMatches(actual: string, expected: TextMatcher): boolean {
  if (typeof expected !== "string") return new RegExp(expected.source, expected.flags).test(actual);
  if (!expected.includes("*")) return actual === expected;
  return new RegExp(`^${expected.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(actual);
}

/** Only new page commands live here; identity/generation checks remain in the host's withOps lease. */
export async function executeBrowserPageCommand(ops: BrowserOps, input: BrowserScriptCommand, signal?: AbortSignal): Promise<BrowserScriptResult> {
  assertActive(signal);
  const command = parseBrowserPageCommand(input);
  if (command.action === "page_evaluate") {
    const value = await ops.scriptEvaluateMain(callSource(command.params), signal);
    assertActive(signal);
    return { value };
  }
  if (command.action === "wait_load_state") {
    await poll(async () => {
      const state = await ops.scriptEvaluateMain("document.readyState", signal);
      return { done: state === "complete" || (command.params.state === "domcontentloaded" && state === "interactive"), value: undefined };
    }, command.params.timeoutMs, signal);
    return { value: undefined };
  }
  if (command.action === "wait_url") {
    await poll(async () => ({ done: urlMatches(String(await ops.scriptEvaluateMain("location.href", signal)), command.params.url), value: undefined }), command.params.timeoutMs, signal);
    return { value: undefined };
  }
  const { steps, operation, args, timeoutMs } = command.params;
  const expression = `(() => { const matches = ${locatorExpression(steps)}; return { count: matches.length, states: matches.map(${scriptElementState.toString()}), ${operation === "allTextContents" ? 'texts: matches.map(el => el.textContent || ""),' : ""} }; })()`;
  const match = await poll<{ immediate: unknown } | { frame: ScriptFrame | undefined; state: Probe["states"][number] | undefined }>(async () => {
    const frames = await ops.scriptEvaluateAll(expression, signal);
    let total = 0;
    let selected: ScriptFrame | undefined;
    let state: Probe["states"][number] | undefined;
    const texts: string[] = [];
    for (const frame of frames) {
      const result = frame.value as Probe;
      if (!result || !Number.isInteger(result.count) || !Array.isArray(result.states)) throw new Error("Invalid page locator result");
      total += result.count;
      if (result.count) { selected = frame; state = result.states[0]; }
      if (result.texts) texts.push(...result.texts);
    }
    if (operation === "count") return { done: true, value: { immediate: total } };
    if (operation === "allTextContents") return { done: true, value: { immediate: texts } };
    if (total > 1) throw new Error(`Strict locator violation: ${total} elements matched`);
    if (operation === "isVisible") return { done: true, value: { immediate: total === 1 && state?.visible === true } };
    if (operation === "waitFor") {
      const wanted = args[0];
      const done = wanted === "detached" ? total === 0 : wanted === "hidden" ? total === 0 || state?.visible === false : wanted === "attached" ? total === 1 : total === 1 && state?.visible === true;
      return { done, value: { immediate: undefined } };
    }
    const interactive = ["click", "hover", "fill", "press", "selectOption", "check", "uncheck"].includes(operation);
    return { done: total === 1 && (!interactive || (!!state?.visible && (operation === "hover" || !!state?.enabled))), value: { frame: selected, state } };
  }, timeoutMs, signal);
  if ("immediate" in match) return { value: match.immediate };
  const frame = match.frame;
  if (!frame) throw new Error("Locator did not match an element");
  assertActive(signal);
  if (operation === "click" || operation === "hover" || operation === "fill" || operation === "press") {
    await ops.scriptInput(frame.id, singleExpression(steps, "return el;"), operation, args[0] as string | undefined, signal);
    return { value: undefined };
  }
  if (operation === "check" || operation === "uncheck") {
    if (match.state?.checked === null) throw new Error("check/uncheck requires a checkbox, radio or switch");
    const wanted = operation === "check";
    if (match.state?.checked !== wanted) await ops.scriptInput(frame.id, singleExpression(steps, "return el;"), "click", undefined, signal);
    const checked = await ops.scriptEvaluate(frame.id, singleExpression(steps, `return (${scriptElementState.toString()})(el).checked;`), signal);
    if (checked !== wanted) throw new Error("Click did not change the checked state");
    return { value: undefined };
  }
  const body = operation === "textContent" ? "return el.textContent;"
    : operation === "innerText" ? 'if (!(el instanceof HTMLElement)) throw new Error("innerText requires an HTMLElement"); return el.innerText;'
      : operation === "getAttribute" ? `return el.getAttribute(${JSON.stringify(args[0])});`
        : operation === "isEnabled" ? `return (${scriptElementState.toString()})(el).enabled;`
          : operation === "evaluate" ? `return ${callSource(args[0] as { source: string; arg?: unknown }, "el")};`
            : operation === "selectOption" ? `
              if (!(el instanceof HTMLSelectElement)) throw new Error("selectOption requires a select element");
              const state = (${scriptElementState.toString()})(el);
              if (!state.visible || !state.enabled) throw new Error("Select element is hidden or disabled");
              const requests = ${JSON.stringify(Array.isArray(args[0]) ? args[0] : [args[0]])};
              if (!el.multiple && requests.length > 1) throw new Error("Multiple options require a multiple select");
              const chosen = requests.map(request => Array.from(el.options).find((option, index) => typeof request === "string" ? option.value === request : request.value !== undefined ? option.value === request.value : request.label !== undefined ? option.label === request.label : index === request.index));
              if (chosen.some(option => !option || option.disabled || option.parentElement?.disabled)) throw new Error("Select option is missing or disabled");
              for (const option of Array.from(el.options)) option.selected = chosen.includes(option);
              el.dispatchEvent(new Event("input", {bubbles:true,composed:true}));
              el.dispatchEvent(new Event("change", {bubbles:true}));
              return Array.from(el.selectedOptions).map(option => option.value);
            ` : 'throw new Error("Unsupported locator operation");';
  const value = await ops.scriptEvaluate(frame.id, singleExpression(steps, body), signal);
  assertActive(signal);
  return { value };
}
