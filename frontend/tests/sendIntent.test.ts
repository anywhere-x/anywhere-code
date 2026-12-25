import assert from "node:assert/strict";
import test from "node:test";
import { createSendIntents } from "../src/composables/sendIntent.ts";
import { parseEditorContent } from "../src/utils/editorParser.ts";
import { adoptUserScope } from "../src/utils/userScope.ts";
test("正文压缩意图重试仍保留明确命令、前后 instruction 和原始编辑源", async () => {
  adoptUserScope("fixture");
  const sourceText = '压缩ba @cmd[compact] 保留 `@cmd[compact]` 示例';
  const parsed = parseEditorContent(sourceText);
  assert.equal(parsed.command?.kind, "compact");
  const instruction = '压缩ba  保留 `@cmd[compact]` 示例';
  const posts: any[] = [];
  let fail = true;
  const queue = createSendIntents({
    requestId: () => "compact-request",
    create: async () => ({ id: "unused" }), images: async () => [],
    chat: async (...args) => {
      posts.push(args);
      if (fail) throw new Error("reply lost");
      return { status: "already_delivered", reply_id: "reply" };
    },
  });
  const source = { sessionId: "B", sourceText, content: parsed.bodyText, images: [],
    selectionVersion: 1, workspaceChoiceVersion: 1,
    overrides: { command: { name: "compact" as const, instruction: parsed.bodyText } } };
  const intent = queue.capture("compact", 1, source);
  await assert.rejects(queue.send(intent), /reply lost/);
  source.sourceText = "changed draft";
  source.overrides.command.instruction = "changed instruction";
  fail = false;
  await queue.send(intent);
  assert.equal(intent.snapshot.sourceText, sourceText);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal(posts[1][1].content, instruction);
  assert.deepEqual(posts[1][2].command, { name: "compact", instruction });
});

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
const snapshot = (sessionId: string | null) => ({ sessionId, sourceText: "B-message", selectionVersion: 1, content: "B-message", images: [], overrides: { model_id: "B-model", thinking: "off", runtime_overrides: { permission: { preset: "readonly_deny" }, workspaces: [{ id: "B", device_id: "remote", path: "/B" }], active_workspace_id: "B" } }, create: { title: "B-message" }, workspaceChoiceVersion: 1 });

test("图片准备后仍发送捕获的B会话/配置，重试复用同一请求与已准备图片", async () => {
  adoptUserScope("fixture");
  const gate = deferred<any[]>(); const posts: any[] = []; let imageReads = 0, fail = true;
  const queue = createSendIntents({ create: async () => ({ id: "new" }), images: async () => { imageReads++; return gate.promise; }, chat: async (...args) => { posts.push(args); if (fail) throw new Error("accepted response lost"); return { status: "delivered", reply_id: "reply" }; }, requestId: (() => { let id = 0; return () => `request-${++id}`; })() });
  const source = snapshot("B"); const intent = queue.capture("draft", 1, source);
  const sending = queue.send(intent); const failed = assert.rejects(sending, /lost/);
  source.sessionId = "A"; source.overrides.model_id = "A-model";
  gate.resolve([{ media_type: "image/png", data: "fixture" }]); await failed;
  fail = false; await queue.send(queue.capture("draft", 1, snapshot("A")));
  assert.equal(imageReads, 1); assert.equal(posts.length, 2);
  assert.equal(posts[0][0], "B"); assert.equal(posts[1][0], "B");
  assert.equal(posts[0][1].request_id, posts[1][1].request_id);
  assert.equal(posts[1][2].model_id, "B-model");
  const changed = queue.capture("draft", 2, snapshot("B"));
  assert.notEqual(changed.requestId, intent.requestId);
});

test("创建成功但首条消息失败：同意图重试复用新会话与消息身份，双击共用在途", async () => {
  adoptUserScope("fixture");
  let creates = 0, fail = true; const ids: string[] = [];
  const queue = createSendIntents({ create: async () => { creates++; return { id: "created" }; }, images: async () => [], chat: async (_sid, body) => { ids.push(body.request_id); if(fail)throw new Error("retry"); return { status: "delivered", reply_id: "reply" }; }, requestId: (() => { let id = 0; return () => `request-${++id}`; })() });
  const intent = queue.capture("home", 1, snapshot(null));
  const first = queue.send(intent), double = queue.send(intent);
  assert.equal(first, double); await assert.rejects(first);
  fail = false; const result = await queue.send(intent);
  assert.equal(creates, 1); assert.equal(result.sessionId, "created"); assert.equal(ids[0], ids[1]);
});

