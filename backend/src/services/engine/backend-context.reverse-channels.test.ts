import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHostedDevice } from "@anywhere-x/device";
import type { ReverseDeviceOptions } from "@anywhere-x/engine-sdk";
import { SCHEMA_SQL } from "../../db/schema";
import type { EngineIdentitySDK } from "./identity";
import { closeEngineReverseDevices, engineBackendServices, hostPrincipal, installEngineBackendServicesForTests, startEngineReverseDevices } from "./backend-context";

// The real service assembly over an isolated product database and profile root: no engine and no Runtime process.
const fixture = vi.hoisted(() => ({ db: null as unknown as Database.Database, dataRoot: "", owner: "host-owner" }));
const fake = vi.hoisted(() => ({ channels: [] as Array<ReverseChannel>, neverCompletes: false, executable: "/fixture/anywhere-device",
  executableFailure: undefined as unknown, rustFailure: undefined as unknown, runnerPlatform: process.platform,
  identity: { discover: vi.fn(), identity: vi.fn(), createIdentityProbe: vi.fn(() => ({ token: "probe", nonce: "generated-nonce" })), signProductJwt: vi.fn(() => "fresh-product-jwt"), version: "0.4.0" } }));
interface Connected { endpoint: string; connectionId: string; deviceId: string; runtimeInstanceId: string }
interface ReverseChannel { options: ReverseDeviceOptions; disconnect: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn>; failure(): unknown; connection(): unknown; identity(): Promise<unknown> }
vi.mock("../../db", () => ({ getDb: () => fixture.db }));
vi.mock("../../config", () => ({ productConfig: { get dataRoot() { return fixture.dataRoot; }, auth: { get defaultUserId() { return fixture.owner; } } } }));
vi.mock("../local-device-runtime", () => ({
  // The executable lookup and its settled outcome, as the product defines them: both yield the absolute
  // path or the refusal. Tests can make it fail to show the channel refuses instead of guessing a Runtime.
  preparedLocalDeviceExecutable: async () => { if (fake.executableFailure) throw fake.executableFailure; return fake.executable; },
  requirePreparedLocalDeviceExecutable: () => { if (fake.executableFailure) throw fake.executableFailure; return fake.executable; },
  productLocalRuntimeScope: () => ({ operations: ["capabilities", "file.read"], read_roots: ["/"], write_roots: ["/"], deny_roots: [], allow_unsandboxed: false }),
}));
vi.mock("../device-resolver", () => ({ requireDeviceForEngine: () => ({ device_id: "local", name: "Local", description: "", type: "local", config: { root_path: "/authorized/data" } }) }));
vi.mock("../ssh-device-host", () => ({ sshDeviceBridge: async () => { throw new Error("not used by these tests"); } }));
vi.mock("./sdk-identity-adapter", () => ({ installedEngineIdentitySDK: (): EngineIdentitySDK => fake.identity as unknown as EngineIdentitySDK }));
const createChannel = vi.hoisted(() =>
  (options: ReverseDeviceOptions): ReverseChannel => {
    // The Runtime now exists, so the stated platform has done its work: put the runner's own back before
    // any later handshake, token or endpoint callback touches the vault or the filesystem.
    Object.defineProperty(process, "platform", { value: fake.runnerPlatform, configurable: true });
    const index = fake.channels.length;
    let connected: Connected | undefined;
    const value = (): Connected => ({ endpoint: `dep_${String(index + 1).padStart(32, "0")}`, connectionId: `transport-${index}`, deviceId: options.deviceId, runtimeInstanceId: `runtime-${index}` });
    const channel: ReverseChannel = { options,
      disconnect: vi.fn(async () => { connected = undefined; }), close: vi.fn(async () => { connected = undefined; }),
      failure: () => undefined, connection: () => connected, identity: async () => ({ device_id: options.deviceId, runtime_instance_id: `runtime-${index}` }),
      // Like the real connector: an open channel returns its live connection from `start`, and only a closed one
      // handshakes. `neverCompletes` leaves the handshake pending, as when the Engine cannot be reached.
      start: vi.fn(async () => {
        if (connected) return connected;
        if (fake.neverCompletes) return new Promise<never>(() => {});
        await options.getProductToken({ signal: new AbortController().signal }); const info = value(); await options.onEndpoint({ ...info, signal: new AbortController().signal }); connected = info; return info;
      }) };
    fake.channels.push(channel);
    return channel;
  });
vi.mock("@anywhere-x/device", async importOriginal => ({
  ...await importOriginal<typeof import("@anywhere-x/device")>(),
  createHostedDevice: vi.fn((options: ReverseDeviceOptions): ReverseChannel => {
    if (fake.rustFailure) throw fake.rustFailure;
    return createChannel(options);
  }),
}));

