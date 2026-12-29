import assert from "node:assert/strict";
import test from "node:test";
import type { DeviceStatusResponse, ManagedDevice, ManagedDeviceList } from "../src/api";
import { devicesState, loadManagedDevices, refreshDeviceStatus, refreshSelectedDeviceStatus, getDevicePresence, isDeviceUnavailable, isEngineDeviceUnavailable, isDeviceOffline, listBindingDevices, listPickerDevices, devicePresenceLabelKey } from "../src/caches/devices";
import { adoptUserScope } from "../src/utils/userScope";
import { activeEngineSession, engineDirectory, leaveEngineSession } from "../src/services/engineSelection";
import { createEngineDirectoryState } from "../src/stores/engineDirectory";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";

(globalThis as Record<string, unknown>).window = { location: { origin: "http://localhost:9001" } };
const originalFetch = globalThis.fetch;
// Direct DeviceFacts is the public SDK type: directory entries are native paths, not engine status wrappers.
const facts: DeviceStatusResponse = { engine_reachable: false, devices: [{ device_id: "local", online: true,
  capabilities: { device_id: "local", kind: "run", protocol_version: 10, directories: { downloads: "/home/person/Downloads" } } }] };

test("selected status publishes before bulk status and survives its older verdict", async () => {
  adoptUserScope("selected-before-bulk");
  const bulk = Promise.withResolvers<Response>();
  const selected = Promise.withResolvers<Response>();
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return body.device_id ? selected.promise : bulk.promise;
  };
  try {
    const all = refreshDeviceStatus();
    const one = refreshSelectedDeviceStatus("chosen");
    const duplicate = refreshSelectedDeviceStatus("chosen");
    assert.deepEqual(bodies, [{}, { device_id: "chosen" }]);
    assert.equal(getDevicePresence("chosen"), "loading");
    selected.resolve(Response.json({ devices: [{ device_id: "chosen", type: "http", online: true }], engine_reachable: null }));
    await Promise.all([one, duplicate]);
    assert.equal(isDeviceUnavailable("chosen"), false);
    assert.equal(devicesState.deviceStatusLoading.value, true);
    bulk.resolve(Response.json({ devices: [
      { device_id: "chosen", type: "http", online: false },
      { device_id: "other", type: "http", online: true },
    ], engine_reachable: true }));
    await all;
    assert.equal(getDevicePresence("chosen"), "online");
    assert.equal(getDevicePresence("other"), "online");
  } finally { globalThis.fetch = originalFetch; }
});

test("selected requests update only their device and cannot overwrite a newer full snapshot", async () => {
  adoptUserScope("selected-freshness");
  const stale = Promise.withResolvers<Response>();
  globalThis.fetch = async (_url, init) => {
    if (JSON.parse(String(init?.body)).device_id) return stale.promise;
    return Response.json({ devices: [
      { device_id: "chosen", type: "http", online: true },
      { device_id: "other", type: "http", online: true },
    ], engine_reachable: true });
  };
  try {
    const pending = refreshSelectedDeviceStatus("chosen");
    assert.equal(getDevicePresence("chosen"), "loading");
    assert.equal(getDevicePresence("other"), "unknown");
    await refreshDeviceStatus();
    stale.resolve(Response.json({ devices: [{ device_id: "chosen", type: "http", online: false }] }));
    await pending;
    assert.equal(getDevicePresence("chosen"), "online");

    globalThis.fetch = async () => Response.json({ devices: [], engine_reachable: null });
    await refreshSelectedDeviceStatus("chosen");
    assert.equal(getDevicePresence("chosen"), "unknown");
    assert.equal(getDevicePresence("other"), "online");
  } finally { globalThis.fetch = originalFetch; }
});

test("Engine reachability does not replace the verdict of a direct HTTP device", async () => {
  adoptUserScope("independent-device-liveness");
  globalThis.fetch = async () => Response.json({ engine_reachable: false, devices: [
    { device_id: "direct", type: "http", direct: true, online: true },
    { device_id: "hosted", type: "http", direct: false, online: false, error_code: "ENGINE_UNREACHABLE" },
  ] });
  try {
    await refreshDeviceStatus();
    assert.equal(getDevicePresence("direct"), "online");
    assert.equal(isEngineDeviceUnavailable("direct"), false);
    assert.equal(getDevicePresence("hosted"), "unreachable");
    assert.equal(devicePresenceLabelKey("hosted"), "settings.devices.status.unreachable");
    assert.equal(isEngineDeviceUnavailable("hosted"), true);
    assert.equal(isDeviceOffline("hosted"), false);
  } finally { globalThis.fetch = originalFetch; }
});

