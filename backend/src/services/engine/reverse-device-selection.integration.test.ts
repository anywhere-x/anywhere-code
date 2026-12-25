import type { EngineProcess } from "@anywhere-x/engine-runtime";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import { createServer, request, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import type { Duplex } from "node:stream";
import Database from "better-sqlite3";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { registerProduct } from "@anywhere-x/engine-sdk";
import type { DeviceShareConfiguration } from "../../../../contracts/device-catalog";
import type { DeviceHostSelectionFrame } from "../../../../contracts/device-host-selection";
import { loopbackTlsFixture, startRustFixtureEngine } from "../../../test-fixtures/rust-backend";
import { productConfig } from "../../config";
import { SCHEMA_SQL } from "../../db/schema";
import { createDeviceHostSelectionHandler } from "../../routes/device-host-selection";
import { createDeviceRoutes } from "../../routes/devices";
import { createEngineSessionContextMiddleware } from "../../routes/engine-session-context";
import { createFilesRouter } from "../../routes/files";
import { toWorkspaceDefinition } from "../device-definition";
import { requireDeviceForEngine } from "../device-resolver";
import { configureProductLocalRuntimeScope } from "../local-device-runtime";
import { closeEngineReverseDevices, engineBackendServices, installEngineBackendServicesForTests, startEngineReverseDevices } from "./backend-context";
import { withEngineRequest } from "./request-context";

const fixture = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../../db", () => ({ getDb: () => fixture.db }));

const prefix = "/fixture/engine";
const connectPath = "/v1/device-endpoints/connect";
const selectionPath = "/api/engine-connections/device-host/selection";
const principal = { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user" as const, principal_epoch: "1" };
let engine: EngineProcess | undefined;
let engineRoot: string | undefined;
let engineListener: { port: number } & ReturnType<typeof loopbackTlsFixture>;
let registration: Awaited<ReturnType<typeof registerProduct>>;
let productServer: Server;
let productOrigin: string;

async function listen(server: Server, protocol = "http") {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected isolated loopback listener");
  return `${protocol}://127.0.0.1:${address.port}`;
}

function stop(server: Server) {
  server.closeAllConnections();
  return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

beforeAll(async () => {
  engineRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-reverse-proxy-")));
  const certificates = loopbackTlsFixture(engineRoot);
  engine = await startRustFixtureEngine(engineRoot);
  engineListener = { ...certificates, port: Number(new URL(engine.baseUrl).port) };
  registration = await registerProduct({ baseUrl: engine.baseUrl, name: "reverse-selection-fixture" });
  fs.mkdirSync(productConfig.localDeviceDataRoot, { recursive: true });
  fs.writeFileSync(path.join(productConfig.localDeviceDataRoot, "fixture.txt"), "reverse device fixture");
  // The Rust Run connector requires an explicit native volume root.
  const nativeRoot = path.parse(productConfig.localDeviceDataRoot).root;
  configureProductLocalRuntimeScope({
    operations: ["capabilities", "file.list"],
    read_roots: [nativeRoot],
    write_roots: [nativeRoot],
    deny_roots: [],
    allow_unsandboxed: false,
  });
  const app = express();
  app.use(express.json());
  app.post(selectionPath, createDeviceHostSelectionHandler(engineBackendServices));
  app.use("/api/devices", createDeviceRoutes(createEngineSessionContextMiddleware(engineBackendServices)));
  app.use("/api/files", createFilesRouter());
  productServer = createServer(app);
  productOrigin = await listen(productServer);
});

beforeEach(() => {
  fixture.db = new Database(":memory:");
  fixture.db.exec(SCHEMA_SQL);
});

afterEach(async () => {
  try { await closeEngineReverseDevices(); }
  finally {
    installEngineBackendServicesForTests(undefined);
    fixture.db?.close();
  }
});

afterAll(async () => {
  try { if (productServer?.listening) await stop(productServer); }
  finally {
    try { if (engine) expect(await engine.stop()).toEqual({ how: "terminated", code: 0 }); }
    finally { if (engineRoot) fs.rmSync(engineRoot, { recursive: true, force: true }); }
  }
});

async function startProxy(protocol: "http" | "https") {
  const server = protocol === "https" ? createHttpsServer({ cert: engineListener.cert, key: engineListener.key }) : createServer();
  const upstreams = new Map<Duplex, Socket>();
  const upgrades: { path: string | undefined; authorizationSent: boolean; status?: number }[] = [];
  let rejectNextUpgrade = false;
  server.on("request", (incoming, outgoing) => {
    if (!incoming.url?.startsWith(`${prefix}/`)) { outgoing.writeHead(404).end(); return; }
    const forward = request({ hostname: "127.0.0.1", port: engineListener.port, method: incoming.method,
      path: incoming.url.slice(prefix.length), headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode!, response.headers);
      response.pipe(outgoing);
    });
    forward.on("error", () => outgoing.destroy());
    incoming.pipe(forward);
  });
  server.on("upgrade", (incoming, client, head) => {
    const attempt: (typeof upgrades)[number] = { path: incoming.url, authorizationSent: Boolean(incoming.headers.authorization) };
    upgrades.push(attempt);
    if (incoming.url !== `${prefix}${connectPath}` || rejectNextUpgrade) {
      attempt.status = incoming.url === `${prefix}${connectPath}` ? 502 : 404;
      rejectNextUpgrade = false;
      client.end(`HTTP/1.1 ${attempt.status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    const upstream = connect(engineListener.port, "127.0.0.1");
    upstreams.set(client, upstream);
    client.once("close", () => { upstreams.delete(client); upstream.destroy(); });
    client.once("error", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
    upstream.once("error", () => client.destroy());
    let statusLine = "";
    const recordStatus = (data: Buffer) => {
      statusLine += data.toString("ascii");
      const end = statusLine.indexOf("\r\n");
      if (end < 0) return;
      attempt.status = Number(statusLine.slice(0, end).split(" ")[1]);
      upstream.off("data", recordStatus);
    };
    upstream.on("data", recordStatus);
    upstream.once("connect", () => {
      const fields = [];
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) fields.push(`${incoming.rawHeaders[i]}: ${incoming.rawHeaders[i + 1]}`);
      upstream.write(`GET ${connectPath} HTTP/1.1\r\n${fields.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  const origin = await listen(server, protocol);
  const dropConnections = () => {
    for (const [client, upstream] of upstreams) { client.destroy(); upstream.destroy(); }
  };
  return { endpoint: origin + prefix, upgrades, upstreams, dropConnections,
    holdReconnect: () => { rejectNextUpgrade = true; }, close: () => { dropConnections(); return stop(server); } };
}

function postProduct(route: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(productOrigin + route, { method: "POST", signal: AbortSignal.timeout(5_000),
    headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
}

async function openSelection(connectionId: string, abort: AbortController) {
  const deadline = setTimeout(() => abort.abort(new Error("Selection did not return response headers")), 10_000);
  try {
    return await fetch(productOrigin + selectionPath, { method: "POST", signal: abort.signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ connection_id: connectionId, selection_revision: "1", window_id: "fixture-window" }) });
  } finally { clearTimeout(deadline); }
}

async function select(connectionId: string, abort: AbortController) {
  const response = await openSelection(connectionId, abort);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return async (): Promise<DeviceHostSelectionFrame> => {
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) {
        // Bound each observation. Completed initial setup does not consume
        // the reconnect observation's budget on the same live stream.
        const deadline = setTimeout(() => abort.abort(new Error("No next reverse selection frame")), 6_000);
        try {
          const { done, value } = await reader.read();
          if (done) throw new Error("Selection response ended before its expected state");
          buffer += value;
        } finally { clearTimeout(deadline); }
        continue;
      }
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line) return JSON.parse(line);
    }
  };
}

it("reports a missing v1 reverse-device table before dialing WSS or changing the product schema", async () => {
  const originalAuthorities = getCACertificates();
  const proxy = await startProxy("https");
  const abort = new AbortController();
  try {
    setDefaultCACertificates([...originalAuthorities, engineListener.ca]);
    const services = engineBackendServices();
    const connection = await services.directory.create(principal, { name: "Verified Engine", endpoint: proxy.endpoint,
      product_id: registration.product_id, private_key_pem: registration.private_key_pem, allow_configuration_snapshot: true });
    expect(connection.local_device_allowed).toBe(true);
    await closeEngineReverseDevices();
    const upgradesBeforeRestart = proxy.upgrades.length;
    expect(upgradesBeforeRestart).toBe(1);
    // This fixture bypasses normal startup's schema guard to exercise the connector's own guard.
    fixture.db.exec("DROP TABLE engine_reverse_devices; PRAGMA user_version = 1");
    installEngineBackendServicesForTests(undefined);
    const restarted = engineBackendServices();
    expect(restarted.store.localDeviceConnections(principal.owner_user_id).map(item => item.connection_id)).toEqual([connection.connection_id]);
    startEngineReverseDevices();
    await expect(restarted.reverseDevices.enable(principal, connection.connection_id)).rejects.toMatchObject({ code: "PRODUCT_DB_SCHEMA_MISMATCH" });
    expect(restarted.reverseDevices.hasChannel(principal.owner_user_id, connection.connection_id)).toBe(false);

    const response = await openSelection(connection.connection_id, abort);
    expect(response.status).toBe(200);
    const frames = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
    expect(frames[0]).toEqual({ state: "error", code: "PRODUCT_DB_SCHEMA_MISMATCH", retryable: false });
    expect(frames.every((frame: DeviceHostSelectionFrame) => frame.state === "error" && frame.code === "PRODUCT_DB_SCHEMA_MISMATCH")).toBe(true);
    expect(proxy.upgrades).toHaveLength(upgradesBeforeRestart);
    expect(fixture.db.pragma("user_version", { simple: true })).toBe(1);
    expect(fixture.db.prepare("SELECT name FROM sqlite_schema WHERE name='engine_reverse_devices'").get()).toBeUndefined();
  } finally {
    abort.abort();
    try { await proxy.close(); }
    finally { setDefaultCACertificates(originalAuthorities); }
  }
});

it.each(["http", "https"] as const)("registers through the verified %s proxy prefix and reconnects the same device binding", async protocol => {
  const originalAuthorities = getCACertificates();
  const proxy = await startProxy(protocol);
  const abort = new AbortController();
  const heartbeat = channel("undici:websocket:ping");
  const socketUrl = proxy.endpoint.replace(/^http/, "ws") + connectPath;
  let pingReceived = false;
  const onPing = (message: unknown) => {
    if ((message as { websocket?: WebSocket }).websocket?.url === socketUrl) pingReceived = true;
  };
  heartbeat.subscribe(onPing);
  try {
    if (protocol === "https") setDefaultCACertificates([...originalAuthorities, engineListener.ca]);
    const services = engineBackendServices();
    const connection = await services.directory.create(principal, { name: "Prefixed Engine", endpoint: proxy.endpoint,
      product_id: registration.product_id, private_key_pem: registration.private_key_pem, allow_configuration_snapshot: false });
    expect(connection).toMatchObject({ configuration_sharing_allowed: false, local_device_allowed: true });
    expect(services.store.connection(principal.owner_user_id, connection.connection_id)?.endpoint_policy)
      .toBe(protocol === "http" ? "explicit_http" : "verified_https");
    // Creation registers the device before anyone subscribes to its status.
    expect(proxy.upgrades).toEqual([{ path: `${prefix}${connectPath}`, authorizationSent: false, status: 101 }]);
    const frame = await select(connection.connection_id, abort);
    expect(await frame()).toEqual({ state: "ready" });

    const capture = () => services.resolver.resolveForNewSession(principal, { connection_id: connection.connection_id,
      window_id: "fixture-window", selection_revision: "1", request_id: "reverse-fixture" });
    const detail = requireDeviceForEngine("local", principal.owner_user_id);
    const projection = () => services.reverseDevices.lookupSelected(capture(), detail);
    const ready = await projection();
    expect(ready.endpoint).toMatch(/^dep_[A-Za-z0-9_-]{32,128}$/);
    const context = capture();
    const scope = { ...services, context, principal, sessions: new Map(), pendingBindings: new Map() };
    await expect(withEngineRequest(scope, () => toWorkspaceDefinition(detail)))
      .rejects.toMatchObject({ code: "ENGINE_RESOURCE_SHARING_REQUIRED" });
    services.store.setConfigurationSharing(principal.owner_user_id, connection.connection_id, context.connection.connection_revision, true);
    const granted = capture();
    const workspace = await withEngineRequest({ ...scope, context: granted }, () => toWorkspaceDefinition(detail));
    expect(workspace.device).toMatchObject({ id: "local", type: "ws", endpoint: ready.endpoint });
    const files = () => services.clients.forDirectDevice(granted, "fixture-operation").filesList(workspace, [workspace.path]);
    expect(await files()).toMatchObject({ results: [{ ok: true, entries: [expect.objectContaining({ name: "fixture.txt" })] }] });

    const source = { connection_id: connection.connection_id };
    const exportLocal = (window?: [string, string]) => postProduct("/api/devices/share/export-local", source,
      { ...(window ? { "X-Anywhere-Window-Id": window[0], "X-Anywhere-Selection-Revision": window[1] } : {}), "If-None-Match": "*" });
    const copies: DeviceShareConfiguration[] = [];
    for (const window of [["other-window", "1"], ["fixture-window", "2"], undefined] satisfies ([string, string] | undefined)[]) {
      const copied = await exportLocal(window);
      expect(copied.status).toBe(200);
      expect(copied.headers.get("cache-control")).toBe("no-store");
      expect(copied.headers.has("etag")).toBe(false);
      copies.push(await copied.json() as DeviceShareConfiguration);
    }
    expect(copies[1]).toEqual(copies[0]);
    expect(copies[2]).toEqual(copies[0]);
    const configuration = copies[0];
    expect({ ...configuration, device_token: undefined }).toEqual({ format: "anywhere-device", version: 1, type: "ws", name: detail.name,
      root_path: workspace.device.root, ws: { engine_url: proxy.endpoint, product_id: registration.product_id, endpoint: ready.endpoint },
      device_token: undefined });
    expect(configuration.device_token === ready.credential).toBe(true);

    // Add the live WSS device as a regular catalogue entry, then use the file
    // browser's direct product route. An imported binding owns no connector.
    const importInput = { ...source, expected_connection_revision: granted.connection.connection_revision,
      request_id: "reverse-share-fixture", configuration };
    const imported = await postProduct("/api/devices/share/import", importInput);
    expect(imported.status).toBe(200);
    const receipt = await imported.json();
    expect(receipt).toMatchObject({ created: true, device_id: expect.stringMatching(/^[\w-]{12}$/) });
    const replay = await postProduct("/api/devices/share/import", { ...importInput, request_id: "reverse-share-retry" });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ ...receipt, created: false });
    const listing = await postProduct("/api/files/list", { deviceId: receipt.device_id, path: configuration.root_path });
    expect(listing.status).toBe(200);
    expect((await listing.json()).entries).toContainEqual(expect.objectContaining({ name: "fixture.txt" }));
    expect(fixture.db.prepare("SELECT COUNT(*) AS count FROM devices WHERE type='ws'").get()).toEqual({ count: 1 });

    proxy.holdReconnect();
    proxy.dropConnections();
    expect(await frame()).toEqual({ state: "connecting" });
    await expect(projection()).rejects.toMatchObject({ code: "ENGINE_DEVICE_NOT_READY" });
    expect(await frame()).toEqual({ state: "ready" });
    expect(proxy.upgrades.map(attempt => attempt.status)).toEqual([101, 502, 101]);
    expect(await projection()).toEqual(ready);
    await vi.waitFor(() => expect(pingReceived).toBe(true), { timeout: 3_000, interval: 50 });
    expect(await files()).toMatchObject({ results: [{ ok: true, entries: [expect.objectContaining({ name: "fixture.txt" })] }] });

    abort.abort();
    expect((await exportLocal()).status).toBe(200);
    expect(await projection()).toEqual(ready);
    expect(proxy.upstreams.size).toBe(1);

    const grantedRevision = capture().connection.connection_revision;
    const withdrawn = await services.directory.setLocalDeviceAllowed(principal, connection.connection_id, grantedRevision, false);
    expect(withdrawn).toMatchObject({ local_device_allowed: false, configuration_sharing_allowed: true });
    await vi.waitFor(() => expect(proxy.upstreams.size).toBe(0), { timeout: 3_000, interval: 50 });
    await expect(projection()).rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
    const closedCopy = await exportLocal();
    expect(closedCopy.status).toBe(409);
    expect(await closedCopy.json()).toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
    expect(proxy.upgrades).toHaveLength(3);

    await services.directory.setLocalDeviceAllowed(principal, connection.connection_id, withdrawn.connection_revision, true);
    await vi.waitFor(() => expect(proxy.upstreams.size).toBe(1), { timeout: 3_000, interval: 50 });
    expect(await projection()).toEqual(ready);
    expect(proxy.upgrades.map(attempt => attempt.status)).toEqual([101, 502, 101, 101]);
  } catch (error) {
    throw new Error(`Reverse selection failed after proxy upgrades ${JSON.stringify(proxy.upgrades.map(({ status }) => status))}`, { cause: error });
  } finally {
    abort.abort();
    heartbeat.unsubscribe(onPing);
    try { await proxy.close(); }
    finally { if (protocol === "https") setDefaultCACertificates(originalAuthorities); }
  }
});
