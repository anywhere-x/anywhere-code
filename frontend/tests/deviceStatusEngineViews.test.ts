import assert from "node:assert/strict";
import test from "node:test";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";
import { devicesState, loadManagedDevices, refreshDeviceStatus, refreshSelectedDeviceStatus, getDevicePresence, isDeviceUnavailable } from "../src/caches/devices";
import { adoptUserScope } from "../src/utils/userScope";
import { activeEngineSession, engineDirectory, leaveEngineSession } from "../src/services/engineSelection";
import { createEngineDirectoryState } from "../src/stores/engineDirectory";

(globalThis as Record<string, unknown>).window = { location: { origin: "http://localhost:9001" } };
const originalFetch = globalThis.fetch;
const OWNER = "engine-view-owner";

function connection(id: string, changes: Partial<EngineConnectionDTO> = {}): EngineConnectionDTO {
  return { owner_user_id: OWNER, connection_id: id, name: id, kind: "manual_remote", endpoint: `https://${id}.invalid`,
    product_id: "product", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active",
    credential_configured: true, configuration_sharing_allowed: true, local_device_allowed: false, created_at: "", updated_at: "",
    ...changes };
}

type Sent = { body: Record<string, unknown>; resolve(response: Response): void };
/** One status request per `refreshDeviceStatus`; a test answers it explicitly, so a forgotten read hangs visibly. */
const settle = (sent: Sent[], devices: Array<Record<string, unknown>>) => {
  const item = sent.at(-1);
  assert.ok(item, "a status read was sent");
  item.resolve(Response.json({ devices, engine_reachable: null }));
};

/** The embedded Engine, the remote Engines `a` and `b`, and one WS device issued by each of them. */
async function fixture() {
  adoptUserScope(OWNER);
  const directory = createEngineDirectoryState(OWNER, "engine-view-window", { list: async () => ({ connections: [] }) });
  leaveEngineSession(false);
  engineDirectory.value = directory;
  directory.acceptConnection(connection("builtin", { kind: "builtin_local", endpoint: "http://127.0.0.1:9010", name: "Embedded" }));
  directory.acceptConnection(connection("a"));
  directory.acceptConnection(connection("b"));
  const sent: Sent[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/devices/status")) {
      return new Promise<Response>(resolve => { sent.push({ body: JSON.parse(String(init?.body ?? "{}")), resolve }); });
    }
    assert.match(String(url), /\/devices$/);
    return Response.json({ default_device_id: null, items: [
      { device_id: "local", name: "Local", enabled: true, type: "local" },
      { device_id: "https", name: "HTTPS", enabled: true, type: "http" },
      { device_id: "ws-a", name: "A", enabled: true, type: "ws", ws: { engine_url: "https://a.invalid", product_id: "product", endpoint: `dep_${"a".repeat(43)}` } },
      { device_id: "ws-b", name: "B", enabled: true, type: "ws", ws: { engine_url: "https://b.invalid", product_id: "product", endpoint: `dep_${"b".repeat(43)}` } },
    ] });
  };
  await loadManagedDevices();
  // Loading the catalogue may or may not have started a read (it is debounced). Drain whatever is in flight so
  // every test below starts from a published, idle picture and sends exactly the reads it asserts about.
  const draining = refreshDeviceStatus({ force: true });
  settle(sent, []);
  await draining;
  return { directory, sent, dispose() { engineDirectory.value = null; leaveEngineSession(); directory.dispose(); globalThis.fetch = originalFetch; } };
}

const viewsOf = (body: Record<string, unknown>) => (body.devices as Array<{ device_id: string; connection_id: string }> | undefined) ?? [];

