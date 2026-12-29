import { createHmac, timingSafeEqual } from "node:crypto";
import type { EnvironmentForm, EnvironmentRequest } from "../../../contracts/product-tools";
import { AGENT_ENV_LIMITS, getAgentDeviceEnvironments } from "./agent-device-env";
import { getDb } from "../db";
import { invalidArgument } from "./engine-errors";
import { productToolsScopeKey, type ProductToolsScope } from "./product-tools-scope";

export const listEnvironmentTool = {
  name: "list_environment_variables", title: "chat.appTools.list_environment_variables",
  description: "List script environment variable names and encryption status for the public scope and this session’s workspace devices only. Never returns values. Device settings override public names.",
  inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};
export const requestEnvironmentTool = {
  // Calling the tool only opens a prompt. Only the separate user confirmation writes settings.
  annotations: { readOnlyHint: true },
  name: "request_environment_variables", title: "chat.appTools.request_environment_variables",
  description: `Ask the user to set or replace encrypted script environment variables. Attended only. Supply keys as 1–${AGENT_ENV_LIMITS.keys} distinct variable names, never values. For public scope omit device_id; for device scope use a device_id from list_environment_variables. Wait for confirmation before using them in a script. Do not print secrets. The wait ends after 10 minutes with nobody answering; the tool then fails and does not retry on its own.`,
  inputSchema: { type: "object" as const, additionalProperties: false, required: ["scope", "keys"], properties: {
    scope: { type: "string", enum: ["public", "device"] }, device_id: { type: "string", minLength: 1 },
    keys: { type: "array", uniqueItems: true, minItems: 1, maxItems: AGENT_ENV_LIMITS.keys,
      items: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]*$", maxLength: AGENT_ENV_LIMITS.nameBytes } },
  }, oneOf: [{ properties: { scope: { const: "public" } }, not: { required: ["device_id"] } },
    { properties: { scope: { const: "device" } }, required: ["device_id"] }] },
};

/** The session restricts which devices the Agent may ask about, not where values are stored. */
function sessionWorkspaceDeviceIds(sessionId: string, userId: string): Set<string> {
  const row = getDb().prepare("SELECT workspaces FROM sessions WHERE id = ? AND owner_user_id = ?")
    .get(sessionId, userId) as { workspaces: string } | undefined;
  if (!row) throw Object.assign(new Error("Session was not found"), { status: 404, code: "SESSION_NOT_FOUND", retryable: false });
  let workspaces: unknown;
  try { workspaces = JSON.parse(row.workspaces); } catch { workspaces = null; }
  if (!Array.isArray(workspaces)) throw invalidArgument("Session working directories are invalid", "INVALID_ARGUMENT");
  const devices = new Set<string>();
  for (const item of workspaces) {
    if (item && typeof item.device_id === "string" && item.device_id) devices.add(item.device_id);
  }
  return devices;
}

export function environmentCatalogue(scope: ProductToolsScope) {
  const selected = sessionWorkspaceDeviceIds(scope.product_session_id, scope.owner_user_id);
  const settings = getAgentDeviceEnvironments(scope.owner_user_id, selected);
  const describe = (env: typeof settings.public_env) => Object.entries(env).map(([key, item]) => ({ key, encrypted: item.secret }));
  return { public: describe(settings.public_env), devices: settings.devices.map(({ device_id, env }) => ({ device_id, variables: describe(env) })) };
}

function validRequest(args: Record<string, unknown>): args is EnvironmentRequest {
  const keys = args.keys;
  return Object.keys(args).every(k => ["keys", "scope", "device_id"].includes(k))
    && (args.scope === "public" ? !("device_id" in args) : args.scope === "device" && typeof args.device_id === "string" && !!args.device_id.trim())
    && Array.isArray(keys) && keys.length > 0 && keys.length <= AGENT_ENV_LIMITS.keys && new Set(keys).size === keys.length
    && keys.every(k => typeof k === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && k.length <= AGENT_ENV_LIMITS.nameBytes);
}

// Other MCP servers can also emit a question. Only this product can attest to a settings edit.
function proof(secret: string, scope: ProductToolsScope, run: string, call: string, request: EnvironmentRequest, replacing: string[]) {
  return createHmac("sha256", secret).update(JSON.stringify(["environment", productToolsScopeKey(scope), run, call,
    request.scope, request.device_id, request.keys, replacing])).digest("base64url");
}

export function createEnvironmentForm(secret: string, scope: ProductToolsScope, run: unknown, call: unknown, args: Record<string, unknown>): EnvironmentForm | undefined {
  if (!validRequest(args) || typeof run !== "string" || !run || typeof call !== "string" || !call) return;
  const settings = environmentCatalogue(scope);
  const existing = args.scope === "public" ? settings.public : settings.devices.find(d => d.device_id === args.device_id)?.variables;
  if (!existing) return;
  const replacing = args.keys.filter(key => existing.some(entry => entry.key === key));
  return { ...args, form: "environment", replacing, proof: proof(secret, scope, run, call, args, replacing) };
}

export function verifiedEnvironmentForm(secret: string, scope: ProductToolsScope, row: Record<string, unknown>): EnvironmentRequest | undefined {
  const block = row.block as { kind?: unknown; payload?: Record<string, unknown> } | undefined;
  if (row.kind !== "wait" || block?.kind !== "question" || block.payload?.form !== "environment"
    || typeof row.run_id !== "string" || typeof row.call_id !== "string") return;
  const { form, proof: signature, replacing, ...request } = block.payload;
  if (form !== "environment" || !validRequest(request) || !Array.isArray(replacing) || typeof signature !== "string") return;
  const expected = Buffer.from(proof(secret, scope, row.run_id, row.call_id, request, replacing));
  const received = Buffer.from(signature);
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return;
  // A valid signature binds the form, not continued membership of its device.
  if (request.scope === "device" && !sessionWorkspaceDeviceIds(scope.product_session_id, scope.owner_user_id).has(request.device_id)) return;
  return request;
}
