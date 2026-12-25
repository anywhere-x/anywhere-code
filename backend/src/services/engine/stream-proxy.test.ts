import { EventEmitter } from "node:events";
import type { Response } from "express";
import { AGENT_STREAM_LIMITS, EngineError, ProtocolError } from "@anywhere-x/engine-sdk";
import { beforeEach, expect, it, vi } from "vitest";

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("./connection", () => ({ getClient: () => ({ streamSessionUpdates: open }) }));
import { proxySessionUpdates } from "./stream-proxy";

class Downstream extends EventEmitter {
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  writable = true;
  statusCode = 0;
  chunks: string[] = [];
  body: unknown;
  blocked = false;
  failWrite = false;
  writeHead(status: number) { this.headersSent = true; this.statusCode = status; }
  status(status: number) { this.statusCode = status; return this; }
  json(body: unknown) { this.headersSent = true; this.body = body; this.end(); return this; }
  write(chunk: string) {
    if (this.failWrite) throw new Error("write failed");
    this.chunks.push(chunk);
    return !this.blocked;
  }
  destroy() { this.destroyed = true; this.writable = false; this.emit("close"); return this; }
  end() { this.writableEnded = true; }
}

function upstream(events: object[], failure?: unknown) {
  const acknowledge = vi.fn();
  const close = vi.fn(async () => {});
  open.mockResolvedValue({ acknowledge, close, lastEventId: () => "batch-tail-must-not-be-used", events: (async function* () {
    for (const event of events) yield event;
    if (failure) throw failure;
  })() });
  return { acknowledge, close };
}
function forward(res: Downstream) {
  return proxySessionUpdates(res as unknown as Response, "s", "cursor-0", "owner", "m");
}
const preview = { event: "live_snapshot", data: { items: [] } };
const update = { event: "update", id: "cursor-1", data: { upsert_items: [] } };
const revoked = 'event: closed\ndata: {"reason":"access_revoked"}\n\n';

beforeEach(() => { open.mockReset(); });

it("forwards only committed cursors and acknowledges the original event objects", async () => {
  const events = [
    preview,
    update,
    { event: "live_remove", data: { item_ids: ["preview"] } },
    { ...update, id: "cursor-2" },
    { event: "closed", data: { reason: "access_revoked" } },
  ];
  const { acknowledge, close } = upstream(events);
  const res = new Downstream();
  await forward(res);
  expect(open).toHaveBeenCalledExactlyOnceWith("s", "cursor-0", { signal: expect.any(AbortSignal), agent_id: "m" });
  expect(res.chunks.map(chunk => chunk.match(/^id: (.+)/)?.[1])).toEqual([undefined, "cursor-1", undefined, "cursor-2", undefined]);
  expect(res.chunks.at(-1)).toBe(revoked);
  expect(res.chunks.join("")).not.toContain("batch-tail");
  expect(acknowledge).toHaveBeenCalledTimes(events.length);
  events.forEach((event, index) => expect(acknowledge.mock.calls[index]?.[0]).toBe(event));
  expect(close).toHaveBeenCalledOnce();
});

it.each(["drain", "close"])("backpressure acknowledges only after drain, never after %s closes the client", async outcome => {
  const { acknowledge, close } = upstream([update]);
  const res = new Downstream(); res.blocked = true;
  const waiting = new Promise<void>(resolve => {
    res.on("newListener", event => { if (event === "drain") queueMicrotask(resolve); });
  });
  const pending = forward(res);
  await waiting;
  expect(acknowledge).not.toHaveBeenCalled();
  if (outcome === "close") { res.destroyed = true; res.writable = false; }
  res.emit(outcome);
  await pending;
  expect(acknowledge).toHaveBeenCalledTimes(outcome === "drain" ? 1 : 0);
  expect(close).toHaveBeenCalledOnce();
});

it("a blocked downstream times out, destroys the socket, and never acknowledges or writes another frame", async () => {
  vi.useFakeTimers();
  const { acknowledge, close } = upstream([update, { ...update, id: "cursor-2" }]);
  const res = new Downstream(); res.blocked = true;
  const waiting = new Promise<void>(resolve => {
    res.on("newListener", event => { if (event === "drain") void Promise.resolve().then(resolve); });
  });
  try {
    const pending = forward(res);
    await waiting;
    expect(acknowledge).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(AGENT_STREAM_LIMITS.write_timeout_s * 1000);
    await pending;
    expect(res.destroyed).toBe(true);
    expect(acknowledge).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(res.chunks).toHaveLength(1);
    expect(res.listenerCount("drain")).toBe(0);
    expect(res.listenerCount("close")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("a throwing downstream write never acknowledges the frame", async () => {
  const { acknowledge } = upstream([update]);
  const res = new Downstream(); res.failWrite = true;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try { await forward(res); expect(acknowledge).not.toHaveBeenCalled(); }
  finally { warn.mockRestore(); }
});

it("does not send 200 before upstream establishment and preserves structured nonretryable rejection", async () => {
  const res = new Downstream();
  let reject!: (error: unknown) => void;
  open.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
  const pending = forward(res);
  expect(res.headersSent).toBe(false);
  reject(new EngineError("FORBIDDEN", "permission changed", 403, { retryable: false }));
  await pending;
  expect(res.statusCode).toBe(403);
  expect(res.body).toEqual({ error: { code: "FORBIDDEN", message: "permission changed", status: 403, retryable: false } });
  expect(res.chunks).toEqual([]);
});

it.each([
  { error: new EngineError("DEVICE_UNAVAILABLE", "temporary", 503, { retryable: true }), ending: [] },
  { error: new EngineError("FORBIDDEN", "revoked", 403, { retryable: false }), ending: [revoked] },
  { error: new ProtocolError("invalid frame"), ending: [] },
])("ends the stream after an upstream failure ($error.name)", async ({ error, ending }) => {
  const { acknowledge, close } = upstream([preview], error);
  const res = new Downstream();
  await forward(res);
  expect(res.statusCode).toBe(200);
  expect(res.chunks).toEqual(['event: live_snapshot\ndata: {"items":[]}\n\n', ...ending]);
  expect(res.writableEnded).toBe(true);
  expect(acknowledge).toHaveBeenCalledExactlyOnceWith(preview);
  expect(close).toHaveBeenCalledOnce();
});

it("upstream authentication stays a permanent 502 and never challenges product login", async () => {
  open.mockRejectedValue(new EngineError("UNAUTHORIZED", "product proof rejected", 401, { retryable: false }));
  const res = new Downstream();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try { await forward(res); } finally { warn.mockRestore(); }
  expect(res.statusCode).toBe(502);
  expect(res.body).toEqual({ error: { status: 502, code: "UNAUTHORIZED", message: "product proof rejected", retryable: false } });
});

it("upstream close diagnostics never log the error payload", async () => {
  const { close } = upstream([update]);
  close.mockRejectedValueOnce(new Error("PRIVATE_UPSTREAM_DETAIL"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await forward(new Downstream());
    expect(warn.mock.calls).toEqual([["[stream-proxy] failed to close the upstream event stream"]]);
  } finally { warn.mockRestore(); }
});

it("revocation before the first frame closes without advancing the cursor", async () => {
  const { acknowledge, close } = upstream([], new EngineError("FORBIDDEN", "revoked", 403, { retryable: false }));
  const res = new Downstream();
  await forward(res);
  expect(res.chunks).toEqual([revoked]);
  expect(acknowledge).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
