/** Product transport and state through the SDK session observation protocol. */

import assert from "node:assert/strict";
import test from "node:test";
import { observationPreviews, type ObservationState } from "@anywhere-x/engine-sdk/browser";

import {
  TIMELINE_INVALID_RESPONSE,
  createSessionObservation,
  readErrorFromResponse,
} from "../src/services/timeline/gateway.ts";
import type { TimelineReadError } from "../src/services/timeline/viewTypes.ts";
import { startSessionObservation } from "../src/services/timeline/sessionObservation.ts";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope.ts";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function stubFetch(responder: (call: FetchCall) => Response): FetchCall[] {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
  return calls;
}

function restoreFetch(calls: FetchCall[]): FetchCall[] {
  void calls;
  globalThis.fetch = originalFetch;
  return calls;
}

const originalFetch = globalThis.fetch;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function sessionOpening(cursor: string, before: string | null, itemIds: string[]) {
  return {
    snapshot: {
      session_id: "session", main_agent_id: "m", lifecycle: "active", activity: "idle",
      agents: [{ agent_id: "m", rev: 0, status: "idle", suspended: false, stage: null, tool_sources: [], inherited_subagents: [], context_usage: null }],
      rev: 0, subagents: [], subagents_rev: 0, queued_inputs: [], pending_blocks: [],
    },
    before, observation_cursor: cursor,
    items: itemIds.map(item_id => ({ item_id, kind: "input", rev: 1 })),
  };
}

test("会话观察控制器合并实时帧和分页，并丢弃回退前已发出的旧页", { timeout: 5000 }, async () => {
  const opening = deferred<void>();
  const committed = deferred<void>();
  const previewObserved = deferred<ObservationState>();
  const rebuilt = deferred<void>();
  const latePage = deferred<Response>();
  const subscription = deferred<ReadableStreamDefaultController<Uint8Array>>();
  const reconnect = deferred<void>();
  const observed: Array<{ ids: string[]; cursor?: string; reset?: string }> = [];
  const failures: TimelineReadError[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  let stopped = 0;
  let pageReads = 0;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (String(url).endsWith("/timeline/read")) {
      if (body.before === "late") return latePage.promise;
      if (body.before === "older") return jsonResponse({
        items: [{ item_id: "history", kind: "assistant_message", rev: 1, replaces: ["replaced-preview"] }],
        before: "late",
      });
      return jsonResponse(++pageReads === 1
        ? sessionOpening("initial", "older", ["old"])
        : sessionOpening("rebuilt", null, ["retained"]));
    }
    if (body.observation_cursor === "rebuilt") reconnect.resolve();
    return new Response(new ReadableStream<Uint8Array>({
      start: controller => {
        if (body.observation_cursor === "initial") subscription.resolve(controller);
      },
      cancel: () => { stopped += 1; },
    }), { headers: { "Content-Type": "text/event-stream" } });
  };
  const observation = startSessionObservation("session", {
    limit: 20,
    onState: state => {
      observed.push({ ids: [...state.items.keys()], cursor: state.cursor, reset: state.reset?.reason });
      if (state.cursor === "initial") opening.resolve();
      if (state.cursor === "committed") committed.resolve();
      if (state.cursor === "rebuilt") rebuilt.resolve();
      if (Object.hasOwn(state.preview.items, "replaced-preview")) previewObserved.resolve(state);
    },
    onFailure: failure => failures.push(failure),
  });
  try {
    await opening.promise;
    const stream = await subscription.promise;
    const older = observation.loadOlder();
    assert.equal(observation.loadOlder(), older, "one in-flight request per history cursor");
    assert.equal(await older, "loaded");
    assert.deepEqual(observed.at(-1)?.ids, ["history", "old"]);
    const preview = { item_id: "replaced-preview", agent_id: "m", kind: "assistant_text", text: "already committed" };
    stream.enqueue(new TextEncoder().encode(
      `event: live_snapshot\ndata: ${JSON.stringify({ items: [preview] })}\n\n`,
    ));
    const previewState = await previewObserved.promise;
    assert.deepEqual(observationPreviews(previewState), []);
    assert.deepEqual([...previewState.items.keys()], ["history", "old"]);
    stream.enqueue(new TextEncoder().encode(
      'event: update\nid: committed\ndata: {"upsert_items":[{"item_id":"live","kind":"input","rev":2}]}\n\n',
    ));
    await committed.promise;
    assert.deepEqual(observed.at(-1)?.ids, ["history", "old", "live"]);
    const stale = observation.loadOlder();
    stream.enqueue(new TextEncoder().encode('event: reset\ndata: {"reason":"history_changed"}\n\n'));
    await rebuilt.promise;
    await reconnect.promise;
    latePage.resolve(jsonResponse({ items: [{ item_id: "stale", kind: "input", rev: 1 }], before: null }));
    assert.equal(await stale, "cancelled");
    assert.deepEqual(observed.slice(-2), [
      { ids: [], cursor: undefined, reset: "history_changed" },
      { ids: ["retained"], cursor: "rebuilt", reset: undefined },
    ]);
    assert.deepEqual(bodies.map(body => body.before ?? body.observation_cursor ?? "open"),
      ["open", "initial", "older", "late", "open", "rebuilt"]);
    assert.deepEqual(failures, []);
  } finally {
    latePage.resolve(jsonResponse({ items: [], before: null }));
    observation.close();
    await observation.done;
    globalThis.fetch = originalFetch;
  }
  assert.equal(stopped, 2);
});

