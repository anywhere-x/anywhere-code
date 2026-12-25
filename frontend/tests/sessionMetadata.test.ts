import assert from "node:assert/strict";
import test from "node:test";
import type { SessionConfig } from "../src/api";
import { projectAgent } from "../src/services/timeline/projection";
import { useSessionSync } from "../src/composables/useSessionSync";
import { adoptUserScope } from "../src/utils/userScope";
import { observationOpening } from "./fixtures/sessionObservation.mjs";

const metadata = { source: "session", nested: { values: [null, false, 3, "备注"] }, session_id: "opaque" };

test("创建 API 传递自由会话 metadata 并保留 background，不触发 chat", async () => {
  adoptUserScope("session-metadata-owner");
  (globalThis as any).window = { location: { origin: "http://localhost:9001" } };
  const realFetch = globalThis.fetch;
  const calls: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = (async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ id: "created" }));
  }) as typeof fetch;
  try {
    const { sessions } = await import("../src/api");
    const inputs: SessionConfig[] = [
      { request_id: "stable", metadata, background_messages: [{ role: "user", content: "background" }] },
      { metadata: {} }, {}, { metadata: null },
    ];
    for (const input of inputs) await sessions.create(input);
    assert.deepEqual(calls, inputs.map(body => ({ url: "/api/sessions/create", body })));
  } finally { globalThis.fetch = realFetch; }
});

test("Agent 投影保留会话对象和空对象，未声明返回 null，忽略消息和 config metadata", () => {
  for (const declared of [metadata, {}, null, undefined]) {
    const snapshot = { rev: 1, metadata: declared, pending_config: { metadata: { source: "config" } }, messages: [{ metadata: { source: "message" } }] };
    assert.deepEqual(projectAgent(snapshot as never)?.metadata, declared ?? null);
  }
  assert.equal(projectAgent(undefined), null);
});

test("会话元数据从新版首屏和 SSE 更新进入产品读面", { timeout: 5000 }, async () => {
  const realFetch = globalThis.fetch;
  const subscription = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  let published = () => {};
  const opening = observationOpening("metadata-session", "main");
  opening.snapshot = { ...opening.snapshot, metadata };
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/sessions/updates/subscribe")) {
      return new Response(new ReadableStream<Uint8Array>({ start(stream) {
        stream.enqueue(new TextEncoder().encode('event: live_snapshot\ndata: {"items":[]}\n\n'));
        subscription.resolve(stream);
        init?.signal?.addEventListener("abort", () => stream.close(), { once: true });
      } }), { headers: { "Content-Type": "text/event-stream" } });
    }
    assert.ok(String(url).endsWith("/sessions/timeline/read"));
    return Response.json(opening);
  }) as typeof fetch;
  const sync = useSessionSync({ onStatus: () => published() });
  try {
    assert.deepEqual(await sync.open("metadata-session", "main"), { status: "loaded" });
    assert.deepEqual(sync.agent.value?.metadata, metadata);
    const controller = await subscription.promise;
    for (const [index, declared] of [{}, undefined].entries()) {
      const delivered = new Promise<void>(resolve => { published = resolve; });
      const revision = index + 2;
      const snapshot = {
        ...opening.snapshot,
        rev: revision,
        metadata: declared,
        agents: opening.snapshot.agents.map(agent => ({ ...agent, rev: revision })),
      };
      controller.enqueue(new TextEncoder().encode(`id: metadata-${revision}\nevent: update\ndata: ${JSON.stringify({ snapshot })}\n\n`));
      await delivered;
      assert.deepEqual(sync.agent.value?.metadata, declared ?? null);
    }
  } finally { sync.close(); globalThis.fetch = realFetch; }
});