const principalOf = (owner: string) => ({ owner_user_id: owner, authentication_mode: "authenticated_user" as const, principal_epoch: "1" });
const detail = { device_id: "local", type: "local", name: "Local", description: "", config: { root_path: "/authorized/data" } } as const;
const candidate = (name: string) => ({ name, endpoint: `https://${name}.invalid`, product_id: "prod", private_key_pem: "PRIVATE-PEM" });
const grants = () => (fixture.db.prepare("SELECT connection_id, scope FROM engine_resource_sharing ORDER BY connection_id, scope").all() as Array<{ connection_id: string; scope: string }>);
/** Lets every pending microtask (and the `setImmediate` publication) run, without depending on timers. */
const settled = () => new Promise<void>(resolve => setImmediate(resolve));
const sameEngine = async ({ nonce }: { nonce: string }) => ({ nonce, product_id: "prod", product_auth_version: "1", product_key_version: "1", engine_api_version: "1" });
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { release, wait };
}
let root: string;
beforeEach(() => {
  vi.clearAllMocks(); fake.channels.length = 0; fake.neverCompletes = false;
  fake.executable = "/fixture/anywhere-device"; fake.executableFailure = undefined; fake.rustFailure = undefined;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-reverse-channels-"));
  fixture.dataRoot = root; fixture.owner = "host-owner";
  fixture.db = new Database(":memory:"); fixture.db.pragma("foreign_keys=ON"); fixture.db.exec(SCHEMA_SQL);
  fake.identity.identity.mockImplementation(sameEngine);
  fake.identity.discover.mockResolvedValue({ engine_api_version: "1", transport_key_revision: "1", public_key_pem: "PUBLIC", algorithm: "rsa-oaep-sha256+aes-256-gcm" } as never);
});
afterEach(async () => {
  try { await closeEngineReverseDevices(); } finally { installEngineBackendServicesForTests(undefined); }
  fixture.db?.close(); fs.rmSync(root, { recursive: true, force: true });
});
/** The platform decides the Runtime path. Tests state it explicitly so every host's choice is exercised on any runner. */
/**
 * States the platform for exactly the call that chooses the Runtime. The product reads it inside
 * `createDevice`, after the vault has reserved the channel and before the Runtime exists. Outside that
 * window the vault and the filesystem keep seeing the runner's real platform, so a Windows choice can be
 * exercised on a POSIX runner without touching Windows-only storage code.
 */
async function onPlatformDuringCreate(backend: ReturnType<typeof engineBackendServices>, platform: NodeJS.Platform, run: () => Promise<void>): Promise<void> {
  const reserve = backend.vault.reserveReverseDevice.bind(backend.vault);
  const restore = () => Object.defineProperty(process, "platform", { value: fake.runnerPlatform, configurable: true });
  vi.spyOn(backend.vault, "reserveReverseDevice").mockImplementation((...args) => {
    const stored = reserve(...args);
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    return stored;
  });
  try { await run(); } finally { restore(); vi.restoreAllMocks(); }
}
const watch = (backend: ReturnType<typeof engineBackendServices>, owner: string, connectionId: string, frames: unknown[]) =>
  backend.reverseDevices.observe(principalOf(owner), { window_id: "w", selection_revision: "1", connection_id: connectionId }, async () => {}, frame => frames.push(frame));
const read = (backend: ReturnType<typeof engineBackendServices>, owner: string, connectionId: string) => backend.reverseDevices.lookupSelected(
  backend.resolver.resolveForNewSession(principalOf(owner), { connection_id: connectionId, window_id: "w", selection_revision: "1", request_id: "r" }), detail, async () => {});

