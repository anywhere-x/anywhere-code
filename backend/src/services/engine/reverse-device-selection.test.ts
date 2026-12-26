import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHostedDevice } from "@anywhere-x/device";
import type { ReverseDeviceOptions } from "@anywhere-x/engine-sdk";
import { configureProductLocalRuntimeScope, localDeviceExecutable, productLocalRuntimeScope } from "../local-device-runtime";
import type { DeviceHostSelectionFrame } from "../../../../contracts/device-host-selection";
import { SCHEMA_SQL } from "../../db/schema";
import { EngineCredentialVault } from "./credential-vault";
import type { EngineContext, TrustedEnginePrincipal } from "./context";
import { ReverseDeviceHost } from "./reverse-device-host";
const principal: TrustedEnginePrincipal = { owner_user_id: "alice", authentication_mode: "authenticated_user", principal_epoch: "1" };
const detail = { device_id: "local", name: "Local", description: "", type: "local", config: { root_path: "/authorized/data" } };
const policy = { operations: ["file.read"], read_roots: ["/authorized"], write_roots: [], deny_roots: [], allow_unsandboxed: false };
const endpoint = `dep_${"a".repeat(32)}`;
function context(id = "a"): EngineContext { return { context_id: "r", request_id: "r", captured_at: "", principal, target: { scope: "new_session", window_id: "host", selection_revision: "1" }, connection: { connection_id: id, owner_user_id: "alice", product_id: "product", kind: "manual_remote", endpoint: `https://${id}.invalid/prefix`, name: id, connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: true, local_device_allowed: true, credential_ref: "credential", transport_key_revision: "1", engine_subject: "alice", principal_scope: "user", engine_api_version: "1", client_sdk_version: "1", endpoint_policy: "verified_https", created_at: "", updated_at: "" } }; }
let root: string, db: Database.Database, host: ReverseDeviceHost;
let options: ReverseDeviceOptions[], starts: ReturnType<typeof vi.fn>[], disconnects: ReturnType<typeof vi.fn>[], closes: ReturnType<typeof vi.fn>[];
let authorize: ReturnType<typeof vi.fn>, readyGate: Promise<void> | undefined;
let loseConnection: Array<() => void>;
let restoreConnection: Array<() => void>;
let failConnection: Array<(code: string) => void>;
let afterHandshake: (() => void) | undefined;
let liveLocalDetail: typeof detail;
beforeEach(() => {
 root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-device-selection-")); db = new Database(":memory:"); db.exec(SCHEMA_SQL);
 options = []; starts = []; disconnects = []; closes = []; loseConnection = []; restoreConnection = []; failConnection = [];
 readyGate = undefined; afterHandshake = undefined; liveLocalDetail = detail; authorize = vi.fn(async () => undefined);
 host = new ReverseDeviceHost({ vault: new EngineCredentialVault(db, root), getScope: () => policy, resolveContext: (_p,id) => context(id), verifyTarget: async () => {}, assertContext: () => {}, resolveDevice: () => liveLocalDetail, signProductToken: () => "fresh-jwt", createDevice: input => {
  const i = options.length; options.push(input);
  const info = { endpoint, connectionId: `transport-${i}`, deviceId: input.deviceId, runtimeInstanceId: `runtime-${i}` };
  let connected = false, failure: Readonly<{ code: string; retryable: false }> | undefined;
  loseConnection.push(() => { connected = false; });
  restoreConnection.push(() => { connected = true; });
  failConnection.push(code => { connected = false; failure = { code, retryable: false }; });
  const start = vi.fn(async () => {
   if (readyGate) await readyGate;
   await input.getProductToken({ signal: new AbortController().signal });
   await input.onEndpoint({ ...info, signal: new AbortController().signal });
   connected = true; failure = undefined;
   afterHandshake?.();
   return info;
  });
  const disconnect = vi.fn(async () => { connected = false; failure = undefined; }), close = vi.fn(async () => { connected = false; }); starts.push(start); disconnects.push(disconnect); closes.push(close);
  return { start, disconnect, close, failure: () => failure, connection: () => connected ? { ...info } : undefined, identity: async () => ({ device_id: info.deviceId, runtime_instance_id: info.runtimeInstanceId }) };
 } });
});
afterEach(async () => { await host.close(); db.close(); fs.rmSync(root,{recursive:true,force:true}); });
const open = (id = "a") => host.enable(principal, id);
const watch = (id: string, frames: DeviceHostSelectionFrame[]) => host.observe(principal, { window_id: "status-stream", selection_revision: "1", connection_id: id }, authorize, frame => frames.push(frame));

