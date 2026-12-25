import { EventEmitter, once } from "node:events";
import { createServer, request } from "node:http";
import express, { type Request, type Response } from "express";
import { describe, expect, it, vi } from "vitest";
import type { DeviceHostSelectionFrame } from "../../../contracts/device-host-selection";
import type { engineBackendServices } from "../services/engine/backend-context";
import type { EngineContext } from "../services/engine/context";
import { ReverseDeviceHost } from "../services/engine/reverse-device-host";
vi.mock("./engine-connections",()=>({enginePrincipalForRequest:()=>({owner_user_id:"alice",authentication_mode:"trusted_local_single_user",principal_epoch:"1"})}));
vi.mock("../services/auth-service",()=>({authService:{requireUser:vi.fn()}}));
vi.mock("../services/default-user",()=>({defaultUserId:()=>"alice"}));
import { createDeviceHostSelectionHandler } from "./device-host-selection";
class Reply extends EventEmitter {
 destroyed=false;writableEnded=false;headersSent=false;code=200;chunks:string[]=[];
 headers=new Map<string,string>();
 status(code:number){this.code=code;return this;}
 setHeader(name:string,value:string){this.headers.set(name.toLowerCase(),value);return this;}
 write(chunk:string){this.headersSent=true;this.chunks.push(chunk);return true;}
 end(){this.writableEnded=true;}destroy(){this.destroyed=true;this.emit("close");}
}
/**
 * The route is a read-only status stream for this computer's channel to one connection. The path, body and frames
 * are unchanged from the window selection it replaced. `window_id` and `selection_revision` are still sent by the
 * current frontend; the route accepts them but they select nothing and open nothing.
 */
