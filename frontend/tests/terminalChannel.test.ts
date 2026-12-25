import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { TerminalChannel, TerminalRequestError, clearTerminalInputBlock, readTerminalFrames, type TerminalChannelOptions, type TerminalInputBlock } from "../src/composables/terminalChannel";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";

function options(fetcher: TerminalChannelOptions["fetcher"], patch: Partial<TerminalChannelOptions> = {}): TerminalChannelOptions {
  return { fetcher, terminalId: "t1", write() {}, missing() {}, ended() {}, error(error) { throw error; }, ...patch };
}
for (const callId of [undefined, " call/设备:original "]) {
  test(`process identity survives retry and pause/resume with exact request bodies: ${JSON.stringify(callId)}`, async () => {
    const requests: Array<[string, unknown]> = [], signals: AbortSignal[] = [];
    const output: unknown[] = [], errors: Error[] = [];
    let pausedStream!: ReadableStreamDefaultController<Uint8Array>;
    let secondOutput!: () => void;
    const received = new Promise<void>(resolve => { secondOutput = resolve; });
    let ended = 0;
    const channel = new TerminalChannel(options(async (url, init) => {
      requests.push([url, JSON.parse(String(init?.body))]);
      signals.push(init!.signal!);
      if (requests.length === 1) return new Response(frame({ type: "log", data: "abc", next_offset: 3 }) + frame({ type: "error", code: "PERMISSION_DENIED" }));
      if (requests.length === 2) return new Response(new ReadableStream({ start(controller) {
        pausedStream = controller;
        controller.enqueue(new TextEncoder().encode(frame({ type: "log", data: "def", next_offset: 6 })));
      } }));
      return new Response(frame({ type: "log", data: "ghi", next_offset: 9 }) + frame({ type: "end", reason: "exited" }));
    }, {
      terminalId: undefined,
      process: { sessionId: "product-session", agentId: "child-owner", processId: "shared-process", ...(callId === undefined ? {} : { callId }) },
      write: data => { output.push(data); if (output.length === 2) secondOutput(); },
      error: error => errors.push(error), ended: () => ended++,
    }));
    try {
      await channel.start();
      assert.deepEqual(errors.map(error => error.message), ["PERMISSION_DENIED"]);
      assert.equal(channel.disposed, false);
      const retry = channel.start();
      await received;
      channel.pause();
      assert.equal(signals[1].aborted, true);
      const resumed = channel.start();
      pausedStream.enqueue(new TextEncoder().encode(frame({ type: "log", data: "stale", next_offset: 999 })));
      pausedStream.close();
      await Promise.all([retry, resumed]);
      assert.deepEqual(requests, [0, 3, 6].map(offset => ["/api/sessions/processes/log", {
        session_id: "product-session", agent_id: "child-owner", process_id: "shared-process",
        ...(callId === undefined ? {} : { call_id: callId }), offset,
      }]));
      assert.deepEqual(output, ["abc", "def", "ghi"]);
      assert.equal(ended, 1);
      assert.equal(errors.length, 1);
    } finally { channel.dispose(); }
  });
}

function frame(event: unknown): string { return `data: ${JSON.stringify(event)}\n\n`; }

for (const data of ["设备🙂", ""]) {
  test(`process gaps include empty frames and preserve UTF-8 byte cursors: ${JSON.stringify(data)}`, async () => {
    const offsets: number[] = [], output: unknown[] = [], gaps: unknown[] = [], errors: Error[] = [];
    const base = 16 * 1024 * 1024;
    const next = base + new TextEncoder().encode(data).length;
    const channel = new TerminalChannel(options(async (_url, init) => {
      offsets.push(JSON.parse(String(init?.body)).offset);
      return new Response(offsets.length === 1
        ? frame({ type: "log", data, base_offset: base, next_offset: next }) + frame({ type: "error", code: "DEVICE_UNREACHABLE", detail: "设备暂时断开" })
        : frame({ type: "log", data: "续", base_offset: next, next_offset: next + 3 }) + frame({ type: "end", reason: "exited" }));
    }, {
      terminalId: undefined, process: { sessionId: "s", agentId: "a", processId: "p", callId: " call/设备 " },
      write: value => output.push(value), truncated: gap => gaps.push(gap), error: error => errors.push(error),
    }));
    try {
      await channel.start();
      await channel.start();
      assert.deepEqual(offsets, [0, next]);
      assert.deepEqual(output, [data, "续"]);
      assert.deepEqual(gaps, [{ from: 0, to: base }]);
      assert.ok(errors[0] instanceof TerminalRequestError);
      assert.equal((errors[0] as TerminalRequestError).code, "DEVICE_UNREACHABLE");
      assert.equal(errors[0].message, "设备暂时断开");
    } finally { channel.dispose(); }
  });
}

for (const detail of ["Original stream is gone; reopen from zero", "File is missing", "Requested file range is unavailable"]) {
  test(`PROCESS_LOG_UNAVAILABLE preserves opaque detail and never retries automatically: ${detail}`, async () => {
    let calls = 0;
    const errors: Error[] = [];
    const channel = new TerminalChannel(options(async () => {
      calls++;
      return new Response(frame({ type: "error", code: "PROCESS_LOG_UNAVAILABLE", detail }));
    }, { terminalId: undefined, process: { sessionId: "s", agentId: "a", processId: "p" }, error: error => errors.push(error) }));
    try {
      await channel.start();
      assert.equal(calls, 1);
      assert.equal(errors.length, 1);
      assert.equal(errors[0].message, detail);
      assert.equal((errors[0] as TerminalRequestError).code, "PROCESS_LOG_UNAVAILABLE");
    } finally { channel.dispose(); }
  });
}

