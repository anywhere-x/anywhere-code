/** Convert host-global or already Device-resolved MCP declarations. */
import fs from "fs";
import path from "path";

import { globalHome } from "./project-resource-types";

/** Resolve ${env:NAME} / ${VAR} / ${VAR:-default} / ${userHome} / ${workspaceFolder} interpolation. */
function resolveInterpolations(value: string, workspaceFolder?: string): string {
  const home = globalHome();
  return value.replace(/\$\{([^}]+)\}/g, (match, raw: string) => {
    const expr = raw.trim();
    // Cursor: ${env:NAME}
    let m = expr.match(/^env:([A-Za-z_][A-Za-z0-9_]*)$/);
    if (m) return process.env[m[1]] ?? "";
    // Claude: ${VAR} / ${VAR:-default}
    m = expr.match(/^([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?$/);
    if (m) return process.env[m[1]] ?? m[2] ?? "";
    if (expr === "userHome") return home;
    if (expr === "workspaceFolder" && workspaceFolder) return workspaceFolder;
    if (expr === "workspaceFolderBasename" && workspaceFolder) {
      return path.basename(workspaceFolder);
    }
    if (expr === "pathSeparator") return path.sep;
    if (expr === "/") return path.sep;
    return match;
  });
}

/** Convert a Cursor/Claude MCP server config into the engine's consumption format. */
export function convertMcpServer(
  name: string,
  config: Record<string, unknown>,
  workspaceFolder?: string,
  /** Device-scoped callers already resolved supported placeholders and read envFile through Device.files. */
  resolvedOnDevice = false,
): Record<string, unknown> {
  const resolve = (value: string) => resolvedOnDevice ? value : resolveInterpolations(value, workspaceFolder);
  const headerMap = (map: Record<string, unknown>) => Object.fromEntries(Object.entries(map).map(([key, value]) => [key, resolve(String(value ?? ""))]));
  const result: Record<string, unknown> = { name };
  if (config.device !== undefined) result.device = config.device;
  if (config.meta && typeof config.meta === "object" && !Array.isArray(config.meta)) result.meta = structuredClone(config.meta);
  const type = String(config.type || "").toLowerCase();
  const hasCommand = typeof config.command === "string" && config.command.length > 0;
  const hasUrl = typeof config.url === "string" && config.url.length > 0;

  if (type === "http" || type === "streamable-http" || type === "sse" || type === "ws" || hasUrl) {
    result.transport = "http";
    if (config.url) result.url = resolve(String(config.url));
    if (config.headers && typeof config.headers === "object") result.headers = headerMap(config.headers as Record<string, unknown>);
  } else if (type === "stdio" || hasCommand) {
    result.transport = "stdio";
    if (config.command) result.command = resolve(String(config.command));
    if (Array.isArray(config.args)) result.args = config.args.map(a => resolve(String(a)));
    if (config.env && typeof config.env === "object") result.env = headerMap(config.env as Record<string, unknown>);
    if (!resolvedOnDevice && typeof config.envFile === "string" && config.envFile) {
      const env = (result.env as Record<string, string> | undefined) || {};
      try {
        const content = fs.readFileSync(resolve(config.envFile), "utf-8");
        for (const line of content.split("\n")) {
          const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
          if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
        }
        result.env = env;
      } catch { /* retain already parsed env */ }
    }
  } else {
    result.transport = "http";
    if (config.url) result.url = resolve(String(config.url));
  }
  return result;
}
