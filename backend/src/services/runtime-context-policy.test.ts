import { expect, it } from "vitest";
import type { RequestConfig } from "@anywhere-x/engine-sdk";
import { startRustConversationFixture } from "../../test-fixtures/rust-backend";
import { openEngineConfigFacts, registerConfigFixture, waitForEngineFact } from "../../test-fixtures/rust-config-facts";
import { startRustResponsesFixture } from "../../test-fixtures/rust-responses";
import { toNextInputConfig } from "./engine/request-context";
import { effectiveRuntimeContext, effectiveRuntimeContextFragment, effectiveToolResultLimit, toolResultLimitAdjusted, validateRuntimeContextInput, TRIGGER_RATIO_DEFAULT } from "./runtime-context-policy";

it("an absent trigger_ratio resolves to the shared product default so settings display and the delivered engine context agree", () => {
  expect(TRIGGER_RATIO_DEFAULT).toBe(0.8);
  expect(effectiveRuntimeContext()).toEqual({ trigger_ratio: 0.8, tool_result_limit: "2%" });
  expect(effectiveRuntimeContext({})).toEqual({ trigger_ratio: 0.8, tool_result_limit: "2%" });
  expect(effectiveRuntimeContext(null)).toEqual({ trigger_ratio: 0.8, tool_result_limit: "2%" });
  expect(effectiveRuntimeContext({ trigger_ratio: null, compaction_prompt: "kept" })).toEqual({ trigger_ratio: 0.8, tool_result_limit: "2%", compaction_prompt: "kept" });
  // An explicit ratio is the user's value and must never be replaced by the default.
  for (const trigger_ratio of [0.5, 0.66, 0.75, 0.89]) {
    expect(effectiveRuntimeContext({ trigger_ratio })).toMatchObject({ trigger_ratio });
  }
});

it("product context defaults to 2%, caps legacy percentages at 5% and preserves fixed token numbers/other fields", () => {
  expect(effectiveRuntimeContext()).toEqual({ trigger_ratio: 0.8, tool_result_limit: "2%" });
  for (const value of ["1%", "2%", "4%", "5%", 500, 3000, 12000, 200000]) {
    const source = { tool_result_limit: value, reserve_ratio: 0.2, compaction_prompt: "kept", custom: { retained: true } };
    expect(effectiveRuntimeContext(source)).toEqual({ trigger_ratio: 0.8, ...source });
    expect(toolResultLimitAdjusted(source)).toBe(false);
  }
  for (const value of ["6%", "7%", "10%", "20%"]) {
    const source = { tool_result_limit: value, compaction_prompt: "kept" };
    expect(effectiveRuntimeContext(source)).toEqual({ trigger_ratio: 0.8, tool_result_limit: "5%", compaction_prompt: "kept" });
    expect(toolResultLimitAdjusted(source)).toBe(true);
    expect(source.tool_result_limit).toBe(value);
  }
  for (const value of [undefined, null]) { expect(effectiveToolResultLimit(value)).toBe("2%"); expect(toolResultLimitAdjusted({ tool_result_limit: value })).toBe(false); }
});

it("new writes reject 6% before normalization, while field null clears to default and fixed tokens are not percentages", () => {
  for (const value of [undefined, null, "1%", "2%", "5%", 3000, 200000]) expect(() => validateRuntimeContextInput({ tool_result_limit: value })).not.toThrow();
  for (const value of ["6%", "7%", "10%", "0%", "2.5%", 0, -1, true, Infinity, NaN]) expect(() => validateRuntimeContextInput({ tool_result_limit: value })).toThrow("context_config.tool_result_limit");
});

it("partial child context retains inheritance and unrelated context fields", () => {
  // A child fragment never acquires the product default: an absent ratio keeps inheriting the parent's value.
  expect(effectiveRuntimeContextFragment({ window: 64000, reserve_ratio: 0.2 })).toEqual({ window: 64000, reserve_ratio: 0.2 });
  expect(effectiveRuntimeContextFragment({ tool_result_limit: null })).toEqual({});
  expect(effectiveRuntimeContextFragment({ tool_result_limit: "10%", window: 64000 })).toEqual({ tool_result_limit: "5%", window: 64000 });
  expect(effectiveRuntimeContextFragment({ tool_result_limit: 12000 })).toEqual({ tool_result_limit: 12000 });
  expect(effectiveRuntimeContextFragment({ tool_result_limit: null, window: 64000 })).toEqual({ window: 64000 });
});