test("an interrupted file snapshot cannot reconnect using its physical cursor", async () => {
  const offsets: number[] = [], errors: Error[] = [];
  let snapshots = 0;
  const channel = new TerminalChannel(options(async (_url, init) => {
    offsets.push(JSON.parse(String(init?.body)).offset);
    return new Response(offsets.length === 1
      ? frame({ type: "log", data: "设备🙂", base_offset: 0, next_offset: 10, mode: "file_snapshot" })
      : frame({ type: "end", reason: "exited" }));
  }, { terminalId: undefined, process: { sessionId: "s", agentId: "a", processId: "p" },
    snapshot: () => snapshots++, error: error => errors.push(error) }));
  try {
    await channel.start();
    assert.deepEqual(offsets, [0]);
    assert.equal(snapshots, 1);
    assert.equal((errors[0] as TerminalRequestError)?.code, "PROCESS_LOG_UNAVAILABLE");
    await channel.start();
    assert.deepEqual(offsets, [0], "a new physical observation always needs explicit offset-zero replay");
  } finally { channel.dispose(); }
});

test("pausing a file snapshot rejects late frames and requires a fresh zero-offset channel", async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>, received!: () => void;
  const ready = new Promise<void>(resolve => { received = resolve; });
  const offsets: number[] = [], output: unknown[] = [], errors: Error[] = [];
  const channel = new TerminalChannel(options(async (_url, init) => {
    offsets.push(JSON.parse(String(init?.body)).offset);
    if (offsets.length > 1) return new Response(frame({ type: "end", reason: "exited" }));
    return new Response(new ReadableStream({ start(controller) {
      stream = controller;
      controller.enqueue(new TextEncoder().encode(frame({ type: "log", data: "abc", base_offset: 0, next_offset: 3, mode: "file_snapshot" })));
    } }));
  }, { terminalId: undefined, process: { sessionId: "s", agentId: "a", processId: "p" },
    write: data => { output.push(data); received(); }, error: error => errors.push(error) }));
  try {
    const observing = channel.start(); await ready;
    channel.pause();
    await channel.start();
    stream.enqueue(new TextEncoder().encode(frame({ type: "log", data: "stale", next_offset: 999, mode: "file_snapshot" })));
    stream.close(); await observing;
    assert.deepEqual(offsets, [0]);
    assert.deepEqual(output, ["abc"]);
    assert.equal((errors[0] as TerminalRequestError)?.code, "PROCESS_LOG_UNAVAILABLE");
  } finally { channel.dispose(); }
});

test("ordinary process reconnect after EOF retains its absolute cursor and exact call identity", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: unknown[] = [], output: unknown[] = [];
  let wrote!: () => void;
  const ready = new Promise<void>(resolve => { wrote = resolve; });
  const channel = new TerminalChannel(options(async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return new Response(requests.length === 1
      ? frame({ type: "log", data: "设备🙂", base_offset: 1024, next_offset: 1034 })
      : frame({ type: "log", data: "续", base_offset: 1034, next_offset: 1037 }) + frame({ type: "end", reason: "exited" }));
  }, { terminalId: undefined, process: { sessionId: "s", agentId: "a", processId: "p", callId: " original " },
    write: value => { output.push(value); wrote(); } }));
  try {
    const observing = channel.start(); await ready;
    // Drain the finite reader completion so the production reconnect guard owns the timer.
    for (let n = 0; n < 12; n++) await Promise.resolve();
    assert.equal(requests.length, 1);
    t.mock.timers.tick(1000); await observing;
    assert.deepEqual(requests, [0, 1034].map(offset => ({ session_id: "s", agent_id: "a", process_id: "p", call_id: " original ", offset })));
    assert.deepEqual(output, ["设备🙂", "续"]);
  } finally { channel.dispose(); }
});

test("a file snapshot transport failure stops without a physical-offset reconnect", async () => {
  const offsets: number[] = [], errors: Error[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>, wrote!: () => void;
  const ready = new Promise<void>(resolve => { wrote = resolve; });
  const channel = new TerminalChannel(options(async (_url, init) => {
    offsets.push(JSON.parse(String(init?.body)).offset);
    return new Response(new ReadableStream({ start(controller) {
      stream = controller;
      controller.enqueue(new TextEncoder().encode(frame({ type: "log", data: "abc", base_offset: 0, next_offset: 3, mode: "file_snapshot" })));
    } }));
  }, { terminalId: undefined, process: { sessionId: "s", agentId: "a", processId: "p" }, write: () => wrote(), error: error => errors.push(error) }));
  try {
    const observing = channel.start(); await ready;
    stream.error(new Error("transport interrupted")); await observing;
    assert.deepEqual(offsets, [0]);
    assert.equal((errors[0] as TerminalRequestError)?.code, "PROCESS_LOG_UNAVAILABLE");
    assert.equal(errors[0].message, "transport interrupted");
  } finally { channel.dispose(); }
});

test("a file snapshot cannot be appended to an already consumed original-stream offset", async () => {
  const offsets: number[] = [], output: unknown[] = [], errors: Error[] = [];
  const channel = new TerminalChannel(options(async (_url, init) => {
    offsets.push(JSON.parse(String(init?.body)).offset);
    return new Response(offsets.length === 1
      ? frame({ type: "log", data: "original", next_offset: 8 }) + frame({ type: "error", code: "DEVICE_UNREACHABLE" })
      : frame({ type: "log", data: "physical", base_offset: 0, next_offset: 8, mode: "file_snapshot" }) + frame({ type: "end", reason: "exited" }));
  }, { terminalId: undefined, process: { sessionId: "s", agentId: "a", processId: "p" }, write: value => output.push(value), error: error => errors.push(error) }));
  try {
    await channel.start(); await channel.start();
    assert.deepEqual(offsets, [0, 8]);
    assert.deepEqual(output, ["original"]);
    assert.equal((errors[1] as TerminalRequestError)?.code, "PROCESS_LOG_UNAVAILABLE");
  } finally { channel.dispose(); }
});

test("SSE preserves split frames and UTF-8 codepoints", async () => {
  const bytes = new TextEncoder().encode(frame({ type: "log", data: "设备终端🙂", next_offset: 22 }));
  const stream = new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); controller.close(); } });
  const events: unknown[] = [];
  await readTerminalFrames(new Response(stream), event => events.push(event));
  assert.deepEqual(events, [{ type: "log", data: "设备终端🙂", next_offset: 22 }]);
});

