import assert from "node:assert/strict";
import test from "node:test";
import { nextTick, watch } from "vue";

import { useReferenceContext } from "../src/composables/referenceContext.ts";
import { useSessionSync } from "../src/composables/useSessionSync.ts";
import { markdownWorkspaceDevice } from "../src/utils/markdownLinks.ts";
import { observationOpening } from "./fixtures/sessionObservation.mjs";

const encoder = new TextEncoder();
const json = (body: unknown) => Response.json(body);
const run = (id: string, seq: number, rev = 1) => ({
  item_id: id, run_id: id, agent_id: "main", kind: "run", seq, idx: 0, rev, outcome: "completed",
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function subscription(controller = deferred<ReadableStreamDefaultController<Uint8Array>>()) {
  return new Response(new ReadableStream<Uint8Array>({ start: controller.resolve }), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("文本预览和同目录快照不改变引用范围，设备或目录实际变化才通知", { timeout: 5000 }, async () => {
  const originalFetch = globalThis.fetch;
  const connected = deferred<ReadableStreamDefaultController<Uint8Array>>();
  const workspace = (cwd: string, device: string) => ({
    id: "project", cwd, list: [{ id: "project", cwd, device }],
  });
  const opening = observationOpening("session", "main", {
    runId: "active",
    agent: { workspace: workspace("/demo", "local") },
  });
  globalThis.fetch = async request => String(request).endsWith("/updates/subscribe")
    ? subscription(connected) : json(opening);
  let received = deferred();
  const sync = useSessionSync({ onSessionState: () => received.resolve() });
  const scope = useReferenceContext(
    () => markdownWorkspaceDevice(sync.agent.value?.workspace),
    () => sync.agent.value?.workspace?.cwd,
  );
  const scopes: Array<typeof scope.value> = [];
  const stop = watch(scope, value => scopes.push(value));

  try {
    assert.equal((await sync.open("session", "main")).status, "loaded");
    const stream = await connected.promise;
    async function publish(event: string, data: unknown, cursor?: string) {
      received = deferred();
      stream.enqueue(encoder.encode(`${cursor ? `id: ${cursor}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      await received.promise;
      await nextTick();
    }
    const preview = {
      item_id: "answer", agent_id: "main", run_id: "active", kind: "assistant_text",
      step: 1, attempt: 0, started_at: 100, ended_at: null, stats: null,
    };
    const [agent] = opening.snapshot.agents;
    async function publishWorkspace(rev: number, nextWorkspace: ReturnType<typeof workspace> | null) {
      await publish("update", {
        snapshot: { ...opening.snapshot, rev, agents: [{ ...agent, rev, workspace: nextWorkspace }] },
      }, `fixture-${rev}`);
    }

    await publish("live_snapshot", { items: [] });
    const initialScope = scope.value;
    assert.deepEqual(initialScope, { deviceId: "local", workspace: "/demo" });
    scopes.length = 0;
    await publish("live", { agent_id: "main", rev: 1, op: { put: { item: { ...preview, text: "第一段" } } } });
    assert.equal(sync.live.value.items.answer?.text, "第一段");
    assert.equal(scope.value, initialScope);
    await publish("live", { agent_id: "main", rev: 2, op: { append: { key: preview.item_id, field: "text", offset: 3, text: "第二段" } } });
    assert.equal(sync.live.value.items.answer?.text, "第一段第二段");
    assert.equal(scope.value, initialScope);
    await publishWorkspace(2, workspace("/demo", "local"));
    assert.equal(sync.agent.value?.rev, 2);
    assert.equal(scope.value, initialScope);
    assert.deepEqual(scopes, []);

    await publishWorkspace(3, workspace("/other", "local"));
    await publishWorkspace(4, workspace("/other", "remote"));
    await publishWorkspace(5, null);
    await publishWorkspace(6, workspace("/demo", "local"));
    assert.deepEqual(scopes, [
      { deviceId: "local", workspace: "/other" },
      { deviceId: "remote", workspace: "/other" },
      undefined,
      { deviceId: "local", workspace: "/demo" },
    ]);
  } finally {
    stop();
    sync.close();
    globalThis.fetch = originalFetch;
  }
});

test("只有首屏和分页推进历史覆盖，实时和详情使用各自的版本", async () => {
  const originalFetch = globalThis.fetch;
  const connected = deferred<ReadableStreamDefaultController<Uint8Array>>();
  const incremental = deferred();
  const latest = run("latest", 80);
  const earlier = run("earlier", 20, 2);
  const olderPage = deferred<Response>();
  let olderReads = 0;
  globalThis.fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(input).endsWith("/updates/subscribe")) return subscription(connected);
    if (body.run_id) return json({ run: earlier, items: [{
      item_id: "tool", agent_id: "main", run_id: "earlier", kind: "tool.ended", seq: 21, idx: 0, rev: 2,
    }] });
    if (body.before === "older") { olderReads++; return olderPage.promise; }
    if (body.before === "empty") return json({ items: [], before: null });
    return json(observationOpening("session", "main", { items: [latest], before: "older" }));
  };
  const sync = useSessionSync({
    onSessionState(entries, _live, _inbox, _complete, origin) {
      if (origin.kind === "incremental" && entries.some(item => item.entry_key === "earlier")) {
        incremental.resolve();
      }
    },
  });
  try {
    assert.equal((await sync.open("session", "main")).status, "loaded");
    assert.equal(sync.historyStartSeq.value, 80);
    const stream = await connected.promise;
    stream.enqueue(encoder.encode(
      'id: later\nevent: update\ndata: ' + JSON.stringify({ upsert_items: [earlier] }) + '\n\n',
    ));
    await incremental.promise;
    assert.equal(sync.historyStartSeq.value, 80);
    await sync.expandRun("earlier");
    assert.equal(sync.loadedRunIds.value.has("earlier"), true);
    assert.equal(sync.historyStartSeq.value, 80);

    const first = sync.loadOlder();
    assert.equal(sync.loadOlder(), first);
    assert.equal(sync.loadingOlder.value, true);
    olderPage.resolve(json({ items: [run("history", 40)], before: "empty" }));
    assert.equal((await first).status, "loaded");
    assert.equal(olderReads, 1);
    assert.equal(sync.historyStartSeq.value, 40);
    assert.equal((await sync.loadOlder()).status, "loaded");
    assert.equal(sync.historyStartSeq.value, 40);
    assert.equal(sync.hasMore.value, false);
  } finally {
    sync.close();
    globalThis.fetch = originalFetch;
  }
});

test("切换同会话代理后，旧分页结果不会落入新代理或清除新请求", async () => {
  const originalFetch = globalThis.fetch;
  const previous = deferred<Response>();
  const current = deferred<Response>();
  const sync = useSessionSync();
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/updates/subscribe")) return subscription();
    const { session_id, agent_id, before } = JSON.parse(String(init?.body));
    if (before) return agent_id === "main" ? previous.promise : current.promise;
    return json(observationOpening(session_id, agent_id, {
      mainAgentId: "main", before: agent_id + "-older",
      items: [{ ...run("opening", 80), agent_id }],
    }));
  };
  try {
    await sync.open("session", "main");
    const stale = sync.loadOlder();
    const open = sync.open("session", "child");
    assert.equal(sync.historyStartSeq.value, null);
    await open;
    const page = sync.loadOlder();
    previous.resolve(json({ items: [run("old", 1)], before: null }));
    assert.equal((await stale).status, "cancelled");
    assert.equal(sync.loadOlder(), page);
    assert.equal(sync.historyStartSeq.value, 80);
    current.resolve(json({ items: [{ ...run("child-history", 40), agent_id: "child" }], before: null }));
    assert.equal((await page).status, "loaded");
    assert.equal(sync.historyStartSeq.value, 40);
    sync.close();
    assert.equal(sync.historyStartSeq.value, null);
  } finally {
    sync.close();
    globalThis.fetch = originalFetch;
  }
});

test("错误的分页响应保持游标，重读成功才推进覆盖范围", async () => {
  const originalFetch = globalThis.fetch;
  const sync = useSessionSync();
  let valid = false;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/updates/subscribe")) return subscription();
    const body = JSON.parse(String(init?.body));
    if (body.before) {
      assert.equal(body.before, "older");
      return json(valid
        ? { items: [run("old", 40)], before: null }
        : { run: run("old", 40), items: [] });
    }
    return json(observationOpening("session", "main", { items: [run("new", 80)], before: "older" }));
  };
  try {
    await sync.open("session", "main");
    const failed = await sync.loadOlder();
    assert.equal(failed.status, "failed");
    if (failed.status === "failed") assert.equal(failed.error.code, "TIMELINE_INVALID_RESPONSE");
    assert.equal(sync.hasMore.value, true);
    assert.equal(sync.historyStartSeq.value, 80);
    valid = true;
    assert.equal((await sync.loadOlder()).status, "loaded");
    assert.equal(sync.hasMore.value, false);
    assert.equal(sync.historyStartSeq.value, 40);
  } finally {
    sync.close();
    globalThis.fetch = originalFetch;
  }
});

test("完成摘要要等对应终态 Run 进入时间线才能作为已读位置", async () => {
  const originalFetch = globalThis.fetch;
  const completion = { run_id: "completed-visible", outcome: "completed", ended_at: 100 };
  let includeRun = false;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/updates/subscribe")) return subscription();
    return json(observationOpening("visible", "main", {
      agent: { rev: 3, last_completed: completion },
      items: includeRun ? [run(completion.run_id, 10, 3)] : [],
    }));
  };
  const sync = useSessionSync();
  try {
    await sync.open("visible", "main");
    assert.equal(sync.loaded.value, true);
    assert.equal(sync.visibleCompletion.value, null);
    includeRun = true;
    await sync.open("visible", "main");
    assert.deepEqual(sync.visibleCompletion.value, { sessionId: "visible", agentId: "main", runId: completion.run_id, rev: 3 });
    sync.close();
    assert.equal(sync.visibleCompletion.value, null);
  } finally {
    sync.close();
    globalThis.fetch = originalFetch;
  }
});