describe("this computer's channel follows the connection's device grant", () => {
  it("opens a channel when a remote connection is created, because joining an Engine is on by default", async () => {
    const backend = engineBackendServices();
    const created = await backend.directory.create(principalOf("host-owner"), candidate("a"));
    expect(created).toMatchObject({ kind: "manual_remote", local_device_allowed: true });
    expect(fake.channels).toHaveLength(1);
    expect(fake.channels[0].options.connectUrl).toBe("wss://a.invalid/v1/device-endpoints/connect");
    expect(createHostedDevice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      executablePath: "/fixture/anywhere-device",
      allowHttpMcp: true,
      commandDirectory: os.homedir(),
    }));
    expect(fake.channels[0].options).not.toHaveProperty("productId");
    expect(fake.identity.signProductJwt).toHaveBeenCalledWith(expect.objectContaining({ productId: created.product_id }));
    // Created with the default choices, both grants are on and stored as separate scopes.
    expect(grants().map(row => row.scope).sort()).toEqual(["configuration_snapshot", "local_device"]);
  });

  describe("opens the Rust Run binding on each supported platform", () => {
    const rustHosts = ["darwin", "linux", "win32"] as const;
    for (const platform of rustHosts) {
      it(`${platform} uses the Rust Runtime through the trusted launch path`, async () => {
        const backend = engineBackendServices();
        await onPlatformDuringCreate(backend, platform, () => backend.directory.create(principalOf("host-owner"), candidate("a")));
        expect(fake.channels).toHaveLength(1);
        expect(createHostedDevice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          executablePath: "/fixture/anywhere-device",
          allowHttpMcp: true,
        }));
        expect(fake.channels[0].options).not.toHaveProperty("productId");
        expect(process.platform).toBe(fake.runnerPlatform);
      });
    }
    // The directory logs a channel that could not be opened and reports it on the status stream; it
    // never raises from `create`. What matters for the Runtime choice is what did not happen instead:
    // no Node Runtime was created in the Rust Runtime's place, and no channel exists.
    for (const platform of rustHosts) {
      it(`${platform} reports a missing Rust executable and does not fall back to the Node Runtime`, async () => {
        const refusal = Object.assign(new Error("Local Rust Device executable is unavailable."), { code: "DEVICE_UNAVAILABLE", status: 503 });
        fake.executableFailure = refusal;
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        const backend = engineBackendServices();
        await onPlatformDuringCreate(backend, platform, () => backend.directory.create(principalOf("host-owner"), candidate("a")));
        expect(createHostedDevice).not.toHaveBeenCalled();
        expect(fake.channels).toHaveLength(0);
        expect(logged.mock.calls.flat().join(" ")).toContain("Product device channel could not be opened");
        expect(process.platform).toBe(fake.runnerPlatform);
      });
      it(`${platform} reports a Rust Runtime that fails to construct and does not redispatch it on the Node Runtime`, async () => {
        fake.rustFailure = Object.assign(new Error("Rust Device exited before readiness."), { code: "DEVICE_UNAVAILABLE" });
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        const backend = engineBackendServices();
        await onPlatformDuringCreate(backend, platform, () => backend.directory.create(principalOf("host-owner"), candidate("a")));
        expect(createHostedDevice).toHaveBeenCalledOnce();
        expect(fake.channels).toHaveLength(0);
        expect(logged.mock.calls.flat().join(" ")).toContain("Product device channel could not be opened");
        expect(process.platform).toBe(fake.runnerPlatform);
      });
    }
  });
  it("turning the grant off closes that connection's channel and never its Runtime", async () => {
    const backend = engineBackendServices();
    const a = await backend.directory.create(principalOf("host-owner"), candidate("a"));
    const b = await backend.directory.create(principalOf("host-owner"), candidate("b"));
    const off = await backend.directory.setLocalDeviceAllowed(principalOf("host-owner"), a.connection_id, a.connection_revision, false);
    expect(off).toMatchObject({ local_device_allowed: false, configuration_sharing_allowed: true });
    expect(fake.channels[0].disconnect).toHaveBeenCalledOnce(); expect(fake.channels[0].close).not.toHaveBeenCalled();
    expect(fake.channels[1].disconnect).not.toHaveBeenCalled();
    expect(backend.store.localDeviceConnections("host-owner").map(record => record.connection_id)).toEqual([b.connection_id]);
  });
  it("keeps a revoked grant off and reports an unconfirmed SDK disconnect to current owners only", async () => {
    const backend = engineBackendServices();
    const owner = "host-owner";
    const a = await backend.directory.create(principalOf(owner), candidate("a"));
    const channel = fake.channels[0];
    const drain = gate();
    channel.disconnect.mockImplementationOnce(async () => {
      await drain.wait;
      throw new Error("socket exit not confirmed");
    });
    const liveFrames: unknown[] = [];
    const live = watch(backend, owner, a.connection_id, liveFrames);
    await live.ready;
    const revoking = backend.directory.setLocalDeviceAllowed(principalOf(owner), a.connection_id, a.connection_revision, false);
    const retiredFrames: unknown[] = [];
    const retired = watch(backend, owner, a.connection_id, retiredFrames);
    try {
      await settled();
      expect(backend.store.connection(owner, a.connection_id)?.local_device_allowed).toBe(false);
      expect(liveFrames).toEqual([{ state: "ready" }]);
      expect(retiredFrames).toEqual([]);
      expect(() => watch(backend, "other", a.connection_id, [])).toThrow(expect.objectContaining({ code: "ENGINE_CONNECTION_NOT_FOUND" }));
      const revokedLogin: unknown[] = [];
      const denied = backend.reverseDevices.observe(principalOf(owner), { window_id: "w", selection_revision: "1", connection_id: a.connection_id },
        async () => { throw Object.assign(new Error("revoked login"), { code: "UNAUTHORIZED" }); }, frame => revokedLogin.push(frame));
      await expect(denied.ready).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      expect(revokedLogin).toEqual([{ state: "error", code: "UNAUTHORIZED", retryable: false }]);
    } finally { drain.release(); }
    await expect(revoking).resolves.toMatchObject({ local_device_allowed: false });
    await expect(retired.ready).rejects.toMatchObject({ code: "DEVICE_DISCONNECT_UNCONFIRMED" });
    const warning = { state: "error", code: "DEVICE_DISCONNECT_UNCONFIRMED", retryable: false };
    expect(liveFrames.at(-1)).toEqual(warning);
    expect(retiredFrames).toEqual([warning]);
    const freshFrames: unknown[] = [];
    await expect(watch(backend, owner, a.connection_id, freshFrames).ready).rejects.toMatchObject({ code: "DEVICE_DISCONNECT_UNCONFIRMED" });
    expect(freshFrames).toEqual([warning]);
    await expect(read(backend, owner, a.connection_id)).rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
    expect(channel.start).toHaveBeenCalledOnce();
    expect(channel.close).not.toHaveBeenCalled();
    await live.close();
  });
  it("turning the grant on proves the stored target first, and only then opens the channel", async () => {
    const backend = engineBackendServices();
    const a = await backend.directory.create(principalOf("host-owner"), candidate("a"));
    const off = await backend.directory.setLocalDeviceAllowed(principalOf("host-owner"), a.connection_id, a.connection_revision, false);
    fake.identity.identity.mockClear(); fake.channels[0].start.mockClear();
    const on = await backend.directory.setLocalDeviceAllowed(principalOf("host-owner"), a.connection_id, off.connection_revision, true);
    expect(fake.identity.identity).toHaveBeenCalledOnce();
    expect(on).toMatchObject({ local_device_allowed: true });
    expect(fake.channels[0].start).toHaveBeenCalledOnce(); expect(fake.channels).toHaveLength(1);
    expect(backend.reverseDevices.hasChannel("host-owner", a.connection_id)).toBe(true);
  });
  it("keeps the grant on, opens nothing and reports why, when the stored target no longer proves the same Engine", async () => {
    const backend = engineBackendServices();
    const a = await backend.directory.create(principalOf("host-owner"), candidate("a"));
    const off = await backend.directory.setLocalDeviceAllowed(principalOf("host-owner"), a.connection_id, a.connection_revision, false);
    fake.channels[0].start.mockClear();
    // The Engine at the stored address still knows this product and key, but is now a different deployment: its
    // transport key changed. The stored target no longer proves the same Engine.
    fake.identity.discover.mockResolvedValue({ engine_api_version: "1", transport_key_revision: "9", public_key_pem: "PUBLIC", algorithm: "rsa-oaep-sha256+aes-256-gcm" } as never);
    const on = await backend.directory.setLocalDeviceAllowed(principalOf("host-owner"), a.connection_id, off.connection_revision, true);
    // The user's choice succeeded, so the switch is on. Nothing was dialled towards an unproven target.
    expect(on).toMatchObject({ local_device_allowed: true });
    expect(fake.channels[0].start).not.toHaveBeenCalled(); expect(fake.channels).toHaveLength(1);
    expect(backend.store.localDeviceConnections("host-owner").map(record => record.connection_id)).toEqual([a.connection_id]);
    // The reason is readable on the status stream, and the device is refused with it until the target is resolved.
    const frames: unknown[] = [];
    const stream = watch(backend, "host-owner", a.connection_id, frames);
    await expect(stream.ready).rejects.toMatchObject({ code: "ENGINE_REVALIDATION_REQUIRED" });
    expect(frames.at(-1)).toEqual({ state: "error", code: "ENGINE_REVALIDATION_REQUIRED", retryable: false });
    await stream.close();
    await expect(read(backend, "host-owner", a.connection_id)).rejects.toMatchObject({ code: "ENGINE_REVALIDATION_REQUIRED" });
    // An ordinary request must not undo that. Every request asks the host to make sure the channel is open; that
    // may open a channel that simply does not exist yet, but it must never dial towards a target that failed to
    // prove it is the same Engine. Signing a product token for it would send this product's credentials there.
    fake.channels[0].start.mockClear();
    const current = backend.store.connection("host-owner", a.connection_id)!;
    backend.reverseDevices.ensureChannel(principalOf("host-owner"), current);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fake.channels[0].start).not.toHaveBeenCalled();
    await expect(read(backend, "host-owner", a.connection_id)).rejects.toMatchObject({ code: "ENGINE_REVALIDATION_REQUIRED" });
    // Only the user's explicit choice, once the Engine proves the same identity again, opens the channel.
    fake.identity.discover.mockResolvedValue({ engine_api_version: "1", transport_key_revision: "1", public_key_pem: "PUBLIC", algorithm: "rsa-oaep-sha256+aes-256-gcm" } as never);
    await backend.directory.setLocalDeviceAllowed(principalOf("host-owner"), a.connection_id, on.connection_revision, true);
    expect(fake.channels[0].start).toHaveBeenCalledOnce();
    expect(await read(backend, "host-owner", a.connection_id)).toMatchObject({ endpoint: expect.stringMatching(/^dep_[a-z0-9]{32}$/) });
  });
  it("keeps the grant on and reports the reason when the Engine cannot be reached to prove it", async () => {
    const backend = engineBackendServices();
    const a = await backend.directory.create(principalOf("host-owner"), candidate("a"));
    const off = await backend.directory.setLocalDeviceAllowed(principalOf("host-owner"), a.connection_id, a.connection_revision, false);
    fake.identity.discover.mockRejectedValueOnce(Object.assign(new Error("PRIVATE-PEM must not leak"), { code: "ENGINE_UNAVAILABLE" }));
    const on = await backend.directory.setLocalDeviceAllowed(principalOf("host-owner"), a.connection_id, off.connection_revision, true);
    expect(on).toMatchObject({ local_device_allowed: true });
    expect(JSON.stringify(on)).not.toContain("PRIVATE-PEM");
    const frames: unknown[] = [];
    const stream = watch(backend, "host-owner", a.connection_id, frames);
    await expect(stream.ready).rejects.toMatchObject({ code: "ENGINE_UNAVAILABLE" });
    expect(JSON.stringify(frames)).not.toContain("PRIVATE-PEM");
    await stream.close();
  });
  it("publishes the identity failure while disconnect is pending and ordinary requests leave it intact", async () => {
    const backend = engineBackendServices();
    const principal = principalOf("host-owner");
    const a = await backend.directory.create(principal, candidate("a"));
    const channel = fake.channels[0];
    const draining = gate();
    channel.disconnect.mockImplementationOnce(() => draining.wait);
    channel.start.mockClear();
    fake.identity.signProductJwt.mockClear();
    fake.identity.discover.mockRejectedValueOnce(Object.assign(new Error("authentication failed"), { code: "FORBIDDEN" }));
    const frames: unknown[] = [];
    const stream = watch(backend, principal.owner_user_id, a.connection_id, frames);
    await stream.ready;
    try {
      const retry = backend.directory.setLocalDeviceAllowed(principal, a.connection_id, a.connection_revision, true);
      await expect(retry).resolves.toMatchObject({ local_device_allowed: true });
      expect(channel.disconnect).toHaveBeenCalledOnce();
      expect(frames).toEqual([{ state: "ready" }, { state: "connecting" }, { state: "error", code: "FORBIDDEN", retryable: false }]);
      const current = backend.store.connection(principal.owner_user_id, a.connection_id)!;
      backend.reverseDevices.ensureChannel(principal, current);
      await backend.reverseDevices.revalidate();
      await expect(channel.options.getProductToken({ signal: new AbortController().signal })).rejects.toBeDefined();
      await expect(read(backend, principal.owner_user_id, a.connection_id)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(channel.start).not.toHaveBeenCalled();
      expect(fake.identity.signProductJwt).not.toHaveBeenCalled();
    } finally { draining.release(); await stream.close(); }
  });
  it("fences a cold enable during proof and keeps a failed proof out of the Runtime and vault across restart", async () => {
    const principal = principalOf("host-owner");
    let backend = engineBackendServices();
    const a = await backend.directory.create(principal, candidate("a"));
    const off = await backend.directory.setLocalDeviceAllowed(principal, a.connection_id, a.connection_revision, false);
    await closeEngineReverseDevices();
    installEngineBackendServicesForTests(undefined);
    fixture.db.prepare("DELETE FROM engine_reverse_devices WHERE connection_id = ?").run(a.connection_id);
    fake.channels.length = 0;
    fake.identity.signProductJwt.mockClear();
    backend = engineBackendServices();
    const proof = gate();
    fake.identity.identity.mockImplementationOnce(async input => {
      await proof.wait;
      return { ...await sameEngine(input), product_id: "other-product" };
    });
    const reopening = backend.directory.setLocalDeviceAllowed(principal, a.connection_id, off.connection_revision, true);
    const current = backend.store.connection(principal.owner_user_id, a.connection_id)!;
    const frames: unknown[] = [];
    const stream = watch(backend, principal.owner_user_id, a.connection_id, frames);
    for (let i = 0; i < 3; i++) backend.reverseDevices.ensureChannel(principal, current);
    try {
      await settled();
      expect(frames).toEqual([{ state: "connecting" }]);
      expect(fake.channels).toEqual([]);
      await expect(read(backend, principal.owner_user_id, a.connection_id)).rejects.toMatchObject({ code: "ENGINE_DEVICE_NOT_READY" });
    } finally { proof.release(); }
    await expect(reopening).resolves.toMatchObject({ local_device_allowed: true });
    await expect(stream.ready).rejects.toMatchObject({ code: "ENGINE_IDENTITY_MISMATCH" });
    backend.reverseDevices.ensureChannel(principal, current);
    await backend.reverseDevices.revalidate();
    expect(fake.channels).toEqual([]);
    expect(fake.identity.signProductJwt).not.toHaveBeenCalled();
    expect(fixture.db.prepare("SELECT count(*) AS n FROM engine_reverse_devices").get()).toEqual({ n: 0 });

    await closeEngineReverseDevices();
    installEngineBackendServicesForTests(undefined);
    backend = engineBackendServices();
    fake.identity.identity.mockImplementationOnce(async input => ({ ...await sameEngine(input), product_id: "other-product" }));
    startEngineReverseDevices();
    const restarted = watch(backend, principal.owner_user_id, a.connection_id, []);
    await expect(restarted.ready).rejects.toMatchObject({ code: "ENGINE_IDENTITY_MISMATCH" });
    expect(fake.channels).toEqual([]);
    expect(fake.identity.signProductJwt).not.toHaveBeenCalled();
    await backend.directory.setLocalDeviceAllowed(principal, a.connection_id, current.connection_revision, true);
    expect(fake.channels).toHaveLength(1);
    expect(fake.identity.signProductJwt).toHaveBeenCalledOnce();
  });
  it.each(["success", "failure"] as const)("ignores a late verification %s after a newer grant or target wins", async verdict => {
    const backend = engineBackendServices();
    const principal = principalOf("host-owner");
    const a = await backend.directory.create(principal, candidate("a"));
    const b = await backend.directory.create(principal, candidate("b"));
    const off = await backend.directory.setLocalDeviceAllowed(principal, a.connection_id, a.connection_revision, false);
    const proof = gate();
    const started = gate();
    fake.channels[0].start.mockClear();
    fake.identity.identity.mockImplementationOnce(async input => {
      started.release();
      await proof.wait;
      return verdict === "success" ? sameEngine(input) : { ...await sameEngine(input), product_id: "other-product" };
    });
    const reopening = backend.directory.setLocalDeviceAllowed(principal, a.connection_id, off.connection_revision, true);
    await started.wait;
    const current = backend.store.connection(principal.owner_user_id, a.connection_id)!;
    const next = verdict === "success"
      ? await backend.directory.setLocalDeviceAllowed(principal, a.connection_id, current.connection_revision, false)
      : await backend.directory.edit(principal, a.connection_id, { expected_revision: current.connection_revision, endpoint: "https://new.invalid" });
    try {
      expect(fake.channels[0].start).not.toHaveBeenCalled();
      expect(fake.channels[1].disconnect).not.toHaveBeenCalled();
      expect(backend.reverseDevices.hasChannel(principal.owner_user_id, b.connection_id)).toBe(true);
    } finally { proof.release(); }
    await reopening;
    expect(fake.channels[0].start).not.toHaveBeenCalled();
    expect(fake.channels[1].disconnect).not.toHaveBeenCalled();
    if (!next.local_device_allowed) {
      expect(fake.channels).toHaveLength(2);
      await expect(read(backend, principal.owner_user_id, a.connection_id)).rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
    } else {
      expect(fake.channels[2].options.connectUrl).toBe("wss://new.invalid/v1/device-endpoints/connect");
      expect(fake.channels[2].disconnect).not.toHaveBeenCalled();
      await expect(read(backend, principal.owner_user_id, a.connection_id)).resolves.toMatchObject({ deviceId: fake.channels[2].options.deviceId });
    }
  });
  it("closes the channel when the connection is removed, and does not end the Runtime", async () => {
    const backend = engineBackendServices();
    const a = await backend.directory.create(principalOf("host-owner"), candidate("a"));
    await backend.directory.remove(principalOf("host-owner"), a.connection_id, a.connection_revision);
    expect(fake.channels[0].disconnect).toHaveBeenCalledOnce(); expect(fake.channels[0].close).not.toHaveBeenCalled();
    expect(backend.store.localDeviceConnections("host-owner")).toEqual([]);
  });
  it("keeps the channel across a rename, and does not require an identity proof for it", async () => {
    const backend = engineBackendServices();
    const a = await backend.directory.create(principalOf("host-owner"), candidate("a"));
    const connectedBefore = fake.channels[0].connection();
    expect(connectedBefore).toBeTruthy(); fake.identity.identity.mockClear();
    // A rename edits the connection's revision only. Identity and credentials are untouched, so the channel stays.
    const renamed = await backend.directory.edit(principalOf("host-owner"), a.connection_id, { expected_revision: a.connection_revision, name: "Renamed" });
    expect(renamed).toMatchObject({ name: "Renamed", local_device_allowed: true });
    expect(fake.identity.identity).not.toHaveBeenCalled();
    // Nothing was redialled or ended: the channel keeps the very same live connection it had before the rename.
    // (Re-asserting an open channel reaches the connector's idempotent `start`, which returns the live connection.)
    expect(fake.channels[0].disconnect).not.toHaveBeenCalled(); expect(fake.channels[0].close).not.toHaveBeenCalled();
    expect(fake.channels[0].connection()).toBe(connectedBefore);
    expect(backend.reverseDevices.hasChannel("host-owner", a.connection_id)).toBe(true);
  });
  it("follows a corrected address once the edit has verified the new target", async () => {
    const backend = engineBackendServices();
    const a = await backend.directory.create(principalOf("host-owner"), candidate("a"));
    // The edit itself proves the new target. The device grant stays on, so the channel follows the address.
    const moved = await backend.directory.edit(principalOf("host-owner"), a.connection_id, { expected_revision: a.connection_revision, endpoint: "https://moved.invalid" });
    expect(moved).toMatchObject({ endpoint: "https://moved.invalid", local_device_allowed: true });
    expect(fake.identity.identity).toHaveBeenCalled();
    expect(fake.channels.map(channel => channel.options.connectUrl)).toEqual([
      "wss://a.invalid/v1/device-endpoints/connect", "wss://moved.invalid/v1/device-endpoints/connect",
    ]);
    expect(fake.channels[0].disconnect).toHaveBeenCalledOnce();
    expect(fake.channels[0].close).not.toHaveBeenCalled();
    expect(fake.channels[1].options.deviceId).not.toBe(fake.channels[0].options.deviceId);
    expect(backend.reverseDevices.hasChannel("host-owner", a.connection_id)).toBe(true);
    expect(backend.store.localDeviceConnections("host-owner").map(record => record.connection_id)).toEqual([a.connection_id]);
  });
});