it("explicit HTTP opens the SDK's WS connector and needs a real protocol acknowledgement before ready", async () => {
 await host.close();
 const explicitHttp: EngineContext = { ...context(), connection: { ...context().connection, endpoint: "http://192.0.2.10:1234/fixture", endpoint_policy: "explicit_http" } };
 const deviceExecutable = await localDeviceExecutable();
 host = new ReverseDeviceHost({
  vault: new EngineCredentialVault(db, root), getScope: productLocalRuntimeScope,
  resolveContext: () => explicitHttp, verifyTarget: async () => {}, assertContext: () => {}, resolveDevice: () => ({ ...detail, config: { root_path: root } }),
  signProductToken: () => "fixture-product-jwt",
  createDevice: options => createHostedDevice({ ...options, enablePty: false,
   executablePath: deviceExecutable }),
 });
 await expect(open()).rejects.toMatchObject({ code: "ENGINE_DEVICE_HOST_SCOPE_REQUIRED" });
 expect(db.prepare("SELECT COUNT(*) AS count FROM engine_reverse_devices").get()).toEqual({ count: 0 });
 configureProductLocalRuntimeScope({ ...policy, operations: ["capabilities", ...policy.operations], read_roots: [root] });
 let receivedHello!: (value: { socket: FixtureWebSocket; hello: Record<string, unknown> }) => void;
 const opening = new Promise<{ socket: FixtureWebSocket; hello: Record<string, unknown> }>(resolve => { receivedHello = resolve; });
 class FixtureWebSocket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  constructor(readonly url: string) {
   super();
   queueMicrotask(() => {
    if (this.readyState !== 0) return;
    this.readyState = FixtureWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
   });
  }
  send(json: string) { receivedHello({ socket: this, hello: JSON.parse(json) }); }
  accept() {
   const connection_id = `dcn_${"b".repeat(32)}`;
   this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "connected", endpoint, connection_id }) }));
  }
  close() {
   if (this.readyState === 3) return;
   this.readyState = 3;
   this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
  }
 }
 vi.stubGlobal("WebSocket", FixtureWebSocket);
 try {
  const frames: DeviceHostSelectionFrame[] = [];
  // Opening is started first: the status stream reports a channel, it does not create one.
  const openingChannel = host.enable(principal, "a", { retry: true }); const stream = watch("a", frames);
  const { socket, hello } = await Promise.race([opening, stream.ready.then(() => { throw new Error("Ready before WS hello"); }),
   openingChannel.then(() => { throw new Error("Channel opened before WS hello"); })]);
  expect(socket.url).toBe("ws://192.0.2.10:1234/fixture/v1/device-endpoints/connect");
  expect(hello).toMatchObject({ type: "hello", token: "fixture-product-jwt", device_id: expect.any(String), runtime_instance_id: expect.any(String) });
  expect(frames).toEqual([{ state: "connecting" }]);
  socket.accept();
  await Promise.all([stream.ready, openingChannel]);
  expect(frames).toEqual([{ state: "connecting" }, { state: "ready" }]);
  expect(db.prepare("SELECT endpoint, device_id FROM engine_reverse_devices").get()).toEqual({ endpoint, device_id: hello.device_id });
  // Closing the status stream leaves the channel, and its socket, alone.
  await stream.close();
  expect(socket.readyState).toBe(1);
 } finally {
  try { await host.close(); } finally { vi.unstubAllGlobals(); }
 }
});
describe("the connection's device grant owns the reverse channel", () => {
 it("emits ready only after the handshake, and a projection never opens a channel", async () => {
  // A grant that is on but has no open channel yet: the Engine has no endpoint, so the device does not exist there.
  await expect(host.lookupSelected(context(),detail,authorize)).rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
  expect(options).toEqual([]);
  const frames: DeviceHostSelectionFrame[] = [];
  const opening = open(); const stream = watch("a", frames);
  await opening; await stream.ready;
  expect(starts[0]).toHaveBeenCalledOnce(); expect(frames.map(frame => frame.state)).toEqual(["connecting","ready"]);
  expect(JSON.stringify(frames)).not.toMatch(/fresh-jwt|dep_|product-device-/);
  expect(await host.lookupSelected(context(),detail,authorize)).toMatchObject({ endpoint });
  await host.disable("alice","a");
  expect(disconnects[0]).toHaveBeenCalledOnce(); expect(closes[0]).not.toHaveBeenCalled();
  await expect(host.lookupSelected(context(),detail,authorize)).rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
  expect(starts[0]).toHaveBeenCalledOnce();
 });
 it("turning the grant off disconnects without killing the Runtime, and turning it on resumes the same instance", async () => {
  await open();
  await host.disable("alice","a");
  expect(disconnects[0]).toHaveBeenCalledOnce(); expect(closes[0]).not.toHaveBeenCalled();
  await open();
  expect(options).toHaveLength(1); expect(starts[0]).toHaveBeenCalledTimes(2);
  expect(await host.lookupSelected(context(),detail,authorize)).toMatchObject({ endpoint });
 });
 it("closing one connection's channel leaves another connection's channel and projections alone", async () => {
  // Replaces the window CAS case: there is no window selection to replace. Each connection stands on its own.
  await Promise.all([open("a"), open("b")]);
  await host.disable("alice","a");
  expect(disconnects[1]).not.toHaveBeenCalled();
  expect(disconnects[0]).toHaveBeenCalledOnce();
  await expect(host.lookupSelected(context("a"),detail,authorize)).rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE" });
  expect(await host.lookupSelected(context("b"),detail,authorize)).toMatchObject({ endpoint });
  expect(options).toHaveLength(2);
 });
 it("reads natural disconnection from SDK and never starts from projection or a callback of a closed channel", async () => {
  const frames: DeviceHostSelectionFrame[] = [];
  // Opening is started first: the status stream reports a channel, it does not create one.
  const opening = open(); const stream = watch("a", frames); await opening; await stream.ready;
  loseConnection[0]();
  await expect(host.lookupSelected(context(),detail,authorize)).rejects.toMatchObject({code:"ENGINE_DEVICE_NOT_READY"});
  await host.revalidate(); expect(frames.at(-1)).toEqual({state:"connecting"}); expect(starts[0]).toHaveBeenCalledOnce();
  await host.disable("alice","a");
  await expect(options[0].getProductToken({signal:new AbortController().signal})).rejects.toBeDefined();
  await host.revalidate(); expect(starts[0]).toHaveBeenCalledOnce(); expect(closes[0]).not.toHaveBeenCalled();
 });
 it("keeps the channel when the socket drops between initial handshake and publication", async () => {
  const frames: DeviceHostSelectionFrame[] = [];
  afterHandshake = () => loseConnection[0]();
  const opening = open(); const stream = watch("a", frames);
  await opening;
  expect(frames).toEqual([{ state: "connecting" }]);
  expect(disconnects[0]).not.toHaveBeenCalled();
  await expect(host.lookupSelected(context(), detail, authorize)).rejects.toMatchObject({ code: "ENGINE_DEVICE_NOT_READY" });
  restoreConnection[0]();
  await host.revalidate();
  expect(frames).toEqual([{ state: "connecting" }, { state: "ready" }]);
  expect(await stream.ready).toBeUndefined();
  expect(await host.lookupSelected(context(), detail, authorize)).toMatchObject({ endpoint });
  expect(starts[0]).toHaveBeenCalledOnce();
 });
 it("withdraws ready when the product local binding changes", async () => {
  const frames: DeviceHostSelectionFrame[] = [];
  const opening = open(); const stream = watch("a", frames); await opening; await stream.ready;
  expect(frames.at(-1)).toEqual({ state: "ready" });
  liveLocalDetail = { ...detail, config: { root_path: "/new-authorized/data" } };
  await host.revalidate();
  expect(frames.at(-1)).toEqual({ state: "error", code: "ENGINE_DEVICE_BINDING_CHANGED", retryable: false });
  expect(disconnects[0]).toHaveBeenCalledOnce();
  // A read reports the same cause the status stream did, not a generic "not available": the user is told what changed.
  await expect(host.lookupSelected(context(), liveLocalDetail, authorize)).rejects.toMatchObject({ code: "ENGINE_DEVICE_BINDING_CHANGED" });
 });
 it.each(["status stream", "lookup"] as const)("consumes producer terminal failure on %s, keeps the Runtime for an explicit retry", async source => {
  const frames: DeviceHostSelectionFrame[] = [];
  const opening = open(); const stream = watch("a", frames); await opening; await stream.ready;
  failConnection[0]("CREDENTIAL_INVALID");
  if(source==="lookup") await expect(host.lookupSelected(context(),detail,authorize)).rejects.toMatchObject({code:"CREDENTIAL_INVALID",retryable:false});
  else await host.revalidate();
  expect(frames.at(-1)).toEqual({state:"error",code:"CREDENTIAL_INVALID",retryable:false});
  expect(closes[0]).not.toHaveBeenCalled(); expect(starts[0]).toHaveBeenCalledOnce();
  // The producer's terminal failure ends the SDK's own activation; an explicit retry resumes the same Runtime.
  host.ensureChannel(principal, context().connection);
  await expect(open()).rejects.toMatchObject({ code: "CREDENTIAL_INVALID" });
  await host.enable(principal, "a", { retry: true });
  expect(options).toHaveLength(1); expect(starts[0]).toHaveBeenCalledTimes(2);
  expect(await host.lookupSelected(context(),detail,authorize)).toMatchObject({ endpoint });
 });
 it("a late status-stream close cannot disconnect a channel that is still granted", async () => {
  const openingA=open("a"); const oldA=watch("a",[]); await openingA; await oldA.ready;
  await open("b");
  const before=disconnects[0].mock.calls.length;
  await oldA.close();
  expect(disconnects[0]).toHaveBeenCalledTimes(before);
  expect(await host.lookupSelected(context(),detail,authorize)).toMatchObject({endpoint});
  expect(await host.lookupSelected(context("b"),detail,authorize)).toMatchObject({endpoint});
 });
 it("does not call a stream connection ready before Runtime ready, and late callbacks cannot revive a closed channel", async () => {
  let release!: () => void; readyGate = new Promise(resolve=>{release=resolve;});
  const frames: DeviceHostSelectionFrame[] = [];
  const opening = open(); const stream = watch("a", frames);
  const outcome = expect(opening).rejects.toBeDefined();
  await Promise.resolve(); await Promise.resolve();
  const closing = host.disable("alice","a"); release();
  await outcome; await closing; await stream.ready.catch(() => {});
  expect(frames.some(frame=>frame.state==="ready")).toBe(false);
  await expect(host.lookupSelected(context(),detail,authorize)).rejects.toMatchObject({code:"DEVICE_NOT_AVAILABLE"});
 });
});
