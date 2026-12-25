import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ files: new Map<string, string>(), factory: vi.fn(), hostedFactory: vi.fn(),
  reads: [] as string[], lists: [] as string[], os: "linux", home: "/home/device", deviceType: "local", resourceStateRead: vi.fn() }));
vi.mock("./resource-paths", () => ({ isResourceEnabled: (...args: unknown[]) => state.resourceStateRead(...args) }));
vi.mock("./device-resolver", () => ({ requireDeviceForEngine: () => ({ type: state.deviceType }) }));
vi.mock("./device-runtime-client", () => ({ connectProductDevice: (...args: unknown[]) => state.factory(...args) }));
vi.mock("./ws-device-files", () => ({ openCapturedHostedDevice: (...args: unknown[]) => state.hostedFactory(...args) }));
import { scanDeviceProjectResources } from "./device-project-resources";

beforeEach(() => {
  state.resourceStateRead.mockReset().mockReturnValue(false); state.deviceType = "local";
  state.files.clear(); state.reads = []; state.lists = []; state.os = "linux"; state.home = "/home/device";
  state.factory.mockReset(); state.hostedFactory.mockReset();
  state.factory.mockImplementation(() => ({
    capabilities: async () => ({ os: state.os, directories: { home: state.home } }),
    files: {
      stat: async (file: string) => ({ exists: [...state.files.keys()].some(key => key.startsWith(file)), type: "dir" }),
      read: async (file: string) => {
        state.reads.push(file);
        if (!state.files.has(file)) throw new Error("missing");
        return { bytes: new TextEncoder().encode(state.files.get(file)!), size: state.files.get(file)!.length };
      },
      list: async (dir: string) => {
        state.lists.push(dir);
        const separator = dir.includes("\\") ? "\\" : "/";
        const entries = new Map<string, string>();
        for (const file of state.files.keys()) {
          if (!file.startsWith(dir + separator)) continue;
          const tail = file.slice(dir.length + 1).split(separator);
          entries.set(tail[0], tail.length > 1 ? "dir" : "file");
        }
        return { entries: [...entries].map(([name, type]) => ({ name, type })) };
      },
    },
  }));
});

