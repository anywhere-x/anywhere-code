import assert from "node:assert/strict";
import test from "node:test";
import { TerminalSizeQueue } from "../src/composables/terminalSize";

test("identical geometry never reissues a PTY resize", async () => {
  const calls: unknown[] = [];
  const queue = new TerminalSizeQueue(async size => { calls.push(size); }, error => { throw error; });
  queue.set({ cols: 80, rows: 24 });
  queue.set({ cols: 80, rows: 24 });
  await Promise.resolve(); await Promise.resolve();
  for (let i = 0; i < 50; i++) queue.set({ cols: 80, rows: 24 });
  await Promise.resolve();
  assert.deepEqual(calls, [{ cols: 80, rows: 24 }]); queue.dispose();
});

test("rapid changes coalesce while requests are serialized, so the latest geometry wins", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: unknown[] = [];
  const queue = new TerminalSizeQueue(async size => { calls.push(size); if (calls.length === 1) await gate; }, error => { throw error; });
  queue.set({ cols: 80, rows: 24 });
  queue.set({ cols: 81, rows: 24 });
  queue.set({ cols: 82, rows: 24 });
  queue.set({ cols: 90, rows: 30 });
  assert.deepEqual(calls, [{ cols: 80, rows: 24 }]);
  release(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(calls, [{ cols: 80, rows: 24 }, { cols: 90, rows: 30 }]); queue.dispose();
});

test("dispose aborts an in-flight resize and drops buffered dimensions", async () => {
  let requests = 0, aborted = 0, errors = 0;
  const queue = new TerminalSizeQueue(async (_size, signal) => {
    requests++;
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => { aborted++; reject(new DOMException("aborted", "AbortError")); }, { once: true }));
  }, () => errors++);
  queue.set({ cols: 80, rows: 24 }); queue.set({ cols: 90, rows: 24 });
  queue.dispose(); await Promise.resolve(); await Promise.resolve();
  queue.set({ cols: 100, rows: 24 });
  assert.equal(requests, 1); assert.equal(aborted, 1); assert.equal(errors, 0);
});
