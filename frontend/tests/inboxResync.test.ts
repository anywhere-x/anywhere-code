import assert from "node:assert/strict";
import test from "node:test";
import { useSessionSync } from "../src/composables/useSessionSync";
import { observationOpening } from "./fixtures/sessionObservation.mjs";

test("原连接应用撤回后的收件箱快照并保留历史分页与已加载详情", { timeout: 5000 }, async () => {
  const original = globalThis.fetch;
  let pages = 0;
  let details = 0;
  const run = { kind: "run", item_id: "already-expanded", run_id: "already-expanded",
    agent_id: "main", seq: 1, idx: 0, rev: 1, step: 0, outcome: "completed" };
  const opening = observationOpening("session", "main", {
    items: [run], before: "older-cursor", runId: "current", agent: { rev: 4 },
  });
  const requests: Array<{ session_id: string; agent_id: string; observation_cursor: string }> = [];
  const subscription = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  let published = () => {};
  let aborted = 0;
  const pushInbox = async (rev: number, items: unknown[]) => {
    const controller = await subscription.promise;
    const delivered = new Promise<void>(resolve => { published = resolve; });
    const snapshot = {
      ...opening.snapshot,
      rev,
      agents: opening.snapshot.agents.map(agent => ({ ...agent, rev })),
      queued_inputs: items,
    };
    controller.enqueue(new TextEncoder().encode(`id: ${rev}-inbox\nevent: update\ndata: ${JSON.stringify({ snapshot })}\n\n`));
    await delivered;
  };
  globalThis.fetch = (async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/sessions/timeline/read")) {
      if (body.run_id) {
        details++;
        return Response.json({ run, items: [] });
      }
      pages++;
      return Response.json(opening);
    }
    assert.ok(String(url).endsWith("/sessions/updates/subscribe"));
    requests.push(body);
    return new Response(new ReadableStream<Uint8Array>({ start(current) {
      current.enqueue(new TextEncoder().encode('event: live_snapshot\ndata: {"items":[]}\n\n'));
      subscription.resolve(current);
      init?.signal?.addEventListener("abort", () => { aborted++; current.close(); }, { once: true });
    } }), { headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;
  const sync = useSessionSync({ onStatus: () => published() });
  try {
    assert.deepEqual(await sync.open("session", "main"), { status: "loaded" });
    await sync.expandRun("already-expanded");
    assert.equal(details, 1);
    const unread = { arrival: 1, request_id: "queued", kind: "user_message", title: "", content: "unread", attachments: [] };
    await pushInbox(5, [unread]);
    assert.equal(sync.inbox.value?.items[0]?.requestId, "queued");

    await pushInbox(6, []);
    assert.equal(sync.agent.value?.status, "running");
    assert.deepEqual(sync.inbox.value?.items, []);
    await pushInbox(7, [{ ...unread, arrival: 2, request_id: "next" }]);
    assert.equal(sync.inbox.value?.items[0]?.requestId, "next");
    assert.equal(sync.connected.value, true);
    assert.equal(sync.olderCursor.value, "older-cursor");
    assert.equal(sync.hasMore.value, true);
    assert.equal(sync.loadedRunIds.value.has("already-expanded"), true);
    await sync.expandRun("already-expanded");
    assert.equal(details, 1, "expanded run detail stays cached after the inbox update");
    assert.equal(pages, 1, "inbox changes do not reload the first page");
    assert.deepEqual(requests, [{
      session_id: "session", agent_id: "main", observation_cursor: opening.observation_cursor,
    }]);
    assert.equal(aborted, 0);
  } finally { sync.close(); globalThis.fetch = original; }
});
