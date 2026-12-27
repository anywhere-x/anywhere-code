import Database from "better-sqlite3";
import type { ConnectDeviceOptions, Device } from "@anywhere-x/engine-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { connectProductDevice, connectTerminalDevice, forgetTerminalDevice, rememberOpenedTerminalDevice, terminalDeviceFacts,
  type ProductTerminalDeviceRow } from "./device-runtime-client";
import { EngineCredentialVault } from "./engine/credential-vault";
import { prepareHttpDeviceToken } from "./http-device-config";
import { closeLocalTerminalRuntime, configureProductLocalRuntimeScope, localProductDevice } from "./local-device-runtime";
import { resolveStandaloneWorkspaceSelection } from "./standalone-workspace";

const state = vi.hoisted(() => ({ db: undefined as Database.Database | undefined, create: vi.fn(), connect: vi.fn(), resolve: vi.fn(), token: vi.fn(), sshEndpoint: vi.fn(),
  device: vi.fn<() => Promise<string>>() }));
vi.mock("../db", () => ({ getDb: () => state.db }));
// The product names its Device through the entry package; it stands in for the whole lookup here.
vi.mock("@anywhere-x/device", () => ({ deviceExecutable: () => state.device() }));
vi.mock("./ssh-device-host", () => ({ sshDeviceEndpoint: state.sshEndpoint }));
vi.mock("@anywhere-x/engine-sdk", async importOriginal => ({
  ...await importOriginal<typeof import("@anywhere-x/engine-sdk")>(),
  connectLocalDevice: (...args: unknown[]) => state.create(...args),
  connectDevice: (...args: unknown[]) => state.connect(...args),
}));
vi.mock("./device-resolver", () => ({ requireDeviceForEngine: (...args: unknown[]) => state.resolve(...args) }));
vi.mock("./device-headers", () => ({ httpDeviceToken: (...args: unknown[]) => state.token(...args) }));

afterEach(async () => { await closeLocalTerminalRuntime(); vi.restoreAllMocks(); vi.resetAllMocks(); });

const windows = process.platform === "win32";
const native = (posixPath: string) => windows ? `C:${posixPath.replaceAll("/", "\\")}` : posixPath;
const wholeHost = { operations: ["capabilities", "file.stat", "terminal.open"], read_roots: [native("/")],
  write_roots: [native("/")], deny_roots: [], allow_unsandboxed: true };
const directAuth = { kind: "direct_device" as const, authorization_context_id: "test-auth" };

function localSdkFixture() {
  const close = vi.fn().mockResolvedValue(undefined);
  const stat = vi.fn(async (pathname: string) => ({ exists: true, type: "dir", resolved_path: pathname }));
  const write = vi.fn().mockResolvedValue({ ok: true });
  const exec = vi.fn().mockResolvedValue({ exit_code: 0 });
  const terminalOpen = vi.fn().mockResolvedValue({ terminal_id: "fixture-pty", state: "running" });
  const terminalOutput = vi.fn(async function* () {});
  const localCapabilities = vi.fn().mockResolvedValue({ runtime_instance_id: "fixture-runtime" });
  const files = { stat, write };
  const withRoot = vi.fn(function view(root: string) {
    return { root, files, exec, terminalOpen, terminalOutput, localCapabilities, withRoot: view, deviceId: "fixture-local" };
  });
  const withContext = vi.fn(() => ({ withRoot }));
  state.create.mockResolvedValue({ withContext, files, localCapabilities, close });
  state.resolve.mockReturnValue({ type: "local", device_id: "local" });
  state.device.mockResolvedValue(process.execPath);
  return { close, withRoot, withContext, localCapabilities, stat, write, exec, terminalOpen, terminalOutput };
}

