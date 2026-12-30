import assert from "node:assert/strict";
import test from "node:test";
import { effectScope } from "vue";
import { agentsCache } from "../src/caches/resources.ts";
import { useRuntimeSettingsState } from "../src/components/settings/runtimeSettingsState.ts";
import { adoptUserScope } from "../src/utils/userScope.ts";
import type { AgentItem } from "../src/api/index.ts";

const fixture = (): AgentItem => ({ agent_id: "default", name: "Default", description: "", system_prompt: "", tool_ids: null, is_default: 1, context_config: { trigger_ratio: 0.8, reserve_ratio: 0.1, tool_result_limit: "4%", tool_result_batch_limit: 1200 }, limit_config: { max_iters: 500, max_wall_s: 86400, extra: true }, created_at: "", updated_at: "" });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
function gate() { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; }

for (const [field, initial, custom] of [["max_iters", 2000, 750], ["max_running_subagents", 10, 3]] as const) {
  test(`${field}默认不限，首次开启、编辑、非法值和请求失败回滚、关闭重载及重置`, async () => {
    const scope = `runtime-null-${field}`;
    adoptUserScope(scope);
    agentsCache.set([{ ...fixture(), limit_config: { max_wall_s: 86400, extra: true } }]);
    const originalFetch = globalThis.fetch;
    const calls: Array<{ limit_config: Record<string, unknown> }> = [];
    let fail = false;
    globalThis.fetch = async (_url, init) => { calls.push(JSON.parse(String(init?.body))); return fail ? json({ error: "offline" }, 503) : json({}); };
    try {
      let state = useRuntimeSettingsState();
      assert.equal(state.agentForm.value.limit_config[field], null);
      assert.equal(state.budgetDisplay.value[field], initial);
      assert.equal(calls.length, 0, "读取默认值不写入");
      fail = true;
      assert.equal(await state.toggleLimit(field, true), false);
      assert.equal(state.agentForm.value.limit_config[field], null, "开启失败恢复不限");
      fail = false;
      await state.toggleLimit(field, true);
      assert.equal(calls.at(-1)!.limit_config[field], initial);
      state.agentForm.value.limit_config[field] = custom;
      await state.saveField(field);
      assert.equal(calls.at(-1)!.limit_config[field], custom);
      assert.equal(calls.at(-1)!.limit_config.extra, true);
      for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, undefined]) {
        const count = calls.length;
        state.agentForm.value.limit_config[field] = value as number;
        await state.saveField(field);
        assert.equal(calls.length, count);
        assert.equal(state.saveState.value, "error");
        assert.equal(state.agentForm.value.limit_config[field], custom);
      }
      fail = true;
      state.agentForm.value.limit_config[field] = custom + 1;
      assert.equal(await state.saveField(field), false);
      assert.equal(state.agentForm.value.limit_config[field], custom);
      assert.equal(state.budgetDisplay.value[field], custom);
      assert.equal(await state.toggleLimit(field, false), false);
      assert.equal(state.agentForm.value.limit_config[field], custom, "关闭失败恢复已确认的启用状态");
      fail = false;
      await state.toggleLimit(field, false);
      assert.equal(calls.at(-1)!.limit_config[field], null);
      assert.equal(state.budgetDisplay.value[field], custom);
      state.agentForm.value.limit_config.max_retries = 4;
      await state.saveField("max_retries");
      assert.equal(calls.at(-1)!.limit_config[field], null, "其他保存不把显示草稿当成已启用值");
      await state.toggleLimit(field, true);
      assert.equal(calls.at(-1)!.limit_config[field], custom);
      const persisted = { ...fixture(), limit_config: { ...calls.at(-1)!.limit_config } };
      adoptUserScope(`${scope}-reload`);
      agentsCache.set([persisted]);
      state = useRuntimeSettingsState();
      assert.equal(state.agentForm.value.limit_config[field], custom);
      assert.equal(state.budgetDisplay.value[field], custom);
      await state.toggleLimit(field, false);
      const disabled = { ...fixture(), limit_config: { ...calls.at(-1)!.limit_config } };
      const count = calls.length;
      adoptUserScope(`${scope}-disabled-reload`);
      agentsCache.set([disabled]);
      state = useRuntimeSettingsState();
      assert.equal(state.agentForm.value.limit_config[field], null);
      assert.equal(calls.length, count);
      await state.toggleLimit(field, true);
      state.agentForm.value.limit_config[field] = custom;
      await state.saveField(field);
      await state.restoreDefaults();
      assert.equal(calls.at(-1)!.limit_config.max_iters, null);
      assert.equal(calls.at(-1)!.limit_config.max_running_subagents, null);
      assert.deepEqual(state.budgetDisplay.value, { max_iters: 2000, max_running_subagents: 10, wall_hours: 24 });
      assert.equal(calls.at(-1)!.limit_config.extra, true);
      await state.toggleLimit(field, true);
      assert.equal(calls.at(-1)!.limit_config[field], initial, "恢复初始值清除最近编辑的显示草稿");
    } finally { globalThis.fetch = originalFetch; }
  });
}