test("device status failure is observable, clears loading and retries immediately without treating devices as lost", async () => {
  adoptUserScope("status-recovery");
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 2) throw new Error("status unavailable");
    return Response.json(facts);
  };
  try {
    await refreshDeviceStatus();
    assert.equal(devicesState.deviceInfo.value.local.capabilities?.directories?.downloads, "/home/person/Downloads");
    await refreshDeviceStatus({ force: true });
    assert.equal(devicesState.deviceStatusLoading.value, false);
    assert.equal(devicesState.deviceStatusError.value, "status unavailable");
    assert.equal(devicesState.deviceInfo.value.local.online, true);
    await refreshDeviceStatus();
    assert.equal(calls, 3);
    assert.equal(devicesState.deviceStatusError.value, "");
    await refreshDeviceStatus();
    assert.equal(calls, 3, "successful snapshots retain their normal TTL");
  } finally { globalThis.fetch = originalFetch; }
});

test("device status requests share one connection and an old account's failure cannot change the new account", async () => {
  adoptUserScope("status-old-owner");
  let rejectOld!: (error: Error) => void;
  let resolveNew!: (response: Response) => void;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return calls === 1 ? new Promise<Response>((_resolve, reject) => { rejectOld = reject; })
      : new Promise<Response>(resolve => { resolveNew = resolve; });
  };
  try {
    const old = refreshDeviceStatus();
    const same = refreshDeviceStatus({ force: true });
    assert.equal(calls, 1);
    adoptUserScope("status-new-owner");
    const fresh = refreshDeviceStatus();
    assert.equal(calls, 2);
    rejectOld(new Error("old owner failure"));
    await Promise.all([old, same]);
    assert.equal(devicesState.deviceStatusLoading.value, true);
    assert.equal(devicesState.deviceStatusError.value, "");
    assert.deepEqual(devicesState.deviceInfo.value, {});
    resolveNew(Response.json(facts));
    await fresh;
    assert.equal(devicesState.deviceInfo.value.local.online, true);
    assert.equal(devicesState.deviceStatusLoading.value, false);
  } finally { globalThis.fetch = originalFetch; }
});

test("Local capability failures keep their labels and fail-closed picker gates, then recover without changing remote probes", async () => {
  adoptUserScope("local-capability-recovery");
  devicesState.deviceCatalog.value = [{ device_id: "local", name: "Local", type: "local" }, { device_id: "remote", name: "Remote", type: "http" }];
  const enabled = { state: "enabled", allowed: true, runtime_bound: true, available: true, product_available: true };
  const noDeclaration = { allowed: null, runtime_bound: null, available: null, product_available: null };
  let capability: Record<string, unknown> = enabled;
  globalThis.fetch = async () => Response.json({ engine_reachable: true, local_devices: capability, devices: [
    { device_id: "local", type: "local", online: null, local_capability: capability },
    { device_id: "remote", type: "http", online: true },
  ] });
  try {
    for (const declaration of [
      enabled,
      { state: "disabled", allowed: true, runtime_bound: true, available: false, product_available: false },
      { state: "disabled", allowed: true, runtime_bound: false, available: false, product_available: false },
      { state: "disabled", allowed: false, runtime_bound: false, available: false, product_available: false },
      { ...noDeclaration, state: "unknown", error_code: "LOCAL_DECLARATION_MISSING" },
      { ...noDeclaration, state: "unreachable", error_code: "ENGINE_UNREACHABLE" },
      { ...noDeclaration, state: "error", error_code: "ENGINE_AUTHENTICATION_FAILED" },
      enabled,
    ]) {
      capability = declaration;
      await refreshDeviceStatus({ force: true });
      assert.equal(getDevicePresence("local"), declaration.state);
      assert.equal(devicePresenceLabelKey("local"), `settings.devices.status.${declaration.state}`);
      assert.equal(isDeviceUnavailable("local"), declaration.product_available !== true);
      assert.equal(isDeviceOffline("local"), false, "capability is never a physical offline verdict");
      assert.equal(listPickerDevices().find(item => item.device_id === "local")?.presence, declaration.state);
      assert.equal(getDevicePresence("remote"), "online");
      assert.equal(isDeviceUnavailable("remote"), false);
    }
    // A missing product-owned gate must not be reconstructed from allowed, available or the label.
    capability = { state: "enabled", allowed: true, runtime_bound: true, available: true };
    await refreshDeviceStatus({ force: true });
    assert.equal(getDevicePresence("local"), "enabled");
    assert.equal(isDeviceUnavailable("local"), true);
  } finally { globalThis.fetch = originalFetch; }
});

