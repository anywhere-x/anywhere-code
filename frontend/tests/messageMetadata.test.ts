import assert from "node:assert/strict";
import test from "node:test";
import { createSendIntents } from "../src/composables/sendIntent";
import { adoptUserScope } from "../src/utils/userScope";
import { projectInboxItem, pendingUserNodes, toItem } from "@anywhere-x/conversation-data";
import { withdrawnComposerDraft } from "../src/composables/withdrawnComposerDraft";

const metadata = { source: "product-defined", nested: { values: [null, false, 3, "备注"] }, content: "opaque" };

test("发送意图通过 API 序列化 metadata，失败重试保留捕获值和请求身份", async () => {
  adoptUserScope("metadata-owner");
  (globalThis as any).window = { location: { origin: "http://localhost:9001" } };
  const realFetch = globalThis.fetch;
  const bodies: any[] = [];
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(bodies.length === 1 ? { error: "retry" } : { status: "already_delivered" }), { status: bodies.length === 1 ? 503 : 200 });
  }) as typeof fetch;
  try {
    const { sessions } = await import("../src/api");
    const sends = createSendIntents({ requestId: () => "stable", create: async () => ({ id: "s" }), images: async () => [], chat: sessions.chat });
    const source = { sessionId: "s", sourceText: "body", content: "body", metadata: structuredClone(metadata), images: [], overrides: {}, selectionVersion: 1, workspaceChoiceVersion: 1 };
    const intent = sends.capture("draft", 1, source);
    source.metadata.source = "changed";
    await assert.rejects(sends.send(intent));
    await sends.send(intent);
    assert.equal(bodies.length, 2);
    for (const body of bodies) { assert.deepEqual(body.metadata, metadata); assert.equal(body.content, "body"); assert.equal(body.request_id, "stable"); }
    await sessions.chat("s", { request_id: "empty", content: "body", metadata: {} });
    assert.deepEqual(bodies[2].metadata, {});
    await sessions.chat("s", { request_id: "absent", content: "body" });
    assert.equal("metadata" in bodies[3], false);
    await sessions.chat("s", { request_id: "null", content: "body", metadata: null });
    assert.equal("metadata" in bodies[4], false);
  } finally { globalThis.fetch = realFetch; }
});

test("inbox → 未读节点/撤回稿及 timeline 两类消息保留外层 metadata", () => {
  const inbox = [{ arrival: 1, kind: "user_message", title: "", content: "body", request_id: "r", metadata }].map(projectInboxItem);
  assert.deepEqual(inbox[0].metadata, metadata);
  assert.deepEqual(pendingUserNodes(inbox, [])[0].metadata, metadata);
  const recovered = withdrawnComposerDraft(inbox[0]);
  assert.deepEqual(recovered.metadata, metadata);
  for (const kind of ["input.received", "inbox.message"]) {
    const item = { entry_key: "card", rev: 1, seq: 1, idx: 0, kind, payload: { request_id: "r", kind: "subagent_message", content: "body", messages: [{ content: "body", metadata: { unrelated: true } }], metadata } };
    const node = toItem(item as never)!;
    assert.deepEqual(node.metadata, metadata);
    const absent = toItem({ ...item, payload: { ...item.payload, metadata: undefined } } as never)!;
    assert.equal("metadata" in absent, false);
  }
});

test("聊天请求的模型和思考档位成对：都带或都不带；只带其一时整体不发送并沿用会话", async () => {
  adoptUserScope("pair-owner");
  (globalThis as any).window = { location: { origin: "http://localhost:9001" } };
  const realFetch = globalThis.fetch, realError = console.error;
  const bodies: any[] = [], reported: unknown[] = [];
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ status: "accepted" }), { status: 200 });
  }) as typeof fetch;
  console.error = (...args: unknown[]) => { reported.push(args); };
  try {
    const { sessions } = await import("../src/api");
    // The keys the request actually carries: a half must be absent, not present as undefined.
    const pick = (body: any) => Object.fromEntries(["model_id", "thinking"].filter(key => key in body).map(key => [key, body[key]]));
    // Both: the pair is sent exactly as named.
    await sessions.chat("s", { request_id: "both", content: "body" }, { model_id: "m1", thinking: "high" });
    assert.deepEqual(pick(bodies[0]), { model_id: "m1", thinking: "high" });
    // Neither: the session keeps the pair it last ran on, so the request names no half.
    await sessions.chat("s", { request_id: "neither", content: "body" }, {});
    assert.deepEqual(pick(bodies[1]), {});
    // One without the other is a caller's defect. The request still names neither — the product refuses a half,
    // and no half is invented here — and the defect is reported rather than swallowed.
    await sessions.chat("s", { request_id: "model-only", content: "body" }, { model_id: "m1" });
    assert.deepEqual(pick(bodies[2]), {});
    await sessions.chat("s", { request_id: "tier-only", content: "body" }, { thinking: "high" });
    assert.deepEqual(pick(bodies[3]), {});
    // An empty string is not a named half.
    await sessions.chat("s", { request_id: "blank", content: "body" }, { model_id: "m1", thinking: "" });
    assert.deepEqual(pick(bodies[4]), {});
    assert.equal(reported.length, 3);
  } finally { globalThis.fetch = realFetch; console.error = realError; }
});
