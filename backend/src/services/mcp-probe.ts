/**Product-side MCP probe service — connect to an MCP server once and list its tools (setup-time diagnostics).

Position: **reference diagnostics**, not a rehearsal of session availability. Probe results carry three known biases:
1. the probe process runs in the product backend's process environment, which may differ from the environment the engine session loads (PATH/env/cwd);
2. the probe applies no session permission sandbox or network gate (session MCPs are bound by session policy, so the two verdicts may legitimately differ);
3. it covers only this machine — STDIO MCPs on remote devices are outside this service's scope.

Security semantics: the caller resolves the locally stored config by name/resource_key and passes it in; this service consumes only
transport/command/args/url/env/headers, so there is no "run an arbitrary command" surface on the request side.
Secret discipline: env/headers plaintext is used in this process only, and error messages are redacted by redactSecrets before they leave.

Process reclamation: the SDK's StdioClientTransport close (close stdin → grace → SIGTERM → SIGKILL on the
direct child) plus a follow-up SIGKILL by pid as insurance. Known limit: grandchildren of npx-style commands rely on
npx forwarding the termination signal, so in extreme cases they may linger (a one-shot diagnostic process; accepted and recorded).
*/

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpItem } from "./resource-service";

/** One tool returned by the probe (same shape as the old engine's probe response, so the frontend needs no change). */
export interface ProbeTool {
  name: string;
  title: string;
  description: string;
  input_schema: Record<string, unknown>;
  output_schema?: Record<string, unknown> | null;
}

/** Probe result: when healthy=true, tools holds the tool list (possibly empty); on failure the error code and redacted info are filled in. */
export interface ProbeOutcome {
  healthy: boolean;
  tools: ProbeTool[];
  error_code: string;
  error_message: string;
}

/** Probe config: isomorphic with the mcps element chat delivers (produced from McpItem by toProbeConfig). */
export interface ProbeConfig {
  name: string;
  transport: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, unknown>;
  headers?: Record<string, unknown>;
    /** Handshake + tool-listing window (seconds); slow paths such as the browser bridge widen it explicitly. Default 60. */
  startup_timeout?: number;
  [key: string]: unknown;
}

/** The full error-code set (one-to-one with the frontend McpDetailPanel friendlyProbeError mapping; do not add, remove or rename). */
export const MCP_CONNECT_TIMEOUT = "MCP_CONNECT_TIMEOUT";
export const MCP_REQUEST_TIMEOUT = "MCP_REQUEST_TIMEOUT";
export const MCP_LIST_TIMEOUT = "MCP_LIST_TIMEOUT";
export const MCP_PROCESS_START_FAILED = "MCP_PROCESS_START_FAILED";
export const MCP_PROCESS_EXITED = "MCP_PROCESS_EXITED";
export const MCP_AUTH_FAILED = "MCP_AUTH_FAILED";
export const MCP_CONFIG_INVALID = "MCP_CONFIG_INVALID";

/** Human-readable hint for a handshake timeout with no process output (npx cold start and similar). */
const SLOW_START_HINT = " (the process started but the MCP handshake has not finished; it may be downloading dependencies)";
const STDERR_TAIL_LIMIT = 4096;
const DEFAULT_REQUEST_TIMEOUT_S = 60;

interface ProbeTimeouts {
  connectMs: number;
  listMs: number;
}

/** Turn the internal McpItem.config (including plaintext secrets) into a probe config (absorbing the old route-layer toEngineMcpConfig). */
export function toProbeConfig(item: McpItem): ProbeConfig {
  const cfg = item.config;
  const entry: Record<string, unknown> = {
    name: item.name,
    transport: cfg.transport || "stdio",
  };
  if (item.source_kind === "builtin" && item.origin.builtin_kind === "desktop_browser") {
    const base = (process.env.ANYWHERE_DESKTOP_BROWSER_BRIDGE || "").replace(/\/+$/, "");
    const token = process.env.ANYWHERE_DESKTOP_BROWSER_TOKEN || "";
    if (base) entry.url = `${base}/mcp`;
    if (token) entry.headers = { Authorization: `Bearer ${token}` };
    entry.startup_timeout = 120;
    return entry as ProbeConfig;
  }
  if (cfg.command) entry.command = cfg.command;
  if (cfg.args) entry.args = cfg.args;
  if (cfg.url) entry.url = cfg.url;
  if (cfg.env && typeof cfg.env === "object") entry.env = cfg.env;
  if (cfg.headers && typeof cfg.headers === "object") entry.headers = cfg.headers;
  // startup_timeout only covers the product-local handshake and tool-listing window.
  if (typeof cfg.startup_timeout === "number") entry.startup_timeout = cfg.startup_timeout;
  return entry as ProbeConfig;
}

