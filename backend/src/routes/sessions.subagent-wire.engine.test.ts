/**
 * Positive acceptance for subagent model_policy on POST /sessions/inputs/submit, measured on the engine's REAL
 * outbound HTTP (loopback fixture captures every request body) — the product-side twin of the engine's own
 * `catalogue_dispatch_sends_the_selected_model_and_thinking_level` (engine-server/tests/dispatch_subagent.rs).
 *
 * An inline child model is rejected at the SDK boundary. A catalogue selection preserves the child's
 * model and selected `reasoning.effort` through its terminal state. The engine and device are the installed
 *   pair, resolved through @anywhere-x/engine as the product does. To probe a frozen build instead, name its
 *   pair for the test run only (the product never reads these):
 *     ANYWHERE_TEST_ENGINE_BIN=<frozen>/anywhere-engine ANYWHERE_TEST_DEVICE_BIN=<frozen>/anywhere-device \
 *       npx vitest run src/routes/sessions.subagent-wire.engine.test.ts
 */
import { afterAll, expect, it, vi } from "vitest";
import { AnywhereClient, RequestConfigValidationError, deviceFileUri, registerProduct, sealValue } from "@anywhere-x/engine-sdk";
import { startRustConversationFixture } from "../../test-fixtures/rust-backend";
import { startLoopbackModel, type LoopbackModelFixture } from "../../test-fixtures/loopback-model";

const PARENT_WIRE = "parent-wire-model", CHILD_WIRE = "child-wire-model";
const CHILD_TASK = "Report the synthetic review result.";
const CHILD_RESULT = "child review complete (fixture)";
interface Arm { fixture: Awaited<ReturnType<typeof startRustConversationFixture>>; loopback: LoopbackModelFixture; client: AnywhereClient; publicKey: string }
const PARENT_TURNS = [
  // Parent: turn 0 dispatches. The child's level comes from its declaration — inline `thinking_level` (ARM A) or
  // `model_policy.thinking_level` (ARM B). Later turns finish with text (the parent collects the child result).
  { tool: { call_id: "p0-dispatch", name: "DispatchSubagent", arguments: { template: "explore", task_title: "P0 review", task: CHILD_TASK } } },
  { text: "parent collected the child result" }, { text: "parent read the child result" }, { text: "parent done" },
];
/** One fully isolated arm: its own loopback model server, its own engine process, its own product registration. */
async function startArm(): Promise<Arm> {
  const loopback = await startLoopbackModel({ [PARENT_WIRE]: PARENT_TURNS, [CHILD_WIRE]: [{ text: CHILD_RESULT }, { text: CHILD_RESULT }] });
  const fixture = await startRustConversationFixture("spawn-arms", { startModel: async () => loopback });
  const registered = await registerProduct({ baseUrl: fixture.engineBase, name: "isolated-product-spawn-arms" });
  const { jwtAuth, probeProductIdentity } = await import("@anywhere-x/engine-sdk");
  const client = new AnywhereClient({ baseUrl: fixture.engineBase, authorizationContextId: "spawn-arms", auth: jwtAuth(registered.private_key_pem, registered.product_id, { productAuthVersion: "1", productKeyVersion: "1" }) });
  const publicKey = (await probeProductIdentity({ baseUrl: fixture.engineBase, privateKeyPem: registered.private_key_pem, productId: registered.product_id })).discovery.public_key_pem;
  return { fixture, loopback, client, publicKey };
}
const stopArm = async (arm: Arm | undefined) => { await arm?.fixture?.close(); await arm?.loopback?.close(); };
afterAll(async () => { vi.unstubAllGlobals(); });

/** One catalogue entry. Level → wire mapping copied from the engine acceptance test: the selected level's
 *  extra_body becomes `reasoning.effort` on the wire. */
const catalog = (arm: Arm, id: string, wire: string) => ({ id, provider: "openai-responses", name: wire, base_url: arm.loopback.baseUrl, api_key: sealValue("fixture-only", arm.publicKey),
  context_window_tokens: 128000, max_tokens: 64, input_types: ["text/plain"],
  thinking_levels: [{ id: "medium", extra_body: { reasoning: { effort: "medium" } } }, { id: "high", extra_body: { reasoning: { effort: "high" } } }],
  default_thinking_level: "medium" });