test("产品模型超时显示有效值，清空和恢复初始设置都明确保存120", async () => {
  adoptUserScope("runtime-timeout-test"); agentsCache.set([fixture()]);
  const originalFetch = globalThis.fetch;
  const calls: Array<{ limit_config: Record<string, unknown> }> = [];
  globalThis.fetch = async (_url, init) => { calls.push(JSON.parse(String(init?.body))); return json({}); };
  try {
    const state = useRuntimeSettingsState();
    assert.equal(state.agentForm.value.limit_config.model_timeout_s, 120);
    state.agentForm.value.limit_config.model_timeout_s = 0.25; await state.saveField("model_timeout_s");
    assert.equal(calls.at(-1)!.limit_config.model_timeout_s, 0.25);
    state.agentForm.value.limit_config.model_timeout_s = undefined as unknown as number; await state.saveField("model_timeout_s");
    assert.equal(calls.at(-1)!.limit_config.model_timeout_s, 120);
    await state.restoreDefaults(); assert.equal(calls.at(-1)!.limit_config.model_timeout_s, 120);
    const count = calls.length; state.agentForm.value.limit_config.model_timeout_s = 0; await state.saveField("model_timeout_s");
    assert.equal(calls.length, count); assert.equal(state.saveState.value, "error");
  } finally { globalThis.fetch = originalFetch; }
});

test("输出停滞超时独立初始化180，保存小数、清空、重置和非法值回滚", async () => {
  adoptUserScope("runtime-output-idle-test"); agentsCache.set([fixture()]);
  const originalFetch = globalThis.fetch;
  const calls: Array<{ limit_config: Record<string, unknown> }> = [];
  globalThis.fetch = async (_url, init) => { calls.push(JSON.parse(String(init?.body))); return json({}); };
  try {
    const state = useRuntimeSettingsState();
    assert.equal(state.agentForm.value.limit_config.model_output_idle_timeout_s, 180);
    state.agentForm.value.limit_config.model_timeout_s = 17; await state.saveField("model_timeout_s");
    state.agentForm.value.limit_config.model_output_idle_timeout_s = 0.25; await state.saveField("model_output_idle_timeout_s");
    assert.equal(calls.at(-1)!.limit_config.model_output_idle_timeout_s, 0.25);
    assert.equal(calls.at(-1)!.limit_config.model_timeout_s, 17);
    state.agentForm.value.limit_config.model_output_idle_timeout_s = undefined as unknown as number; await state.saveField("model_output_idle_timeout_s");
    assert.equal(calls.at(-1)!.limit_config.model_output_idle_timeout_s, 180);
    for (const value of [0, -1, Infinity, NaN]) {
      const count = calls.length;
      state.agentForm.value.limit_config.model_output_idle_timeout_s = value; await state.saveField("model_output_idle_timeout_s");
      assert.equal(calls.length, count); assert.equal(state.saveState.value, "error");
      assert.equal(state.agentForm.value.limit_config.model_output_idle_timeout_s, 180);
    }
    await state.restoreDefaults();
    assert.equal(calls.at(-1)!.limit_config.model_output_idle_timeout_s, 180);
    assert.equal(calls.at(-1)!.limit_config.model_timeout_s, 120);
  } finally { globalThis.fetch = originalFetch; }
});

