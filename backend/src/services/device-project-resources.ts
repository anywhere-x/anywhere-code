import path from "node:path";
import { DeviceClient, newRequestId, type Device } from "@anywhere-x/engine-sdk";
import { connectProductDevice } from "./device-runtime-client";
import { ProductLocalDevice } from "./local-device-runtime";
import { emptyProjectResources, parseFrontmatter, type ProjectResources } from "./project-resource-types";
import { splitMarkdownFrontmatter } from "./subagents/frontmatter";
import { parseSubagentMarkdown } from "./subagents/adapters";
import { convertMcpServer } from "./project-mcps";
import { requireDeviceForEngine } from "./device-resolver";
import type { DeviceOperations } from "./ws-device-files";
import { mapWithConcurrency } from "./concurrency";
import { readProjectResourceSnapshot } from "./project-resource-snapshot";

const PROJECT_SCAN_IO_LIMIT = 6;
const PROJECT_MCP_PATH = ".agents/mcp.json";

function projectIoQueue() {
  let available = PROJECT_SCAN_IO_LIMIT;
  const pending: Array<() => void> = [];
  return async function withSlot<T>(call: () => Promise<T>): Promise<T> {
    if (available > 0) available--;
    else await new Promise<void>(resolve => pending.push(resolve));
    try { return await call(); }
    finally {
      const next = pending.shift();
      if (next) next();
      else available++;
    }
  };
}