test("SSE handles large split history frames, CRLF boundaries and heartbeats in one stream", async () => {
  const event = { event: "output", data_base64: "YQ==".repeat(256 * 1024), next_offset: 1024 * 1024 };
  const bytes = new TextEncoder().encode(": keep-alive\r\n\r\n" + frame(event).replaceAll("\n", "\r\n") + ": keep-alive\n\n" + frame({ event: "end", state: "closed" }));
  let cursor = 0;
  const stream = new ReadableStream({ pull(controller) {
    if (cursor >= bytes.length) { controller.close(); return; }
    const end = Math.min(cursor + 1023, bytes.length);
    controller.enqueue(bytes.subarray(cursor, end)); cursor = end;
  } });
  const received: unknown[] = [];
  await readTerminalFrames(new Response(stream), value => received.push(value));
  assert.deepEqual(received, [event, { event: "end", state: "closed" }]);
});

type InputRequest = { terminal_id: string; input_id: string; data_base64: string };

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}
function terminalInput(url: string, init?: RequestInit, expectedId = "t1"): InputRequest {
  assert.equal(url, "/api/terminals/input");
  assert.equal(init?.method, "POST");
  const body: InputRequest = JSON.parse(String(init?.body));
  assert.equal(body.terminal_id, expectedId);
  assert.ok(body.input_id);
  assert.ok(body.data_base64);
  return body;
}
function inputAcknowledgement(input: InputRequest) {
  return { terminal_id: "runtime-pty-id", input_id: input.input_id, accepted: true, duplicate: false };
}
function inputText(input: InputRequest): string {
  return Buffer.from(input.data_base64, "base64").toString("utf8");
}

test("PTY sends the first input immediately, drains the receipt body and merges the backlog", async () => {
  const sent: InputRequest[] = [];
  const reading = deferred<void>();
  let firstBody!: ReadableStreamDefaultController<Uint8Array>;
  const firstResponse = new Response(new ReadableStream<Uint8Array>({
    start(controller) { firstBody = controller; },
    pull() { reading.resolve(); },
  }, { highWaterMark: 0 }));
  const channel = new TerminalChannel(options(async (url, init) => {
    const input = terminalInput(url, init);
    sent.push(input);
    return sent.length === 1 ? firstResponse : Response.json(inputAcknowledgement(input));
  }));
  try {
    await channel.send("");
    assert.equal(sent.length, 0, "empty input is a no-op");
    const first = channel.send("a");
    assert.deepEqual(sent.map(inputText), ["a"], "idle input starts in the caller's turn");
    const b = channel.send("b"), unicode = channel.send("界🙂"), enter = channel.send("\r");
    await reading.promise;
    assert.equal(firstResponse.bodyUsed, true);
    assert.deepEqual(sent.map(inputText), ["a"], "response headers alone do not advance the queue");
    firstBody.enqueue(new TextEncoder().encode(JSON.stringify(inputAcknowledgement(sent[0]))));
    firstBody.close();
    await first;
    assert.deepEqual(sent.map(inputText), ["a", "b界🙂\r"], "a confirmed batch immediately starts accumulated input");
    await Promise.all([b, unicode, enter]);
    assert.notEqual(sent[0].input_id, sent[1].input_id);
  } finally { channel.dispose(); }
});