test("输出停滞超时保存非默认值后重新载入仍显示已保存值", async () => {
  adoptUserScope("runtime-output-idle-reload-test"); agentsCache.set([fixture()]);
  const originalFetch = globalThis.fetch;
  let persisted = fixture();
  let listReads = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/agents/update")) {
      persisted = { ...persisted, ...JSON.parse(String(init?.body)) };
      return json(persisted);
    }
    assert.ok(String(url).endsWith("/agents/list"));
    listReads++;
    return json({ items: [persisted] });
  };
  try {
    const state = useRuntimeSettingsState();
    state.agentForm.value.limit_config.model_output_idle_timeout_s = 37.5;
    assert.equal(await state.saveField("model_output_idle_timeout_s"), true);
    assert.equal(persisted.limit_config.model_output_idle_timeout_s, 37.5);
    agentsCache.clear();
    await agentsCache.get(true);
    assert.equal(listReads, 1);
    assert.equal(state.agentForm.value.limit_config.model_output_idle_timeout_s, 37.5);
    assert.equal(state.agentForm.value.limit_config.model_timeout_s, 120);
    assert.equal(state.saveState.value, "saved");
  } finally { globalThis.fetch = originalFetch; }
});

test("输出停滞超时保存请求失败后回滚到已确认的非默认值", async () => {
  adoptUserScope("runtime-output-idle-failure-test");
  agentsCache.set([{ ...fixture(), limit_config: { ...fixture().limit_config, model_timeout_s: 17, model_output_idle_timeout_s: 37.5 } }]);
  const originalFetch = globalThis.fetch;
  const calls: Array<{ limit_config: Record<string, unknown> }> = [];
  globalThis.fetch = async (_url, init) => { calls.push(JSON.parse(String(init?.body))); return json({ error: "offline" }, 503); };
  try {
    const state = useRuntimeSettingsState();
    state.agentForm.value.limit_config.model_output_idle_timeout_s = 0.25;
    assert.equal(await state.saveField("model_output_idle_timeout_s"), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].limit_config.model_output_idle_timeout_s, 0.25);
    assert.equal(state.saveState.value, "error");
    assert.ok(state.saveError.value);
    assert.equal(state.agentForm.value.limit_config.model_output_idle_timeout_s, 37.5);
    assert.equal(state.agentForm.value.limit_config.model_timeout_s, 17);
    assert.equal(agentsCache.items.value[0].limit_config.model_output_idle_timeout_s, 37.5);
    assert.equal(agentsCache.items.value[0].limit_config.model_timeout_s, 17);
  } finally { globalThis.fetch = originalFetch; }
});

test("产品重试次数明确初始化10，零禁用重试，清空和重置均保存初始值", async () => {
  adoptUserScope("runtime-retry-test"); agentsCache.set([fixture()]);
  const originalFetch = globalThis.fetch;
  const calls: Array<{ limit_config: Record<string, unknown> }> = [];
  globalThis.fetch = async (_url, init) => { calls.push(JSON.parse(String(init?.body))); return json({}); };
  try {
    const state = useRuntimeSettingsState(); assert.equal(state.agentForm.value.limit_config.max_retries, 10);
    for (const value of [4, 0]) { state.agentForm.value.limit_config.max_retries = value; await state.saveField("max_retries"); assert.equal(calls.at(-1)!.limit_config.max_retries, value); assert.equal(calls.at(-1)!.limit_config.extra, true); }
    state.agentForm.value.limit_config.max_retries = undefined as unknown as number; await state.saveField("max_retries");
    assert.equal(calls.at(-1)!.limit_config.max_retries, 10);
    await state.restoreDefaults(); assert.equal(calls.at(-1)!.limit_config.max_retries, 10);
    const count = calls.length; state.agentForm.value.limit_config.max_retries = -1; await state.saveField("max_retries");
    assert.equal(calls.length, count); assert.equal(state.saveState.value, "error");
  } finally { globalThis.fetch = originalFetch; }
});

