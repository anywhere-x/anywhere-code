import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { browserTokenPrincipal, browserSessionFromMeta } from "./owner-token";
import type { BrowserBindingScope, BrowserServicePrincipal } from "../../../contracts/browser-service";
import { z } from "zod";
import type { BrowserGuestManager } from "./guest-manager";
import type { CredentialVault } from "./credentials";
import { createBrowserScriptTransport, type BrowserScriptOwner } from "./script-commands";
import type { BrowserActionRecord, BrowserScriptCommand, BrowserScriptResult } from "./script-contract";
import { browserScriptScopeKey, browserScriptSessions } from "./script-sessions";

interface McpRequestContext {
  owner?: { userId: string; scopeId: string };
  binding?: BrowserBindingScope;
  host: BrowserGuestManager;
  vault: CredentialVault;
  requestId?: string | number;
  admission: number;
  signal: AbortSignal;
}
const PROBE_METHODS = new Set(["initialize", "notifications/initialized", "tools/list", "ping"]);
const cancellationSchema = z.object({ requestId: z.union([z.string(), z.number().finite()]), reason: z.string().optional() }).strict();

function readBody(req: IncomingMessage, limit = 4 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { reject(new Error("请求体过大")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve(undefined);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8"))); }
      catch { reject(new Error("无效 JSON 请求")); }
    });
    req.on("error", reject);
  });
}

function browserActionRecord(command: BrowserScriptCommand, _result: BrowserScriptResult): BrowserActionRecord {
  const action = command.action;
  const map: Record<string, BrowserActionRecord["action"]> = {
    navigate: "navigate", navigate_back: "navigate", navigate_forward: "navigate",
    tabs_new: "open", tabs_select: "select", tabs_close: "close",
    click: "click", type: "fill", press_key: "key", scroll: "scroll", hover: "hover",
    select_option: "select_option", wait_load_state: "wait", wait_url: "wait",
    snapshot: "read", snapshot_raw: "read", console_messages: "read", network_requests: "read",
    take_screenshot: "screenshot", autofill: "autofill",
  };
  const record: BrowserActionRecord = { action: map[action] ?? "other", ...(command.tabId ? { tab_id: command.tabId } : {}) };
  if (record.action === "navigate" && typeof command.params?.url === "string") {
    try { const url = new URL(command.params.url); record.detail = { url: `${url.origin}${url.pathname}` }; }
    catch { record.detail = { url: "invalid" }; }
  }
  if (record.action === "click" && command.params) {
    const detail = ["ref", "selector", "text", "element"].reduce<Record<string, unknown>>((out, key) => {
      if (typeof command.params?.[key] === "string") out[key] = command.params[key];
      return out;
    }, {});
    if (Object.keys(detail).length) record.detail = detail;
  }
  if (record.action === "fill") record.detail = { value_redacted: true };
  return record;
}

function buildServer(ctx: McpRequestContext): McpServer {
  const server = new McpServer({ name: "anywhere-browser", version: "3.0.0" });
  server.registerTool("use", {
    title: "Anywhere Browser",
    description: "Control the Anywhere browser using JavaScript with top-level await. Every call starts in a fresh Worker; browser pages persist. Read browser-guide before use. Bootstrap each call with const { setupBrowserRuntime } = await import('anywhere:browser'); await setupBrowserRuntime({ globals: globalThis }); then use agent.browsers. Read browser.documentation() once for the actual API. Use nodeRepl.write(value) for text and nodeRepl.emitImage(await tab.screenshot()) for visual evidence. Supply title in the user's language. Only browser work is supported; host filesystem, environment and arbitrary modules are unavailable. Default timeout is 60000 ms, maximum 120000 ms. Variables and imports do not persist across calls.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: z.object({
      code: z.string().min(1).max(262144).describe("JavaScript source; bootstrap the browser API in this call"),
      title: z.string().trim().min(1).max(120).describe("Short user-facing description in the user's language"),
      timeout_ms: z.number().int().min(1).max(120000).default(60000).describe("Execution budget in milliseconds, including queue admission"),
    }).strict(),
  }, async (args, extra) => {
    if (!ctx.owner || !ctx.binding) throw new Error("浏览器脚本要求已绑定会话凭据");
    ctx.host.assertUserScope(ctx.owner.userId, ctx.owner.scopeId);
    const productSessionId = browserSessionFromMeta(ctx.binding, extra);
    if (ctx.requestId === undefined) throw new Error("浏览器脚本需要 JSON-RPC request id");
    const owner: BrowserScriptOwner = { ...ctx.owner, productSessionId };
    const actions: BrowserActionRecord[] = [];
    const result = await browserScriptSessions(ctx.host).run({
      owner, binding: ctx.binding, requestId: ctx.requestId, admission: ctx.admission,
      code: args.code, title: args.title, timeoutMs: args.timeout_ms,
      signal: AbortSignal.any([ctx.signal, extra.signal]),
      transport: (signal, assertActive) => createBrowserScriptTransport(ctx.host, ctx.vault, owner, signal, assertActive),
      onCommand: (command, commandResult) => actions.push(browserActionRecord(command, commandResult)),
    });
    return { content: result.content, ...(result.isError ? { isError: true } : {}), _meta: { presentation: { type: "browser_actions", actions } } };
  });
  return server;
}

