import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, output: vi.fn(), status: vi.fn(), close: vi.fn(), factory: vi.fn() }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../middleware/auth", () => ({ resolveRequestUserId: () => "alice" }));
vi.mock("../services/device-runtime-client", () => ({
  connectProductDevice: (...args: unknown[]) => state.factory(...args),
  connectTerminalDevice: (row: { device_id: string; owner_user_id: string; root: string; id: string }) => state.factory(row.device_id, row.owner_user_id, row.root, { authorizationContextId: row.id }),
  forgetTerminalDevice: vi.fn(),
}));
import router from "./terminals";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function deadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Stream event did not arrive while the connection remained open")), 3000); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
function output(text: string, next: number) {
  return { event: "output", data_base64: Buffer.from(text).toString("base64"), next_offset: next };
}
function frames(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  return { reader, async next(): Promise<Record<string, unknown>> {
    while (!pending.includes("\n\n")) {
      const chunk = await deadline(reader.read());
      if (chunk.done) throw new Error("SSE response ended before the expected frame");
      pending += decoder.decode(chunk.value, { stream: true });
    }
    const split = pending.indexOf("\n\n");
    const frame = pending.slice(0, split); pending = pending.slice(split + 2);
    return JSON.parse(frame.split("\n").find(line => line.startsWith("data: "))!.slice(6));
  } };
}

let server: Server;
let origin: string;
const clients: AbortController[] = [];
function post(body: unknown, controller = new AbortController()) {
  clients.push(controller);
  return fetch(`${origin}/output`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: controller.signal });
}
beforeEach(async () => {
  vi.clearAllMocks();
  state.status.mockReset(); state.status.mockResolvedValue({ terminal_id: "runtime", state: "running", cols: 80, rows: 24 });
  state.factory.mockReturnValue({ terminalOutput: (...args: unknown[]) => state.output(...args), terminalStatus: state.status, terminalClose: state.close });

  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL);
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,workspaces,created_at,updated_at) VALUES ('s','a','alice','[]','now','now')").run();
  state.db.prepare("INSERT INTO terminals(id,owner_user_id,session_id,device_id,stable_device_id,runtime_instance_id,runtime_terminal_id,root,state,created_at,updated_at) VALUES ('tab','alice','s','local','stable-local','runtime-instance','runtime','/tmp','running','now','now')").run();
  server = express().use(express.json(), router).listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const controller of clients.splice(0)) controller.abort();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  state.db.close();
});