test("会话观察在账号切换时立即取消当前 SSE，迟到数据无权发布", { timeout: 5000 }, async () => {
  adoptUserScope("original-owner");
  const connected = deferred<void>();
  const pageSent = deferred<void>();
  const oldResponse = deferred<Response>();
  const observed: string[][] = [];
  let cancelled = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/timeline/read")) {
      if (JSON.parse(String(init?.body)).before) {
        pageSent.resolve();
        return oldResponse.promise;
      }
      return jsonResponse(sessionOpening("initial", "older", ["original"]));
    }
    return new Response(new ReadableStream<Uint8Array>({
      start: () => connected.resolve(),
      cancel: () => { cancelled = true; },
    }), { headers: { "Content-Type": "text/event-stream" } });
  };
  const observation = startSessionObservation("session", {
    limit: 20,
    onState: state => observed.push([...state.items.keys()]),
    onFailure: () => assert.fail("account cancellation should not report a read error"),
  });
  try {
    await connected.promise;
    const older = observation.loadOlder();
    await pageSent.promise;
    adoptUserScope("new-owner");
    await observation.done;
    assert.equal(cancelled, true);
    oldResponse.resolve(jsonResponse({ items: [{ item_id: "late", kind: "input", rev: 1 }], before: null }));
    assert.equal(await older, "cancelled");
    assert.deepEqual(observed, [["original"]]);
  } finally {
    oldResponse.resolve(jsonResponse({ items: [], before: null }));
    observation.close();
    await observation.done;
    globalThis.fetch = originalFetch;
    clearUserScope();
  }
});

