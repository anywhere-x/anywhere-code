/**MCP tool routes — based on mcp.json plus scan discovery (no database tables).

Our MCP config (source: local) lives in mcp.json (the standard mcpServers format) and supports CRUD;
discovered MCPs (Cursor / Claude Desktop, ...) are read-only scans that can be selected but not edited.
The routes still hang under /api/tools for frontend compatibility; the backing store is now file metadata.
*/

import { Router } from "express";
import {
  listMcp,
  findMcp,
  builtinBrowserMcpItem,
  resolveSessionMcp,
  resolveSessionMcpByResourceKey,
  upsertMcp,
  updateMcp,
  deleteMcp,
  redactMcpItem,
  setResourceEnabled,
  type McpItem,
  type McpServerConfig,
} from "../services/resource-service";
import { probeMcp, toProbeConfig } from "../services/mcp-probe";
import { getDb } from "../db";
import { resolveRequestUserId } from "../middleware/auth";
import { sendError } from "../i18n/errors";
import {
  browserMcpLocked,
  isBrowserMcpItem,
  listBrowserMcps,
} from "../services/browser-settings";
import { resolveDeviceForEngine } from "../services/device-resolver";
import { resolveSessionScanRoot, resolveChatScanDevice } from "./_sessionHelpers";

const router = Router();

/**
  * Resolve the MCP for detail/probe: the global pool by default; with a session_id, scan that session's root
  * (computed live from the persisted workspaces + active_workspace_id, the same source as chat injection —
  * the active working directory wins over project_path when they differ) and then look at project-level / Claude project scope.
 */
async function lookupMcp(
  name: string,
  resourceKey: string | undefined,
  sessionId: string | undefined,
  userId: string,
): Promise<{ item?: McpItem; activeDeviceId?: string }> {
  if (sessionId) {
    const sessionRow = getDb().prepare(
      "SELECT project_path, workspaces, active_workspace_id FROM sessions WHERE id = ? AND owner_user_id = ?",
    ).get(sessionId, userId) as
      | { project_path?: string | null; workspaces?: string | null; active_workspace_id?: string | null }
      | undefined;
    if (!sessionRow) {
      throw Object.assign(new Error("Session not found"), { status: 404, code: "RESOURCE_NOT_FOUND" });
    }
    if (resourceKey === "builtin:anywhere-browser") return { item: builtinBrowserMcpItem() };
    const scanRoot = resolveSessionScanRoot(sessionRow);
    let workspaces: unknown;
    try { workspaces = JSON.parse(sessionRow.workspaces || "[]"); } catch { workspaces = []; }
    const activeWorkspace = sessionRow.active_workspace_id && Array.isArray(workspaces)
      ? workspaces.find(workspace => workspace?.id === sessionRow.active_workspace_id)
      : undefined;
    const activeDeviceId = typeof activeWorkspace?.device_id === "string" ? activeWorkspace.device_id
      : typeof activeWorkspace?.device === "string" ? activeWorkspace.device : undefined;
    const scanDeviceId = resolveChatScanDevice(workspaces, sessionRow.active_workspace_id);
    const item = resourceKey
      ? await resolveSessionMcpByResourceKey(resourceKey, scanRoot, scanDeviceId, userId)
      : await resolveSessionMcp(name, scanRoot, scanDeviceId, userId);
    return { item, activeDeviceId };
  }
  if (resourceKey === "builtin:anywhere-browser") return { item: builtinBrowserMcpItem() };
  return { item: resourceKey
    ? listMcp().find((item) => item.resource_key === resourceKey)
    : findMcp(name) };
}

/**GET /api/tools — list every MCP (ours + discovered).
 *
  * Built-in browser exclusion: on a desktop deployment with it on, browser-type MCPs are projected as
  * `browser_locked: true` + `enabled: false` (the stored state is untouched), and the frontend
  * disables the switch and shows a hint.
 */