describe("channels are restored from the stored grants, without a request", () => {
  it("uses the profile's own user as the host principal, never an identity from a request", () => {
    expect(hostPrincipal()).toEqual({ owner_user_id: "host-owner", authentication_mode: "trusted_local_single_user", principal_epoch: "1" });
    expect(Object.isFrozen(hostPrincipal())).toBe(true);
  });
  it("opens a channel for every connection the host owner has granted, and for no other account's", async () => {
    const backend = engineBackendServices();
    const a = await backend.directory.create(principalOf("host-owner"), candidate("a"));
    const off = await backend.directory.create(principalOf("host-owner"), candidate("b"));
    await backend.directory.setLocalDeviceAllowed(principalOf("host-owner"), off.connection_id, off.connection_revision, false);
    const other = await backend.directory.create(principalOf("other-account"), candidate("c"));
    const local = backend.store.ownedBuiltin("host-owner");
    expect(local).toBeUndefined();
    await closeEngineReverseDevices(); installEngineBackendServicesForTests(undefined);
    fake.channels.length = 0;
    const restarted = engineBackendServices();
    startEngineReverseDevices(); await settled();
    // Only the host owner's granted connection. Another account's has no channel until that account asks.
    expect(fake.channels.map(channel => channel.options.connectUrl)).toEqual(["wss://a.invalid/v1/device-endpoints/connect"]);
    expect(restarted.reverseDevices.hasChannel("host-owner", a.connection_id)).toBe(true);
    expect(restarted.reverseDevices.hasChannel("host-owner", off.connection_id)).toBe(false);
    expect(restarted.reverseDevices.hasChannel("other-account", other.connection_id)).toBe(false);
  });
  it("recovers a transient startup probe failure with a fresh proof even with no requests", async () => {
    const backend = engineBackendServices();
    const a = await backend.directory.create(principalOf("host-owner"), candidate("a"));
    await closeEngineReverseDevices();
    installEngineBackendServicesForTests(undefined);
    fake.channels.length = 0;
    const restarted = engineBackendServices();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      fake.identity.discover.mockRejectedValueOnce(Object.assign(new Error("gateway unavailable"), { code: "ENGINE_IDENTITY_UNAVAILABLE", status: 503 }));
      startEngineReverseDevices();
      const frames: unknown[] = [];
      const stream = watch(restarted, "host-owner", a.connection_id, frames);
      await settled();
      const outage = { state: "error", code: "ENGINE_IDENTITY_UNAVAILABLE", retryable: true };
      expect(frames).toEqual([{ state: "connecting" }, outage]);
      // A subscription opened during the cooldown can also stay on the same stream until the scheduled retry.
      const waitingFrames: unknown[] = [];
      const waiting = watch(restarted, "host-owner", a.connection_id, waitingFrames);
      await restarted.reverseDevices.revalidate();
      expect(waitingFrames).toEqual([outage]);
      expect(fake.channels).toHaveLength(0);
      clock.mockReturnValue(now + 30_000);
      await restarted.reverseDevices.revalidate();
      await Promise.all([stream.ready, waiting.ready]);
      expect(frames).toEqual([{ state: "connecting" }, outage, { state: "connecting" }, { state: "ready" }]);
      expect(waitingFrames).toEqual([outage, { state: "connecting" }, { state: "ready" }]);
      expect(fake.channels[0].start).toHaveBeenCalledOnce();
      await Promise.all([stream.close(), waiting.close()]);
    } finally { clock.mockRestore(); }
  });
  it("does not let startup depend on a remote Engine being reachable", async () => {
    const backend = engineBackendServices();
    await backend.directory.create(principalOf("host-owner"), candidate("a"));
    await closeEngineReverseDevices(); installEngineBackendServicesForTests(undefined);
    // The connector's handshake never completes, as when the Engine is unreachable.
    fake.channels.length = 0; fake.neverCompletes = true;
    const restarted = engineBackendServices();
    startEngineReverseDevices();
    // It returned without waiting for the channel: the handshake is still in flight after it returned, and the
    // attempt is running on its own. Startup was never held by the unreachable Engine.
    await settled();
    expect(fake.channels).toHaveLength(1);
    expect(fake.channels[0].start).toHaveBeenCalledOnce();
    expect(fake.channels[0].connection()).toBeUndefined();
    const connectionId = restarted.store.list("host-owner")[0].connection_id;
    expect(restarted.reverseDevices.hasChannel("host-owner", connectionId)).toBe(true);
    await settled();
    expect(restarted.reverseDevices.hasChannel("host-owner", connectionId)).toBe(true);
    expect(fake.channels[0].start).toHaveBeenCalledOnce();
  });
});