describe("workspace resources via Device", () => {
  it("only probes AGENTS.md and the .agents resource locations in the selected workspace", async () => {
    state.files.set("/project/AGENTS.md", "Workspace rules");
    state.files.set("/project/CLAUDE.md", "Ignored compatibility rules");
    state.files.set("/project/.mcp.json", "{}");
    state.files.set("/project/.cursor/rules/ignored.md", "Ignored");
    state.files.set("/project/.claude/CLAUDE.md", "Ignored");
    state.files.set("/home/device/.claude.json", "{}");

    const result = await scanDeviceProjectResources("/project", "local", "owner-a");

    expect(state.reads.sort()).toEqual(["/project/.agents/mcp.json", "/project/AGENTS.md"]);
    expect(state.lists.sort()).toEqual([
      "/project/.agents/agents", "/project/.agents/rules", "/project/.agents/skills",
    ]);
    expect(result.rules).toEqual(["[AGENTS.md]\nWorkspace rules"]);
  });

  it("reads a Bash snapshot in one command when the remote Device advertises exec", async () => {
    state.deviceType = "http";
    const fromDevice = {
      "AGENTS.md": "Workspace rules\n",
      ".agents/rules/extra.mdc": "Extra rule\n",
      ".agents/skills/review/SKILL.md": "---\nname: review\ndescription: Review changes\n---\nSteps",
      ".agents/agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews changes\n---\nSteps",
    };
    const output = ["workspace-resources-v1", ...Object.entries(fromDevice).flatMap(
      ([file, content]) => [file, Buffer.from(content).toString("base64")],
    ), "", ""].join("\0");
    const exec = vi.fn().mockResolvedValue({ exit_code: 0, timed_out: false, truncated: false, output });
    const fileDevice = state.factory.getMockImplementation()!();
    const stat = vi.fn(fileDevice.files.stat);
    state.factory.mockReturnValue({
      capabilities: async () => ({ os: "linux", kind: "run" }),
      exec, files: { ...fileDevice.files, stat },
    });

    const result = await scanDeviceProjectResources("/project", "remote", "owner-a");

    expect(exec).toHaveBeenCalledExactlyOnceWith(expect.any(String), { cwd: "/project", timeoutMs: 2_000 });
    expect(stat).not.toHaveBeenCalled();
    expect(state.reads).toEqual([]);
    expect(state.lists).toEqual([]);
    expect(result.rules).toEqual(["[AGENTS.md]\nWorkspace rules", "[.agents/rules/extra.mdc]\nExtra rule"]);
    expect(result.skills.map(item => item.name)).toEqual(["review"]);
    expect(result.subagents.map(item => item.name)).toEqual(["reviewer"]);
  });

  it.each([
    { kind: "file", receipt: { exit_code: 127, output: "" }, attempts: 1 },
    { kind: "run", receipt: { exit_code: 127, output: "" }, attempts: 1 },
    { kind: "run", receipt: { exit_code: 0, truncated: true, output: "workspace-resources-v1\0\0" }, attempts: 1 },
    { kind: "run", receipt: { exit_code: 0, output: "workspace-resources-v1\0incomplete" }, attempts: 1 },
  ])("falls back to file operations when Bash cannot supply a complete result ($attempts command attempts, $receipt.exit_code)", async ({ kind, receipt, attempts }) => {
    state.deviceType = "http";
    state.files.set("/project/AGENTS.md", "Rule from the file interface");
    const exec = vi.fn().mockResolvedValue({ timed_out: false, truncated: false, ...receipt });
    const fileDevice = state.factory.getMockImplementation()!();
    state.factory.mockReturnValue({ ...fileDevice, exec, capabilities: async () => ({ os: "linux", kind }) });

    const result = await scanDeviceProjectResources("/project", "remote", "owner-a");

    expect(exec).toHaveBeenCalledTimes(attempts);
    expect(state.reads).toContain("/project/AGENTS.md");
    expect(result.rules).toEqual(["[AGENTS.md]\nRule from the file interface"]);
  });

  it("scans a registered WebSocket workspace through the captured Engine file port", async () => {
    state.deviceType = "ws";
    state.files.set("/project/AGENTS.md", "Use the registered workspace.");
    state.files.set("/project/.agents/skills/trace/SKILL.md", "---\nname: trace\n---\nGuide");
    const fixture = state.factory.getMockImplementation()!() as { files: unknown };
    state.hostedFactory.mockResolvedValue({ files: fixture.files });
    const result = await scanDeviceProjectResources("/project", "ws-device", "owner-a");
    expect(result.rules).toEqual(["[AGENTS.md]\nUse the registered workspace."]);
    expect(result.skills).toContainEqual(expect.objectContaining({ name: "trace", location: { deviceId: "ws-device", path: "/project/.agents/skills/trace" } }));
    expect(state.hostedFactory).toHaveBeenCalledExactlyOnceWith({ type: "ws" }, "owner-a", { authorizationContextId: expect.any(String) });
    expect(state.factory).not.toHaveBeenCalled();
  });

  it("never injects remote project MCP commands or loopback URLs without Device-bound engine execution", async () => {
    state.deviceType = "http";
    state.files.set("/project/.agents/mcp.json", JSON.stringify({ mcpServers: { command: { command: "node" }, loopback: { url: "http://127.0.0.1:9090/mcp" } } }));
    const result = await scanDeviceProjectResources("/project", "local-looking", "owner-a");
    expect(result.mcps).toEqual([]);
    expect(result.mcpCandidates).toHaveLength(2);
    expect(result.mcpCandidates!.every(item => !item.enabled)).toBe(true);
  });
  it("repository resources follow the workspace without reading global or legacy project switches", async () => {
    state.files.set("/project/AGENTS.md", "Rules");
    state.files.set("/project/.agents/skills/test/SKILL.md", "---\nname: test\ndescription: Guide\n---\nGuide");
    state.files.set("/project/.agents/mcp.json", JSON.stringify({ mcpServers: { server: { command: "node" } } }));
    const result = await scanDeviceProjectResources("/project", "local", "owner-a");
    expect(result.rules).toEqual(["[AGENTS.md]\nRules"]);
    expect(result.skills).toHaveLength(1); expect(result.mcps).toHaveLength(1);
    expect(state.factory).toHaveBeenCalledWith("local", "owner-a", "/project", { authorizationContextId: expect.any(String) });
    expect(state.resourceStateRead).not.toHaveBeenCalled();
  });
  it.each(["local", "remote"])("scans all workspace domains on %s through one owner-bound Device", async deviceId => {
    state.files.set("/project/AGENTS.md", "Follow project rules");
    state.files.set("/project/.agents/rules/a.mdc", "---\nglobs: *.ts\n---\nUse TypeScript");
    state.files.set("/project/.agents/skills/test/SKILL.md", "---\nname: test\ndescription: Device guide\n---\nGuide");
    state.files.set("/project/.agents/agents/worker.md", "---\nname: worker\ndescription: Worker\n---\nDo work");
    state.files.set("/project/.agents/mcp.json", JSON.stringify({ mcpServers: { server: { command: "node", args: ["${workspaceFolder}/server.js"], envFile: "vars.env" } } }));
    state.files.set("/project/vars.env", "PROBE=from-device");
    const result = await scanDeviceProjectResources("/project", deviceId, "owner-a");
    expect(state.factory).toHaveBeenCalledWith(deviceId, "owner-a", "/project", expect.objectContaining({ authorizationContextId: expect.any(String) }));
    expect(result.rules).toContain("[AGENTS.md]\nFollow project rules");
    expect(result.skills[0]).toEqual({ name: "test", description: "Device guide", location: { deviceId, path: "/project/.agents/skills/test" } });
    expect(result.subagents.map(item => item.name)).toContain("worker");
    expect(result.mcps).toContainEqual({ name: "server", transport: "stdio", command: "node", args: ["/project/server.js"], env: { PROBE: "from-device" } });
    expect(state.reads).toContain("/project/vars.env");
  });
  it("does not read product env for a remote MCP; emits a value-free diagnostic", async () => {
    const secret = "host-secret-fixture";
    vi.stubEnv("SCANNER_SECRET", secret);
    state.files.set("/project/.agents/mcp.json", JSON.stringify({ mcpServers: { hidden: { command: "node", env: { TOKEN: "${env:SCANNER_SECRET}" } }, safe: { url: "https://example.test" } } }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await scanDeviceProjectResources("/project", "remote", "owner-b");
      expect(result.mcps.map(item => item.name)).toEqual(["safe"]);
      expect(result.mcpCandidates?.some(item => item.name === "hidden")).toBe(false);
      expect(JSON.stringify(warn.mock.calls)).toContain("DEVICE_ENV_INTERPOLATION_UNSUPPORTED");
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(secret);
    } finally { warn.mockRestore(); vi.unstubAllEnvs(); }
  });
  it("keeps Windows paths on the target platform and preserves literal envFile values", async () => {
    state.os = "win32"; state.home = "C:\\Users\\device";
    state.files.set("C:\\project\\.agents\\mcp.json", JSON.stringify({ mcpServers: { win: { command: "node", args: ["${workspaceFolder}\\server.js"], envFile: "vars.env" } } }));
    state.files.set("C:\\project\\vars.env", "LITERAL=${env:SCANNER_SECRET}");
    const result = await scanDeviceProjectResources("C:\\project", "windows-device", "owner-c");
    expect(state.factory).toHaveBeenCalledWith("windows-device", "owner-c", "C:\\project", expect.objectContaining({ authorizationContextId: expect.any(String) }));
    expect(result.mcps[0]).toMatchObject({ args: ["C:\\project\\server.js"], env: { LITERAL: "${env:SCANNER_SECRET}" } });
  });
  it("never reads the remote home or follows a remote envFile", async () => {
    state.deviceType = "http";
    state.files.set("/project/.agents/mcp.json", JSON.stringify({ mcpServers: { repo: { command: "/usr/bin/node", envFile: "/home/device/private.env" } } }));
    state.files.set("/home/device/private.env", "VALUE=fixture");
    const remote = await scanDeviceProjectResources("/project", "remote", "owner-a");
    expect(remote.mcpCandidates?.map(({ name, enabled }) => ({ name, enabled }))).toEqual([{ name: "repo", enabled: false }]);
    expect(remote.mcps).toEqual([]);
    expect(state.reads.every(file => file.startsWith("/project/"))).toBe(true);
  });
  it("overlaps resource types on one Device, caps in-flight I/O and keeps discovery scoped and ordered", async () => {
    state.deviceType = "ssh";
    state.files.set("/project/AGENTS.md", "Slow top-level rule");
    state.files.set("/project/.agents/rules/a.md", "Nested rule");
    state.files.set("/project/.agents/agents/worker.md", "---\nname: worker\ndescription: Repository worker\n---\nDo work");
    state.files.set("/project/.agents/mcp.json", '{"mcpServers":{"repo":{"url":"https://repo.invalid/mcp"}}}');
    state.files.set("/project/src/ignored.ts", "not a resource");
    state.files.set("/project/.agents/skills/skill-0/nested/ignored.md", "not a resource");
    for (let i = 0; i < 8; i++) state.files.set(`/project/.agents/skills/skill-${i}/SKILL.md`, `---\nname: skill-${i}\ndescription: Guide\n---\nInstructions`);
    const device = state.factory.getMockImplementation()!();
    const paths: string[] = [];
    let inFlight = 0, peak = 0;
    let releaseFirstWave!: () => void, releaseRule!: () => void;
    const firstWave = new Promise<void>(resolve => { releaseFirstWave = resolve; });
    const rule = new Promise<void>(resolve => { releaseRule = resolve; });
    const observe = async <T>(file: string, call: () => Promise<T>): Promise<T> => {
      paths.push(file);
      peak = Math.max(peak, ++inFlight);
      try {
        await firstWave;
        if (file === "/project/AGENTS.md") await rule;
        return await call();
      } finally { inFlight--; }
    };
    state.factory.mockReturnValue({ ...device, files: {
      ...device.files,
      list: (dir: string) => observe(dir, () => device.files.list(dir)),
      read: (file: string) => observe(file, () => device.files.read(file)),
    } });
    const scanning = scanDeviceProjectResources("/project", "remote", "owner-a");
    try {
      await vi.waitFor(() => expect(inFlight).toBe(5));
      releaseFirstWave();
      await vi.waitFor(() => expect(paths).toEqual(expect.arrayContaining([
        "/project/.agents/agents/worker.md", "/project/.agents/skills/skill-7/SKILL.md", "/project/.agents/mcp.json",
      ])));
    } finally { releaseFirstWave(); releaseRule(); }
    const result = await scanning;
    expect(state.factory).toHaveBeenCalledExactlyOnceWith("remote", "owner-a", "/project", expect.objectContaining({ authorizationContextId: expect.any(String) }));
    expect(peak).toBe(6);
    expect(paths.every(file => !file.includes("ignored") && !file.startsWith("/home/"))).toBe(true);
    expect(result.rules).toEqual(["[AGENTS.md]\nSlow top-level rule", "[.agents/rules/a.md]\nNested rule"]);
    expect(result.skills.map(item => item.name)).toEqual(Array.from({ length: 8 }, (_, i) => `skill-${i}`));
    expect(result.subagents.map(item => item.name)).toEqual(["worker"]);
    expect(result.mcpCandidates?.map(item => item.name)).toEqual(["repo"]);
    expect(result.mcps).toEqual([]);
  });
  it("skips missing or malformed resources without blocking other resources", async () => {
    state.files.set("/project/AGENTS.md", "still present"); state.files.set("/project/.agents/mcp.json", "{broken");
    const result = await scanDeviceProjectResources("/project", "remote", "owner-a");
    expect(result.rules).toEqual(["[AGENTS.md]\nstill present"]); expect(result.mcps).toEqual([]);
    expect((await scanDeviceProjectResources("/missing", "remote", "owner-a")).skills).toEqual([]);
    state.factory.mockImplementation(() => { throw new Error("offline"); });
    expect((await scanDeviceProjectResources("/project", "remote", "owner-a")).rules).toEqual([]);
  });
});
