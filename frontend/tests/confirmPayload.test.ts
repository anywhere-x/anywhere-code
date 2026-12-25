import assert from "node:assert/strict";
import test from "node:test";
import type { RespondToSessionBlockRequest } from "@anywhere-x/engine-sdk";

test("answers use the session and block identity and require its receipt", async () => {
  (globalThis as Record<string, unknown>).window = {
    location: { origin: "http://localhost:9001" },
  };
  const realFetch = globalThis.fetch;
  const sent: unknown[] = [];
  const requests: RespondToSessionBlockRequest[] = [
    { session_id: "sess-1", block_id: "b-1", response: { kind: "approval", decision: "approved" } },
    { session_id: "sess-1", block_id: "b-2", response: { kind: "tool_result", outcome: "resolved", content: "答" } },
    { session_id: "sess-1", block_id: "b-3", response: { kind: "tool_result", outcome: "cancelled" } },
  ];
  let mismatch = false;
  globalThis.fetch = async (input, init) => {
    assert.match(String(input), /\/api\/sessions\/confirm$/);
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    return Response.json({ status: "recorded", block_id: mismatch ? "another-block" : body.block_id });
  };
  try {
    const { sessions } = await import("../src/api");
    for (const request of requests) {
      assert.deepEqual(await sessions.confirm(request), { status: "recorded", block_id: request.block_id });
    }
    mismatch = true;
    await assert.rejects(sessions.confirm(requests[0]!), /block response receipt/);
    assert.deepEqual(sent, [...requests, requests[0]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
