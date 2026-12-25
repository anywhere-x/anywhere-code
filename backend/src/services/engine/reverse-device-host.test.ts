import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReverseDeviceOptions } from "@anywhere-x/engine-sdk";
import { SCHEMA_SQL } from "../../db/schema";
import { EngineCredentialVault } from "./credential-vault";
import type { EngineContext } from "./context";
import { ReverseDeviceHost, reverseDeviceConnectUrl } from "./reverse-device-host";
const scope = { operations: ["file.read"], read_roots: ["/authorized"], write_roots: [], deny_roots: [], allow_unsandboxed: false };
const detail = { device_id: "local", name: "Local", description: "", type: "local", config: { root_path: "/authorized/data" } };
const endpoint = (n: number) => `dep_${String(n).padStart(32,"0")}`;
function context(owner="alice",id="a"): EngineContext { return { context_id: "r", request_id: "r", captured_at: "", principal: { owner_user_id:owner, authentication_mode:"authenticated_user", principal_epoch:"1" }, target:{scope:"new_session",window_id:"host",selection_revision:"1"}, connection:{ owner_user_id:owner,connection_id:id,product_id:"product",kind:"manual_remote",endpoint:`https://${id}.invalid`,name:id,connection_revision:"1",product_auth_version:"1",product_key_version:"1",state:"active",credential_configured:true,configuration_sharing_allowed:true,local_device_allowed:true,credential_ref:"credential",transport_key_revision:"1",engine_subject:owner,principal_scope:"user",engine_api_version:"1",client_sdk_version:"1",endpoint_policy:"verified_https",created_at:"",updated_at:""} }; }
// The connection facts the host re-reads, keyed by "owner/connection". A test mutates one entry to revoke or change it.
const live = new Map<string, EngineContext>();
function keyOf(owner: string, id: string) { return `${owner}/${id}`; }
let root:string,db:Database.Database,host:ReverseDeviceHost,current:EngineContext,enabled:boolean,configured:boolean,exitFailure:boolean;
let options:ReverseDeviceOptions[],stops:ReturnType<typeof vi.fn>[],disconnects:ReturnType<typeof vi.fn>[];
let authorize:ReturnType<typeof vi.fn>,sign:ReturnType<typeof vi.fn>;
const verifyTarget = vi.fn<() => Promise<void>>();
beforeEach(()=>{
 verifyTarget.mockReset().mockResolvedValue(undefined);
 root=fs.mkdtempSync(path.join(os.tmpdir(),"anywhere-reverse-host-")); db=new Database(":memory:");db.exec(SCHEMA_SQL);
 current=context();live.clear();live.set(keyOf("alice","a"),current);enabled=true;configured=true;exitFailure=false;options=[];stops=[];disconnects=[];authorize=vi.fn(async()=>{});sign=vi.fn(()=>`fresh-${sign.mock.calls.length}`);
 host=new ReverseDeviceHost({vault:new EngineCredentialVault(db,root),getScope:()=>{if(!configured)throw Object.assign(new Error("scope required"),{code:"PERMISSION_DENIED"});return structuredClone(scope);},
 // The host resolves the connection afresh on every authorization check, exactly as a request would.
 resolveContext:(principal,id)=>{const found=live.get(keyOf(principal.owner_user_id,id));const base=found??context(principal.owner_user_id,id);return {...structuredClone(base),principal};},verifyTarget,assertContext:()=>{},resolveDevice:()=>{if(!enabled)throw Object.assign(new Error("disabled"),{code:"VALIDATION_FAILED"});return structuredClone(detail);},signProductToken:sign,
 createDevice:input=>{
  options.push(input);const index=options.length;
  let connected: {endpoint:string;connectionId:string;deviceId:string;runtimeInstanceId:string} | undefined;
  const close=vi.fn(async()=>{connected=undefined;}),disconnect=vi.fn(async()=>{connected=undefined;});
  stops.push(close);disconnects.push(disconnect);const identity={device_id:input.deviceId,runtime_instance_id:`runtime-${index}`};
  return {close,disconnect,failure:()=>undefined,connection:()=>connected,identity:async()=>identity,start:async()=>{await input.getProductToken({signal:new AbortController().signal});const info={endpoint:input.endpoint??endpoint(index),connectionId:`transport-${index}`,deviceId:input.deviceId,runtimeInstanceId:identity.runtime_instance_id};await input.onEndpoint({...info,signal:new AbortController().signal});connected=info;return info;}};
 }});
});
afterEach(async()=>{if(exitFailure)await expect(host.close()).rejects.toMatchObject({code:"DEVICE_CLOSE_UNCONFIRMED"});else await host.close();db.close();fs.rmSync(root,{recursive:true,force:true});});
/** Change what the host will re-read for one connection, without replacing the object a test already holds. */
function revoke(id: string, patch: Partial<EngineContext["connection"]>, owner = "alice") { const base=live.get(keyOf(owner,id))!;live.set(keyOf(owner,id),{...base,connection:{...base.connection,...patch}}); }
const open = (ctx = current) => host.enable(ctx.principal, ctx.connection.connection_id);
const lookup = (ctx = current) => host.lookupSelected(ctx, detail, authorize);
describe("product reverse host: channels follow each connection's device grant",()=>{
 it("coalesces every requester onto one channel, preserves explicit host scope and signs a fresh JWT each attempt",async()=>{
  // Invariant 1, meaning changed: "several windows" is now "several requesters". They share one channel and one
  // Runtime because they name the same connection, not because a window selected it.
  await open();const other=context("alice","a");
  const [one,two]=await Promise.all([lookup(),host.lookupSelected(other,detail,authorize)]);
  expect(options).toHaveLength(1);expect(options[0]).toMatchObject({scope,deviceId:one.deviceId,credential:one.credential});expect(two).toEqual(one);
  const signal=new AbortController().signal;
  expect(await options[0].getProductToken({signal})).not.toBe(await options[0].getProductToken({signal}));expect(sign).toHaveBeenCalledTimes(3);
 });
 it("connects an explicitly configured remote HTTP engine over WS after authorization", async () => {
  // Invariant 2, unchanged: this is how the connection address is built, independent of the authorization model.
  current = { ...current, connection: { ...current.connection, endpoint: "http://engine.test:8000/proxy", endpoint_policy: "explicit_http" } };
  live.set(keyOf("alice","a"),current);
  await open();
  expect(options).toHaveLength(1);
  expect(options[0]).toMatchObject({ connectUrl: "ws://engine.test:8000/proxy/v1/device-endpoints/connect", allowInsecureWebSocket: true });
  expect(sign).toHaveBeenCalledTimes(1);
 });
 it("keeps several connections open at once, each with its own physical identity and credential",async()=>{
  // Invariant 3, strengthened: one computer joined to several Engines is now the normal case, not a possibility.
  const contexts=[current,context("alice","b"),context("bob","a")];
  live.set(keyOf("alice","b"),contexts[1]);live.set(keyOf("bob","a"),contexts[2]);
  for(const ctx of contexts)await open(ctx);
  const shares=await Promise.all(contexts.map(ctx=>host.lookupSelected(ctx,detail,authorize)));
  expect(options).toHaveLength(3);
  expect(new Set(shares.map(share=>share.deviceId)).size).toBe(3);expect(new Set(shares.map(share=>share.credential)).size).toBe(3);
  expect(new Set(shares.map(share=>share.endpoint)).size).toBe(3);
 });
 it.each(["device grant","disabled","identity"] as const)("disconnects without killing jobs when the current %s is revoked",async cause=>{
  // Invariant 4, trigger changed: the grant that keeps a channel open is `local_device_allowed`, not configuration sharing.
  await open();expect(await lookup()).toMatchObject({endpoint:endpoint(1)});
  if(cause==="device grant")revoke("a",{local_device_allowed:false});
  if(cause==="disabled")enabled=false;
  if(cause==="identity")revoke("a",{credential_ref:"rotated"});
  await host.revalidate();
  expect(disconnects[0]).toHaveBeenCalledOnce();expect(stops[0]).not.toHaveBeenCalled();
  await expect(options[0].getProductToken({signal:new AbortController().signal})).rejects.toBeDefined();
 });
 it("rejects a requester whose login is no longer current without ending the channel",async()=>{
  // Invariant 4's "user" trigger, narrowed on purpose. A channel is authorized by the connection's stored grant,
  // which belongs to the account and outlives a browser login (as the built-in Engine's direct access does). What
  // a withdrawn login must still block is the request itself.
  await open();authorize.mockRejectedValue(new Error("signed out"));
  await expect(lookup()).rejects.toThrow("signed out");
  expect(disconnects[0]).not.toHaveBeenCalled();expect(stops[0]).not.toHaveBeenCalled();
  authorize.mockResolvedValue(undefined);expect(await lookup()).toMatchObject({endpoint:endpoint(1)});
 });
 it("rejects missing explicit scope and a closed device grant before Runtime construction",async()=>{
  // Invariant 5, threshold changed: the gate is the connection's device grant.
  configured=false;await expect(open()).rejects.toMatchObject({code:"PERMISSION_DENIED"});configured=true;
  revoke("a",{local_device_allowed:false});
  await expect(open()).rejects.toMatchObject({code:"DEVICE_NOT_AVAILABLE"});
  await expect(lookup()).rejects.toMatchObject({code:"DEVICE_NOT_AVAILABLE"});
  expect(options).toEqual([]);
 });
 it("fences a pending disconnect, reuses its Runtime only after confirmed exit and never calls close for a withdrawn grant",async()=>{
  // Invariant 6, second half changed: "deselection" is now "the device grant is turned off". Still a disconnect.
  await open();let release!:()=>void,entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});const gate=new Promise<void>(resolve=>{release=resolve;});
  disconnects[0].mockImplementationOnce(async()=>{entered();await gate;});
  const closing=host.disable("alice","a");await started;
  let ready=false;const reopening=open().then(()=>{ready=true;});
  await Promise.resolve();expect(ready).toBe(false);expect(options).toHaveLength(1);
  release();await Promise.all([closing,reopening]);expect(stops[0]).not.toHaveBeenCalled();
  expect(await lookup()).toMatchObject({endpoint:endpoint(1)});
 });
 it("retains a failed disconnect fence instead of reopening or acknowledging physical exit",async()=>{
  // Invariant 7, unchanged.
  await open();disconnects[0].mockRejectedValueOnce(new Error("socket still open"));
  await expect(host.disable("alice","a")).rejects.toMatchObject({code:"DEVICE_DISCONNECT_UNCONFIRMED"});
  await expect(open()).rejects.toMatchObject({code:"DEVICE_DISCONNECT_UNCONFIRMED"});
  expect(options).toHaveLength(1);expect(stops[0]).not.toHaveBeenCalled();
 });
 it("waits for all physical runtimes on shutdown and retains failed close fences",async()=>{
  // Invariant 8, unchanged.
  const b=context("alice","b");live.set(keyOf("alice","b"),b);
  await Promise.all([open(),open(b)]);
  stops[0].mockRejectedValueOnce(new Error("exit unconfirmed"));exitFailure=true;
  let release!:()=>void,entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});const gate=new Promise<void>(resolve=>{release=resolve;});
  stops[1].mockImplementationOnce(async()=>{entered();await gate;});
  let settled=false;const closing=host.close().finally(()=>{settled=true;});const outcome=expect(closing).rejects.toMatchObject({code:"DEVICE_CLOSE_UNCONFIRMED"});
  await started;expect(settled).toBe(false);release();await outcome;
  // After close the host refuses to open anything, and the request path reports the device as unavailable.
  await expect(open()).rejects.toMatchObject({code:"DEVICE_UNAVAILABLE"});
  await expect(lookup()).rejects.toMatchObject({code:"DEVICE_UNAVAILABLE"});
 });
 it("rejects foreign and late endpoint callbacks",async()=>{
  // Invariant 9, unchanged.
  await open();
  await expect(options[0].onEndpoint({endpoint:endpoint(2),connectionId:"x",deviceId:"foreign",runtimeInstanceId:"runtime-1",signal:new AbortController().signal})).rejects.toMatchObject({code:"ENGINE_DEVICE_IDENTITY_MISMATCH"});
  await host.disable("alice","a");
  await expect(options[0].onEndpoint({endpoint:endpoint(2),connectionId:"x",deviceId:options[0].deviceId,runtimeInstanceId:"runtime-1",signal:new AbortController().signal})).rejects.toBeDefined();
 });
});
describe("channels are kept by the grant alone",()=>{
 it("turning one connection's grant off leaves the other connections' channels untouched",async()=>{
  const b=context("alice","b"),c=context("bob","a");live.set(keyOf("alice","b"),b);live.set(keyOf("bob","a"),c);
  await Promise.all([open(),open(b),open(c)]);
  revoke("a",{local_device_allowed:false});
  await host.revalidate();
  expect(disconnects[0]).toHaveBeenCalledOnce();expect(disconnects[1]).not.toHaveBeenCalled();expect(disconnects[2]).not.toHaveBeenCalled();
  for(const stop of stops)expect(stop).not.toHaveBeenCalled();
  await expect(lookup()).rejects.toMatchObject({code:"DEVICE_NOT_AVAILABLE"});
  expect(await host.lookupSelected(b,detail,authorize)).toMatchObject({endpoint:endpoint(2)});
  expect(await host.lookupSelected(c,detail,authorize)).toMatchObject({endpoint:endpoint(3)});
  expect(options).toHaveLength(3);
 });
 it("turning the grant back on reopens the same Runtime, and the device is usable again",async()=>{
  await open();const first=await lookup();
  revoke("a",{local_device_allowed:false});await host.revalidate();expect(disconnects[0]).toHaveBeenCalledOnce();
  revoke("a",{local_device_allowed:true});await open();
  expect(options).toHaveLength(1);expect(await lookup()).toEqual(first);expect(stops[0]).not.toHaveBeenCalled();
 });
 it("serves local operations with no window and no selection at all",async()=>{
  // New invariant: a channel lives while its connection's grant is on, whether or not any window or session exists.
  await open();
  expect(await lookup()).toMatchObject({endpoint:endpoint(1)});
  expect(await host.readSelectedLocalShare(current,detail,authorize)).toMatchObject({endpoint:endpoint(1),credential:expect.any(String)});
  expect(options).toHaveLength(1);
 });
 it("reports the device as not existing for a connection whose grant is on but whose channel is not open yet",async()=>{
  // Safe degradation for an account whose channel has not been opened: a definite answer, never a hang, and never
  // the misleading "not selected". The same connection reads normally once its channel is open.
  await expect(lookup()).rejects.toMatchObject({code:"DEVICE_NOT_AVAILABLE"});
  await expect(host.readSelectedLocalShare(current,detail,authorize)).rejects.toMatchObject({code:"ENGINE_DEVICE_NOT_READY"});
  await open();
  expect(await lookup()).toMatchObject({endpoint:endpoint(1)});
 });
 it("copies the current registration for the request's connection only, and never opens a channel",async()=>{
  const b=context("alice","b");live.set(keyOf("alice","b"),b);
  await open();
  const share=await host.readSelectedLocalShare(current,detail,authorize);
  expect(share).toMatchObject({deviceId:options[0].deviceId,endpoint:endpoint(1),credential:expect.stringMatching(/^product-device-|^[A-Za-z0-9_-]{32,}$/)});
  expect(()=>share.assertCurrent!()).not.toThrow();
  await expect(host.readSelectedLocalShare(b,detail,authorize)).rejects.toMatchObject({code:"ENGINE_DEVICE_NOT_READY"});
  expect(options).toHaveLength(1);
 });
 it("publishes the channel's real state to a status observer, which never keeps the channel alive",async()=>{
  await open();
  const frames:unknown[]=[];
  const watching=host.observe(current.principal,{window_id:"w",selection_revision:"1",connection_id:"a"},authorize,frame=>frames.push(frame));
  await watching.ready;expect(frames).toEqual([{state:"ready"}]);
  await watching.close();
  expect(await lookup()).toMatchObject({endpoint:endpoint(1)});expect(disconnects[0]).not.toHaveBeenCalled();
  expect(JSON.stringify(frames)).not.toMatch(/dep_|fresh-|product-device-/);
 });
 it("tells a status observer that no channel exists, instead of opening one",async()=>{
  const frames:unknown[]=[];
  const watching=host.observe(current.principal,{window_id:"w",selection_revision:"1",connection_id:"a"},authorize,frame=>frames.push(frame));
  await expect(watching.ready).rejects.toMatchObject({code:"DEVICE_NOT_AVAILABLE"});
  expect(frames).toEqual([{state:"error",code:"DEVICE_NOT_AVAILABLE",retryable:false}]);expect(options).toEqual([]);
 });
 it("opens a channel on request without holding the request, and never throws on the request path",async()=>{
  // The request path calls this for the connection it resolved. It returns before the channel is ready, and the
  // request reads the real state itself: until then the device does not exist for that Engine.
  host.ensureChannel(current.principal,current.connection);
  expect(options).toHaveLength(0);
  await expect(lookup()).rejects.toMatchObject({code:"ENGINE_DEVICE_NOT_READY"});
  await open();
  expect(options).toHaveLength(1);
  expect(await lookup()).toMatchObject({endpoint:endpoint(1)});
  // Steady state: a healthy channel is left alone, and nothing further is dialled.
  const before=sign.mock.calls.length;host.ensureChannel(current.principal,current.connection);expect(sign).toHaveBeenCalledTimes(before);
  // A closed grant, another owner's connection, or a closed host never gets a channel this way.
  const other=context("alice","b");live.set(keyOf("alice","b"),{...other,connection:{...other.connection,local_device_allowed:false}});
  expect(()=>host.ensureChannel(other.principal,other.connection)).not.toThrow();
  expect(options).toHaveLength(1);
  await host.close();
  expect(()=>host.ensureChannel(current.principal,current.connection)).not.toThrow();
  expect(options).toHaveLength(1);
 });
 it("records why a channel could not be opened for the status stream, without starting a Runtime",async()=>{
  verifyTarget.mockRejectedValueOnce(Object.assign(new Error("target changed"), { code: "ENGINE_REVALIDATION_REQUIRED" }));
  await expect(open()).rejects.toMatchObject({ code: "ENGINE_REVALIDATION_REQUIRED" });
  expect(options).toHaveLength(0);
  host.ensureChannel(current.principal, current.connection);
  const frames:unknown[]=[];
  const watching=host.observe(current.principal,{window_id:"w",selection_revision:"1",connection_id:"a"},authorize,frame=>frames.push(frame));
  await expect(watching.ready).rejects.toMatchObject({code:"ENGINE_REVALIDATION_REQUIRED"});
  expect(frames.at(-1)).toEqual({state:"error",code:"ENGINE_REVALIDATION_REQUIRED",retryable:false});
  // Nothing was signed for that Engine: no connection attempt reached a handshake.
  expect(sign).not.toHaveBeenCalled();
  expect(verifyTarget).toHaveBeenCalledOnce();
  await host.enable(current.principal, "a", { retry: true });
  expect(await lookup()).toMatchObject({endpoint:endpoint(1)});
 });
});
describe("canonical reverse connection URL", () => {
  it.each([
    ["https://engine.test/prefix", "wss://engine.test/prefix/v1/device-endpoints/connect"],
    ["https://engine.test/prefix/", "wss://engine.test/prefix/v1/device-endpoints/connect"],
    ["http://engine.test:8000/prefix/", "ws://engine.test:8000/prefix/v1/device-endpoints/connect"],
    ["http://127.0.0.1:1234", "ws://127.0.0.1:1234/v1/device-endpoints/connect"],
  ])("preserves host and prefix for %s", (base, expected) => {
    expect(reverseDeviceConnectUrl(base)).toBe(expected);
  });
  it.each(["https://user:secret@engine.test", "http://engine.test?token=secret", "https://engine.test#fragment", "wss://engine.test"])("rejects invalid base %s", (base) => {
    expect(() => reverseDeviceConnectUrl(base)).toThrow(expect.objectContaining({ code: "ENGINE_ENDPOINT_INVALID" }));
  });
});