test("Run 详情只为当前终态版本确认完整性，回退前发出的详情无效", { timeout: 5000 }, async () => {
  const initialStream = deferred<ReadableStreamDefaultController<Uint8Array>>();
  const rebuiltStream = deferred<ReadableStreamDefaultController<Uint8Array>>();
  const rebuilt = deferred<void>();
  const updated = deferred<void>();
  const lateDetail = deferred<Response>();
  const failed: TimelineReadError[] = [];
  const observed: Array<{ state: ObservationState; complete: string[] }> = [];
  const run = { item_id: "finished", kind: "run", agent_id: "m", run_id: "finished", seq: 3, idx: 0, rev: 9, outcome: "completed" };
  const responseItem = {
    item_id: "answer", kind: "assistant_message", agent_id: "m", run_id: "finished",
    seq: 8, idx: 0, rev: 8, step: 1, replaces: ["preview"], text: "verified",
  };
  let openings = 0;
  let detailReads = 0;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/timeline/read") && body.run_id === "finished") {
      assert.deepEqual(body, { session_id: "session", run_id: "finished" });
      switch (++detailReads) {
        case 1: return lateDetail.promise;
        case 2: return jsonResponse({ run: { ...run, agent_id: "different" }, items: [{ ...responseItem, agent_id: "different" }] });
        case 3: return jsonResponse({ run: { ...run, rev: 7 }, items: [responseItem] });
        default: return jsonResponse({ run, items: [responseItem] });
      }
    }
    if (String(url).endsWith("/timeline/read")) {
      if (body.before === "older") return jsonResponse({ items: [run], before: null });
      return jsonResponse(++openings === 1
        ? sessionOpening("initial", "older", ["partial"])
        : { ...sessionOpening("rebuilt", null, []), items: [run] });
    }
    return new Response(new ReadableStream<Uint8Array>({
      start: controller => {
        if (body.observation_cursor === "initial") initialStream.resolve(controller);
        if (body.observation_cursor === "rebuilt") rebuiltStream.resolve(controller);
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  };
  const observation = startSessionObservation("session", {
    limit: 20,
    onState: (state, completeRunIds) => {
      observed.push({ state, complete: [...completeRunIds] });
      if (state.cursor === "rebuilt") rebuilt.resolve();
      if (state.cursor === "committed-after-detail") updated.resolve();
    },
    onFailure: failure => failed.push(failure),
  });
  try {
    const stream = await initialStream.promise;
    assert.equal(await observation.loadRun("finished"), "cancelled");
    assert.equal(await observation.loadOlder(), "loaded");
    assert.deepEqual(observed.at(-1)?.complete, []);

    const outdated = observation.loadRun("finished");
    assert.equal(observation.loadRun("finished"), outdated);
    stream.enqueue(new TextEncoder().encode('event: reset\ndata: {"reason":"history_changed"}\n\n'));
    await rebuilt.promise;
    lateDetail.resolve(jsonResponse({ run, items: [responseItem] }));
    assert.equal(await outdated, "cancelled");
    assert.equal(observed.at(-1)?.state.items.has("answer"), false);
    assert.deepEqual(observed.at(-1)?.complete, []);

    assert.equal(await observation.loadRun("finished"), "failed");
    assert.equal(failed.at(-1)?.code, TIMELINE_INVALID_RESPONSE);
    assert.equal(await observation.loadRun("finished"), "cancelled");
    assert.equal(observed.at(-1)?.state.items.has("answer"), false);

    assert.equal(await observation.loadRun("finished"), "loaded");
    assert.deepEqual(observed.at(-1)?.complete, ["finished"]);
    assert.equal(observed.at(-1)?.state.items.get("answer")?.rev, 8);
    assert.equal(observed.at(-1)?.state.items.get("answer")?.text, "verified");
    assert.equal(observed.at(-1)?.state.cursor, "rebuilt");
    assert.equal(await observation.loadRun("finished"), "loaded");
    assert.equal(detailReads, 4);

    const replacementStream = await rebuiltStream.promise;
    replacementStream.enqueue(new TextEncoder().encode(
      'event: update\nid: committed-after-detail\ndata: {"upsert_items":[{"item_id":"new","kind":"input","rev":10}]}\n\n',
    ));
    await updated.promise;
    assert.deepEqual(observed.at(-1)?.complete, ["finished"]);
    assert.equal(observed.at(-1)?.state.items.get("answer")?.rev, 8);
    assert.equal(observed.at(-1)?.state.items.has("new"), true);
  } finally {
    lateDetail.resolve(jsonResponse({}));
    observation.close();
    await observation.done;
    globalThis.fetch = originalFetch;
  }
});

test("首屏完整 Run 复用已读过程，Run 版本变化后才重新读取", { timeout: 5000 }, async () => {
  const subscribed = deferred<ReadableStreamDefaultController<Uint8Array>>();
  const updated = deferred<void>();
  const failures: TimelineReadError[] = [];
  const observed: string[][] = [];
  const expectedReads: Record<string, unknown>[] = [];
  const run = (id: string, seq: number, rev: number) => ({
    item_id: id, kind: "run", agent_id: "m", run_id: id, seq, idx: 0, rev, outcome: "completed",
  });
  const old = run("old", 1, 3);
  const recent = run("recent", 4, 7);
  const empty = run("empty", 8, 9);
  const recentProcess = {
    item_id: "recent-process", kind: "assistant_message", agent_id: "m", run_id: "recent",
    seq: 5, idx: 0, rev: 5, text: "included in opening",
  };
  const revisedEmpty = { ...empty, rev: 10 };
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/timeline/read")) {
      expectedReads.push(body);
      if (body.run_id === "old") return jsonResponse({ run: old, items: [] });
      if (body.run_id === "empty") return jsonResponse({ run: revisedEmpty, items: [] });
      return jsonResponse({
        ...sessionOpening("initial", null, []),
        items: [old, recent, recentProcess, empty],
        complete_run_ids: ["recent", "empty"],
      });
    }
    return new Response(new ReadableStream<Uint8Array>({
      start: controller => subscribed.resolve(controller),
    }), { headers: { "Content-Type": "text/event-stream" } });
  };
  const observation = startSessionObservation("session", {
    limit: 20,
    expandRecent: 2,
    onState: (state, completeRunIds) => {
      observed.push([...completeRunIds]);
      if (state.cursor === "changed") updated.resolve();
    },
    onFailure: failure => failures.push(failure),
  });
  try {
    const stream = await subscribed.promise;
    assert.deepEqual(observed.at(-1), ["recent", "empty"]);
    assert.equal(await observation.loadRun("recent"), "loaded");
    assert.equal(await observation.loadRun("empty"), "loaded");
    assert.deepEqual(expectedReads, [{ session_id: "session", limit: 20, expand_recent: 2 }]);
    assert.equal(await observation.loadRun("old"), "loaded");
    assert.equal(await observation.loadRun("old"), "loaded");
    assert.deepEqual(expectedReads.at(-1), { session_id: "session", run_id: "old" });

    stream.enqueue(new TextEncoder().encode(
      'event: update\nid: changed\ndata: ' + JSON.stringify({ upsert_items: [revisedEmpty] }) + '\n\n',
    ));
    await updated.promise;
    assert.deepEqual(observed.at(-1), ["recent", "old"]);
    assert.equal(await observation.loadRun("empty"), "loaded");
    assert.deepEqual(expectedReads, [
      { session_id: "session", limit: 20, expand_recent: 2 },
      { session_id: "session", run_id: "old" },
      { session_id: "session", run_id: "empty" },
    ]);
    assert.deepEqual(failures, []);
  } finally {
    observation.close();
    await observation.done;
    globalThis.fetch = originalFetch;
  }
});