/** One arm: submit, drive the scripted parent/child, and read back what the engine put on the wire. */
async function runArm(arm: Arm, label: string, subagents: unknown[], childCatalogue: unknown[]) {
  // Do NOT reset the shared capture buffer (it would desynchronise waiters); instead remember where this arm starts
  // and only match requests captured from here on.
  const { loopback, client } = arm;
  const sid = (await client.createSessionNext({ request_id: `create-${label}` })).session_id;
  const verdict = await client.submitSessionInput({ session_id: sid, request_id: `in-${label}`, input: { kind: "message", text: "run the review" }, config: {
    agent: { name: "m", model_policy: { model_id: "parent-model" } },
    models: [catalog(arm, "parent-model", PARENT_WIRE), ...childCatalogue], permission: { preset: "full_access" },
    devices: { list: [{ id: "fixture-local", type: "local", root: arm.fixture.deviceRoot }] },
    workspaces: { list: [{ id: "workspace", root_uri: deviceFileUri("fixture-local", arm.fixture.deviceRoot) }], active: "workspace" }, subagents,
  } as never }).then(r => ({ ok: r.status }), e => ({ refused: e.code, message: String(e.message).slice(0, 200) }));
  // Parent turn 0 must arrive and dispatch. Then either the parent's follow-up or the child's first call arrives
  // (order is not guaranteed) — wait specifically for the CHILD's wire model.
  expect(verdict).toEqual({ ok: "accepted" });
  const parent = await loopback.requestFor(PARENT_WIRE);
  let child: Awaited<ReturnType<typeof loopback.requestFor>> | undefined;
  let childError = "child request never arrived";
  try { child = await loopback.requestFor(CHILD_WIRE); childError = ""; } catch (error) { childError = String((error as Error).message).slice(0, 200); }
  // Child terminal state + engine's own record of the child agent (model id / level).
  // The parent's requests captured AFTER the child request: these carry the child's result back into the parent.
  const childIndex = loopback.requests.findIndex(r => r.model === CHILD_WIRE);
  const parentAfterChild = () => loopback.requests.slice(childIndex + 1).filter(r => r.model === PARENT_WIRE);
  let parentSawResult: Array<{ index: number; text: string }> = [];
  for (let i = 0; i < 60 && !parentSawResult.some(x => x.text.includes(CHILD_RESULT)); i++) {
    parentSawResult = parentAfterChild().map((r, k) => ({ index: childIndex + 1 + k, text: JSON.stringify(r.input ?? "") }));
    if (!parentSawResult.some(x => x.text.includes(CHILD_RESULT))) await new Promise(r => setTimeout(r, 100));
  }
  const timeline = await client.readSessionTimeline(sid, { expand_recent: 3 });
  const dispatch = timeline.items.find(i => i.kind === "tool.ended" && (i as { name?: string }).name === "DispatchSubagent") as { outcome?: string; message?: { content?: string } } | undefined;
  const rejected = timeline.items.find(i => i.kind === "input.rejected") as { error?: { code?: string; message?: string } } | undefined;
  const childFacts = await Promise.all(timeline.snapshot.subagents.map(async directory => {
    const { snapshot } = await client.readSessionTimeline(sid, { agent_id: directory.agent_id });
    const agent = snapshot.agents.find(item => item.agent_id === directory.agent_id);
    return { directory, agent };
  }));
  console.log(`[arms] ${label} verdict=${JSON.stringify(verdict)} dispatch=${dispatch?.outcome ?? "none"} dispatchMsg=${JSON.stringify(String(dispatch?.message?.content ?? "").slice(0, 220))} parentWire=${parent.model} child=${child ? `model=${child.model} effort=${child.effort}` : `NONE (${childError})`} rejected=${rejected ? rejected.error?.code : "none"}`);
  return { verdict, parent, child, childError, childFacts, dispatch: dispatch?.outcome ?? "none",
    dispatchMessage: String(dispatch?.message?.content ?? "").slice(0, 200), parentSawResult };
}

it("rejects a legacy inline child model before submitting an input", async () => {
  const arm = await startArm();
  try {
    const { session_id } = await arm.client.createSessionNext({ request_id: "create-inline" });
    await expect(arm.client.submitSessionInput({
      session_id, input: { kind: "message", text: "run the review" }, config: {
        agent: { model_policy: { model_id: "parent-model" } },
        models: [catalog(arm, "parent-model", PARENT_WIRE)],
        permission: { preset: "full_access" },
        subagents: [{ name: "explore", description: "Read the synthetic task", model: catalog(arm, "child-model", CHILD_WIRE) }],
      },
    })).rejects.toBeInstanceOf(RequestConfigValidationError);
    const opening = await arm.client.readSessionTimeline(session_id);
    expect(opening.snapshot.queued_inputs).toEqual([]);
    expect(opening.items).toEqual([]);
    expect(arm.loopback.requests).toEqual([]);
  } finally { await stopArm(arm); }
});

it("ARM B — child with model_policy ONLY: POSITIVE acceptance (child Run calls the child wire model with reasoning.effort=high)", async () => {
  const arm = await startArm();
  try {
    const r = await runArm(arm, "policy", [
      { name: "explore", description: "Read the synthetic task", model_policy: { model_id: "child-model", thinking_level: "high" } },
    ], [catalog(arm, "child-model", CHILD_WIRE)]);
    expect(r.dispatch, `dispatch message: ${r.dispatchMessage}`).toBe("completed");
    expect(r.child, `child request: ${r.childError}`).toBeDefined();
    expect(r.child!.model).toBe(CHILD_WIRE);
    expect(r.child!.effort).toBe("high");
    // The engine's own record of the child agrees: its model identity and the selected level.
    expect(r.childFacts).toHaveLength(1);
    const { agent, directory } = r.childFacts[0];
    expect(agent).toMatchObject({
      model_id: "child-model", thinking_level: "high", last_outcome: "completed",
      last_completed: { outcome: "completed", run_id: expect.stringMatching(/.+/) },
    });
    expect(directory).toMatchObject({ last_outcome: "completed", finished_at: expect.any(Number) });
    // The parent read back exactly ONE child result: the result text appears in the parent's subsequent wire
    // request input, and the subagent_result envelope names the child (mirrors dispatch_subagent.rs:682).
    const carriers = r.parentSawResult.filter(x => x.text.includes(CHILD_RESULT));
    expect(carriers.length, `parent requests carrying the child result: ${r.parentSawResult.length} after child`).toBe(1);
    expect(carriers[0].text).toContain("subagent_result");
    expect(carriers[0].text).toContain(directory.agent_id);
    console.log(`[arms] policy VERDICT child-run=${agent?.last_completed?.run_id}:${agent?.last_completed?.outcome} parent-read-child-result=exactly-one`);
  } finally { await stopArm(arm); }
}, 120_000);
