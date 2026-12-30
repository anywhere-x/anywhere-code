import assert from "node:assert/strict";
import test from "node:test";
import { createRuntimeAutosave, type RuntimeConfigPayload, type RuntimeSaveState } from "../src/components/settings/runtimeAutosave.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("自动保存按序提交连续修改，保留其他配置且最后一次选择生效", async () => {
  let confirmed: RuntimeConfigPayload = { context_config: { trigger_ratio: 0.8, reserve_ratio: 0.1, tool_result_batch_limit: 1200 }, limit_config: { max_iters: 500, other: 7 } };
  const calls: RuntimeConfigPayload[] = [];
  const gate = deferred();
  const states: RuntimeSaveState[] = [];
  const autosave = createRuntimeAutosave({
    read: () => confirmed,
    write: async (payload) => { calls.push(payload); if (calls.length === 1) await gate.promise; },
    confirmed: (payload) => { confirmed = payload; },
    status: (state) => { states.push(state); },
  });
  const first = autosave.save({ context_config: { trigger_ratio: 0.7 } });
  await Promise.resolve();
  const second = autosave.save({ context_config: { trigger_ratio: 0.75, tool_result_limit: "5%" } });
  const third = autosave.save({ limit_config: { max_iters: 600 } });
  assert.equal(calls.length, 1, "前一请求未确认时不发并发写入");
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second, third]), [true, true, true]);
  assert.equal(calls.length, 2);
  assert.equal(confirmed.context_config.trigger_ratio, 0.75);
  assert.equal(confirmed.context_config.reserve_ratio, 0.1);
  assert.equal(confirmed.context_config.tool_result_limit, "5%");
  // A key the settings page does not edit is carried through untouched (tool_result_batch_limit).
  assert.equal(confirmed.context_config.tool_result_batch_limit, 1200);
  assert.equal(confirmed.limit_config.max_iters, 600);
  assert.equal(confirmed.limit_config.other, 7);
  assert.deepEqual(states, ["saving", "saved"]);
});

test("连续保存输出停滞超时和请求超时保留独立值及未编辑配置", async () => {
  let confirmed: RuntimeConfigPayload = { context_config: {}, limit_config: { model_timeout_s: 120, model_output_idle_timeout_s: 180, extra: true } };
  const calls: RuntimeConfigPayload[] = [];
  const gate = deferred();
  const autosave = createRuntimeAutosave({ read: () => confirmed, write: async payload => { calls.push(payload); if (calls.length === 1) await gate.promise; }, confirmed: payload => { confirmed = payload; }, status: () => {} });
  const first = autosave.save({ limit_config: { model_output_idle_timeout_s: 0.25 } });
  await Promise.resolve();
  const second = autosave.save({ limit_config: { model_timeout_s: 17 } });
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.deepEqual(confirmed.limit_config, { model_timeout_s: 17, model_output_idle_timeout_s: 0.25, extra: true });
  assert.equal(calls.length, 2);
});

test("失败不发布成功状态也不改已确认值，下一次修改可以重试", async () => {
  let confirmed: RuntimeConfigPayload = { context_config: { trigger_ratio: 0.8 }, limit_config: {} };
  const states: RuntimeSaveState[] = [];
  let fail = true;
  const autosave = createRuntimeAutosave({
    read: () => confirmed,
    write: () => { if (fail) throw new Error("offline"); return Promise.resolve(); },
    confirmed: (payload) => { confirmed = payload; },
    status: (state) => { states.push(state); },
  });
  assert.equal(await autosave.save({ context_config: { trigger_ratio: 0.7 } }), false);
  assert.equal(confirmed.context_config.trigger_ratio, 0.8);
  assert.deepEqual(states, ["saving", "error"]);
  fail = false;
  assert.equal(await autosave.save({ context_config: { trigger_ratio: 0.6 } }), true);
  assert.equal(confirmed.context_config.trigger_ratio, 0.6);
  assert.deepEqual(states, ["saving", "error", "saving", "saved"]);
});

test("恢复默认作为一次完整提交，保留页面未编辑的配置", async () => {
  let confirmed: RuntimeConfigPayload = { context_config: { trigger_ratio: 0.7, tool_result_batch_limit: 1200 }, limit_config: { max_iters: 20, another: true } };
  const autosave = createRuntimeAutosave({ read: () => confirmed, write: async () => {}, confirmed: (payload) => { confirmed = payload; }, status: () => {} });
  await autosave.save({ context_config: { trigger_ratio: 0.8, reserve_ratio: 0.1, tool_result_limit: "2%" }, limit_config: { max_iters: 500, max_wall_s: 86400 } });
  assert.deepEqual(confirmed, { context_config: { trigger_ratio: 0.8, reserve_ratio: 0.1, tool_result_limit: "2%", tool_result_batch_limit: 1200 }, limit_config: { max_iters: 500, max_wall_s: 86400, another: true } });
});
