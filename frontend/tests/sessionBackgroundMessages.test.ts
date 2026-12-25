import assert from "node:assert/strict";
import test from "node:test";
import type { BackgroundMessage } from "@anywhere-x/engine-sdk";
import type { ContextDetailData, SessionConfig } from "../src/api";
import { adoptUserScope } from "../src/utils/userScope";

const background: BackgroundMessage[] = [
  { role: "user", content: "Source request" },
  { role: "assistant", content: "", tool_calls: [{ id: "read-source", name: "Read", arguments: { path: "/source/note.md" } }] },
  { role: "tool", content: "Source result", tool_call_id: "read-source", tool_name: "Read", is_error: false },
];

test("context API 返回的背景数组可通过 create API 原样回灌，保留工具对且不发送 chat", async () => {
  adoptUserScope("background-owner");
  (globalThis as any).window = { location: { origin: "http://localhost:9001" } };
  const realFetch = globalThis.fetch;
  const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const source: ContextDetailData = {
    session_id: "source", agent_id: "main", rev: 27, status: "ok", items: [], message_count: 0,
    background_messages: background,
  };
  globalThis.fetch = (async (url, init) => {
    calls.push({ url: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return new Response(JSON.stringify(init?.method === "POST" ? { id: "created" } : source));
  }) as typeof fetch;
  try {
    const { sessions } = await import("../src/api");
    const context = await sessions.contextDetail("source", "main");
    assert.equal(context.rev, 27);
    assert.deepEqual(context.background_messages, background);
    const input: SessionConfig = { request_id: "stable-create", background_messages: context.background_messages };
    await sessions.create(input);
    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /\/sessions\/context_detail\?/);
    assert.equal(calls[1].url, "/api/sessions/create");
    assert.deepEqual(calls[1].body, input);
    for (const extra of [{}, { background_messages: null }, { background_messages: [] }] satisfies SessionConfig[]) {
      await sessions.create(extra);
      assert.deepEqual(calls.at(-1)?.body, extra);
    }
    assert.equal(calls.length, 5);
  } finally { globalThis.fetch = realFetch; }
});
