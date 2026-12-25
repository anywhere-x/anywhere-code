import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { fetchTransportKey, jwtAuth, AnywhereClient, registerProduct, sealValue } from "@anywhere-x/sdk";
import { startRustFixtureEngine } from "../../test-fixtures/rust-backend";
import { effectiveRuntimeLimits, PRODUCT_RUNTIME_INITIAL, runtimeMaxRunningSubagents, runtimeModelOutputIdleTimeout, validateRuntimeBudgets } from "./runtime-policy";

it("step and subagent concurrency limits default to null; enabling values and explicit custom values survive normalization", () => {
  expect(PRODUCT_RUNTIME_INITIAL).toMatchObject({ max_iters: null, max_running_subagents: null, max_wall_s: 86400 });
  expect(effectiveRuntimeLimits({})).toEqual(PRODUCT_RUNTIME_INITIAL);
  for (const value of [undefined, null]) expect(runtimeMaxRunningSubagents(value)).toBeNull();
  for (const value of [1, 2, 10, 20, Number.MAX_SAFE_INTEGER]) expect(runtimeMaxRunningSubagents(value)).toBe(value);
  expect(effectiveRuntimeLimits({ max_iters: 2000, max_running_subagents: 10 })).toMatchObject({ max_iters: 2000, max_running_subagents: 10 });
  expect(effectiveRuntimeLimits({ max_iters: 500, max_running_subagents: 3, extra: true })).toMatchObject({ max_iters: 500, max_running_subagents: 3, extra: true });
  expect(effectiveRuntimeLimits({ max_iters: null, max_running_subagents: null })).toEqual(PRODUCT_RUNTIME_INITIAL);
  for (const value of [0, -1, 1.5, true, "10", Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => runtimeMaxRunningSubagents(value)).toThrow("limit_config.max_running_subagents");
  }
});

it("budget validation accepts null and positive custom limits, rejects non-JSON numbers and never mutates the input", () => {
  for (const input of [{}, { max_iters: null, max_wall_s: null }, { max_iters: 2000, max_wall_s: 0.25 }, { max_iters: 500, max_wall_s: 7200 }]) {
    const before = { ...input };
    expect(() => validateRuntimeBudgets(input)).not.toThrow();
    expect(input).toEqual(before);
  }
  for (const field of ["max_iters", "max_wall_s"]) {
    for (const value of [0, -1, true, "2000", Infinity, NaN, ...(field === "max_iters" ? [1.5, Number.MAX_SAFE_INTEGER + 1] : [])]) {
      const input = { max_iters: null, max_wall_s: null, [field]: value };
      const before = { ...input };
      expect(() => validateRuntimeBudgets(input)).toThrow(`limit_config.${field}`);
      expect(input).toEqual(before);
    }
  }
});

it("output idle timeout defaults to 180 independently and requires positive finite seconds", () => {
  expect(runtimeModelOutputIdleTimeout(undefined)).toBe(180);
  expect(effectiveRuntimeLimits({ model_timeout_s: 17 }).model_output_idle_timeout_s).toBe(180);
  expect(effectiveRuntimeLimits({ model_timeout_s: 17, model_output_idle_timeout_s: 0.25 })).toMatchObject({ model_timeout_s: 17, model_output_idle_timeout_s: 0.25 });
  for (const value of [null, 0, -1, true, "180", Infinity, NaN]) {
    expect(() => runtimeModelOutputIdleTimeout(value)).toThrow("limit_config.model_output_idle_timeout_s");
  }
});

it("SDK puts subagent concurrency only on the top-level config and preserves explicit budgets", async () => {
  const configs: unknown[] = [];
  const sdk = new AnywhereClient({ baseUrl: "http://runtime-policy.invalid", auth: () => ({}), fetch: async (_url, options) => {
    const { config, request_id } = JSON.parse(String(options?.body));
    configs.push(config);
    return Response.json({ status: "accepted", request_id });
  } });
  for (const [budget, max_running_subagents] of [
    [{ max_steps: null, max_wall_s: 86400 }, null],
    [{ max_steps: 2000, max_wall_s: 86400 }, 10],
    [{ max_steps: 500, max_wall_s: 7200 }, 3],
    [{ max_steps: null, max_wall_s: null }, null],
  ] as const) {
    const subagents = [{ name: "child", description: "Child task", system_prompt: "Run task" }];
    const config = {
      agent: { model_policy: { model_id: "fixture" }, budget },
      models: [{ id: "fixture", name: "fixture", base_url: "http://runtime-policy.invalid/v1" }],
      permission: { preset: "readonly" },
      max_running_subagents, subagents,
    };
    await sdk.submitSessionInput({ session_id: "runtime-policy", request_id: `budget-${configs.length}`, input: { kind: "message", text: "fixture" }, config });
    expect(configs.at(-1)).toEqual(config);
  }
  await expect(sdk.submitSessionInput({
    session_id: "runtime-policy", input: { kind: "message", text: "fixture" },
    config: { permission: { preset: "readonly" }, agent: { budget: { max_steps: 0, max_wall_s: 0 } } },
  })).rejects.toThrow("Invalid request config");
  expect(configs).toHaveLength(4);
  expect(effectiveRuntimeLimits({})).toEqual(PRODUCT_RUNTIME_INITIAL);
  expect(effectiveRuntimeLimits({ max_iters: null, max_wall_s: null })).toEqual({ ...PRODUCT_RUNTIME_INITIAL, max_iters: null, max_wall_s: null });
});

