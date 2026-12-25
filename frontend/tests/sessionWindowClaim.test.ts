import assert from "node:assert/strict";
import test from "node:test";
import { nextTick } from "vue";
import * as api from "../src/api";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";

const flush = async () => { for (let n = 0; n < 15; n++) await nextTick(); };
const connection = (id: string, kind: EngineConnectionDTO["kind"], allow: boolean): EngineConnectionDTO => ({
  connection_id: id, owner_user_id: "fixture-owner", name: id, kind, endpoint: `https://${id}.invalid`,
  product_id: "fixture-product", connection_revision: "1", product_auth_version: "1", product_key_version: "1",
  state: "active", credential_configured: true, configuration_sharing_allowed: true, local_device_allowed: allow,
  created_at: "", updated_at: "",
});

test("saved SSH rows do not open a window claim or add one to session writes", async t => {
  const keys = ["window", "localStorage", "sessionStorage"] as const;
  const saved = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const storage = () => {
    const values = new Map<string, string>();
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
  };
  const local = storage(), session = storage();
  session.setItem("anywhere:engine-window", "fixture-window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://product.invalid" }, addEventListener() {}, removeEventListener() {} } });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: local });
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: session });
  t.after(() => {
    clearUserScope();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const fetchPaths: string[] = [];
  const writes: { headers: Headers; body: Record<string, unknown> }[] = [];
  let observation: AbortSignal | undefined;
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url), headers = new Headers(init?.headers), body = JSON.parse(String(init?.body));
    fetchPaths.push(path);
    assert.equal(init?.method, "POST");
    if (path === "/api/engine-connections/device-host/selection") {
      assert.equal(body.connection_id, "remote-engine");
      assert.equal(body.window_id, "fixture-window");
      const signal = init?.signal;
      assert.ok(signal);
      observation = signal;
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        signal.addEventListener("abort", () => controller.close(), { once: true });
        controller.enqueue(new TextEncoder().encode('{"state":"ready"}\n'));
      } });
      return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } });
    }
    if (path === "/api/devices/status") return Response.json({ devices: [], engine_reachable: true });
    assert.match(path, /^\/api\/sessions\//);
    writes.push({ headers, body });
    return Response.json({ status: "delivered" });
  });

  const remote = connection("remote-engine", "manual_remote", true);
  t.mock.method(api.engineConnections, "list", async () => ({ connections: [connection("local-engine", "builtin_local", false), remote] }));
  t.mock.method(api.devices, "managed", async () => ({ items: [{ id: "row", device_id: "legacy", type: "ssh", enabled: true }], ssh_devices_available: true }));
  const { deviceHostState, leaveEngineSession, loadEngineDirectory } = await import("../src/services/engineSelection");
  const { loadManagedDevices } = await import("../src/caches/devices");
  adoptUserScope("fixture-owner");
  const directory = await loadEngineDirectory();
  leaveEngineSession(true);
  directory.select(remote.connection_id);
  await loadManagedDevices();
  await flush();
  assert.equal(deviceHostState.value.state, "ready");
  const create = directory.newSessionSelection("create-fixture");
  assert.equal(create.selection_revision, directory.capture().selection_revision);
  assert.equal(create.window_id, "fixture-window");
  await api.sessions.create(create);
  await api.sessions.chat("session", { request_id: "send-fixture", content: "message" }, { command: { name: "compact", instruction: "summary" } });
  await api.sessions.update("session", { workspaces: [] });
  assert.deepEqual(writes.map(write => write.body), [create, { session_id: "session", request_id: "send-fixture", content: "message", command: { name: "compact", instruction: "summary" } }, { id: "session", workspaces: [] }]);
  assert.ok(writes.every(({ headers }) => !headers.has("X-Anywhere-Window-Id") && !headers.has("X-Anywhere-Selection-Revision")));
  assert.deepEqual(fetchPaths.filter(path => path.startsWith("/api/engine-connections/device-host/")), ["/api/engine-connections/device-host/selection"]);
  adoptUserScope("different-owner");
  assert.equal(observation?.aborted, true);
});