test("已有500自定义轮数关闭后重开保留，恢复初始值改为不限，运行时长恢复24小时", async () => {
  adoptUserScope("runtime-budget-test"); agentsCache.set([fixture()]);
  const originalFetch = globalThis.fetch; const calls: Array<{ limit_config: Record<string, unknown> }> = [];
  globalThis.fetch = async (_url, init) => { calls.push(JSON.parse(String(init?.body))); return json({}); };
  try {
    const state = useRuntimeSettingsState();
    assert.equal(state.agentForm.value.limit_config.max_iters, 500);
    await state.toggleLimit("max_iters", false); await state.toggleLimit("wall_hours", false);
    assert.deepEqual(calls.at(-1)!.limit_config, { max_iters: null, max_wall_s: null, max_retries: 10, model_timeout_s: 120, model_output_idle_timeout_s: 180, max_running_subagents: null, extra: true });
    const persisted = { ...fixture(), limit_config: calls.at(-1)!.limit_config };
    agentsCache.set([persisted]);
    assert.equal(state.agentForm.value.limit_config.max_iters, null); assert.equal(state.agentForm.value.limit_config.wall_hours, null);
    await state.toggleLimit("max_iters", true); assert.equal(calls.at(-1)!.limit_config.max_iters, 500);
    await state.toggleLimit("wall_hours", true); assert.equal(calls.at(-1)!.limit_config.max_wall_s, 86400);
    await state.toggleLimit("max_iters", false); await state.restoreDefaults();
    assert.equal(calls.at(-1)!.limit_config.max_iters, null); assert.equal(calls.at(-1)!.limit_config.max_wall_s, 86400);
  } finally { globalThis.fetch = originalFetch; }
});

test("三个限制关闭保留最近数值，其他保存仍发送null，重开恢复最近值，重置恢复初始值", async () => {
  adoptUserScope("runtime-budget-display-test"); agentsCache.set([fixture()]);
  const originalFetch = globalThis.fetch; const calls: Array<{limit_config: Record<string, unknown>}> = [];
  globalThis.fetch = async (_url, init) => { calls.push(JSON.parse(String(init?.body))); return json({}); };
  try {
    const state = useRuntimeSettingsState();
    state.agentForm.value.limit_config.max_iters = 750; await state.saveField("max_iters");
    state.agentForm.value.limit_config.wall_hours = 12; await state.saveField("wall_hours");
    state.agentForm.value.limit_config.max_running_subagents = 3; await state.saveField("max_running_subagents");
    for (const field of ["max_iters", "wall_hours", "max_running_subagents"] as const) await state.toggleLimit(field, false);
    assert.deepEqual(state.budgetDisplay.value, { max_iters: 750, wall_hours: 12, max_running_subagents: 3 });
    state.agentForm.value.limit_config.max_retries = 3; await state.saveField("max_retries");
    for (const field of ["max_iters", "max_wall_s", "max_running_subagents"]) assert.equal(calls.at(-1)!.limit_config[field], null);
    for (const field of ["max_iters", "wall_hours", "max_running_subagents"] as const) await state.toggleLimit(field, true);
    assert.equal(calls.at(-1)!.limit_config.max_iters, 750); assert.equal(calls.at(-1)!.limit_config.max_wall_s, 43200);
    assert.equal(calls.at(-1)!.limit_config.max_running_subagents, 3);
    await state.restoreDefaults(); assert.deepEqual(state.budgetDisplay.value, { max_iters: 2000, wall_hours: 24, max_running_subagents: 10 });
    assert.equal(calls.at(-1)!.limit_config.max_iters, null);
    assert.equal(calls.at(-1)!.limit_config.max_running_subagents, null);
  } finally { globalThis.fetch = originalFetch; }
});