describe("terminal output through a real persistent HTTP connection", () => {
  it("delivers successive frames before stream end, does not abort on POST body completion, and cleans observation on disconnect without closing PTY", async () => {
    const second = gate(), finished = gate();
    let deviceSignal!: AbortSignal;
    let cleaned = false;
    state.output.mockImplementation(async function* (id: string, offset: number, options: { follow: boolean; signal: AbortSignal; onEstablished(): void }) {
      expect(id).toBe("runtime"); expect(offset).toBe(0); expect(options.follow).toBe(true);
      options.onEstablished();
      deviceSignal = options.signal;
      const cancel = () => second.resolve();
      options.signal.addEventListener("abort", cancel, { once: true });
      try {
        yield output("first", 5);
        await second.promise;
        if (options.signal.aborted) return;
        yield output("second", 11);
        await new Promise<void>(resolve => {
          if (options.signal.aborted) resolve(); else options.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      } finally {
        options.signal.removeEventListener("abort", cancel);
        cleaned = true; finished.resolve();
      }
    });
    const controller = new AbortController();
    const response = await deadline(post({ terminal_id: "tab", offset: 0, follow: true }, controller));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const stream = frames(response);
    expect(await stream.next()).toEqual(output("first", 5));
    // fetch received response headers/data, so its finite POST body is already fully sent. The observation stays live.
    expect(deviceSignal.aborted).toBe(false); expect(cleaned).toBe(false);
    second.resolve();
    expect(await stream.next()).toEqual(output("second", 11));
    expect(state.output).toHaveBeenCalledTimes(1);
    expect(cleaned).toBe(false); expect(deviceSignal.aborted).toBe(false);
    controller.abort();
    await deadline(finished.promise);
    expect(deviceSignal.aborted).toBe(true); expect(cleaned).toBe(true);
    expect(state.close).not.toHaveBeenCalled();
    expect(state.db.prepare("SELECT state FROM terminals WHERE id='tab'").get()).toEqual({ state: "running" });
    stream.reader.releaseLock();
  });

  it("relays an end frame and commits the device's terminal state", async () => {
    state.output.mockImplementation(async function* (_id: string, _offset: number, options: { onEstablished(): void }) {
      options.onEstablished();
      yield output("done", 4);
      yield { event: "end", state: "exited", reason: "process_exited", exit_code: 0 };
    });
    const response = await post({ terminal_id: "tab", offset: 0, follow: true });
    const stream = frames(response);
    expect(await stream.next()).toEqual(output("done", 4));
    expect(await stream.next()).toMatchObject({ event: "end", state: "exited", exit_code: 0 });
    expect(await deadline(stream.reader.read())).toMatchObject({ done: true });
    expect(state.db.prepare("SELECT state FROM terminals WHERE id='tab'").get()).toEqual({ state: "exited" });
    expect(state.close).not.toHaveBeenCalled(); stream.reader.releaseLock();
  });

  it("returns structured 404 before SSE headers when the observation itself rejects the terminal", async () => {
    state.output.mockImplementation(() => ({ [Symbol.asyncIterator]: () => ({ next: async () => {
      throw Object.assign(new Error("terminal was not found"), { code: "TERMINAL_NOT_FOUND" });
    } }) }));
    const response = await post({ terminal_id: "tab", offset: 0, follow: true });
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toMatchObject({ code: "TERMINAL_NOT_FOUND" });
    expect(state.db.prepare("SELECT state FROM terminals WHERE id='tab'").get()).toEqual({ state: "lost" });
    expect(state.close).not.toHaveBeenCalled();
  });

  it("flushes ready headers for an idle PTY before any output, then cancels its waiting iterator", async () => {
    const entered = gate(), finished = gate();
    let signal!: AbortSignal;
    state.output.mockImplementation(async function* (_id: string, _offset: number, options: { signal: AbortSignal; onEstablished(): void }) {
      signal = options.signal;
      try {
        options.onEstablished();
        entered.resolve();
        await new Promise<void>(resolve => {
          if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield output("", 0);
      } finally { finished.resolve(); }
    });
    const controller = new AbortController();
    const response = await deadline(post({ terminal_id: "tab", follow: true }, controller));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    await deadline(entered.promise);
    expect(state.status).not.toHaveBeenCalled();
    expect(signal.aborted).toBe(false);
    controller.abort(); await deadline(finished.promise);
    expect(signal.aborted).toBe(true); expect(state.close).not.toHaveBeenCalled();
    expect(state.db.prepare("SELECT state FROM terminals WHERE id='tab'").get()).toEqual({ state: "running" });
  });

  it("preserves structured missing-terminal errors for snapshot readers", async () => {
    state.output.mockImplementation(() => ({ [Symbol.asyncIterator]: () => ({ next: async () => {
      throw Object.assign(new Error("terminal was not found"), { code: "TERMINAL_NOT_FOUND" });
    } }) }));
    const response = await post({ terminal_id: "tab", offset: 0 });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "TERMINAL_NOT_FOUND" });
    expect(state.status).not.toHaveBeenCalled();
    expect(state.db.prepare("SELECT state FROM terminals WHERE id='tab'").get()).toEqual({ state: "lost" });
  });

  it.each(["true", 1, null, {}])("rejects nonboolean follow=%j without starting a device observation", async follow => {
    const response = await post({ terminal_id: "tab", offset: 0, follow });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(state.output).not.toHaveBeenCalled(); expect(state.close).not.toHaveBeenCalled();
  });
});