router.get("/", (_req, res) => {
  try {
    const locked = browserMcpLocked();
    const items = listMcp().map((item) => {
      const view = redactMcpItem(item);
      if (locked && isBrowserMcpItem(item)) {
        return { ...view, enabled: false, browser_locked: true };
      }
      return { ...view, browser_locked: false };
    });
    res.json({ items, browser_mcps: listBrowserMcps() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**GET /api/tools/detail?name=...&session_id=... — safe read-only detail for one MCP. */
router.get("/detail", async (req, res) => {
  try {
    const name = typeof req.query.name === "string" ? req.query.name : "";
    if (!name) {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "name" } });
      return;
    }
    const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : undefined;
    const resourceKey = typeof req.query.resource_key === "string" ? req.query.resource_key : undefined;
    const { item } = await lookupMcp(name, resourceKey, sessionId, resolveRequestUserId(req));
    if (!item) {
      sendError(req, res, 404, { code: "MCP_NOT_FOUND", params: { name } });
      return;
    }
    res.json(redactMcpItem(item));
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**POST /api/tools/probe — probe: connect to the given MCP and return its tool list.
 *
  * Reads the full config by name (including plaintext secrets, used in-process only and never echoed to the frontend); an optional
  * session_id resolves project-level MCPs. Probing runs locally in the product backend:
  * HTTP direct, STDIO
  * spawn on this machine, independent of the engine (the engine no longer offers an MCP probe API).
 */
router.post("/probe", async (req, res) => {
  try {
    const { name, resource_key: resourceKey, session_id: sessionId } = req.body as {
      name?: string;
      resource_key?: string;
      session_id?: string;
    };
    if (!name || typeof name !== "string") {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "name" } });
      return;
    }
    const userId = resolveRequestUserId(req);
    const scopedSession = typeof sessionId === "string" && sessionId ? sessionId : undefined;
    const { item, activeDeviceId } = await lookupMcp(
      name,
      typeof resourceKey === "string" && resourceKey ? resourceKey : undefined,
      scopedSession,
      userId,
    );
    if (!item) {
      sendError(req, res, 404, { code: "MCP_NOT_FOUND", params: { name } });
      return;
    }
    const transport = String(item.config.transport || "stdio");
    const isLocal = (deviceId: string | undefined) => Boolean(deviceId && resolveDeviceForEngine(deviceId, userId)?.type === "local");
    // A session's STDIO connector always belongs to its active workspace, even for a global source.
    // The fallback used for read-only discovery is not proof of a local execution binding.
    if ((scopedSession && transport !== "http" && !isLocal(activeDeviceId))
      || (item.scope === "project" && !isLocal(item.project_device_id))) {
      res.status(409).json({ code: "DEVICE_MCP_PROBE_UNSUPPORTED", error: "MCP probing on this Device is not supported; no product-host probe was performed", retryable: false });
      return;
    }
    // The built-in browser's connection parameters are injected at runtime and are not part of the displayable MCP metadata.
    const config = toProbeConfig(item);
    if (transport === "stdio" && !config.command) {
      res.json({ name, transport, healthy: false, error_code: "MCP_CONFIG_INVALID", error_message: "stdio MCP is missing command", tools: [] });
      return;
    }
    if (transport === "http" && !config.url) {
      const isBuiltinBrowser = item.source_kind === "builtin" && item.origin.builtin_kind === "desktop_browser";
      res.json({
        name,
        transport,
        healthy: false,
        error_code: "MCP_CONFIG_INVALID",
        error_message: isBuiltinBrowser
          ? "The built-in browser bridge service is not configured or currently unavailable"
          : "http MCP is missing url",
        tools: [],
      });
      return;
    }
    // Local execution: HTTP direct / STDIO spawn on this machine (handshake + tool listing window, 60s by default;
    // slow paths such as the browser bridge are widened explicitly by toProbeConfig).
    const result = await probeMcp(config);
    res.json({ name, transport, ...result });
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    const message = err instanceof Error ? err.message : String(err);
    res.status(status).json({ error: message });
  }
});

/**POST /api/tools/create — create/update an MCP (writes mcp.json). Keyed by name. */
router.post("/create", (req, res) => {
  try {
    const { name, transport, command, args, url, env, headers, meta } = req.body as {
      name: string;
      transport?: string;
      command?: string;
      args?: string[];
      url?: string;
      env?: Record<string, string> | null;
      headers?: Record<string, string> | null;
      meta?: Record<string, unknown>;
    };
    if (!name) {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "name" } });
      return;
    }
    const config: McpServerConfig = { transport: (transport as McpServerConfig["transport"]) || "stdio" };
    if (command) config.command = command;
    if (args) config.args = args;
    if (url) config.url = url;
    if (env && typeof env === "object") config.env = env;
    if (headers && typeof headers === "object") config.headers = headers;
    if (meta !== undefined) {
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
        sendError(req, res, 400, { code: "OBJECT_FIELD_REQUIRED", params: { field: "meta" } });
        return;
      }
      config.meta = meta;
    }
    upsertMcp(name, config);
    res.json({ name, created: true });
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**POST /api/tools/update — update an MCP (by name). */
router.post("/update", (req, res) => {
  try {
    const body = req.body as {
      name: string;
      transport?: string;
      command?: string;
      args?: string[];
      url?: string;
      env?: Record<string, string> | null;
      headers?: Record<string, string> | null;
      meta?: Record<string, unknown> | null;
    };
    const { name, transport, command, args, url } = body;
    if (!name) {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "name" } });
      return;
    }
    const config: Omit<McpServerConfig, "env" | "headers" | "meta"> & {
      env?: Record<string, string> | null;
      headers?: Record<string, string> | null;
      meta?: Record<string, unknown> | null;
    } = { transport: (transport as McpServerConfig["transport"]) || "stdio" };
    if (command) config.command = command;
    if (args) config.args = args;
    if (url) config.url = url;
    for (const field of ["env", "headers"] as const) {
      if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
      const value = body[field];
      if (value !== null && (typeof value !== "object" || Array.isArray(value))) {
        sendError(req, res, 400, { code: "OBJECT_OR_NULL_FIELD_REQUIRED", params: { field } });
        return;
      }
      config[field] = value;
    }
    if (Object.prototype.hasOwnProperty.call(body, "meta")) {
      if (body.meta !== null && (!body.meta || typeof body.meta !== "object" || Array.isArray(body.meta))) {
        sendError(req, res, 400, { code: "OBJECT_OR_NULL_FIELD_REQUIRED", params: { field: "meta" } });
        return;
      }
      config.meta = body.meta;
    }
    updateMcp(name, config);
    res.json({ name, updated: true });
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**POST /api/tools/delete — delete an MCP (only local ones are deletable, by name). */
router.post("/delete", (req, res) => {
  try {
    const { name } = req.body as { name?: string };
    if (!name) {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "name" } });
      return;
    }
    deleteMcp(name);
    res.json({ name, deleted: true });
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**POST /api/tools/enable — toggle a global MCP. key looks like product/<name> or discovered:<source>/<name>. */
router.post("/enable", (req, res) => {
  try {
    const { key, enabled } = req.body as { key?: string; enabled?: boolean };
    if (!key || typeof key !== "string") {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "key" } });
      return;
    }
    if (typeof enabled !== "boolean") {
      sendError(req, res, 400, { code: "BOOLEAN_FIELD_REQUIRED", params: { field: "enabled" } });
      return;
    }
    const target = listMcp().find((item) => item.state_key === key);
    if (!target) {
      sendError(req, res, 404, { code: "UNKNOWN_MCP_STATE_KEY", params: { key } });
      return;
    }
    // Exclusion: while the built-in browser is on, browser-type MCPs cannot be enabled (409 with explicit wording).
    if (enabled && browserMcpLocked() && isBrowserMcpItem(target)) {
      sendError(req, res, 409, { code: "BROWSER_MCP_LOCKED", params: { name: target.name } });
      return;
    }
    setResourceEnabled("mcps", key, enabled);
    res.json({ key, enabled });
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