test("large Unicode paste, ESC sequences, Ctrl+C and Enter retain exact FIFO bytes across 64 KiB requests", async () => {
  const limit = 64 * 1024;
  const gate = deferred<void>();
  const sent: InputRequest[] = [];
  const channel = new TerminalChannel(options(async (url, init) => {
    const input = terminalInput(url, init);
    sent.push(input);
    if (sent.length === 1) await gate.promise;
    return Response.json(inputAcknowledgement(input));
  }));
  try {
    const prefix = "\x1b[200~";
    // Place a multibyte character one byte before a batch boundary.
    const paste = "x".repeat(limit - prefix.length - 1) + "🙂\u0000" + "设备🙂".repeat(256 * 1024) + "z".repeat(limit);
    const events = ["ready", prefix, paste, "\x1b[201~", "\r", "\x03", "\x1b", "续"];
    const sends = events.map(data => channel.send(data));
    assert.deepEqual(sent.map(inputText), ["ready"]);
    gate.resolve();
    await Promise.all(sends);
    const batches = sent.map(input => Buffer.from(input.data_base64, "base64"));
    assert.ok(batches.length > 2);
    assert.ok(batches.every(bytes => bytes.length > 0 && bytes.length <= limit));
    assert.equal(batches[1].length, limit - 1);
    assert.ok(batches.some(bytes => bytes.length === limit));
    const decoder = new TextDecoder("utf-8", { fatal: true });
    assert.equal(batches.map(bytes => decoder.decode(bytes)).join(""), events.join(""));
    assert.ok(Buffer.concat(batches).equals(Buffer.from(events.join(""))), "preserves exact bytes");
    assert.equal(new Set(sent.map(input => input.input_id)).size, sent.length);
  } finally { channel.dispose(); }
});

test("PTY overflow discards unsent data and allows explicit recovery only after the in-flight batch settles", async () => {
  const limit = 8 * 1024 * 1024;
  const gate = deferred<void>();
  const sent: InputRequest[] = [], blocks: TerminalInputBlock[] = [];
  const channel = new TerminalChannel(options(async (url, init) => {
    const input = terminalInput(url, init);
    sent.push(input);
    if (sent.length === 1) await gate.promise;
    return Response.json(inputAcknowledgement(input));
  }, { inputBlocked: block => blocks.push(block) }));
  try {
    const first = channel.send("a");
    const backlog = channel.send("界".repeat(Math.floor((limit - 1) / 3)));
    assert.deepEqual(blocks, []);
    // One byte of capacity remains, including the in-flight "a". This input needs two bytes.
    await channel.send("é");
    await backlog;
    assert.equal(channel.resumeInput(), false);
    await channel.send("\r");
    assert.deepEqual(sent.map(inputText), ["a"]);
    assert.deepEqual(blocks.map(block => [block.error?.code, block.canResume]), [["TERMINAL_INPUT_OVERFLOW", false]]);
    gate.resolve();
    await first;
    assert.equal(blocks[1]?.error, blocks[0].error);
    assert.equal(blocks[1].canResume, true);
    await channel.send("\r");
    assert.deepEqual(sent.map(inputText), ["a"], "settling the batch does not release the gate");
    assert.equal(channel.resumeInput(), true);
    assert.deepEqual(sent.map(inputText), ["a"], "recovery does not send any bytes");
    await channel.send("new input");
    await channel.send("x".repeat(limit + 1));
    await channel.send("\r");
    assert.deepEqual(sent.map(inputText), ["a", "new input"], "an oversized idle paste sends no prefix and blocks Enter");
    assert.equal(blocks.length, 3);
    assert.equal(blocks[2].canResume, true);
    assert.equal(channel.resumeInput(), true);
    await channel.send("after paste");
    assert.deepEqual(sent.map(inputText), ["a", "new input", "after paste"]);
  } finally { channel.dispose(); }
});

const inputFailures: Array<{ name: string; code: string; reply(input: InputRequest): Response | Promise<Response> }> = [
  { name: "HTTP rejection", code: "FORBIDDEN", reply: () => Response.json({ code: "FORBIDDEN", error: "Not allowed" }, { status: 403 }) },
  { name: "network failure", code: "TERMINAL_INPUT_UNCONFIRMED", reply: async () => { throw new TypeError("Failed to fetch"); } },
  { name: "broken response body", code: "TERMINAL_INPUT_UNCONFIRMED", reply: () => new Response(new ReadableStream({
    pull(controller) { controller.error(new Error("body interrupted")); },
  })) },
  { name: "malformed response", code: "TERMINAL_INPUT_UNCONFIRMED", reply: () => new Response("{") },
  { name: "HTTP 200 without acceptance", code: "TERMINAL_INPUT_UNCONFIRMED", reply: input => Response.json({ ...inputAcknowledgement(input), accepted: false }) },
  { name: "receipt for a different input", code: "TERMINAL_INPUT_UNCONFIRMED", reply: input => Response.json({ ...inputAcknowledgement(input), input_id: "another-id" }) },
];
for (const { name, code, reply } of inputFailures) {
  test(`PTY ${name} after a confirmed prefix blocks the next Enter until explicit recovery`, async () => {
    const gate = deferred<void>();
    const sent: InputRequest[] = [], blocks: TerminalInputBlock[] = [];
    const channel = new TerminalChannel(options(async (url, init) => {
      const input = terminalInput(url, init);
      sent.push(input);
      if (sent.length === 2) { await gate.promise; return reply(input); }
      return Response.json(inputAcknowledgement(input));
    }, { inputBlocked: block => blocks.push(block) }));
    try {
      await channel.send("command part");
      const failed = channel.send(" missing text"), rest = channel.send(" trailing text"), enter = channel.send("\r");
      gate.resolve();
      await Promise.all([failed, rest, enter]);
      assert.deepEqual(blocks.map(block => [block.error?.code, block.canResume]), [[code, true]]);
      if (code === "FORBIDDEN") assert.equal(blocks[0].error?.message, "Not allowed");
      await new Promise<void>(resolve => setImmediate(resolve));
      await channel.send("\r");
      channel.pause();
      await channel.send("still blocked");
      assert.deepEqual(sent.map(inputText), ["command part", " missing text"]);
      assert.equal(channel.resumeInput(), true);
      assert.deepEqual(sent.map(inputText), ["command part", " missing text"], "recovery does not replay anything");
      await channel.send("explicit new input");
      assert.deepEqual(sent.map(inputText), ["command part", " missing text", "explicit new input"]);
      assert.equal(new Set(sent.map(input => input.input_id)).size, 3);
      assert.equal(blocks.length, 1);
    } finally { channel.dispose(); }
  });
}