test("未完成保存时卸载并重新进入页面共用同一队列，不会覆盖先前修改", async () => {
  adoptUserScope("runtime-navigation-test");
  agentsCache.set([fixture()]);
  const originalFetch = globalThis.fetch;
  const pending = gate();
  const calls: Array<Record<string, any>> = [];
  globalThis.fetch = async (_url, init) => {
    calls.push(JSON.parse(String(init?.body)));
    if (calls.length === 1) await pending.promise;
    return json({});
  };
  try {
    const pageScope = effectScope();
    const firstPage = pageScope.run(useRuntimeSettingsState)!;
    firstPage.triggerPercent.value = 70;
    const firstSave = firstPage.saveField("trigger_ratio");
    await Promise.resolve();
    pageScope.stop();
    const secondPage = useRuntimeSettingsState();
    assert.equal(secondPage, firstPage);
    assert.equal(secondPage.triggerPercent.value, 70);
    secondPage.agentForm.value.limit_config.max_iters = 600;
    const secondSave = secondPage.saveField("max_iters");
    assert.equal(calls.length, 1);
    pending.resolve();
    await Promise.all([firstSave, secondSave]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].context_config.trigger_ratio, 0.7);
    assert.equal(calls[1].limit_config.max_iters, 600);
    // A key the settings page does not edit is carried through untouched (tool_result_batch_limit).
    assert.equal(calls[1].context_config.tool_result_batch_limit, 1200);
    assert.equal(agentsCache.items.value[0].context_config.trigger_ratio, 0.7);
  } finally { globalThis.fetch = originalFetch; }
});

test("保存成功隔离迟到的旧列表响应，再次编辑不会回写旧值", async () => {
  adoptUserScope("runtime-stale-list-test");
  agentsCache.set([fixture()]);
  const originalFetch = globalThis.fetch;
  const pendingList = gate();
  const calls: Array<Record<string, any>> = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/agents/update')) { calls.push(JSON.parse(String(init?.body))); return json({}); }
    await pendingList.promise;
    return json({ items: [fixture()] });
  };
  try {
    const state = useRuntimeSettingsState();
    const staleRequest = agentsCache.get(true).then(() => false, (error) => error.name === "AbortError");
    state.triggerPercent.value = 70;
    await state.saveField("trigger_ratio");
    pendingList.resolve();
    assert.equal(await staleRequest, true);
    assert.equal(state.triggerPercent.value, 70);
    state.agentForm.value.limit_config.max_iters = 600;
    await state.saveField("max_iters");
    assert.equal(calls[1].context_config.trigger_ratio, 0.7);
  } finally { globalThis.fetch = originalFetch; }
});

test("自动保存失败回滚，恢复默认自动提交且保留其他配置", async () => {
  adoptUserScope("runtime-restore-test");
  agentsCache.set([fixture()]);
  const originalFetch = globalThis.fetch;
  let fail = true;
  globalThis.fetch = async () => fail ? json({ error: "offline" }, 503) : json({});
  try {
    const state = useRuntimeSettingsState();
    state.triggerPercent.value = 75;
    assert.equal(await state.saveField("trigger_ratio"), false);
    assert.equal(state.triggerPercent.value, 80);
    assert.equal(state.saveState.value, "error");
    fail = false;
    await state.restoreDefaults();
    assert.equal(state.saveState.value, "saved");
    assert.equal(state.agentForm.value.context_config.tool_result_percent, 2);
    assert.equal(agentsCache.items.value[0].context_config.tool_result_limit, "2%");
    assert.equal(agentsCache.items.value[0].context_config.tool_result_batch_limit, 1200);
    assert.equal(agentsCache.items.value[0].limit_config.extra, true);
  } finally { globalThis.fetch = originalFetch; }
});