test("status carries the selected connection and fences late A results after A→B→A and sharing revision changes", async () => {
  adoptUserScope("status-connection-owner");
  const connection = (id: string, revision = "1", sharing = true): EngineConnectionDTO => ({ owner_user_id: "status-connection-owner", connection_id: id,
    product_id: "product", kind: "manual_remote", endpoint: `https://${id}.invalid`, name: id, connection_revision: revision,
    product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true,
    configuration_sharing_allowed: sharing, local_device_allowed: sharing, created_at: "", updated_at: "" });
  const directory = createEngineDirectoryState("status-connection-owner", "status-window", { list: async () => ({ connections: [] }) });
  leaveEngineSession(true);
  engineDirectory.value = directory;
  directory.acceptConnection(connection("a")); directory.acceptConnection(connection("b"));
  const requests: Array<{ body: Record<string, unknown>; resolve(response: Response): void }> = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith("/devices/status")) return Response.json({}, { status: 503 });
    return new Promise<Response>(resolve => { requests.push({ body: JSON.parse(String(init?.body)), resolve }); });
  };
  try {
    directory.select("a");
    const oldA = refreshDeviceStatus();
    assert.deepEqual(requests[0].body, { connection_id: "a" });
    directory.select("b");
    const currentB = refreshDeviceStatus();
    assert.equal(requests.length, 2); assert.deepEqual(requests[1].body, { connection_id: "b" });
    directory.select("a");
    const newA = refreshDeviceStatus();
    assert.equal(requests.length, 3);
    const unavailable = { engine_reachable: true, devices: [{ device_id: "local", type: "local", online: null,
      local_capability: { state: "disabled", allowed: false, runtime_bound: false, available: false, product_available: false } }] };
    requests[2].resolve(Response.json(unavailable)); await newA;
    requests[0].resolve(Response.json(facts)); requests[1].resolve(Response.json(facts)); await Promise.all([oldA, currentB]);
    assert.equal(isDeviceUnavailable("local"), true);
    directory.acceptConnection(connection("a", "2", false));
    assert.equal(requests.length, 4); assert.deepEqual(devicesState.deviceInfo.value, {});
    const revised = refreshDeviceStatus(); requests[3].resolve(Response.json(unavailable)); await revised;
    assert.equal(isDeviceUnavailable("local"), true);
  } finally { engineDirectory.value = null; leaveEngineSession(); directory.dispose(); globalThis.fetch = originalFetch; }
});

test("session device status names its session to the server, and switching sessions on one Engine reuses the verdict", async () => {
  adoptUserScope("bound-status-owner");
  const requests: Array<{ body: Record<string, unknown>; resolve(response: Response): void }> = [];
  globalThis.fetch = async (_url, init) => new Promise<Response>(resolve => {
    requests.push({ body: JSON.parse(String(init?.body)), resolve });
  });
  const session = (id: string) => ({ id, archived: 0, connection_id: "remote", product_id: "remote-product",
    engine_session_id: `engine-${id}`, binding_state: "bound" } as NonNullable<typeof activeEngineSession.value>);
  try {
    activeEngineSession.value = session("a");
    const opening = refreshDeviceStatus();
    assert.deepEqual(requests.map(request => request.body), [{ session_id: "a" }]);
    // The session only names which Engine is asked. Two sessions bound to the same Engine get the same answer,
    // so a switch sends nothing and the picture already on screen stays put (the unreachable device is not
    // probed again, and the switch does not queue behind it).
    activeEngineSession.value = session("b");
    const switched = refreshDeviceStatus();
    assert.equal(requests.length, 1, "a session switch on the same Engine must not probe the devices again");
    requests[0].resolve(Response.json(facts)); await Promise.all([opening, switched]);
    assert.equal(devicesState.deviceInfo.value.local.online, true);
    // Once that picture is published, a forced re-read is carried by the session the page is on then.
    activeEngineSession.value = session("c");
    const reread = refreshDeviceStatus({ force: true });
    assert.deepEqual(requests.map(request => request.body), [{ session_id: "a" }, { session_id: "c" }]);
    requests.at(-1)!.resolve(Response.json(facts));
    await reread;
    leaveEngineSession();
    const local = refreshDeviceStatus({ force: true });
    assert.deepEqual(requests.at(-1)?.body, {});
    requests.at(-1)!.resolve(Response.json(facts)); await local;
  } finally { leaveEngineSession(); globalThis.fetch = originalFetch; }
});