function recoveryStorage(t: TestContext) {
  const items = new Map<string, string>();
  const failures = { read: false, write: false, remove: false };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
    get length() { return items.size; },
    key(index: number) { return [...items.keys()][index] ?? null; },
    getItem(key: string) { if (failures.read) throw new Error("read failed"); return items.get(key) ?? null; },
    setItem(key: string, value: string) { if (failures.write) throw new Error("write failed"); items.set(key, value); },
    removeItem(key: string) { if (failures.remove) throw new Error("remove failed"); items.delete(key); },
  } });
  t.after(() => {
    clearUserScope();
    if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  });
  return { items, failures };
}

test("input recovery restores the exact owner, product session and PTY and stores only a fixed key", async t => {
  const { items } = recoveryStorage(t);
  // Simulate records from the same window before its document reloaded.
  const saved = 'terminal.input-block.v1."recovery-owner".["session","t1"]';
  const otherOwner = 'terminal.input-block.v1."recovery-owner-other".["session","t1"]';
  items.set(saved, "unconfirmed");
  items.set(otherOwner, "overflow");
  adoptUserScope("recovery-owner");
  const sent: InputRequest[] = [];
  const create = (sessionId: string, terminalId = "t1") => new TerminalChannel(options(async (url, init) => {
    const input = terminalInput(url, init, terminalId);
    sent.push(input);
    if (inputText(input) === "fixture partial line") {
      return Response.json({ code: "FORBIDDEN", error: "Fixture rejection detail" }, { status: 403 });
    }
    return Response.json(inputAcknowledgement(input));
  }, { terminalId, inputSessionId: sessionId, inputBlocked() {} }));
  const restored = create("session");
  assert.equal(restored.inputBlock?.error?.code, "TERMINAL_INPUT_UNCONFIRMED");
  await restored.send("\r");
  assert.deepEqual(sent, []);
  restored.dispose();
  const remounted = create("session"), sibling = create("session", "t2"), elsewhere = create("other-session");
  assert.equal(remounted.inputBlock?.canResume, true);
  await sibling.send("sibling");
  await elsewhere.send("elsewhere");
  assert.deepEqual(sent.map(inputText), ["sibling", "elsewhere"]);
  assert.equal(remounted.resumeInput(), true);
  assert.deepEqual([...items], [[otherOwner, "overflow"]]);
  await remounted.send("fixture partial line");
  assert.equal(remounted.inputBlock?.error?.message, "Fixture rejection detail");
  assert.deepEqual([...items], [[otherOwner, "overflow"], [saved, "blocked"]]);
  const reopened = create("session");
  assert.deepEqual(reopened.inputBlock, { error: undefined, canResume: true }, "server detail is never persisted");
  clearTerminalInputBlock("other-session", "t1");
  assert.equal(items.get(saved), "blocked");
  clearTerminalInputBlock("session", "t1");
  assert.equal(items.has(saved), false);
  const retired = create("session");
  assert.equal(retired.inputBlock, undefined);
  await retired.send("fixture partial line");
  adoptUserScope("recovery-owner-other");
  assert.equal(items.has(saved), false);
  assert.equal(retired.resumeInput(), false, "a stale channel cannot clear the new owner's gate");
  assert.equal(create("session").inputBlock?.error?.code, "TERMINAL_INPUT_OVERFLOW");
  clearUserScope();
  assert.deepEqual([...items], []);
});

test("input overflow survives a remount without storage and waits for the disposed channel's request", async t => {
  const { items, failures } = recoveryStorage(t);
  adoptUserScope("overflow-owner");
  failures.read = failures.write = true;
  const response = deferred<Response>(), oldCancelled = deferred<void>(), ready = deferred<void>();
  const original = new TerminalChannel(options(async () => response.promise, { inputSessionId: "session", inputBlocked() {} }));
  void original.send("prefix");
  await original.send("x".repeat(8 * 1024 * 1024 + 1));
  assert.equal(original.inputBlock?.canResume, false);
  assert.equal(items.size, 0);
  original.dispose();
  const sent: InputRequest[] = [];
  const restored = new TerminalChannel(options(async (url, init) => {
    const input = terminalInput(url, init);
    sent.push(input);
    return Response.json(inputAcknowledgement(input));
  }, { inputSessionId: "session", inputBlocked: block => { if (block.canResume) ready.resolve(); } }));
  assert.equal(restored.inputBlock?.error?.code, "TERMINAL_INPUT_OVERFLOW");
  assert.equal(restored.resumeInput(), false);
  await restored.send("\r");
  response.resolve(new Response(new ReadableStream({ cancel() { oldCancelled.resolve(); } })));
  await oldCancelled.promise;
  await ready.promise;
  await restored.send("\r");
  assert.deepEqual(sent, []);
  assert.equal(restored.resumeInput(), true);
  await restored.send("fresh");
  assert.deepEqual(sent.map(inputText), ["fresh"]);
  restored.dispose();
});