test("device settings name a view per device in one request: WS devices by the Engine that issued them, the rest by the embedded Engine", async () => {
  const { sent, dispose } = await fixture();
  try {
    const pending = refreshDeviceStatus({ force: true });
    assert.equal(sent.length, 2, "one request, not one per Engine");
    const body = sent[1].body;
    assert.deepEqual(Object.keys(body), ["devices"]);
    assert.deepEqual(viewsOf(body).sort((x, y) => x.device_id.localeCompare(y.device_id)), [
      { device_id: "https", connection_id: "builtin" },
      { device_id: "local", connection_id: "builtin" },
      { device_id: "ws-a", connection_id: "a" },
      { device_id: "ws-b", connection_id: "b" },
    ]);
    settle(sent, [
      { device_id: "local", type: "local", online: null, local_capability: { state: "enabled", allowed: true, runtime_bound: true, available: true, product_available: true } },
      { device_id: "https", type: "http", online: true },
      { device_id: "ws-a", type: "ws", online: true },
      { device_id: "ws-b", type: "ws", online: false, error_code: "WS_DEVICE_UNREACHABLE" },
    ]);
    await pending;
    assert.equal(getDevicePresence("local"), "enabled");
    assert.equal(getDevicePresence("https"), "online");
    assert.equal(getDevicePresence("ws-a"), "online", "a WS device issued by a remote Engine has a real verdict on device settings");
    assert.equal(isDeviceUnavailable("ws-a"), false);
    assert.equal(getDevicePresence("ws-b"), "offline");
  } finally { dispose(); }
});

test("a WS device whose Engine this account has no connection for is still named, and the server's refusal is shown as-is", async () => {
  const { sent, directory, dispose } = await fixture();
  try {
    directory.acceptConnection(connection("a", { state: "removed", connection_revision: "2" }));
    const pending = refreshDeviceStatus({ force: true });
    const entry = viewsOf(sent.at(-1)!.body).find(view => view.device_id === "ws-a");
    // With no Engine left that issued it, the page's own view is named. The server says it is not that Engine's,
    // which is the truthful answer, rather than the device quietly disappearing from the picture.
    assert.deepEqual(entry, { device_id: "ws-a", connection_id: "builtin" });
    settle(sent, [{ device_id: "ws-a", type: "ws", online: false, error_code: "WS_DEVICE_ENGINE_MISMATCH" }]);
    await pending;
    assert.equal(getDevicePresence("ws-a"), "unknown");
    assert.equal(isDeviceUnavailable("ws-a"), true);
  } finally { dispose(); }
});

test("a single-device refresh of a WS device names that device's own Engine", async () => {
  const { sent, dispose } = await fixture();
  try {
    const pending = refreshSelectedDeviceStatus("ws-b");
    assert.deepEqual(sent.at(-1)?.body, { devices: [{ device_id: "ws-b", connection_id: "b" }] });
    settle(sent, [{ device_id: "ws-b", type: "ws", online: true }]);
    await pending;
    assert.equal(getDevicePresence("ws-b"), "online");
  } finally { dispose(); }
});

test("a session keeps reading through its own binding and names no view per device", async () => {
  const { sent, dispose } = await fixture();
  try {
    activeEngineSession.value = { id: "ps_a", archived: 0, connection_id: "a", product_id: "product", engine_session_id: "engine-a",
      binding_state: "bound" } as NonNullable<typeof activeEngineSession.value>;
    const pending = refreshDeviceStatus({ force: true });
    assert.deepEqual(sent.at(-1)?.body, { session_id: "ps_a" });
    settle(sent, [{ device_id: "ws-a", type: "ws", online: true }]);
    await pending;
    assert.equal(getDevicePresence("ws-a"), "online");
  } finally { dispose(); }
});

test("re-issuing a WS device to another Engine retires the picture and reads it from the new Engine", async () => {
  const { sent, dispose } = await fixture();
  try {
    const first = refreshDeviceStatus({ force: true });
    assert.deepEqual(viewsOf(sent.at(-1)!.body).find(view => view.device_id === "ws-a"), { device_id: "ws-a", connection_id: "a" });
    settle(sent, [{ device_id: "ws-a", type: "ws", online: true }]);
    await first;
    devicesState.managedDevices.value.find(device => device.device_id === "ws-a")!.ws!.engine_url = "https://b.invalid";
    const second = refreshDeviceStatus({ force: true });
    assert.deepEqual(viewsOf(sent.at(-1)!.body).find(view => view.device_id === "ws-a"), { device_id: "ws-a", connection_id: "b" });
    settle(sent, [{ device_id: "ws-a", type: "ws", online: false }]);
    await second;
    assert.equal(getDevicePresence("ws-a"), "offline");
  } finally { dispose(); }
});