test("会话观察按原游标续订并在 reset 后重开首屏", async () => {
  const snapshot = {
    session_id: "session", main_agent_id: "m", lifecycle: "active", activity: "idle",
    agents: [{ agent_id: "m", rev: 0, status: "idle", suspended: false, stage: null, tool_sources: [], inherited_subagents: [], context_usage: null }],
    rev: 0, subagents: [], subagents_rev: 0, queued_inputs: [], pending_blocks: [],
  };
  const replies = [
    jsonResponse({ snapshot, items: [], before: "older", observation_cursor: "start" }),
    jsonResponse({ items: [], before: null }),
    new Response('event: update\nid: committed\ndata: {"upsert_items":[]}\n\n', {
      headers: { "Content-Type": "text/event-stream" },
    }),
    new Response('event: reset\ndata: {"reason":"history_changed"}\n\n', {
      headers: { "Content-Type": "text/event-stream" },
    }),
    jsonResponse({ snapshot, items: [], before: null, observation_cursor: "new" }),
  ];
  const calls = stubFetch(() => {
    const reply = replies.shift();
    assert.ok(reply);
    return reply;
  });
  const abort = new AbortController();
  const { states, readOlder } = createSessionObservation("session", 20, abort.signal);
  try {
    assert.equal((await states.next()).value?.cursor, "start");
    assert.deepEqual(await readOlder("older"), { items: [], before: null });
    assert.equal((await states.next()).value?.cursor, "committed");
    assert.equal((await states.next()).value?.reset?.reason, "history_changed");
    assert.equal((await states.next()).value?.cursor, "new");
    assert.deepEqual(calls.map(call => [call.url, bodyOf(call)]), [
      ["/api/sessions/timeline/read", { session_id: "session", limit: 20 }],
      ["/api/sessions/timeline/read", { session_id: "session", limit: 20, before: "older" }],
      ["/api/sessions/updates/subscribe", { session_id: "session", observation_cursor: "start" }],
      ["/api/sessions/updates/subscribe", { session_id: "session", observation_cursor: "committed" }],
      ["/api/sessions/timeline/read", { session_id: "session", limit: 20 }],
    ]);
  } finally {
    abort.abort();
    await states.return();
    restoreFetch(calls);
  }
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function bodyOf(call: FetchCall): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

test("错误判级：4xx 非限流为永久，408/429 与 5xx 为可重试", () => {
  const permanent = readErrorFromResponse(new Response("", { status: 403 }), null, "FALLBACK");
  assert.equal(permanent.retryable, false);
  assert.equal(permanent.status, 403);

  for (const status of [408, 425, 429, 500, 502]) {
    const transient = readErrorFromResponse(new Response("", { status }), null, "FALLBACK");
    assert.equal(transient.retryable, true, `status ${status} 应可重试`);
  }
  assert.equal(permanent.code, "FORBIDDEN");
  assert.equal(readErrorFromResponse(new Response("", { status: 404 }), null, "FALLBACK").code, "FALLBACK");
});

test("观察请求保留代理身份、游标", async () => {
  const opening = sessionOpening("initial", null, []);
  const calls = stubFetch(call => {
    if (call.url.endsWith("/timeline/read")) return jsonResponse({
      ...opening, snapshot: { ...opening.snapshot, agent_id: "m" },
    });
    return jsonResponse({ error: { code: "STREAM_CURSOR_INVALID", message: "游标不合法" } }, 400);
  });
  const observer = createSessionObservation("session", 20, new AbortController().signal, {}, "m");
  try {
    assert.equal((await observer.states.next()).value?.cursor, "initial");
    await assert.rejects(observer.states.next(), {
      code: "STREAM_CURSOR_INVALID",
      message: "游标不合法",
      status: 400,
      retryable: false,
    });
    assert.deepEqual(calls.map(call => [call.url, call.init.method, bodyOf(call)]), [
      ["/api/sessions/timeline/read", "POST", { session_id: "session", agent_id: "m", limit: 20 }],
      ["/api/sessions/updates/subscribe", "POST", { session_id: "session", agent_id: "m", observation_cursor: "initial" }],
    ]);
  } finally {
    await observer.states.return();
    restoreFetch(calls);
  }
});