test("a verdict asked through one Engine cannot publish under another Engine or account", async () => {
  const owner = "selected-session-owner";
  adoptUserScope(owner);
  const connection = (id: string): EngineConnectionDTO => ({ owner_user_id: owner, connection_id: id, product_id: `product-${id}`,
    kind: "manual_remote", endpoint: `https://${id}.invalid`, name: id, connection_revision: "1", product_auth_version: "1",
    product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: true,
    local_device_allowed: true, created_at: "", updated_at: "" });
  const directory = createEngineDirectoryState(owner, "selected-session-window", { list: async () => ({ connections: [] }) });
  directory.acceptConnection(connection("remote"));
  directory.acceptConnection(connection("other-remote"));
  engineDirectory.value = directory;
  const requests: Array<{ body: Record<string, unknown>; resolve(response: Response): void }> = [];
  globalThis.fetch = async (_url, init) => new Promise<Response>(resolve => {
    requests.push({ body: JSON.parse(String(init?.body)), resolve });
  });
  const session = (id: string, engine: "remote" | "other-remote" = "remote") => ({ id, archived: 0, connection_id: engine, product_id: `product-${engine}`,
    engine_session_id: `engine-${engine}`, binding_state: "bound" } as NonNullable<typeof activeEngineSession.value>);
  try {
    activeEngineSession.value = session("a");
    // Entering a session's Engine is itself a change of view: the watcher starts the catalogue read.
    const bulkA = refreshDeviceStatus({ force: false });
    const old = refreshSelectedDeviceStatus("local");
    assert.deepEqual(requests.map(({ body }) => body), [{ session_id: "a" }, { session_id: "a", device_id: "local" }]);
    // Another session of the same Engine joins the read in flight instead of sending its own.
    activeEngineSession.value = session("b");
    const joined = refreshSelectedDeviceStatus("local");
    assert.equal(requests.length, 2, "the same device on the same Engine has one read in flight");
    // A forced refresh of the same Engine joins the read that is already in flight as well.
    const forced = refreshDeviceStatus({ force: true });
    assert.equal(requests.length, 2, "force re-reads a published picture; it does not start a second read beside one in flight");
    // Moving to a session on another Engine retires that read: its late answer belongs to the old Engine.
    activeEngineSession.value = session("c", "other-remote");
    const bulkC = refreshDeviceStatus({ force: false });
    const current = refreshSelectedDeviceStatus("local");
    assert.deepEqual(requests.map(({ body }) => body), [
      { session_id: "a" }, { session_id: "a", device_id: "local" },
      { session_id: "c" }, { session_id: "c", device_id: "local" },
    ]);
    // The old Engine's two reads answer late; neither may become this page's fact.
    requests[0].resolve(Response.json(facts));
    requests[1].resolve(Response.json(facts));
    // The new Engine's catalogue read says nothing about the device; its selected read is still in flight.
    requests[2].resolve(Response.json({ devices: [], engine_reachable: true }));
    await Promise.all([old, joined, forced, bulkA, bulkC]);
    assert.equal(getDevicePresence("local"), "loading", "the old Engine's answer is not this page's fact");
    adoptUserScope("selected-new-owner");
    requests[3].resolve(Response.json(facts));
    await current;
    assert.deepEqual(devicesState.deviceInfo.value, {});
  } finally { engineDirectory.value = null; leaveEngineSession(); directory.dispose(); globalThis.fetch = originalFetch; }
});

