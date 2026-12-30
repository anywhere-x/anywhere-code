import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/api";
import { archiveBlockedMessage, archiveWithConsent } from "../src/utils/archiveConsent";
import { setLocale } from "../src/composables/useLocale";

const running = { activity: "running" as const, pending_block_count: 0, queued_input_count: 0 };
const waiting = { activity: "idle" as const, pending_block_count: 2, queued_input_count: 1 };
const blocked = (details: unknown) => Object.assign(new ApiError("The session still has work", "ARCHIVE_BLOCKED", false, 400), { details });

function fixture(options: { confirm?: boolean; alive?: () => boolean; check?: () => Promise<unknown>; force?: () => Promise<unknown> } = {}) {
  const calls: string[] = [];
  let confirmations = 0;
  const deps = {
    check: options.check ?? (async () => { calls.push("check"); return "receipt"; }),
    force: options.force ?? (async () => { calls.push("force"); return "forced-receipt"; }),
    confirm: async () => { confirmations++; calls.push("confirm"); return options.confirm ?? true; },
    alive: options.alive ?? (() => true),
  };
  return { calls, deps, confirmations: () => confirmations };
}

test("空闲会话的归档只检查一次，不询问也不收尾", async () => {
  const f = fixture();
  assert.deepEqual(await archiveWithConsent(f.deps), { outcome: "archived", result: "receipt" });
  assert.deepEqual(f.calls, ["check"]); assert.equal(f.confirmations(), 0);
});

test("会话仍在运行时先询问，用户确认后才带收尾重发", async () => {
  let checks = 0;
  const f = fixture({ check: async () => { checks++; if (checks === 1) throw blocked(running); return "should-not-reach"; } });
  assert.deepEqual(await archiveWithConsent(f.deps), { outcome: "archived", result: "forced-receipt" });
  assert.deepEqual(f.calls, ["confirm", "force"]); assert.equal(checks, 1);
});

test("用户取消时不再发任何请求，会话保持原状", async () => {
  const f = fixture({ confirm: false, check: async () => { throw blocked(waiting); } });
  assert.deepEqual(await archiveWithConsent(f.deps), { outcome: "declined" });
  assert.deepEqual(f.calls, ["confirm"]);
});

test("询问期间视图失效时不再收尾，即使用户点了确认", async () => {
  let alive = true;
  const asked = Promise.withResolvers<boolean>();
  const f = fixture({ check: async () => { throw blocked(running); }, alive: () => alive });
  const deps = { ...f.deps, confirm: async () => asked.promise };
  const task = archiveWithConsent(deps);
  await Promise.resolve(); await Promise.resolve();
  // The user is looking at the question when the view they started from goes away, then answers yes.
  alive = false; asked.resolve(true);
  assert.deepEqual(await task, { outcome: "declined" });
  assert.deepEqual(f.calls, []);
});
test("询问前视图就已失效时不打扰用户", async () => {
  let alive = true;
  const f = fixture({ check: async () => { alive = false; throw blocked(running); }, alive: () => alive });
  assert.deepEqual(await archiveWithConsent(f.deps), { outcome: "declined" });
  assert.equal(f.confirmations(), 0);
});

test("不是引擎运行中声明的一律原样抛出，不询问也不重发", async () => {
  for (const error of [new ApiError("offline", "ENGINE_UNAVAILABLE", true, 503), new ApiError("mismatch", "RUNTIME_INSTANCE_MISMATCH", false, 409),
    new ApiError("blocked without details", "ARCHIVE_BLOCKED", false, 400), Object.assign(new ApiError("x", "ARCHIVE_BLOCKED", false, 400), { details: { activity: "sleeping" } })]) {
    const f = fixture({ check: async () => { throw error; } });
    await assert.rejects(archiveWithConsent(f.deps), (thrown: unknown) => thrown === error);
    assert.deepEqual(f.calls, []);
  }
});

test("收尾请求自身的失败原样抛出，不再第二次询问", async () => {
  const failure = new ApiError("gone", "SESSION_NOT_FOUND", false, 400);
  const f = fixture({ check: async () => { throw blocked(running); }, force: async () => { throw failure; } });
  await assert.rejects(archiveWithConsent(f.deps), (thrown: unknown) => thrown === failure);
  assert.equal(f.confirmations(), 1);
});

test("提示文案说明会话还在做什么，数量来自引擎，没有其它待办时只说运行中", () => {
  setLocale("zh-CN");
  assert.match(archiveBlockedMessage(running), /正在运行/);
  assert.doesNotMatch(archiveBlockedMessage(running), /等待/);
  const both = archiveBlockedMessage(waiting);
  assert.match(both, /2/); assert.match(both, /1/); assert.doesNotMatch(both, /正在运行/);
  setLocale("en");
  assert.match(archiveBlockedMessage(running), /running task/i);
});
