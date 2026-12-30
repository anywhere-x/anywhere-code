import assert from "node:assert/strict";
import test from "node:test";
import { agentsCache } from "../src/caches/resources";
import { useRuntimeSettingsState } from "../src/components/settings/runtimeSettingsState";
import { adoptUserScope } from "../src/utils/userScope";
import type { AgentItem } from "../src/api";

function agent(context: Record<string, unknown> = {}, adjusted = false): AgentItem {
  return { agent_id: "default", name: "Default", description: "", system_prompt: "", tool_ids: null, is_default: 1,
    context_config: { tool_result_batch_limit: 1200, retained: true, ...context }, tool_result_limit_adjusted: adjusted,
    limit_config: { max_iters: null, max_running_subagents: null, max_wall_s: 86400, retained: true }, created_at: "", updated_at: "" };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

test("product tool budget defaults/restores to 2, saves 1/2/5, rejects 6 and survives list reload", async () => {
  adoptUserScope("tool-budget-default");
  let persisted = agent(); agentsCache.set([persisted]);
  const original = globalThis.fetch, writes: Array<Record<string, any>> = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/agents/list")) return json({ items: [persisted] });
    const body = JSON.parse(String(options?.body)); writes.push(body);
    persisted = { ...persisted, ...body, tool_result_limit_adjusted: false }; return json(persisted);
  };
  try {
    const state = useRuntimeSettingsState();
    assert.equal(state.agentForm.value.context_config.tool_result_percent, 2);
    assert.equal(writes.length, 0);
    for (const percent of [1, 2, 5]) {
      state.agentForm.value.context_config.tool_result_percent = percent;
      assert.equal(await state.saveField("tool_result_limit"), true);
      assert.equal(writes.at(-1)!.context_config.tool_result_limit, `${percent}%`);
    }
    const count = writes.length;
    state.agentForm.value.context_config.tool_result_percent = 6;
    await state.saveField("tool_result_limit");
    assert.equal(writes.length, count); assert.equal(state.saveState.value, "error");
    assert.equal(state.agentForm.value.context_config.tool_result_percent, 5);
    await state.restoreDefaults();
    assert.equal(persisted.context_config.tool_result_limit, "2%");
    assert.equal(persisted.context_config.tool_result_batch_limit, 1200);
    assert.equal(persisted.context_config.retained, true); assert.equal(persisted.limit_config.retained, true);
    agentsCache.clear(); await agentsCache.get(true);
    assert.equal(state.agentForm.value.context_config.tool_result_percent, 2);
    assert.equal(state.toolLimitAdjusted.value, false);
  } finally { globalThis.fetch = original; }
});

for (const normalizedRead of [false, true]) test(`legacy over-limit budget uses effective 5 and retains notice on rollback (normalized read=${normalizedRead})`, async () => {
  adoptUserScope(`tool-budget-legacy-${normalizedRead}`);
  const source = agent({ tool_result_limit: normalizedRead ? "5%" : "10%" }, normalizedRead);
  agentsCache.set([source]);
  const original = globalThis.fetch, writes: Array<Record<string, any>> = [];
  let fail = true;
  globalThis.fetch = async (_url, options) => {
    writes.push(JSON.parse(String(options?.body))); return fail ? json({ error: "offline" }, 503) : json({});
  };
  try {
    const state = useRuntimeSettingsState();
    assert.equal(state.agentForm.value.context_config.tool_result_percent, 5);
    assert.equal(state.toolLimitAdjusted.value, true); assert.equal(state.adjustedLegacyValues.value, true);
    assert.equal(writes.length, 0);
    state.agentForm.value.limit_config.max_retries = 4;
    assert.equal(await state.saveField("max_retries"), false);
    assert.equal(writes[0].context_config.tool_result_limit, "5%", "unrelated saves never re-submit legacy 10");
    assert.equal(state.agentForm.value.context_config.tool_result_percent, 5);
    assert.equal(state.toolLimitAdjusted.value, true);
    fail = false; state.agentForm.value.limit_config.max_retries = 4;
    assert.equal(await state.saveField("max_retries"), true);
    assert.equal(writes.at(-1)!.context_config.tool_result_batch_limit, 1200);
    assert.equal(writes.at(-1)!.context_config.retained, true);
    assert.equal(state.toolLimitAdjusted.value, false); assert.equal(state.adjustedLegacyValues.value, false);
    assert.equal(agentsCache.items.value[0].context_config.tool_result_limit, "5%");
    assert.equal(agentsCache.items.value[0].tool_result_limit_adjusted, false);
    assert.equal(source.context_config.tool_result_limit, normalizedRead ? "5%" : "10%", "source read objects are not mutated");
  } finally { globalThis.fetch = original; }
});

for (const value of ["1%", "4%", "5%", 12000]) test(`an explicit legal tool budget ${value} survives saving another field`, async () => {
  adoptUserScope(`tool-budget-retain-${value}`); agentsCache.set([agent({ tool_result_limit: value })]);
  const original = globalThis.fetch; let payload: Record<string, any> | undefined;
  globalThis.fetch = async (_url, options) => { payload = JSON.parse(String(options?.body)); return json({}); };
  try {
    const state = useRuntimeSettingsState();
    state.agentForm.value.limit_config.max_retries = 3;
    assert.equal(await state.saveField("max_retries"), true);
    assert.equal(payload!.context_config.tool_result_limit, value);
    assert.equal(state.agentForm.value.context_config.tool_result_mode, typeof value === "number" ? "tokens" : "percent");
    assert.equal(state.toolLimitAdjusted.value, false);
  } finally { globalThis.fetch = original; }
});