test("PTY dispose aborts the in-flight request, drops pending input and cancels a late reply", async () => {
  const response = deferred<Response>(), cancelled = deferred<void>();
  const sent: InputRequest[] = [], errors: Error[] = [];
  let signal: AbortSignal | null | undefined;
  const channel = new TerminalChannel(options(async (url, init) => {
    sent.push(terminalInput(url, init));
    signal = init?.signal;
    return response.promise;
  }, { error: error => errors.push(error) }));
  const first = channel.send("first"), queued = channel.send("second\r");
  channel.dispose();
  assert.equal(signal?.aborted, true);
  await Promise.all([first, queued, channel.send("late")]);
  response.resolve(new Response(new ReadableStream({ cancel() { cancelled.resolve(); } })));
  await cancelled.promise;
  assert.deepEqual(sent.map(inputText), ["first"]);
  assert.deepEqual(errors, []);
});

test("process observation sends exact engine ownership and streams until end", async () => {
  const requests: unknown[] = [], output: unknown[] = [];
  let ended = 0;
  const channel = new TerminalChannel(options(async (url, init) => {
    requests.push([url, JSON.parse(String(init?.body))]);
    return new Response(frame({ type: "log", data: "stream output", next_offset: 12 }) + frame({ type: "end", reason: "exited" }));
  }, { terminalId: undefined, process: { sessionId: "s", agentId: "child", processId: "p" }, write: data => output.push(data), ended: () => ended++ }));
  await channel.start();
  assert.deepEqual(requests, [["/api/sessions/processes/log", { session_id: "s", agent_id: "child", process_id: "p", offset: 0 }]]);
  assert.deepEqual(output, ["stream output"]); assert.equal(ended, 1); channel.dispose();
});

test("process error frames surface once, cancel the stream and retry at the consumed offset", async () => {
  const offsets: number[] = [], output: unknown[] = [], errors: Error[] = [];
  let ended = 0, cancelled = 0;
  const channel = new TerminalChannel(options(async (_url, init) => {
    offsets.push(JSON.parse(String(init?.body)).offset);
    if (offsets.length > 1) return new Response(frame({ type: "log", data: "def", next_offset: 6 }) + frame({ type: "end", reason: "exited" }));
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame({ type: "log", data: "abc", next_offset: 3 }) + frame({ type: "error", code: "PERMISSION_DENIED" })));
      },
      cancel() { cancelled++; },
    }));
  }, {
    terminalId: undefined, process: { sessionId: "s", agentId: "child", processId: "p" },
    write: data => output.push(data), error: error => errors.push(error), ended: () => ended++,
  }));
  await channel.start();
  assert.equal(errors.length, 1); assert.equal(errors[0].message, "PERMISSION_DENIED");
  assert.equal(cancelled, 1); assert.equal(ended, 0); assert.equal(channel.disposed, false);
  assert.deepEqual(offsets, [0]);
  await channel.start();
  assert.deepEqual(offsets, [0, 3]); assert.deepEqual(output, ["abc", "def"]); assert.equal(ended, 1);
  channel.dispose();
});

test("process device_unreachable end is an error and permits an explicit retry", async () => {
  let calls = 0, ended = 0;
  const errors: Error[] = [];
  const channel = new TerminalChannel(options(async () => {
    calls++;
    return new Response(frame({ type: "end", reason: calls === 1 ? "device_unreachable" : "exited" }));
  }, {
    terminalId: undefined, process: { sessionId: "s", agentId: "a", processId: "p" },
    error: error => errors.push(error), ended: () => ended++,
  }));
  await channel.start();
  assert.equal(calls, 1); assert.equal(ended, 0); assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "DEVICE_UNREACHABLE"); assert.equal(channel.disposed, false);
  await channel.start();
  assert.equal(calls, 2); assert.equal(ended, 1);
  channel.dispose();
});

test("process PROCESS_NOT_FOUND error frame retires the channel as missing", async () => {
  let missing = 0, ended = 0;
  const errors: Error[] = [];
  const channel = new TerminalChannel(options(async () => new Response(frame({ type: "error", code: "PROCESS_NOT_FOUND" })), {
    terminalId: undefined, process: { sessionId: "s", agentId: "a", processId: "p" },
    missing: () => missing++, ended: () => ended++, error: error => errors.push(error),
  }));
  await channel.start();
  assert.equal(missing, 1); assert.equal(ended, 0); assert.deepEqual(errors, []);
  assert.equal(channel.disposed, true);
});

test("dispose aborts in-flight output and cannot resurrect a polling loop", async () => {
  let requests = 0, aborted = 0;
  const channel = new TerminalChannel(options(async (_url, init) => {
    requests++;
    return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => { aborted++; reject(new DOMException("aborted", "AbortError")); }, { once: true }));
  }));
  const running = channel.start();
  await channel.start(); // duplicate start is harmless
  channel.dispose(); await running;
  assert.equal(requests, 1); assert.equal(aborted, 1);
  await channel.start(); assert.equal(requests, 1);
});