async function openProjectFiles(workspace: string | null | undefined, deviceId: string, userId: string, batch = false) {
  if (!workspace || !deviceId || !userId) return;
  const paths = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(workspace) ? path.win32 : path.posix;
  const root = paths.normalize(workspace);
  let device: DeviceOperations;
  let commandDevice: Device | undefined;
  type Facts = Awaited<ReturnType<Device["capabilities"]>>;
  type ScanCapabilities = Pick<Facts, "directories" | "os">;
  let readCapabilities: () => Promise<ScanCapabilities | undefined> = async () => undefined;
  try {
    const detail = requireDeviceForEngine(deviceId, userId);
    const intent = { authorizationContextId: newRequestId() };
    if (detail.type === "ws") {
      const { openCapturedHostedDevice } = await import("./ws-device-files");
      device = await openCapturedHostedDevice(detail, userId, intent);
    } else {
      const native = await connectProductDevice(deviceId, userId, root, intent);
      device = native;
      if (detail.type === "http") commandDevice = native;
      readCapabilities = () => native instanceof ProductLocalDevice
        ? native.localCapabilities()
        : native.capabilities();
    }
  } catch { return; }
  const withSlot = projectIoQueue();
  const capabilities = () => withSlot(readCapabilities);
  if (batch && paths === path.posix && commandDevice?.exec) {
    const ready = await Promise.resolve().then(() =>
      (commandDevice instanceof DeviceClient ? commandDevice.verifiedCapabilities : undefined) ?? capabilities()
    ).catch(() => undefined);
    if (ready && (ready.os === "linux" || ready.os === "darwin" || ready.os === "posix")) {
      const snapshot = await readProjectResourceSnapshot(commandDevice, root);
      if (snapshot) return { paths, root, ...snapshot, capabilities: async () => ready };
    }
  }
  try {
    const stat = await device.files.stat(root);
    if (!stat.exists || stat.type !== "dir") return;
  } catch { return; }
  const read = async (file: string): Promise<string | null> => {
    try { return new TextDecoder().decode((await withSlot(() => device.files.read(file))).bytes); } catch { return null; }
  };
  const entries = async (dir: string): Promise<Array<{ name: string; type: string }>> => {
    try {
      const listed = await withSlot(() => device.files.list(dir));
      const items = Array.isArray(listed.entries) ? listed.entries : [];
      return items.filter((item): item is { name: string; type: string } => Boolean(item && typeof item === "object" && typeof item.name === "string" && item.name !== "." && item.name !== ".." && !/[\\/]/.test(item.name)))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch { return []; }
  };
  return { paths, root, read, entries, capabilities };
}

type ProjectFiles = NonNullable<Awaited<ReturnType<typeof openProjectFiles>>>;

async function readWorkspaceSkills({ paths, root, read, entries }: ProjectFiles, deviceId: string): Promise<ProjectResources["skills"]> {
  const dir = paths.join(root, ".agents", "skills");
  const candidates = (await entries(dir)).filter(item => item.type === "dir");
  // Bounded reads share the owner-checked Device and preserve discovery order.
  const results = await mapWithConcurrency(candidates, PROJECT_SCAN_IO_LIMIT, async (item): Promise<ProjectResources["skills"]> => {
    const directory = paths.join(dir, item.name);
    const raw = await read(paths.join(directory, "SKILL.md"));
    if (raw === null) return [];
    try {
      const { data } = splitMarkdownFrontmatter(raw);
      const name = typeof data?.name === "string" && data.name.trim() ? data.name.trim() : item.name;
      const description = typeof data?.description === "string" ? data.description : undefined;
      return [{ name, ...(description ? { description } : {}), location: { deviceId, path: directory } }];
    } catch { return []; }
  });
  return results.flat();
}

/** The skill picker does not need to read any of the other workspace resources. */
export async function scanDeviceProjectSkills(workspace: string | null | undefined, deviceId: string, userId: string): Promise<ProjectResources["skills"]> {
  const files = await openProjectFiles(workspace, deviceId, userId);
  return files ? readWorkspaceSkills(files, deviceId) : [];
}

async function readWorkspaceRules({ paths, root, read, entries }: ProjectFiles): Promise<string[]> {
  const readRule = async (rel: string) => {
    const raw = await read(paths.join(root, rel));
    if (raw === null) return;
    const parsed = parseFrontmatter(raw);
    const text = parsed.body.trim();
    if (!text) return;
    const meta = Object.keys(parsed.frontmatter).length ? `<!-- rule-meta: ${JSON.stringify(parsed.frontmatter)} -->\n` : "";
    return `[${rel}]\n${meta}${text}`;
  };
  const dir = ".agents/rules";
  const nested = entries(paths.join(root, dir)).then(items => mapWithConcurrency(
    items.filter(item => item.type === "file" && /\.mdc?$/.test(item.name)),
    PROJECT_SCAN_IO_LIMIT, item => readRule(`${dir}/${item.name}`),
  ));
  const [top, children] = await Promise.all([readRule("AGENTS.md"), nested]);
  return [top, ...children].filter((rule): rule is string => rule !== undefined);
}

async function readWorkspaceSubagents({ paths, root, read, entries }: ProjectFiles): Promise<ProjectResources["subagents"]> {
  const dir = paths.join(root, ".agents", "agents");
  const items = (await entries(dir)).filter(item => item.type === "file" && item.name.endsWith(".md"));
  const found = await mapWithConcurrency(items, PROJECT_SCAN_IO_LIMIT, async ({ name }) => {
    const file = paths.join(dir, name);
    const raw = await read(file);
    if (raw === null) return;
    try {
      const parsed = parseSubagentMarkdown({ raw, sourceKind: "anywhere", sourcePath: file, fallbackName: name.slice(0, -3) });
      if (parsed.definition) return parsed.definition;
      if (parsed.diagnostics.length) console.warn(`[subagents] skipping invalid definition: ${parsed.diagnostics.map(item => item.code).join(",")}`);
    } catch { /* skip malformed definitions */ }
  });
  return found.filter((agent): agent is NonNullable<typeof agent> => agent !== undefined);
}

async function readWorkspaceMcps({ paths, root, read, capabilities }: ProjectFiles, deviceId: string, userId: string, localMcpExecution: boolean) {
  const result: Pick<ProjectResources, "mcps" | "mcpCandidates"> = { mcps: [] };
  const sourcePath = paths.join(root, PROJECT_MCP_PATH);
  const contents = await read(sourcePath);
  if (contents === null) return result;
  let servers: unknown;
  try { servers = JSON.parse(contents)?.mcpServers; } catch { return result; }
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return result;
  const deviceHome = JSON.stringify(servers).includes("${userHome}")
    ? (await capabilities().catch(() => undefined))?.directories?.home
    : undefined;
  const home = typeof deviceHome === "string" ? deviceHome : undefined;
  for (const [name, raw] of Object.entries(servers)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    try {
      // Environment interpolation has no deferred representation in the current MCP contract. Never substitute
      // product process.env for a device's variables: omit that entry with a value-free diagnostic instead.
      const encoded = JSON.stringify(raw);
      if (/\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/.test(encoded.replace(/\$\{(?:workspaceFolder|workspaceFolderBasename|userHome|pathSeparator)\}/g, ""))) {
        console.warn("[mcps] skipping device config: DEVICE_ENV_INTERPOLATION_UNSUPPORTED");
        continue;
      }
      if (encoded.includes("${userHome}") && !home) continue;
      const expand = (value: unknown): unknown => {
        if (typeof value === "string") return value.replace(/\$\{(workspaceFolder|workspaceFolderBasename|userHome|pathSeparator|\/)\}/g, (_match, token: string) => ({ workspaceFolder: root, workspaceFolderBasename: paths.basename(root), userHome: home || "", pathSeparator: paths.sep, "/": paths.sep })[token]!);
        if (Array.isArray(value)) return value.map(expand);
        if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
        return value;
      };
      const config = expand(raw) as Record<string, unknown>;
      const envFile = config.envFile;
      delete config.envFile;
      // Remote repository MCPs are discovery-only; do not follow arbitrary envFile paths.
      if (localMcpExecution && typeof envFile === "string" && envFile) {
        const content = await read(paths.isAbsolute(envFile) ? envFile : paths.join(root, envFile));
        const env = { ...(config.env && typeof config.env === "object" ? config.env : {}) } as Record<string, string>;
        for (const line of content?.split("\n") || []) {
          const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
          if (match) env[match[1]] = match[2].replace(/^["']|["']$/g, "");
        }
        config.env = env;
      }
      const converted = convertMcpServer(name, config, root, true);
      if ((converted.transport === "stdio" && !converted.command) || (converted.transport === "http" && !converted.url)) continue;
      // This identity is for detail/probe lookup only; repository resources have no persisted enable state.
      const resourceKey = `project/${[userId, deviceId, root, PROJECT_MCP_PATH, name].map(encodeURIComponent).join("/")}`;
      (result.mcpCandidates ??= []).push({
        name, state_key: resourceKey, resource_key: resourceKey, project_device_id: deviceId, source: "discovered",
        source_kind: "discovered_project", scope: "project",
        origin: { kind: "discovered_project", scope: "project", provider: "project" },
        discovered_from: "Project",
        source_path: sourcePath,
        config: converted as import("./mcp-service").McpServerConfig, editable: false, enabled: localMcpExecution,
      });
      if (localMcpExecution) result.mcps.push(converted);
      else console.warn("[mcps] skipping repository config: DEVICE_MCP_EXECUTION_UNSUPPORTED");
    } catch { /* one invalid MCP must not block session creation */ }
  }
  return result;
}

/** Scan the selected workspace once, sharing one owner-bound Device across all source types. */
export async function scanDeviceProjectResources(workspace: string | null | undefined, deviceId: string, userId: string): Promise<ProjectResources> {
  if (!workspace || !deviceId || !userId) return emptyProjectResources();
  // Capture placement before asynchronous Device reads. A later catalogue edit cannot
  // make an already-open remote Device's repository commands eligible for execution.
  let localMcpExecution = false;
  try { localMcpExecution = requireDeviceForEngine(deviceId, userId).type === "local"; } catch { /* no proven local execution identity */ }
  const files = await openProjectFiles(workspace, deviceId, userId, true);
  if (!files) return emptyProjectResources();
  const [rules, skills, subagents, mcp] = await Promise.all([
    readWorkspaceRules(files), readWorkspaceSkills(files, deviceId), readWorkspaceSubagents(files),
    readWorkspaceMcps(files, deviceId, userId, localMcpExecution),
  ]);
  return { globalRules: [], rules, skills, subagents, ...mcp };
}