test("an imported WS stays in its source picker during probe failure and never appears under another engine", async () => {
  adoptUserScope("ws-status-owner");
  const remote = (connectionId: string): EngineConnectionDTO => ({
    owner_user_id: "ws-status-owner", connection_id: connectionId, name: connectionId, kind: "manual_remote",
    endpoint: `https://${connectionId}.invalid`, product_id: "product", connection_revision: "1",
    product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true,
    configuration_sharing_allowed: true, local_device_allowed: false, created_at: "", updated_at: "",
  });
  const directory = createEngineDirectoryState("ws-status-owner", "ws-status-window", { list: async () => ({ connections: [] }) });
  const probes: Array<(response: Response) => void> = [];
  globalThis.fetch = async url => {
    if (String(url).endsWith("/devices/status")) return new Promise<Response>(resolve => probes.push(resolve));
    assert.match(String(url), /\/devices$/);
    return Response.json({ default_device_id: null, items: [
      { device_id: "a-ws", name: "A WS", enabled: true, type: "ws", ws: { engine_url: "https://a.invalid/", product_id: "product" } },
      { device_id: "b-ws", name: "B WS", enabled: true, type: "ws", ws: { engine_url: "https://b.invalid", product_id: "product" } },
      { device_id: "http", name: "HTTP", enabled: true, type: "http" },
    ] });
  };
  try {
    leaveEngineSession(true);
    directory.acceptConnection(remote("a")); directory.acceptConnection(remote("b"));
    engineDirectory.value = directory;
    await loadManagedDevices();
    directory.select("a");
    const a = refreshDeviceStatus();
    assert.deepEqual(listPickerDevices().map(device => [device.device_id, device.presence]), [["a-ws", "loading"], ["http", "loading"]]);
    probes[0](Response.json({ devices: [{ device_id: "a-ws", online: false, type: "ws", error_code: "WS_DEVICE_PROBE_FAILED" }] }));
    await a;
    assert.equal(listPickerDevices().find(device => device.device_id === "a-ws")?.presence, "offline");
    const late = refreshDeviceStatus({ force: true });
    directory.select("b");
    const b = refreshDeviceStatus();
    assert.deepEqual(listPickerDevices().map(device => [device.device_id, device.presence]), [["b-ws", "loading"], ["http", "loading"]]);
    probes[2](Response.json({ devices: [{ device_id: "b-ws", online: true, type: "ws" },
      { device_id: "a-ws", online: false, type: "ws", error_code: "DEVICE_ENGINE_MISMATCH" },
      { device_id: "http", online: true, type: "http" }] }));
    await b;
    probes[1](Response.json({ devices: [{ device_id: "a-ws", online: true, type: "ws" }] }));
    await late;
    assert.deepEqual(listPickerDevices().map(device => [device.device_id, device.presence]), [["b-ws", "online"], ["http", "online"]]);
    assert.equal(getDevicePresence("a-ws"), "unknown");
    assert.equal(devicesState.managedDevices.value.length, 3, "management retains the account's complete device catalog");
  } finally { engineDirectory.value = null; leaveEngineSession(); directory.dispose(); globalThis.fetch = originalFetch; }
});

test("SSH rows stay in settings for migration and are excluded from device and binding pickers", async () => {
  adoptUserScope("ssh-device-owner");
  const ssh = { host: "server.example.com", port: 22, username: "operator" };
  let available = true;
  let statusCalls = 0;
  globalThis.fetch = async url => {
    if (String(url).endsWith("/devices")) return Response.json({
      items: [{ id: "row-ssh", device_id: "ssh", name: "Server", type: "ssh", enabled: true, ssh, ssh_password_saved: true }],
      default_device_id: "ssh", ssh_devices_available: available,
    });
    statusCalls++;
    return Response.json({ devices: [{ device_id: "ssh", type: "ssh", online: true }], engine_reachable: true });
  };
  try {
    await loadManagedDevices();
    assert.equal(devicesState.sshDevicesAvailable.value, true);
    assert.deepEqual(devicesState.managedDevices.value[0].ssh, ssh);
    assert.equal(devicesState.managedDevices.value[0].ssh_password_saved, true);
    const before = statusCalls;
    await refreshSelectedDeviceStatus("ssh");
    assert.equal(statusCalls, before, "selecting a legacy row does not probe it");
    await refreshDeviceStatus({ force: true });
    assert.deepEqual(listBindingDevices(), []);
    assert.deepEqual(listPickerDevices(), []);
    available = false;
    await loadManagedDevices();
    assert.equal(devicesState.sshDevicesAvailable.value, false);
    assert.deepEqual(devicesState.managedDevices.value[0].ssh, ssh);
    available = true;
    await loadManagedDevices();
    adoptUserScope("ssh-next-owner");
    assert.equal(devicesState.sshDevicesAvailable.value, false);
    assert.deepEqual(listPickerDevices(), []);
  } finally { globalThis.fetch = originalFetch; }
});