test("an output permission failure remains a visible error without retiring the tab or blocking input", async () => {
  let deleted = 0, observations = 0;
  const errors: Error[] = [], blocks: TerminalInputBlock[] = [], inputs: InputRequest[] = [];
  const channel = new TerminalChannel(options(async (url, init) => {
    if (url === "/api/terminals/output") {
      observations++;
      return Response.json({ code: "FORBIDDEN", error: "Not allowed" }, { status: 403 });
    }
    const input = terminalInput(url, init);
    inputs.push(input);
    return Response.json(inputAcknowledgement(input));
  }, { missing: () => deleted++, error: error => errors.push(error), inputBlocked: block => blocks.push(block) }));
  try {
    await channel.start();
    assert.equal(observations, 1);
    assert.equal(deleted, 0);
    assert.deepEqual(errors.map(error => error.message), ["Not allowed"]);
    assert.deepEqual(blocks, []);
    assert.equal(channel.resumeInput(), false);
    await channel.send("next input");
    assert.deepEqual(inputs.map(inputText), ["next input"]);
  } finally { channel.dispose(); }
});

test("only exact TERMINAL_NOT_FOUND retires a missing PTY", async () => {
  let missing = 0;
  const channel = new TerminalChannel(options(async () => Response.json({ code: "TERMINAL_NOT_FOUND", error: "gone" }, { status: 404 }), { missing: () => missing++ }));
  await channel.start(); assert.equal(missing, 1); assert.equal(channel.disposed, true);
});

test("process pause/resume keeps the absolute offset and rejects late frames from the paused stream", async () => {
  const requests: Array<[string, { offset: number }]> = [];
  const output: unknown[] = [], errors: Error[] = [];
  let oldStream!: ReadableStreamDefaultController<Uint8Array>;
  let firstOutput!: () => void;
  const received = new Promise<void>(resolve => { firstOutput = resolve; });
  let ended = 0;
  const channel = new TerminalChannel(options(async (url, init) => {
    requests.push([url, JSON.parse(String(init?.body))]);
    if (requests.length > 1) return new Response(frame({ type: "log", data: "def", next_offset: 6 }) + frame({ type: "end", reason: "exited" }));
    // Deliberately allow late frames even after the request signal is aborted.
    return new Response(new ReadableStream({ start(controller) {
      oldStream = controller;
      controller.enqueue(new TextEncoder().encode(frame({ type: "log", data: "abc", next_offset: 3 })));
    } }));
  }, {
    terminalId: undefined, process: { sessionId: "s", agentId: "child", processId: "p" },
    write: data => { output.push(data); firstOutput(); }, error: error => errors.push(error), ended: () => ended++,
  }));
  const previous = channel.start();
  await received;
  await channel.start();
  assert.equal(requests.length, 1);
  channel.pause();
  const resumed = channel.start();
  oldStream.enqueue(new TextEncoder().encode(
    frame({ type: "log", data: "stale", next_offset: 999 }) + frame({ type: "error", code: "PROCESS_NOT_FOUND" }),
  ));
  oldStream.close();
  await Promise.all([previous, resumed]);
  assert.deepEqual(requests.map(([url, body]) => [url, body.offset]), [
    ["/api/sessions/processes/log", 0], ["/api/sessions/processes/log", 3],
  ]);
  assert.deepEqual(output, ["abc", "def"]); assert.deepEqual(errors, []);
  assert.equal(ended, 1); assert.equal(channel.disposed, false);
  await channel.send("ignored read-only input");
  assert.equal(requests.length, 2);
  channel.dispose();
});

test("disposing a process channel suppresses late output, errors and end callbacks", async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let streamReady!: () => void;
  const ready = new Promise<void>(resolve => { streamReady = resolve; });
  let writes = 0, errors = 0, missing = 0, ended = 0, requests = 0;
  const channel = new TerminalChannel(options(async () => {
    requests++;
    return new Response(new ReadableStream({ start(controller) { stream = controller; streamReady(); } }));
  }, {
    terminalId: undefined, process: { sessionId: "s", agentId: "a", processId: "p" },
    write: () => writes++, error: () => errors++, missing: () => missing++, ended: () => ended++,
  }));
  const observing = channel.start();
  await ready;
  channel.dispose();
  stream.enqueue(new TextEncoder().encode(frame({ type: "log", data: "late", next_offset: 4 }) +
    frame({ type: "error", code: "PROCESS_NOT_FOUND" }) + frame({ type: "end", reason: "device_unreachable" })));
  stream.close();
  await observing;
  await channel.start();
  assert.deepEqual({ writes, errors, missing, ended, requests }, { writes: 0, errors: 0, missing: 0, ended: 0, requests: 1 });
});

test("a process response arriving after disposal is cancelled without reading it", async () => {
  let respond!: (response: Response) => void;
  let cancelled = 0, writes = 0;
  const response = new Promise<Response>(resolve => { respond = resolve; });
  const channel = new TerminalChannel(options(async () => response, {
    terminalId: undefined, process: { sessionId: "s", agentId: "a", processId: "p" },
    write: () => writes++,
  }));
  const observing = channel.start();
  channel.dispose();
  respond(new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(frame({ type: "log", data: "late", next_offset: 4 }))); },
    cancel() { cancelled++; },
  })));
  await observing;
  assert.equal(cancelled, 1); assert.equal(writes, 0);
});

test("pause resumes from the consumed cursor without replaying or closing the PTY", async () => {
  const offsets: number[] = [], output: string[] = [];
  let channel!: TerminalChannel;
  channel = new TerminalChannel(options(async (_url, init) => {
    offsets.push(JSON.parse(String(init?.body)).offset);
    return new Response(frame({ event: "output", next_offset: offsets.length === 1 ? 3 : 6, data_base64: btoa(offsets.length === 1 ? "abc" : "def") }) +
      (offsets.length === 2 ? frame({ event: "end", state: "exited" }) : ""));
  }, { write: data => {
    output.push(new TextDecoder().decode(data as Uint8Array));
    if (output.length === 1) queueMicrotask(() => channel.pause());
  } }));
  await channel.start();
  assert.equal(channel.disposed, false);
  await channel.start();
  assert.deepEqual(offsets, [0, 3]); assert.deepEqual(output, ["abc", "def"]);
  channel.dispose();
});