const body = { window_id: "window", selection_revision: "2", connection_id: "selected" };
const subscription = () => {
  let resolveReady!:()=>void,resolveClosed!:()=>void,frame!:(value:DeviceHostSelectionFrame)=>void;
  const ready=new Promise<void>(resolve=>{resolveReady=resolve;}),closed=new Promise<void>(resolve=>{resolveClosed=resolve;});
  const close=vi.fn(async()=>{resolveClosed();});
  const observe=vi.fn((_principal,_input,_auth,onFrame)=>{frame=onFrame;return{ready,closed,close};});
  return { observe, close, ready, closed, frame:()=>frame, resolveReady };
};
describe("product device-host status stream",()=>{
 it("subscribes with the authenticated owner, never calls HTTP open ready, and releases only its own subscription on abort",async()=>{
  const s=subscription(),services=()=>({reverseDevices:{observe:s.observe}} as unknown as Pick<ReturnType<typeof engineBackendServices>,"reverseDevices">);
  const handler=createDeviceHostSelectionHandler(services);
  const req=Object.assign(new EventEmitter(),{body,headers:{}});const res=new Reply();
  const pending=Promise.resolve(handler(req as unknown as Request,res as unknown as Response,()=>{}));
  expect(s.observe).toHaveBeenCalledWith(expect.objectContaining({owner_user_id:"alice"}),body,expect.any(Function),expect.any(Function));
  expect(res.chunks).toEqual([]);
  s.frame()({state:"connecting"});await Promise.resolve();
  expect(res.chunks.join("")).not.toContain("ready");
  s.resolveReady();await Promise.resolve();
  s.frame()({state:"ready"});req.emit("aborted");await pending;
  expect(s.close).toHaveBeenCalledOnce();expect(req.listenerCount("aborted")).toBe(0);expect(res.listenerCount("close")).toBe(0);
  expect(JSON.stringify(res.chunks)).not.toMatch(/credential|endpoint|token|deviceId/);
 });
 it("observes a granted connection without starting its local channel", async () => {
  const context: EngineContext = {
   context_id: "ctx", request_id: "req", captured_at: "",
   principal: { owner_user_id: "alice", authentication_mode: "trusted_local_single_user", principal_epoch: "1" },
   target: { scope: "new_session", window_id: body.window_id, selection_revision: body.selection_revision },
   connection: {
    connection_id: body.connection_id, owner_user_id: "alice", name: "selected", kind: "manual_remote", endpoint: "https://fixture.invalid",
    product_id: "product", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active",
    credential_configured: true, configuration_sharing_allowed: true, local_device_allowed: true, created_at: "", updated_at: "",
    credential_ref: "fixture", engine_api_version: "1", client_sdk_version: "1", endpoint_policy: "verified_https",
    principal_scope: "user", engine_subject: "alice", transport_key_revision: "1",
   },
  };
  const unexpected = vi.fn((): never => { throw new Error("The route must not create a Runtime or dial a channel"); });
  const host = new ReverseDeviceHost({
   vault: { reserveReverseDevice: unexpected, saveReverseDeviceEndpoint: unexpected }, getScope: unexpected,
   resolveContext: () => context, verifyTarget: unexpected, assertContext: () => {}, resolveDevice: unexpected,
   signProductToken: unexpected, createDevice: unexpected,
  });
  const handler = createDeviceHostSelectionHandler(() => ({ reverseDevices: host }));
  const request = Object.assign(new EventEmitter(), { body, headers: {} });
  const reply = new Reply();
  try {
   await handler(request as unknown as Request, reply as unknown as Response, () => {});
   expect(reply.headers.get("content-type")).toBe("application/x-ndjson");
   expect(reply.chunks.map(line => JSON.parse(line))).toContainEqual({ state: "error", code: "DEVICE_NOT_AVAILABLE", retryable: false });
   expect(unexpected).not.toHaveBeenCalled();
  } finally { await host.close(); }
 });
 it("does not subscribe when the HTTP client disconnects during authentication", async () => {
  const s=subscription();
  const handler = createDeviceHostSelectionHandler(() => ({ reverseDevices: { observe: s.observe } } as unknown as Pick<ReturnType<typeof engineBackendServices>, "reverseDevices">));
  let authenticated!: () => void;
  const authGate = new Promise<void>(resolve => { authenticated = resolve; });
  let entered!: (request: { closed: Promise<unknown> }) => void;
  const authenticating = new Promise<{ closed: Promise<unknown> }>(resolve => { entered = resolve; });
  let handled!: () => void;
  const handledRequest = new Promise<void>(resolve => { handled = resolve; });
  const app = express();
  app.use(express.json());
  app.post("/selection", (_req, res, next) => {
   entered({ closed: once(res, "close") });
   void authGate.then(() => next());
  }, async (req, res, next) => {
   try { await handler(req, res, next); } finally { handled(); }
  });
  const server = createServer(app).listen(0, "127.0.0.1");
  try {
   await once(server, "listening");
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
   const client = request({ hostname: "127.0.0.1", port: address.port, path: "/selection", method: "POST", headers: { "Content-Type": "application/json" } });
   client.on("error", () => {});
   client.end(JSON.stringify({ window_id: "w", selection_revision: "1", connection_id: "a" }));
   const { closed } = await authenticating;
   client.destroy();
   await closed;
   authenticated();
   await handledRequest;
   expect(s.observe).not.toHaveBeenCalled();
  } finally {
   authenticated();
   server.closeAllConnections();
   await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
 });
 it("sends a blank heartbeat while the channel is pending and stops on response close", async () => {
  vi.useFakeTimers();
  try {
   const close = vi.fn(async () => {});
   const observe = vi.fn((_principal, _input, _auth, send: (frame: DeviceHostSelectionFrame) => void) => {
    send({ state: "connecting" });
    return { ready: new Promise<void>(() => {}), closed: new Promise<void>(() => {}), close };
   });
   const handler = createDeviceHostSelectionHandler(() => ({ reverseDevices: { observe } } as unknown as Pick<ReturnType<typeof engineBackendServices>, "reverseDevices">));
   const req = Object.assign(new EventEmitter(), { body: { window_id: "w", selection_revision: "1", connection_id: "a" }, headers: {} });
   const res = new Reply();
   const pending = handler(req as unknown as Request, res as unknown as Response, () => {});
   vi.advanceTimersByTime(15_000);
   expect(res.chunks).toEqual(['{"state":"connecting"}\n', "\n"]);
   res.destroy();
   await pending;
   vi.advanceTimersByTime(15_000);
   expect(res.chunks).toHaveLength(2);
   expect(close).toHaveBeenCalledOnce();
   expect(vi.getTimerCount()).toBe(0);
  } finally {
   vi.useRealTimers();
  }
 });
 it("returns a classified rejection the client can decode from a non-OK response",async()=>{
  const observe=vi.fn(()=>{throw Object.assign(new Error("private diagnostic"),{code:"ENGINE_CONTEXT_STALE",status:409});});
  const handler=createDeviceHostSelectionHandler(() => ({ reverseDevices: { observe } } as unknown as Pick<ReturnType<typeof engineBackendServices>, "reverseDevices">));
  const req=Object.assign(new EventEmitter(),{body,headers:{}});const res=new Reply();
  await handler(req as unknown as Request,res as unknown as Response,()=>{});
  const response=new Response(res.chunks.join(""),{status:res.code,headers:Object.fromEntries(res.headers)});
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({state:"error",code:"ENGINE_CONTEXT_STALE",retryable:false});
 });
 it("rejects client-supplied owner/credential fields before subscribing",async()=>{
  const s=subscription();const handler=createDeviceHostSelectionHandler(() => ({ reverseDevices: { observe: s.observe } } as unknown as Pick<ReturnType<typeof engineBackendServices>, "reverseDevices">));
  const req=Object.assign(new EventEmitter(),{body:{window_id:"w",selection_revision:"1",connection_id:"a",owner_user_id:"victim"},headers:{}});const res=new Reply();
  await handler(req as unknown as Request,res as unknown as Response,()=>{});expect(s.observe).not.toHaveBeenCalled();expect(res.code).toBe(400);expect(res.writableEnded).toBe(true);
 });
 it("accepts a subscription without window headers and still names the connection",async()=>{
  // Nothing selects an Engine any more, so a caller that omits the window fields is not refused.
  const s=subscription();const handler=createDeviceHostSelectionHandler(() => ({ reverseDevices: { observe: s.observe } } as unknown as Pick<ReturnType<typeof engineBackendServices>, "reverseDevices">));
  const req=Object.assign(new EventEmitter(),{body:{connection_id:"a"},headers:{}});const res=new Reply();
  const pending=handler(req as unknown as Request,res as unknown as Response,()=>{});
  await Promise.resolve();
  expect(s.observe).toHaveBeenCalledWith(expect.objectContaining({owner_user_id:"alice"}),{connection_id:"a"},expect.any(Function),expect.any(Function));
  s.resolveReady();await Promise.resolve();req.emit("aborted");await pending;
 });
 it("ends the stream with the channel's classified state when no channel exists, and opens nothing else",async()=>{
  // A status stream never opens a channel. A connection without one reports that fact as a frame: the response
  // has already opened with 200 by then, which is how a stream reports a state learned after it started.
  const close=vi.fn(async()=>{});
  const observe=vi.fn((_principal,_input,_auth,send:(frame:DeviceHostSelectionFrame)=>void)=>{send({state:"error",code:"DEVICE_NOT_AVAILABLE",retryable:false});return{ready:Promise.reject(Object.assign(new Error("none"),{code:"DEVICE_NOT_AVAILABLE",status:409})),closed:Promise.resolve(),close};});
  const handler=createDeviceHostSelectionHandler(() => ({ reverseDevices: { observe } } as unknown as Pick<ReturnType<typeof engineBackendServices>, "reverseDevices">));
  const req=Object.assign(new EventEmitter(),{body:{connection_id:"a"},headers:{}});const res=new Reply();
  await handler(req as unknown as Request,res as unknown as Response,()=>{});
  expect(observe).toHaveBeenCalledOnce();
  // The host publishes the state as a frame and the route repeats it when the subscription ends; every frame
  // carries the same classified state and nothing else.
  const frames=res.chunks.filter(line=>line.trim()).map(line=>JSON.parse(line) as DeviceHostSelectionFrame);
  expect(frames.length).toBeGreaterThanOrEqual(1);
  expect(frames.every(frame=>frame.state==="error"&&frame.code==="DEVICE_NOT_AVAILABLE"&&frame.retryable===false)).toBe(true);
  expect(JSON.stringify(res.chunks)).not.toMatch(/dep_|credential|token/);
  expect(res.writableEnded).toBe(true);expect(close).toHaveBeenCalledOnce();
 });
});