describe("product Device transport factory", () => {
  it("requires an explicit host scope before starting a local Runtime", async () => {
    await expect(localProductDevice(native("/tmp"), directAuth)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(state.create).not.toHaveBeenCalled();
  });
  it("shares one Rust SDK startup across immutable owner-checked root and context views", async () => {
    configureProductLocalRuntimeScope(wholeHost);
    const fixture = localSdkFixture();
    const borrow = (root: string, authorizationContextId: string) => connectProductDevice("local", "alice", root, { authorizationContextId });
    const [a, b] = await Promise.all([borrow(native("/one"), "first"), borrow(native("/two"), "second")]);
    expect(a.root).toBe(native("/one"));
    expect(b.root).toBe(native("/two"));
    expect(state.resolve.mock.calls).toEqual([["local", "alice"], ["local", "alice"]]);
    expect(state.create).toHaveBeenCalledExactlyOnceWith({ executablePath: process.execPath,
      root: native("/one"), deviceId: expect.stringMatching(/^product-local-[0-9a-f]{64}$/),
      authContext: { kind: "direct_device", authorization_context_id: "first" }, signal: expect.any(AbortSignal) });
    expect(fixture.withContext.mock.calls).toEqual([
      [{ kind: "direct_device", authorization_context_id: "first" }],
      [{ kind: "direct_device", authorization_context_id: "second" }],
    ]);
    await expect(a.files.stat("item")).resolves.toMatchObject({ exists: true });
    await expect(a.files.write("item", Buffer.from("payload"), { requestId: "unsent" })).rejects.toMatchObject({
      code: "PERMISSION_DENIED", request_id: "unsent", dispatch_stage: "not_sent", result_certainty: "not_executed",
    });
    await expect(a.terminalOpen(undefined, { cols: 80, rows: 24 })).rejects.toMatchObject({ code: "DEVICE_UNSUPPORTED" });
    expect(state.connect).not.toHaveBeenCalled();
    expect(() => configureProductLocalRuntimeScope(wholeHost)).toThrow("authority cannot change");
    await closeLocalTerminalRuntime();
    expect(fixture.close).toHaveBeenCalledOnce();
  });
  it("reuses the host Runtime across aliases without sharing their roots or authorization contexts", async () => {
    configureProductLocalRuntimeScope(wholeHost);
    const fixture = localSdkFixture();
    state.resolve.mockImplementation((device_id: string) => ({ type: "local", device_id }));
    const [first, second] = await Promise.all([
      connectProductDevice("main", "alice", native("/one"), { authorizationContextId: "first" }),
      connectProductDevice("alias", "alice", native("/two"), { authorizationContextId: "second" }),
    ]);
    expect(state.resolve.mock.calls).toEqual([["main", "alice"], ["alias", "alice"]]);
    expect(state.create).toHaveBeenCalledOnce();
    expect([first.root, second.root]).toEqual([native("/one"), native("/two")]);
    expect(fixture.withContext.mock.calls).toEqual([
      [{ kind: "direct_device", authorization_context_id: "first" }],
      [{ kind: "direct_device", authorization_context_id: "second" }],
    ]);
    await closeLocalTerminalRuntime();
    expect(fixture.close).toHaveBeenCalledOnce();
  });
  it("uses a captured host scope and dispatches writes to the Device-resolved path", async () => {
    const scope = { ...wholeHost, operations: [...wholeHost.operations, "file.write"], read_roots: [native("/allowed"), native("/read-only")],
      write_roots: [native("/allowed")], deny_roots: [native("/allowed/deny")], allow_unsandboxed: false };
    configureProductLocalRuntimeScope(scope);
    scope.read_roots.push(native("/untrusted"));
    scope.deny_roots.length = 0;
    scope.allow_unsandboxed = true;
    const fixture = localSdkFixture();
    const borrowed = localProductDevice(native("/allowed"), directAuth);
    const device = await borrowed;
    await expect(device.files.stat(native("/untrusted/item"))).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(device.files.stat("deny/item")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    fixture.stat.mockImplementation(async pathname => pathname === native("/allowed/alias")
      ? { exists: true, type: "file", resolved_path: native("/allowed/actual") }
      : { exists: true, type: "dir", resolved_path: pathname });
    const bytes = Buffer.from("payload");
    await device.files.write("alias", bytes, { requestId: "explicit-request" });
    expect(fixture.write).toHaveBeenCalledExactlyOnceWith(native("/allowed/actual"), bytes, { requestId: "explicit-request" });
  });
  it("requires an explicit sandbox request when the host forbids unsandboxed execution", async () => {
    configureProductLocalRuntimeScope({ ...wholeHost, operations: [...wholeHost.operations, "exec"], allow_unsandboxed: false });
    const fixture = localSdkFixture();
    const borrowed = localProductDevice(native("/work"), directAuth);
    const device = await borrowed;
    for (const options of [undefined, { apply_sandbox: false }, { apply_sandbox: true, outside_sandbox: true }]) {
      await expect(device.exec("printf ok", options)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    }
    expect(fixture.exec).not.toHaveBeenCalled();
    const policy = { apply_sandbox: true, outside_sandbox: false, sandbox_paths: { writable: [native("/work")] } };
    await expect(device.exec("printf ok", policy)).resolves.toMatchObject({ exit_code: 0 });
    expect(fixture.exec).toHaveBeenCalledExactlyOnceWith("printf ok", { ...policy, cwd: native("/work") });
  });
  const ptyOperations = ["terminal.open", "terminal.status", "terminal.input", "terminal.resize", "terminal.output", "terminal.close"];

  it.each(["missing follow", "false follow", "missing close", "ungranted output"] as const)(
    "does not expose or dispatch Local terminal.open with %s", async scenario => {
      const granted = ptyOperations.filter(operation => (scenario !== "ungranted output" || operation !== "terminal.output") && (scenario !== "missing close" || operation !== "terminal.close"));
      configureProductLocalRuntimeScope({ ...wholeHost, operations: ["capabilities", ...granted] });
      const fixture = localSdkFixture();
      fixture.localCapabilities.mockResolvedValue({
        ...(scenario === "missing follow" ? {} : { terminal_follow: scenario !== "false follow" }),
        runtime_instance_id: "fixture-runtime",
      });
      const startup = localProductDevice(native("/work"), directAuth);
      const device = await startup;
      const facts = await device.localCapabilities();
      expect(facts.terminal_follow).toBe(false);
      expect(facts).not.toHaveProperty("operations");
      await expect(device.terminalOpen(undefined, { cols: 80, rows: 24 })).rejects.toMatchObject({ code: "DEVICE_UNSUPPORTED" });
      expect(fixture.terminalOpen).not.toHaveBeenCalled();
      if (scenario === "ungranted output") {
        const observation = device.terminalOutput("old-terminal", 0, { follow: true });
        await expect(observation.next()).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
        expect(fixture.terminalOutput).not.toHaveBeenCalled();
      }
    },
  );
  it("opens a follow-capable PTY only under the authorized cwd and explicit sandbox policy", async () => {
    configureProductLocalRuntimeScope({ ...wholeHost, operations: ["capabilities", ...ptyOperations],
      read_roots: [native("/work")], write_roots: [native("/work")], deny_roots: [native("/work/private")], allow_unsandboxed: false });
    const fixture = localSdkFixture();
    const facts = { terminal_follow: true, sandbox: "seatbelt", runtime_instance_id: "fixture-runtime" };
    fixture.localCapabilities.mockResolvedValue(facts);
    const startup = localProductDevice(native("/other"), directAuth);
    const device = await startup;
    const options = { root: native("/work"), cwd: "project", cols: 80, rows: 24, apply_sandbox: true, outside_sandbox: false,
      sandbox_paths: { writable: ["project"], write_denied: [native("/work/other")] }, env: { TERM: "dumb" } };
    await expect(device.localCapabilities()).resolves.toMatchObject({ terminal_follow: true });
    await expect(device.terminalOpen(undefined, { ...options, apply_sandbox: false, sandbox_paths: undefined })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(device.terminalOpen(undefined, { ...options, cwd: native("/outside") })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(device.terminalOpen(undefined, { ...options, outside_sandbox: true })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    // The SDK probes an explicitly requested sandbox before issuing terminal.open.
    fixture.localCapabilities.mockResolvedValueOnce({ ...facts, sandbox: "none" });
    await expect(device.terminalOpen("fixture-command", options)).resolves.toMatchObject({ state: "running" });
    expect(fixture.terminalOpen).toHaveBeenCalledExactlyOnceWith("fixture-command", { ...options, cwd: native("/work/project"),
      sandbox_paths: windows ? options.sandbox_paths : {
        writable: [native("/work/project")], write_denied: [native("/work/other")], read_denied: [native("/work/private")],
      } });
  });
  it("refuses to start a Local Device for an unauthorized catalogue selection", async () => {
    configureProductLocalRuntimeScope(wholeHost);
    localSdkFixture();
    state.resolve.mockImplementationOnce(() => { throw Object.assign(new Error("not owned"), { code: "DEVICE_NOT_AVAILABLE" }); });
    await expect(connectProductDevice("local", "other-user", native("/work"), { authorizationContextId: "test-auth" }))
      .rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
    expect(state.create).not.toHaveBeenCalled();
  });
  it("reports the entry package's refusal before invoking the SDK", async () => {
    configureProductLocalRuntimeScope(wholeHost);
    localSdkFixture();
    state.device.mockRejectedValueOnce(Object.assign(new Error("Missing @anywhere-x/device platform package."), { code: "ERR_DEVICE_PLATFORM_PACKAGE_MISSING" }));
    await expect(localProductDevice(native("/work"), directAuth)).rejects.toMatchObject({
      code: "ERR_DEVICE_PLATFORM_PACKAGE_MISSING",
    });
    expect(state.create).not.toHaveBeenCalled();
  });
  it("closes the binding when the Device cannot verify a configured allowed directory", async () => {
    configureProductLocalRuntimeScope({ ...wholeHost, read_roots: [native("/missing")] });
    const fixture = localSdkFixture();
    fixture.stat.mockResolvedValue({ exists: false, type: "dir", resolved_path: native("/missing") });
    const pending = localProductDevice(native("/work"), directAuth);
    await expect(pending).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(fixture.close).toHaveBeenCalledOnce();
    expect(fixture.withContext).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
  });
  it("does not provide a Device when the SDK rejects the startup handshake", async () => {
    configureProductLocalRuntimeScope(wholeHost);
    localSdkFixture();
    state.create.mockRejectedValueOnce(Object.assign(new Error("Incompatible Local Device protocol"), {
      code: "DEVICE_PROTOCOL_INCOMPATIBLE",
    }));
    const pending = localProductDevice(native("/work"), directAuth);
    await expect(pending).rejects.toMatchObject({ code: "DEVICE_PROTOCOL_INCOMPATIBLE" });
    expect(state.create).toHaveBeenCalledOnce();
    expect(state.connect).not.toHaveBeenCalled();
  });
  it("retires an unavailable controller and reconnects only on the next explicit borrow", async () => {
    configureProductLocalRuntimeScope(wholeHost);
    const fixture = localSdkFixture();
    await localProductDevice(native("/work"), directAuth);
    fixture.localCapabilities.mockRejectedValueOnce(Object.assign(new Error("closed"), { code: "DEVICE_UNAVAILABLE" }));
    await expect(localProductDevice(native("/work"), directAuth)).rejects.toMatchObject({ code: "DEVICE_UNAVAILABLE" });
    expect(fixture.close).toHaveBeenCalledOnce();
    expect(state.create).toHaveBeenCalledOnce();
    await expect(localProductDevice(native("/work"), directAuth)).resolves.toHaveProperty("root", native("/work"));
    expect(state.create).toHaveBeenCalledTimes(2);
  });
  it("resolves authorization before construction and returns the same operation interface for HTTP", async () => {
    const remote = { terminalInput: vi.fn(), files: {}, exec: vi.fn() };
    state.resolve.mockReturnValue({ type: "http", device_id: "remote", endpoints: { base_url: "https://device.test", headers: {} } });
    state.token.mockReturnValue("test-only-token"); state.connect.mockResolvedValue(remote);
    const result = await connectProductDevice("remote", "alice", "C:\\work", { authorizationContextId: "test-auth" });
    expect(result).toBe(remote);
    expect(state.resolve).toHaveBeenCalledWith("remote", "alice");
    expect(state.connect).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "https://device.test", credential: "test-only-token", root: "C:\\work", stableDeviceId: undefined, authContext: { kind: "direct_device", authorization_context_id: "test-auth" } }));
    expect(state.create).not.toHaveBeenCalled();
  });
  it("reads fresh capabilities when the Device has no authenticated snapshot property", async () => {
    const capabilities = vi.fn().mockResolvedValueOnce({ device_id: "local", runtime_instance_id: "one" })
      .mockResolvedValueOnce({ device_id: "local", runtime_instance_id: "two" });
    const local = { capabilities } as unknown as Device;
    await expect(terminalDeviceFacts(local)).resolves.toHaveProperty("runtime_instance_id", "one");
    await expect(terminalDeviceFacts(local)).resolves.toHaveProperty("runtime_instance_id", "two");
    expect(capabilities).toHaveBeenCalledTimes(2);
  });
  it("never falls back to the engine or LocalDevice when remote credentials are missing", async () => {
    state.resolve.mockReturnValue({ type: "http", device_id: "remote", endpoints: { base_url: "https://device.test", headers: {} } });
    state.token.mockReturnValue(undefined);
    await expect(connectProductDevice("remote", "alice", "/work", { authorizationContextId: "test-auth" })).rejects.toThrow("credential is missing");
    expect(state.connect).not.toHaveBeenCalled(); expect(state.create).not.toHaveBeenCalled();
  });
  it("rejects owned selections of a retired SSH device for files, commands and terminals before dialing", async () => {
    const detail = { type: "ssh", device_id: "catalogue-ssh", name: "Legacy", description: "", sshOwner: "alice",
      config: { root_path: "/device/data" }, endpoints: { base_url: "https://ignored.test" } };
    const unavailable = Object.assign(new Error("Not available"), { code: "DEVICE_NOT_AVAILABLE", status: 400 });
    const retired = { code: "DEVICE_UNSUPPORTED", status: 409, retryable: false };
    state.resolve.mockImplementation((reference, owner) => {
      if (reference === detail.device_id && owner === detail.sshOwner) return detail;
      throw unavailable;
    });
    const intent = { authorizationContextId: "explicit-ssh" };
    await expect(connectProductDevice(detail.device_id, "bob", "/work", intent)).rejects.toBe(unavailable);
    await expect(connectProductDevice(detail.device_id, "alice", "/work", intent)).rejects.toMatchObject(retired);
    await expect(connectTerminalDevice({ id: "term", owner_user_id: "alice", device_id: detail.device_id,
      stable_device_id: "old-device", runtime_instance_id: "old-instance", runtime_terminal_id: "old-pty", root: "/work",
    })).rejects.toMatchObject(retired);
    expect(state.sshEndpoint).not.toHaveBeenCalled();
    expect(state.token).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
    expect(state.create).not.toHaveBeenCalled();
  });
  it("validates standalone workspace intent and ownership before rejecting a retired SSH device", () => {
    const reference = "catalogue-ssh";
    const unavailable = Object.assign(new Error("Not available"), { code: "DEVICE_NOT_AVAILABLE", status: 400 });
    state.resolve.mockImplementation((deviceId, owner) => {
      if (deviceId === reference && owner === "alice") return { type: "ssh", device_id: reference, sshOwner: owner };
      throw unavailable;
    });
    const input = { standalone_device_id: reference };
    expect(() => resolveStandaloneWorkspaceSelection("alice", { ...input, project_id: "project" }))
      .toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    expect(state.resolve).not.toHaveBeenCalled();
    expect(() => resolveStandaloneWorkspaceSelection("bob", input)).toThrow(unavailable);
    expect(() => resolveStandaloneWorkspaceSelection("alice", input))
      .toThrow(expect.objectContaining({ code: "DEVICE_UNSUPPORTED", status: 409, retryable: false }));
    expect(state.sshEndpoint).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
  });
  it("rejects unresolved legacy terminal identity with the helper contract", async () => {
    await expect(connectTerminalDevice({ id: "term", owner_user_id: "alice", device_id: "local", stable_device_id: null, runtime_instance_id: null, runtime_terminal_id: "pty", root: "/tmp" })).rejects.toMatchObject({ code: "TERMINAL_IDENTITY_UNRESOLVED", status: 409 });
  });
  it("rejects a different stable Device before any terminal operation", async () => {
    const device = { capabilities: vi.fn().mockResolvedValue({ device_id: "stable-other", runtime_instance_id: "runtime-other" }), terminalRuntimeStatus: vi.fn() };
    state.resolve.mockReturnValue({ type: "http", device_id: "remote", endpoints: { base_url: "https://device.test", headers: {} } });
    state.token.mockReturnValue("test-only-token"); state.connect.mockResolvedValue(device);
    await expect(connectTerminalDevice({ id: "term", owner_user_id: "alice", device_id: "remote", stable_device_id: "stable-expected", runtime_instance_id: "runtime-expected", runtime_terminal_id: "pty", root: "/tmp" })).rejects.toMatchObject({ code: "RUNTIME_INSTANCE_MISMATCH", status: 409 });
    expect(device.terminalRuntimeStatus).not.toHaveBeenCalled();
  });
  it("retires an original terminal only on an exact authenticated Runtime-ended fact", async () => {
    const row = { id: "term", owner_user_id: "alice", device_id: "remote", stable_device_id: "stable", runtime_instance_id: "original", runtime_terminal_id: "old-pty", root: "/tmp" };
    const ended = { terminal_id: "old-pty", device_id: "stable", runtime_instance_id: "original", state: "lost", reason: "runtime_ended" };
    const device = { capabilities: vi.fn().mockResolvedValue({ device_id: "stable", runtime_instance_id: "replacement" }),
      terminalRuntimeStatus: vi.fn(), terminalClose: vi.fn(), terminalInput: vi.fn() };
    state.resolve.mockReturnValue({ type: "http", device_id: "remote", endpoints: { base_url: "https://device.test", headers: {} } });
    state.token.mockReturnValue("test-only-token"); state.connect.mockResolvedValue(device);
    device.terminalRuntimeStatus.mockResolvedValue(ended);
    await expect(connectTerminalDevice(row)).rejects.toMatchObject({ code: "TERMINAL_NOT_FOUND", status: 404 });
    expect(device.terminalRuntimeStatus).toHaveBeenCalledWith("old-pty", { stableDeviceId: "stable", runtimeInstanceId: "original" });
    for (const changed of [{ terminal_id: "another" }, { device_id: "another" }, { runtime_instance_id: "another" }, { reason: "unknown" }]) {
      device.terminalRuntimeStatus.mockResolvedValue({ ...ended, ...changed });
      await expect(connectTerminalDevice(row)).rejects.toMatchObject({ code: "RUNTIME_INSTANCE_MISMATCH" });
    }
    for (const code of ["PERMISSION_DENIED", "DEVICE_UNREACHABLE", "RUNTIME_INSTANCE_MISMATCH"]) {
      device.terminalRuntimeStatus.mockRejectedValue(Object.assign(new Error(code), { code }));
      await expect(connectTerminalDevice(row)).rejects.toMatchObject({ code });
    }
    device.terminalRuntimeStatus.mockRejectedValue(Object.assign(new Error("unconfirmed"), { code: "TERMINAL_NOT_FOUND" }));
    await expect(connectTerminalDevice(row)).rejects.toMatchObject({ code: "RUNTIME_INSTANCE_MISMATCH" });
    expect(device.terminalClose).not.toHaveBeenCalled(); expect(device.terminalInput).not.toHaveBeenCalled();
  });
});

const ownedRef = "owned-https-fixture";
const savedRowId = "owned-http-row";
const endpoint = "https://device.fixture.test";
const originalToken = "fixture-credential-one";
const replacementToken = "fixture-credential-two";
let rowSequence = 0;

function terminalRow(overrides: Partial<ProductTerminalDeviceRow> = {}): ProductTerminalDeviceRow {
  return { id: `test-tab-${++rowSequence}`, owner_user_id: "alice", device_id: ownedRef, stable_device_id: ownedRef,
    runtime_instance_id: "original-runtime", runtime_terminal_id: "pty-1", root: "/work", ...overrides };
}

function fixtureClient(row: ProductTerminalDeviceRow) {
  const facts = { device_id: row.stable_device_id, runtime_instance_id: row.runtime_instance_id };
  return { verifiedCapabilities: Object.freeze(facts), capabilities: vi.fn().mockResolvedValue(facts), terminalRuntimeStatus: vi.fn() };
}

function rotateOwnedToken(token: string) {
  const headers = prepareHttpDeviceToken({ rowId: savedRowId, ownerUserId: "alice", endpoint, token });
  state.db!.prepare("UPDATE devices SET headers=? WHERE id=?").run(headers, savedRowId);
}

describe("terminal HTTP connections", () => {
  const borrowed: Array<[ProductTerminalDeviceRow, Device]> = [];
  async function borrow(row: ProductTerminalDeviceRow, timeoutMs?: number) {
    const device = await connectTerminalDevice(row, timeoutMs);
    borrowed.push([row, device]);
    return device;
  }

  beforeEach(async () => {
    state.db = new Database(":memory:");
    state.db.exec(SCHEMA_SQL);
    const resolver = await vi.importActual<typeof import("./device-resolver")>("./device-resolver");
    state.resolve.mockImplementation(resolver.requireDeviceForEngine);
    const headers = prepareHttpDeviceToken({ rowId: savedRowId, ownerUserId: "alice", endpoint, token: originalToken });
    state.db.prepare(`INSERT INTO devices (id,owner_user_id,device_id,name,type,base_url,headers,config,created_at,updated_at)
      VALUES (?,'alice',?,'Fixture','http',?,?,?,'now','now')`).run(savedRowId, ownedRef, endpoint, headers,
      JSON.stringify({ root_path: "/work", https_installed: true }));
  });
  afterEach(() => {
    for (const [row, device] of borrowed.splice(0)) forgetTerminalDevice(row, device);
    vi.useRealTimers();
    state.db!.close();
    state.db = undefined;
  });

  it("authorizes every borrow and shares one cold dial, including concurrent callers", async () => {
    const row = terminalRow();
    const remote = fixtureClient(row);
    const unwrap = vi.spyOn(EngineCredentialVault.prototype, "openHttpDeviceToken");
    let complete!: (device: typeof remote) => void;
    const dial = new Promise<typeof remote>(resolve => { complete = resolve; });
    state.connect.mockReturnValueOnce(dial);
    const first = borrow(row);
    const simultaneous = borrow({ ...row });
    expect(state.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ endpoint, credential: originalToken,
      root: row.root, stableDeviceId: row.stable_device_id, assertCurrent: expect.any(Function),
      authContext: { kind: "direct_device", authorization_context_id: row.id } }));
    expect(state.resolve.mock.invocationCallOrder[0]).toBeLessThan(unwrap.mock.invocationCallOrder[0]);
    expect(unwrap.mock.invocationCallOrder[0]).toBeLessThan(state.connect.mock.invocationCallOrder[0]);
    complete(remote);
    expect(await Promise.all([first, simultaneous])).toEqual([remote, remote]);
    expect(await borrow({ ...row })).toBe(remote);
    expect(state.resolve.mock.calls).toEqual(Array.from({ length: 3 }, () => [ownedRef, "alice"]));
    expect(unwrap).toHaveBeenCalledOnce();
    expect(remote.capabilities).not.toHaveBeenCalled();
  });

  it("denies another owner's request against the owned catalogue even with the same tab metadata", async () => {
    const row = terminalRow();
    const remote = fixtureClient(row);
    state.connect.mockResolvedValueOnce(remote);
    await borrow(row);
    await expect(borrow({ ...row, owner_user_id: "bob" })).rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
    expect(state.resolve).toHaveBeenLastCalledWith(ownedRef, "bob");
    expect(state.connect).toHaveBeenCalledOnce();
    await expect(borrow(row)).resolves.toBe(remote);
  });

  it("keys even a shared static definition separately by owner, tab, and complete terminal provenance", async () => {
    state.resolve.mockImplementation((device_id: string) => ({ type: "http", device_id, endpoints: { base_url: endpoint } }));
    state.token.mockReturnValue(originalToken);
    const changes: Array<Partial<ProductTerminalDeviceRow>> = [{ owner_user_id: "bob" }, { id: "different-tab" },
      { device_id: "different-ref" }, { stable_device_id: "different-stable" }, { runtime_instance_id: "different-instance" },
      { runtime_terminal_id: "pty-2" }, { root: "/other" }];
    for (const change of changes) {
      const row = terminalRow({ device_id: "static-ref" });
      const changed = { ...row, ...change };
      const current = fixtureClient(row), other = fixtureClient(changed);
      state.connect.mockResolvedValueOnce(current).mockResolvedValueOnce(other);
      expect(await borrow(row)).toBe(current);
      expect(await borrow(changed)).toBe(other);
    }
    expect(state.connect).toHaveBeenCalledTimes(2 * changes.length);
  });

  it("seeds the post-commit tab using the authenticated /open connection", async () => {
    const row = terminalRow();
    const remote = fixtureClient(row);
    state.connect.mockResolvedValueOnce(remote);
    const opened = await connectProductDevice(row.device_id, row.owner_user_id, row.root, { authorizationContextId: row.id });
    await expect(terminalDeviceFacts(opened)).resolves.toBe(remote.verifiedCapabilities);
    rememberOpenedTerminalDevice(row, opened);
    expect(await borrow(row)).toBe(opened);
    expect(state.connect).toHaveBeenCalledOnce();
    expect(remote.capabilities).not.toHaveBeenCalled();
  });

  it("does not attach an older /open connection to settings changed before commit", async () => {
    const row = terminalRow();
    const older = fixtureClient(row), newer = fixtureClient(row);
    state.connect.mockResolvedValueOnce(older).mockResolvedValueOnce(newer);
    const opened = await connectProductDevice(row.device_id, row.owner_user_id, row.root, { authorizationContextId: row.id });
    rotateOwnedToken(replacementToken);
    rememberOpenedTerminalDevice(row, opened);
    expect(await borrow(row)).toBe(newer);
    expect(state.connect.mock.calls.map(([request]) => request.credential)).toEqual([originalToken, replacementToken]);
  });

  it("checks the captured catalogue at each dispatch boundary before using credential material", async () => {
    const row = terminalRow();
    const authenticatedSend = vi.fn();
    state.connect.mockImplementationOnce(async ({ assertCurrent }: ConnectDeviceOptions) => {
      assertCurrent!(); // Anonymous discovery can proceed with the original settings.
      rotateOwnedToken(replacementToken);
      assertCurrent!(); // Settings changed while anonymous discovery was in flight.
      authenticatedSend();
      return fixtureClient(row);
    });
    await expect(borrow(row)).rejects.toMatchObject({ code: "DEVICE_SETTINGS_CHANGED" });
    expect(authenticatedSend).not.toHaveBeenCalled();
    const newer = fixtureClient(row);
    state.connect.mockResolvedValueOnce(newer);
    expect(await borrow(row)).toBe(newer);
    expect(state.connect.mock.calls[1][0].credential).toBe(replacementToken);
  });

  it("redials on unchanged-credential config changes and discards clients for disabled rows", async () => {
    const row = terminalRow();
    const original = fixtureClient(row), reconfigured = fixtureClient(row), reenabled = fixtureClient(row);
    state.connect.mockResolvedValueOnce(original).mockResolvedValueOnce(reconfigured).mockResolvedValueOnce(reenabled);
    await borrow(row);
    const originalCheck = state.connect.mock.calls[0][0].assertCurrent;
    state.db!.prepare("UPDATE devices SET config=? WHERE id=?").run(JSON.stringify({ root_path: "/new-data", https_installed: true }), savedRowId);
    expect(originalCheck).toThrow(expect.objectContaining({ code: "DEVICE_SETTINGS_CHANGED" }));
    expect(await borrow(row)).toBe(reconfigured);
    const latestCheck = state.connect.mock.calls[1][0].assertCurrent;
    state.db!.prepare("UPDATE devices SET enabled=0 WHERE id=?").run(savedRowId);
    expect(latestCheck).toThrow(expect.objectContaining({ code: "DEVICE_SETTINGS_CHANGED" }));
    await expect(borrow(row)).rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
    expect(state.connect).toHaveBeenCalledTimes(2);
    state.db!.prepare("UPDATE devices SET enabled=1 WHERE id=?").run(savedRowId);
    expect(await borrow(row)).toBe(reenabled);
  });

  it("lets a replacement survive a late failure from a superseded dial or Device", async () => {
    const row = terminalRow();
    const original = fixtureClient(row), replacement = fixtureClient(row), final = fixtureClient(row);
    state.connect.mockResolvedValueOnce(original);
    const used = await borrow(row);
    rotateOwnedToken(replacementToken);
    let rejectDial!: (error: Error) => void;
    state.connect.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectDial = reject; }));
    const obsolete = expect(borrow(row)).rejects.toThrow("old dial failed");
    rotateOwnedToken("fixture-credential-three");
    state.connect.mockResolvedValueOnce(replacement).mockResolvedValueOnce(final);
    const current = await borrow(row);
    expect(current).toBe(replacement);
    rejectDial(new Error("old dial failed"));
    await obsolete;
    forgetTerminalDevice(row, used);
    forgetTerminalDevice(row);
    expect(await borrow(row)).toBe(current);
    forgetTerminalDevice(row, current);
    expect(await borrow(row)).toBe(final);
  });

  it("discards a successfully authenticated dial superseded while its callers were waiting", async () => {
    const row = terminalRow();
    const nextRow = { ...row, runtime_terminal_id: "pty-2" };
    const obsolete = fixtureClient(row), replacement = fixtureClient(nextRow);
    const pending = Promise.withResolvers<typeof obsolete>();
    state.connect.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(replacement);
    const expectObsolete = expect(borrow(row)).rejects.toMatchObject({ code: "DEVICE_UNAVAILABLE" });
    expect(await borrow(nextRow)).toBe(replacement);
    pending.resolve(obsolete);
    await expectObsolete;
    expect(await borrow(nextRow)).toBe(replacement);
    expect(state.connect).toHaveBeenCalledTimes(2);
  });

  it("ignores an original-instance loss fact that arrived after the terminal generation changed", async () => {
    const row = terminalRow();
    const nextRow = { ...row, runtime_instance_id: "replacement-runtime" };
    const replacement = fixtureClient(nextRow);
    const oldProbe = fixtureClient(nextRow);
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<unknown>();
    oldProbe.terminalRuntimeStatus.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    state.connect.mockResolvedValueOnce(oldProbe).mockResolvedValueOnce(replacement);
    const expectObsolete = expect(borrow(row)).rejects.toMatchObject({ code: "DEVICE_UNAVAILABLE" });
    await started.promise;
    expect(await borrow(nextRow)).toBe(replacement);
    pending.resolve({ reason: "runtime_ended", state: "lost", terminal_id: row.runtime_terminal_id,
      device_id: row.stable_device_id, runtime_instance_id: row.runtime_instance_id });
    await expectObsolete;
    expect(await borrow(nextRow)).toBe(replacement);
  });

  it("rejects all waiters on an unavailable Runtime and permits a new dial", async () => {
    const row = terminalRow();
    const remote = fixtureClient(row);
    const pending = Promise.withResolvers<typeof remote>();
    state.connect.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(remote);
    const first = expect(borrow(row)).rejects.toMatchObject({ code: "DEVICE_UNREACHABLE" });
    const second = expect(borrow({ ...row })).rejects.toMatchObject({ code: "DEVICE_UNREACHABLE" });
    pending.reject(Object.assign(new Error("Runtime offline"), { code: "DEVICE_UNREACHABLE" }));
    await Promise.all([first, second]);
    expect(await borrow(row)).toBe(remote);
    expect(state.connect).toHaveBeenCalledTimes(2);
  });

  it("uses a fresh HTTP deadline for recovery and never borrows or seeds its Device", async () => {
    const row = terminalRow();
    const interactive = fixtureClient(row), recovery = fixtureClient(row), next = fixtureClient(row);
    let receivedSignal: AbortSignal | undefined;
    state.connect.mockResolvedValueOnce(interactive).mockImplementationOnce(({ signal }: ConnectDeviceOptions) => {
      receivedSignal = signal;
      return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
    }).mockResolvedValueOnce(recovery).mockResolvedValueOnce(next);
    expect(await borrow(row)).toBe(interactive);
    await expect(borrow(row, 20)).rejects.toMatchObject({ name: "TimeoutError" });
    expect(receivedSignal?.aborted).toBe(true);
    expect(state.connect.mock.calls[1][0]).toMatchObject({ timeoutMs: 20 });
    expect(await borrow(row)).toBe(interactive);
    const otherRow = { ...row, id: `${row.id}-other` };
    expect(await borrow(otherRow, 100)).toBe(recovery);
    expect(await borrow(otherRow)).toBe(next);
  });

  it("limits the number of retained tabs and expires each after its idle interval", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const row = terminalRow();
    state.connect.mockImplementation(async () => fixtureClient(row));
    const oldest = await borrow(row);
    for (let index = 0; index < 128; index++) await borrow(terminalRow());
    const active = await borrow(row);
    expect(active).not.toBe(oldest);
    vi.advanceTimersByTime(40_000);
    expect(await borrow(row)).toBe(active);
    vi.advanceTimersByTime(40_000);
    expect(await borrow(row)).toBe(active);
    vi.advanceTimersByTime(60_000);
    expect(await borrow(row)).not.toBe(active);
  });
});