const managedDeviceFields = {
  enabled: true, sandbox_enabled: true, created_at: "2026-11-20T00:00:00Z", updated_at: "2026-11-20T00:00:00Z",
};
const installedRuntime: ManagedDevice = {
  ...managedDeviceFields, id: "row-https", device_id: "https-runtime", name: "Installed Runtime", type: "http",
  base_url: "https://device.example.test:9443", https_installed: true, headers_configured: true,
  ssh_management: { host: "device.example.test", port: 2222, username: "operator" },
};

test("a late directory read cannot replace the updated Runtime row in state or for its caller", async () => {
  adoptUserScope("managed-device-owner");
  const other: ManagedDevice = { ...managedDeviceFields, id: "row-local", device_id: "local", name: "Local", type: "local", headers_configured: false };
  const beforeUpgrade: ManagedDeviceList = { items: [installedRuntime, other], default_device_id: "local", ssh_devices_available: false };
  const afterUpgrade: ManagedDeviceList = {
    items: [{ ...installedRuntime, updated_at: "2026-11-20T00:01:00Z" }, { ...other, enabled: false }],
    default_device_id: "https-runtime", ssh_devices_available: true,
  };
  const pending: Array<(response: Response) => void> = [];
  globalThis.fetch = async url => {
    assert.match(String(url), /\/api\/devices$/);
    return new Promise<Response>(resolve => { pending.push(resolve); });
  };
  try {
    const older = loadManagedDevices();
    const newer = loadManagedDevices();
    assert.equal(pending.length, 2);
    pending[1](Response.json(afterUpgrade));
    assert.deepEqual(await newer, afterUpgrade);
    pending[0](Response.json(beforeUpgrade));
    const callerSnapshot = await older;
    assert.deepEqual(devicesState.managedDevices.value, afterUpgrade.items);
    assert.equal(devicesState.defaultDeviceId.value, "https-runtime");
    assert.equal(devicesState.sshDevicesAvailable.value, true);
    assert.deepEqual(listBindingDevices().map(item => item.device_id), ["https-runtime"]);
    assert.deepEqual(callerSnapshot, afterUpgrade);
  } finally { globalThis.fetch = originalFetch; }
});

test("an old account's pending directory read rejects after an account switch", async () => {
  adoptUserScope("managed-device-old-owner");
  const newAccountList: ManagedDeviceList = { items: [], default_device_id: null, ssh_devices_available: true };
  let resolveOld!: (response: Response) => void;
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1 ? new Promise<Response>(resolve => { resolveOld = resolve; }) : Response.json(newAccountList);
  try {
    const older = loadManagedDevices();
    adoptUserScope("managed-device-new-owner");
    assert.deepEqual(await loadManagedDevices(), newAccountList);
    const rejected = assert.rejects(older, { name: "AbortError" });
    resolveOld(Response.json({ items: [installedRuntime], default_device_id: "https-runtime", ssh_devices_available: false }));
    await rejected;
    assert.deepEqual(devicesState.managedDevices.value, []);
    assert.equal(devicesState.defaultDeviceId.value, null);
    assert.equal(devicesState.sshDevicesAvailable.value, true);
  } finally { globalThis.fetch = originalFetch; }
});

test("a late old-account success cannot replace a new account's unknown capability", async () => {
  adoptUserScope("old-capability-owner");
  let resolveOld!: (response: Response) => void;
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1 ? new Promise<Response>(resolve => { resolveOld = resolve; }) : Response.json({
    engine_reachable: true, devices: [{ device_id: "local", type: "local", online: null,
      local_capability: { state: "unknown", allowed: null, runtime_bound: null, available: null, product_available: null, error_code: "ENGINE_CONNECTION_MISSING" } }],
  });
  try {
    const old = refreshDeviceStatus();
    adoptUserScope("new-capability-owner");
    await refreshDeviceStatus();
    resolveOld(Response.json(facts));
    await old;
    assert.equal(getDevicePresence("local"), "unknown");
    assert.equal(isDeviceUnavailable("local"), true);
    assert.equal(devicesState.deviceStatusLoading.value, false);
  } finally { globalThis.fetch = originalFetch; }
});