it("Rust enforces a positive step limit and restores persisted nullable budgets after restart", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-rust-budget-")));
  let engine: Awaited<ReturnType<typeof startRustFixtureEngine>> | undefined;
  let model: { baseUrl: string; close(): Promise<void> } | undefined;
  try {
    const { startMockModel } = await import("../../../../anywhere-harness/packages/mock-model/src/server.mjs");
    const runningModel = await startMockModel();
    model = runningModel;
    engine = await startRustFixtureEngine(root);
    const { product_id, private_key_pem } = await registerProduct({ baseUrl: engine.baseUrl, name: "Rust budget fixture" });
    const transport = await fetchTransportKey({ baseUrl: engine.baseUrl });
    const connect = (baseUrl: string) => new AnywhereClient({ baseUrl,
      auth: jwtAuth(private_key_pem, product_id, { productAuthVersion: "1", productKeyVersion: "1" }) });
    const client = connect(engine.baseUrl);
    async function expectRun(active: AnywhereClient, sessionId: string, maxSteps: number | null) {
      let runId: string | undefined;
      await expect.poll(async () => {
        const [status] = (await active.readSessionStatuses([sessionId])).items;
        if (status?.result === "ok" && status.lifecycle === "active") runId = status.summary.last_completed?.run_id;
        return Boolean(runId);
      }, { timeout: 5_000 }).toBe(true);
      const { items } = await active.journal(sessionId, "m", { limit: 100 });
      const ended = items.find(row => row.type === "run.ended" && row.run_id === runId);
      expect(ended).toBeDefined();
      if (maxSteps === 1) expect(ended?.payload.stop_reason).toMatchObject({ kind: "max_steps_reached" });
      else expect(ended?.payload).toMatchObject({ outcome: "completed" });
      return runId;
    }

    const sessions = [];
    for (const [maxSteps, concurrency, scenario] of [[1, 3, "tool-loop"], [null, null, "one-run-basic"]] as const) {
      const { session_id } = await client.createSessionNext({ main_agent_id: "m", request_id: `create-${scenario}` });
      const budget = { max_steps: maxSteps, max_wall_s: null };
      const delivery = await client.submitSessionInput({ session_id, input: { kind: "message", text: "Rust budget fixture" }, config: {
        models: [{ id: "fixture", name: "fixture", provider: "openai-responses", base_url: runningModel.baseUrl,
          api_key: sealValue("synthetic-budget-key", transport.public_key_pem), extra_headers: { "x-mock-scenario": scenario } }],
        agent: { model_policy: { model_id: "fixture" }, budget },
        permission: { preset: "full_access" }, max_running_subagents: concurrency,
      } });
      expect(delivery.status).toBe("accepted");
      const runId = await expectRun(client, session_id, maxSteps);
      sessions.push({ session_id, runId, budget, max_running_subagents: concurrency });
    }
    expect(await engine.stop()).toEqual({ how: "terminated", code: 0 });
    engine = undefined;
    engine = await startRustFixtureEngine(root, { restart: true });
    const restored = connect(engine.baseUrl);
    const database = new Database(path.join(root, "engine", "engine.db"), { readonly: true, fileMustExist: true });
    try {
      const readConfig = database.prepare("SELECT config FROM view_agent WHERE session_id=? AND agent_id='m'");
      for (const { session_id, runId, budget, max_running_subagents } of sessions) {
        const row = readConfig.get(session_id) as { config: string };
        expect(JSON.parse(row.config)).toMatchObject({ agent: { budget }, max_running_subagents });
        expect(await expectRun(restored, session_id, budget.max_steps)).toBe(runId);
      }
    } finally { database.close(); }
  } finally {
    try { if (engine) expect(await engine.stop()).toEqual({ how: "terminated", code: 0 }); }
    finally { try { await model?.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); } }
  }
}, 30_000);