/** Stateless HTTP MCP with host-scoped request cancellation; credentials are never passed to a script Worker. */
export async function handleBrowserMcpRequest(
  req: IncomingMessage, res: ServerResponse,
  deps: { host: BrowserGuestManager; vault: CredentialVault; token: string },
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/mcp") {
    const authorization = req.headers.authorization ?? "";
    const administrator = authorization === `Bearer ${deps.token}`;
    const credential = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    // A previous administrator secret is not a signed owner token. Reject malformed envelopes
    // before registering any host lifecycle listener, while valid-looking JWTs still capture
    // their admission before asynchronous signature validation and request-body waits.
    if (!administrator && (credential.split(".").length !== 3 || credential.split(".").some(part => !part))) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "鉴权失败" })); return true;
    }
    // Administrator discovery only reads the public schema. Bound script requests capture
    // their lifecycle fence before asynchronous authentication or body reads, while probes
    // must not initialize or touch guest/session resources at all.
    const sessions = administrator ? undefined : browserScriptSessions(deps.host);
    const admission = sessions?.admission() ?? 0;
    let principal: BrowserServicePrincipal | undefined;
    if (!administrator) {
      try {
        if (!authorization.startsWith("Bearer ")) throw new Error();
        principal = await browserTokenPrincipal(authorization.slice(7), deps.token);
      } catch {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "鉴权失败" })); return true;
      }
    }
    const disconnected = new AbortController();
    const abort = () => { if (!disconnected.signal.aborted) disconnected.abort(new Error("浏览器脚本请求已断开；已发送动作的结果可能不确定")); };
    req.once("aborted", abort);
    const onClose = () => { if (!res.writableEnded) abort(); };
    res.once("close", onClose);
    try {
      const body = req.method === "POST" ? await readBody(req) : undefined;
      const message = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
      const method = String(message?.method);
      if (administrator && !PROBE_METHODS.has(method)) {
        res.writeHead(403, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "管理凭据只允许探测与生命周期管理" })); return true;
      }
      if (!administrator && !principal?.binding && !PROBE_METHODS.has(method)) {
        res.writeHead(403, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "浏览器工具要求已绑定会话凭据" })); return true;
      }
      const owner = principal ? deps.host.assertUserScope(principal.userId) : undefined;
      if (method === "notifications/cancelled") {
        if (!sessions || !owner || !principal?.binding) throw new Error("取消需要原会话绑定");
        const params = cancellationSchema.parse(message?.params);
        const binding = principal.binding;
        sessions.assertAdmission(binding.product_session_id, admission);
        const scriptOwner = { ...owner, productSessionId: binding.product_session_id };
        sessions.cancel(browserScriptScopeKey(scriptOwner, binding), params.requestId);
        res.writeHead(202); res.end(); return true;
      }
      const id = message?.id;
      const requestId = typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) ? id : undefined;
      const server = buildServer({ owner, binding: principal?.binding, host: deps.host, vault: deps.vault, requestId, admission, signal: disconnected.signal });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.once("close", () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      if (!res.destroyed && !res.writableEnded) {
        if (!res.headersSent) res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: error instanceof z.ZodError ? "无效浏览器请求参数" : error instanceof Error ? error.message : "浏览器请求失败" }));
      }
    } finally {
      req.removeListener("aborted", abort);
      // Keep the response-close fence until the response settles; it cancels an in-flight Worker.
      if (res.writableEnded || res.destroyed) res.removeListener("close", onClose);
    }
    return true;
  }
  const internal = /^\/internal\/session\/([A-Za-z0-9_-]{1,128})\/browser(?:\/(suspend|restore))?$/.exec(url.pathname);
  if (internal && (internal[2] ? req.method === "POST" : req.method === "DELETE")) {
    if (req.headers.authorization !== `Bearer ${deps.token}`) {
      res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "鉴权失败" })); return true;
    }
    // Register the lifecycle owner even if this session never started a script.
    browserScriptSessions(deps.host);
    let confirmation: "destroyed" | "suspended" | "restored";
    try {
      if (internal[2] === "suspend") {
        await deps.host.suspendSession(internal[1]); confirmation = "suspended";
      } else if (internal[2] === "restore") {
        await deps.host.restoreSession(internal[1]); confirmation = "restored";
      } else {
        await deps.host.destroySession(internal[1]); confirmation = "destroyed";
      }
    } catch (error) {
      if (!(error instanceof Error) || (error as Error & { status?: number }).status !== 409) throw error;
      res.writeHead(409, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: error.message })); return true;
    }
    res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ [confirmation]: true })); return true;
  }
  return false;
}