it("real SDK and Rust Engine commit product 2/5 context policy and explicit child inheritance", async () => {
  const cases = [
    { main: {}, child: undefined, expected: "2%", childExpected: "2%" },
    { main: { tool_result_limit: "4%" }, child: { reserve_ratio: 0.2 }, expected: "4%", childExpected: "4%" },
    { main: { tool_result_limit: 3000 }, child: { window: 64000 }, expected: 3000, childExpected: 3000 },
    { main: { tool_result_limit: "10%" }, child: { tool_result_limit: "7%" }, expected: "5%", childExpected: "5%" },
    { main: { tool_result_limit: "4%" }, child: { tool_result_limit: "2%" }, expected: "4%", childExpected: "2%" },
    { main: { tool_result_limit: "4%" }, child: { tool_result_limit: 12000 }, expected: "4%", childExpected: 12000 },
    { main: { tool_result_limit: "4%" }, child: { tool_result_limit: null }, expected: "4%", childExpected: "4%" },
    { main: { tool_result_limit: 3000 }, child: { tool_result_limit: null }, expected: 3000, childExpected: 3000 },
  ];
  const dispatchCall = "dispatch-context-child";
  const fixture = await startRustConversationFixture("runtime-context", {
    startModel: () => startRustResponsesFixture(turn => {
      if (turn.model === "context-child" || turn.input.some(entry => entry.type === "function_call_output" && entry.call_id === dispatchCall)) {
        return { text: "Context fixture completed." };
      }
      return { tool: { id: dispatchCall, name: "DispatchSubagent", arguments: { template: "child", task_title: "Check context", task: "Complete the fixture turn" } } };
    }),
  });
  try {
    const { client, seal } = await registerConfigFixture(fixture.engineBase, "runtime-context-policy");
    const facts = openEngineConfigFacts(fixture.root);
    try {
      const model = { provider: "openai-responses", base_url: fixture.modelBase, api_key: seal("fixture-only"), max_retries: 0 };
      const collect = async (requestId: string, config: RequestConfig, hasChild: boolean) => {
        const { session_id: sid } = await client.createSessionNext({ main_agent_id: "main", request_id: `create-${requestId}` });
        expect((await client.submitSessionInput({ session_id: sid, request_id: requestId, input: { kind: "message", text: "Check context policy" }, config: toNextInputConfig(config, sid) })).status).toBe("accepted");
        return waitForEngineFact(`context intake and terminal outcome for ${requestId}`, () => {
          const agents = facts.agents(sid);
          const main = agents.find(agent => agent.agent_id === "main");
          const child = agents.find(agent => agent.parent_agent_id === "main");
          if (!main || (hasChild && !child)) return undefined;
          const mainOutcome = facts.firstRunOutcome(sid, main.agent_id);
          const childOutcome = child && facts.firstRunOutcome(sid, child.agent_id);
          if (mainOutcome === undefined || (hasChild && childOutcome === undefined)) return undefined;
          return { main, child, mainOutcome, childOutcome };
        });
      };
      for (const [index, item] of cases.entries()) {
        const requestId = `context-${index}`;
        const { main, child, mainOutcome, childOutcome } = await collect(requestId, {
          model: { ...model, id: "context-parent", name: "context-parent" },
          permission: { preset: "readonly" },
          context: effectiveRuntimeContext({ ...item.main, compaction_prompt: "kept" }),
          tools: ["DispatchSubagent"],
          subagents: [{ name: "child", description: "Child", system_prompt: "Task", model: { ...model, id: "context-child", name: "context-child" },
            ...(item.child ? { context: effectiveRuntimeContextFragment(item.child) } : {}) }],
        }, true);
        expect(main).toMatchObject({ config_request_id: requestId });
        expect(mainOutcome).toBe("completed");
        expect(child).toMatchObject({ parent_agent_id: "main" });
        expect(childOutcome).toBe("completed");
        expect.soft(main.context, requestId).toMatchObject({ tool_result_limit: item.expected, compaction_prompt: "kept" });
        expect.soft(child?.context, requestId).toMatchObject({
          tool_result_limit: item.childExpected, tool_result_batch_limit: "10%",
          ...(index === 2 ? { window: 64000 } : {}),
        });
      }
      const { main: control, child: defaultChild, mainOutcome, childOutcome } = await collect("engine-default", {
        model: { ...model, id: "context-control", name: "context-control" },
        permission: { preset: "readonly" },
        tools: ["DispatchSubagent"],
        subagents: [{ name: "child", description: "Child", system_prompt: "Task", model: { ...model, id: "context-child", name: "context-child" } }],
      }, true);
      expect(control).toMatchObject({ config_request_id: "engine-default" });
      expect([mainOutcome, childOutcome]).toEqual(["completed", "completed"]);
      expect(control.context).toBeNull();
      expect(defaultChild?.context).toMatchObject({ tool_result_limit: "10%" });
    } finally { facts.close(); }
  } finally { await fixture.close(); }
}, 12_000);