test("pause cancels in-flight observation but leaves accepted input queue intact", async () => {
  const inputs: string[] = [];
  let outputRequests = 0, aborted = 0;
  let releaseInput!: () => void;
  const inputGate = new Promise<void>(resolve => { releaseInput = resolve; });
  const channel = new TerminalChannel(options(async (url, init) => {
    if (url.endsWith("input")) {
      const input = terminalInput(url, init);
      inputs.push(inputText(input));
      if (inputs.length === 1) await inputGate;
      assert.equal(init?.signal?.aborted, false);
      return Response.json(inputAcknowledgement(input));
    }
    outputRequests++;
    return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => { aborted++; reject(new DOMException("aborted", "AbortError")); }, { once: true }));
  }));
  const observation = channel.start();
  const first = channel.send("a"), second = channel.send("b");
  await Promise.resolve();
  channel.pause(); await observation;
  releaseInput(); await Promise.all([first, second]);
  assert.equal(outputRequests, 1); assert.equal(aborted, 1); assert.deepEqual(inputs, ["a", "b"]);
  assert.equal(channel.disposed, false); channel.dispose();
});

test("evicted output warns once per gap and resumes with absolute next_offset", async () => {
  const offsets: number[] = [];
  const output: string[] = [];
  let truncated = 0, ended = 0, missing = 0;
  const base = 16 * 1024 * 1024;
  const channel = new TerminalChannel(options(async (_url, init) => {
    offsets.push(JSON.parse(String(init?.body)).offset);
    if (offsets.length === 1) return new Response(frame({ event: "output", base_offset: base, next_offset: base + 3, data_base64: btoa("abc") }));
    if (offsets.length === 2) return new Response(frame({ event: "output", base_offset: base, next_offset: base + 6, data_base64: btoa("def") }));
    return new Response(frame({ event: "end", state: "exited", reason: "shell_exited" }));
  }, {
    write: data => output.push(typeof data === "string" ? data : new TextDecoder().decode(data)),
    truncated: () => { truncated++; output.push("[history truncated]"); },
    ended: () => ended++, missing: () => missing++,
  }));
  await channel.start();
  assert.deepEqual(offsets, [0, base + 3, base + 6]);
  assert.deepEqual(output, ["[history truncated]", "abc", "def"]);
  assert.equal(truncated, 1); assert.equal(ended, 1); assert.equal(missing, 0);
  channel.dispose();
});

test("base_offset equal to current cursor does not claim history loss", async () => {
  let truncated = 0;
  const channel = new TerminalChannel(options(async () => new Response(
    frame({ event: "output", base_offset: 0, next_offset: 3, data_base64: btoa("abc") }) +
    frame({ event: "output", base_offset: 3, next_offset: 6, data_base64: btoa("def") }) +
    frame({ event: "end", state: "exited", reason: "shell_exited" }),
  ), { truncated: () => truncated++ }));
  await channel.start(); assert.equal(truncated, 0); channel.dispose();
});

test("interactive observation keeps one SSE response open and renders each pushed echo without polling", async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let calls = 0;
  const output: string[] = [];
  let firstEcho!: () => void, secondEcho!: () => void;
  const first = new Promise<void>(resolve => { firstEcho = resolve; });
  const second = new Promise<void>(resolve => { secondEcho = resolve; });
  const channel = new TerminalChannel(options(async (_url, init) => {
    calls++;
    assert.equal(JSON.parse(String(init?.body)).follow, true);
    return new Response(new ReadableStream({ start(controller) { stream = controller; } }));
  }, { write(data) {
    output.push(new TextDecoder().decode(data as Uint8Array));
    if (output.length === 1) firstEcho(); else secondEcho();
  } }));
  const observing = channel.start();
  await new Promise<void>(resolve => queueMicrotask(resolve));
  const push = (text: string, offset: number) => stream.enqueue(new TextEncoder().encode(frame({ event: "output", data_base64: btoa(text), next_offset: offset })));
  push("a", 1); await first;
  push("b", 2); await second;
  assert.equal(calls, 1);
  assert.deepEqual(output, ["a", "b"]);
  stream.enqueue(new TextEncoder().encode(frame({ event: "end", state: "closed" })));
  stream.close(); await observing; channel.dispose();
});

test("Ctrl+C is raw input; an explicit end frame alone ends a PTY", async () => {
  const inputs: string[] = []; let ended = 0;
  const channel = new TerminalChannel(options(async (url, init) => {
    if (url.endsWith("input")) {
      const input = terminalInput(url, init);
      inputs.push(inputText(input));
      return Response.json(inputAcknowledgement(input));
    }
    return new Response(frame({ event: "end", state: "exited", reason: "shell_exited", exit_code: 0 }));
  }, { ended: () => ended++ }));
  await channel.send("\x03"); assert.equal(ended, 0); assert.deepEqual(inputs, ["\x03"]);
  await channel.start(); assert.equal(ended, 1); channel.dispose();
});