/** Error-message redaction: mask Bearer/sk-/key-value credentials before anything leaves (aligned with the engine's mcp/diagnostics wording). */
export function redactSecrets(text: string): string {
  return text
    .replace(/(Bearer\s+)[^\s"',;]+/gi, "$1***")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***")
    .replace(
      /((?:api[_-]?key|token|secret|password|authorization)["'=:\s]+)[^\s"',;]+/gi,
      "$1***",
    );
}

/** Connect to the given MCP server: connect → list tools → close immediately. Any failure collapses to healthy=false, never an exception. */
export async function probeMcp(
  config: ProbeConfig,
  overrides?: Partial<ProbeTimeouts>,
): Promise<ProbeOutcome> {
  const windowMs = (config.startup_timeout ?? DEFAULT_REQUEST_TIMEOUT_S) * 1000;
  const timeouts: ProbeTimeouts = {
    connectMs: overrides?.connectMs ?? windowMs,
    listMs: overrides?.listMs ?? windowMs,
  };
  const transport = String(config.transport || "stdio");
  if (transport === "http") {
    if (!config.url) {
      return failure(MCP_CONFIG_INVALID, "http MCP is missing url");
    }
    return probeHttp(config, timeouts);
  }
  if (!config.command) {
    return failure(MCP_CONFIG_INVALID, "stdio MCP is missing command");
  }
  return probeStdio(config, timeouts);
}

async function probeStdio(
  config: ProbeConfig,
  timeouts: ProbeTimeouts,
): Promise<ProbeOutcome> {
  let stderrTail = "";
  const transport = new StdioClientTransport({
    command: String(config.command),
    args: (config.args ?? []).map(String),
    env: buildStdioEnv(config.env),
    stderr: "pipe",
  });
  const stderrStream = transport.stderr;
  if (stderrStream) {
    stderrStream.on("data", (chunk: Buffer) => {
      stderrTail = keepTail(stderrTail + chunk.toString("utf8"));
    });
  }
  const client = new Client(
    { name: "anywhere-product-probe", version: "0.0.0" },
    { capabilities: {} },
  );
  try {
    await client.connect(transport, { timeout: timeouts.connectMs });
    const result = await client.listTools(undefined, { timeout: timeouts.listMs });
    return { healthy: true, tools: mapTools(result.tools ?? []), error_code: "", error_message: "" };
  } catch (error) {
    return failure(...classifyStdioError(error, stderrTail, timeouts));
  } finally {
    await safeClose(client, transport);
  }
}

async function probeHttp(
  config: ProbeConfig,
  timeouts: ProbeTimeouts,
): Promise<ProbeOutcome> {
  const url = new URL(String(config.url));
  const headers = stringifyHeaders(config.headers);
  // Try Streamable HTTP first (the default for the current protocol version); if connecting fails and the error looks like
  // "transport not supported", fall back to SSE (older servers expose only the SSE endpoint) — the same order as the engine's http_adapter.
  for (const [mode, factory] of [
    ["streamable", () => new StreamableHTTPClientTransport(url, { requestInit: { headers } })],
    ["sse", () => new SSEClientTransport(url, { requestInit: { headers } })],
  ] as const) {
    const transport: Transport = factory();
    const client = new Client(
      { name: "anywhere-product-probe", version: "0.0.0" },
      { capabilities: {} },
    );
    try {
      await client.connect(transport, { timeout: timeouts.connectMs });
      const result = await client.listTools(undefined, { timeout: timeouts.listMs });
      return {
        healthy: true,
        tools: mapTools(result.tools ?? []),
        error_code: "",
        error_message: "",
      };
    } catch (error) {
      const classified = classifyHttpError(error, mode);
      // If the streamable failure looks like "unsupported/404/415", retry with SSE; anything else returns straight away.
      if (mode === "streamable" && classified.retryWithSse) {
        continue;
      }
      return failure(...classified.outcome);
    } finally {
      await safeClose(client, null);
    }
  }
  return failure(MCP_CONNECT_TIMEOUT, `Cannot connect to ${url.host} (both streamable and SSE failed)`);
}

/** STDIO child environment: inherit the backend environment fully, strip desktop browser bridge credentials (a child's printenv would land in the model context), then overlay spec env. */
function buildStdioEnv(specEnv?: Record<string, unknown>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^ANYWHERE_DESKTOP_BROWSER_/i.test(key)) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(specEnv ?? {})) {
    if (value === null || value === undefined) continue;
    env[key] = String(value);
  }
  return env;
}

function keepTail(text: string): string {
  return text.length <= STDERR_TAIL_LIMIT
    ? text
    : text.slice(text.length - STDERR_TAIL_LIMIT);
}

function mapTools(
  tools: Array<{
    name?: string;
    title?: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
  }>,
): ProbeTool[] {
  return tools.map((tool) => ({
    name: String(tool.name ?? ""),
    title: String(tool.title ?? tool.name ?? ""),
    description: String(tool.description ?? ""),
    input_schema: tool.inputSchema ?? { type: "object", properties: {} },
    output_schema: tool.outputSchema ?? null,
  }));
}

function failure(errorCode: string, errorMessage: string): ProbeOutcome {
  return {
    healthy: false,
    tools: [],
    error_code: errorCode,
    error_message: redactSecrets(errorMessage),
  };
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.constructor.name}: ${error.message}`;
  }
  return String(error);
}

function isTimeoutLike(error: unknown): boolean {
  const text = describeError(error).toLowerCase();
  return (
    text.includes("timed out") ||
    text.includes("timeout") ||
    text.includes("aborterror") ||
    text.includes("operation was aborted")
  );
}

function isUnauthorized(error: unknown): boolean {
  const text = describeError(error).toLowerCase();
  return (
    text.includes("401") ||
    text.includes("403") ||
    text.includes("unauthorized") ||
    text.includes("forbidden")
  );
}

function classifyStdioError(
  error: unknown,
  stderrTail: string,
  timeouts: ProbeTimeouts,
): [string, string] {
  const text = describeError(error);
  if (/ENOENT|spawn\s|not found/i.test(text)) {
    return [MCP_PROCESS_START_FAILED, `Cannot start command: ${text} (check command/PATH)`];
  }
  if (isUnauthorized(error)) {
    return [MCP_AUTH_FAILED, `Authentication failed: ${text}`];
  }
  if (isTimeoutLike(error)) {
    const hint = stderrTail.trim() ? "" : SLOW_START_HINT;
    return [
      MCP_CONNECT_TIMEOUT,
      `Connection timed out (${Math.round(timeouts.connectMs / 1000)}s): ${text}${hint}${stderrTail.trim() ? `; stderr: ${stderrTail.trim()}` : ""}`,
    ];
  }
  if (/closed|Stream closed|Connection closed/i.test(text) && stderrTail.trim()) {
    return [MCP_PROCESS_EXITED, `Process exited unexpectedly: ${text}; stderr: ${stderrTail.trim()}`];
  }
  if (/closed|Stream closed|Connection closed/i.test(text)) {
    return [MCP_PROCESS_EXITED, `Process exited unexpectedly or is unreachable: ${text}`];
  }
  return [MCP_CONFIG_INVALID, text];
}

/** The structured HTTP status carried by a StreamableHTTPError, if any. */
function streamableHttpStatus(error: unknown): number | null {
  const candidate = error as { code?: unknown } | undefined;
  if (candidate && typeof candidate.code === "number") {
    return candidate.code;
  }
  return null;
}

function classifyHttpError(
  error: unknown,
  mode: "streamable" | "sse",
): { outcome: [string, string]; retryWithSse: boolean } {
  const text = describeError(error);
  if (isUnauthorized(error)) {
    return { outcome: [MCP_AUTH_FAILED, `Authentication failed (check the auth config): ${text}`], retryWithSse: false };
  }
  if (isTimeoutLike(error)) {
    return {
      outcome: [MCP_CONNECT_TIMEOUT, `Connection timed out: ${text}`],
      retryWithSse: mode === "streamable",
    };
  }
  // TL-33 alignment: only a structured 404/405/415 on the streamable
  // exchange signals a legacy SSE-only server; read the error's structured
  // status code first and never parse error bodies (an empty-body 404 must
  // still fall back, which plain text matching missed).
  if (mode === "streamable") {
    const status = streamableHttpStatus(error);
    if (status === 404 || status === 405 || status === 415) {
      return { outcome: [MCP_CONNECT_TIMEOUT, text], retryWithSse: true };
    }
    if (/404|415|Not Found|Unsupported|fetch failed|ECONNREFUSED/i.test(text)) {
      return { outcome: [MCP_CONNECT_TIMEOUT, text], retryWithSse: true };
    }
  }
  return { outcome: [MCP_CONFIG_INVALID, text], retryWithSse: false };
}

function stringifyHeaders(headers?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value === null || value === undefined) continue;
    out[key] = String(value);
  }
  return out;
}

/** Close the client and kill by pid as insurance (SIGKILL; a no-op once the process is gone). */
async function safeClose(client: Client, transport: StdioClientTransport | null): Promise<void> {
  const pid = transport?.pid ?? null;
  try {
    await client.close();
  } catch {
    // A failed close does not mask the probe result; the pid kill below still runs.
  }
  if (pid !== null) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process already exited — the expected path.
    }
  }
}