// ---- lost-response recovery (same-generation input contract): an attempted send whose response was lost must
// never be POSTed twice; the retry observes through `recover` instead. A send that failed BEFORE posting keeps
// the ordinary retry.
test("响应丢失后的重试只观察不重发：recover 命中则恢复回执且不再 POST 引擎", async () => {
  adoptUserScope("fixture");
  const posts: any[] = []; const recovers: any[] = [];
  const queue = createSendIntents({ create: async () => ({ id: "s" }), images: async () => [],
    chat: async (...args) => { posts.push(args); throw new Error("accepted response lost"); },
    recover: async (sid: string, requestId: string) => { recovers.push([sid, requestId]); return { status: "delivered", request_id: requestId, recovered: true }; },
    requestId: () => "lost-1" });
  const intent = queue.capture("draft", 1, { ...snapshot("s") });
  await assert.rejects(queue.send(intent), /lost/);
  assert.equal(posts.length, 1);
  assert.equal(intent.attempted, true, "the attempt is recorded on the intent before posting");
  const receipt = await queue.send(intent);
  assert.equal(posts.length, 1, "the retry must not POST the engine again");
  assert.deepEqual(recovers, [["s", "lost-1"]]);
  assert.equal(receipt.newlyAccepted, false, "a recovered receipt is a confirmed past acceptance, not new activity");
});

test("响应丢失且观察未明时不自动重投：保持失败可重试，引擎只收到一次", async () => {
  adoptUserScope("fixture");
  const posts: any[] = [];
  const queue = createSendIntents({ create: async () => ({ id: "s" }), images: async () => [],
    chat: async (...args) => { posts.push(args); throw new Error("accepted response lost"); },
    recover: async () => null, requestId: () => "lost-2" });
  const intent = queue.capture("draft", 1, { ...snapshot("s") });
  await assert.rejects(queue.send(intent), /lost/);
  await assert.rejects(queue.send(intent), /尚无法确认|not (yet )?confirmed/);
  await assert.rejects(queue.send(intent), /尚无法确认|not (yet )?confirmed/);
  assert.equal(posts.length, 1, "undetermined recovery never resubmits");
  assert.equal(intent.phase, "failed", "the intent stays retryable for a later observation");
});

test("重复点击同一意图只产生一次 POST：进行中的 pending 被复用", async () => {
  adoptUserScope("fixture");
  const posts: any[] = []; const gate = deferred<any>();
  const queue = createSendIntents({ create: async () => ({ id: "s" }), images: async () => [],
    chat: async (...args) => { posts.push(args); return gate.promise; }, requestId: () => "lost-3" });
  const intent = queue.capture("draft", 1, { ...snapshot("s") });
  const first = queue.send(intent); const second = queue.send(intent);
  assert.equal(first, second, "the same in-flight promise is reused");
  gate.resolve({ status: "delivered" });
  const receipt = await first;
  assert.equal(posts.length, 1);
  assert.equal(receipt.newlyAccepted, true);
});

test("发送前失败保留普通重试：未标记 attempted，不触发 recover", async () => {
  adoptUserScope("fixture");
  const posts: any[] = []; const recovers: any[] = []; let creates = 0;
  const queue = createSendIntents({ create: async () => { creates++; if (creates === 1) throw new Error("create failed before posting"); return { id: "s" }; }, images: async () => [],
    chat: async (...args) => { posts.push(args); return { status: "delivered" }; },
    recover: async (...args) => { recovers.push(args); return null; }, requestId: () => "lost-4" });
  const intent = queue.capture("draft", 1, { ...snapshot(null) });
  await assert.rejects(queue.send(intent), /create failed/);
  assert.notEqual(intent.attempted, true, "nothing was posted, so nothing needs observing");
  await queue.send(intent);
  assert.equal(posts.length, 1); assert.equal(recovers.length, 0, "a pre-post failure retries normally without recover");
});