describe("another account's channel opens on that account's first request", () => {
  it("answers that the device does not exist, without hanging, and opens the channel without holding the request", async () => {
    const backend = engineBackendServices();
    const c = await backend.directory.create(principalOf("other-account"), candidate("c"));
    expect(fake.channels).toHaveLength(1);
    await closeEngineReverseDevices(); installEngineBackendServicesForTests(undefined);
    fake.channels.length = 0;
    const restarted = engineBackendServices();
    // No window and no prior request: the grant is on, but no channel exists for this account yet. That is a
    // definite answer the caller can act on, never a hang and never a misleading "not selected".
    await expect(read(restarted, "other-account", c.connection_id)).rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
    expect(restarted.store.connection("other-account", c.connection_id)?.local_device_allowed).toBe(true);
    // The request path makes sure the channel is open. It returns at once; the request is not held until ready.
    let released = false;
    restarted.reverseDevices.ensureChannel(principalOf("other-account"), restarted.store.connection("other-account", c.connection_id)!);
    released = true;
    expect(released).toBe(true);
    expect(fake.channels).toHaveLength(0);
    await settled();
    expect(await read(restarted, "other-account", c.connection_id)).toMatchObject({ endpoint: expect.stringMatching(/^dep_[a-z0-9]{32}$/) });
    // A steady channel costs nothing further, and a closed grant or the built-in Engine never gets one this way.
    restarted.reverseDevices.ensureChannel(principalOf("other-account"), restarted.store.connection("other-account", c.connection_id)!);
    expect(fake.channels).toHaveLength(1);
    const off = await restarted.directory.setLocalDeviceAllowed(principalOf("other-account"), c.connection_id, restarted.store.connection("other-account", c.connection_id)!.connection_revision, false);
    expect(fake.channels[0].disconnect).toHaveBeenCalledOnce();
    restarted.reverseDevices.ensureChannel(principalOf("other-account"), restarted.store.connection("other-account", off.connection_id)!);
    await settled();
    expect(fake.channels[0].start).toHaveBeenCalledOnce();
    await expect(read(restarted, "other-account", c.connection_id)).rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
  });
});

describe("a closed host stays closed", () => {
  it("does not reopen a channel when a grant changes after shutdown", async () => {
    const backend = engineBackendServices();
    const a = await backend.directory.create(principalOf("host-owner"), candidate("a"));
    await closeEngineReverseDevices();
    expect(fake.channels[0].close).toHaveBeenCalledOnce();
    fake.channels.length = 0;
    const off = await backend.directory.setLocalDeviceAllowed(principalOf("host-owner"), a.connection_id, a.connection_revision, false);
    const on = await backend.directory.setLocalDeviceAllowed(principalOf("host-owner"), a.connection_id, off.connection_revision, true);
    // The user's choices are still recorded, because they outlive this process.
    expect(on.local_device_allowed).toBe(true);
    await backend.directory.create(principalOf("host-owner"), candidate("late"));
    startEngineReverseDevices(); await settled();
    expect(fake.channels).toEqual([]);
    await expect(backend.reverseDevices.enable(principalOf("host-owner"), a.connection_id)).rejects.toMatchObject({ code: "DEVICE_UNAVAILABLE" });
  });
});
