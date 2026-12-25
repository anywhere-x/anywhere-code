import assert from "node:assert/strict";
import test from "node:test";
import { createSideChat, forgetSideChat, retainedSideChat, type SideChatDependencies, type SideChatMessage } from "../src/composables/sideChat";
import { adoptUserScope } from "../src/utils/userScope";
import { notifySessionResourcesClosed } from "../src/utils/sessionResourceLifecycle";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function flush() { for (let index = 0; index < 8; index++) await Promise.resolve(); }
/** The captured choices the panel holds locally until the first message creates the side session. */
const capturedChoices = () => ({ model_id: "source-model", thinking: "high", runtime_overrides: {
  permission: { preset: "readonly" }, workspaces: [{ id: "workspace", device_id: "remote", path: "/source" }], active_workspace_id: "workspace" } });
const message = (revision = 1): SideChatMessage => ({ sourceText: "first message", content: "first message", images: [], revision, title: "first message" });
function fixture(overrides: Partial<SideChatDependencies> = {}, bound = false) {
  adoptUserScope("side-chat-owner");
  const calls: Array<{ kind: string; args: unknown[] }> = [];
  let sequence = 0;
  const deps: SideChatDependencies = {
    requestId: () => `request-${++sequence}`,
    create: async (...args) => { calls.push({ kind: "create", args }); return { id: "side", agent_id: "side-main" }; },
    images: async (...args) => { calls.push({ kind: "images", args }); return []; },
    chat: async (...args) => { calls.push({ kind: "chat", args }); return { status: "delivered", reply_id: "reply" }; },
    recover: async (...args) => { calls.push({ kind: "recover", args }); return { status: "already_delivered", reply_id: "reply" }; },
    archive: async ids => { calls.push({ kind: "archive", args: [ids] }); return { updated: ids, archived: true, failed: [] }; },
    delete: async ids => { calls.push({ kind: "delete", args: [ids] }); return { deleted: ids, missing: [], failed: [], engine_archive_failed: [] }; },
    ...overrides,
  };
  const chat = createSideChat({ sourceSessionId: "source", sourceAgentId: "source-main", binding: bound ? { sessionId: "side", agentId: "side-main" } : undefined, choices: bound ? capturedChoices() : undefined, deps });
  const originalSend = chat.send.bind(chat);
  chat.send = (msg: SideChatMessage, captured?: ReturnType<typeof capturedChoices>) =>
    originalSend(msg, captured ?? (bound ? undefined : capturedChoices()));
  return { chat, calls, deps };
}

test("unsent drafts close without confirmation or any session API", async () => {
  const { chat, calls, send } = fixture();
  let confirmations = 0;
  assert.equal(await chat.beforeClose(async () => { confirmations++; return true; }), true);
  assert.equal(confirmations, 0);
  assert.deepEqual(calls, []);
  assert.equal(chat.state.phase, "closed");
});

test("a side submission keeps its composer draft identity for ACK cleanup and sends recovered metadata", async () => {
  const { chat, calls } = fixture({}, true);
  const original = { ...message(), draftId: "recovered-draft", metadata: { sourceRequest: "withdrawn-old", nested: [1, false] } };
  await chat.send(original);
  assert.equal(chat.state.accepted?.draftId, "recovered-draft");
  const post = calls.find(call => call.kind === "chat")!.args[1] as { request_id: string; metadata: unknown };
  assert.notEqual(post.request_id, "withdrawn-old");
  assert.deepEqual(post.metadata, original.metadata);
  assert.equal(Object.hasOwn(post, "draftId"), false, "local composer identity never enters the model payload");
  chat.dispose();
});

test("creation binds immediately before image preparation; failed first delivery remains a real session", async () => {
  const images = deferred<[]>();
  const { chat, calls } = fixture({ images: () => images.promise, chat: async () => { throw new Error("first delivery failed"); } });
  const pending = chat.send(message());
  const failed = assert.rejects(pending, /first delivery failed/);
  await flush();
  assert.deepEqual(chat.state.binding, { sessionId: "side", agentId: "side-main" });
  assert.equal(chat.state.creationUncertain, false);
  images.resolve([]);
  await failed;
  let confirmations = 0;
  assert.equal(await chat.beforeClose(async binding => { confirmations++; assert.equal(binding.sessionId, "side"); return false; }), false);
  assert.equal(confirmations, 1);
  assert.equal(calls.some(call => call.kind === "archive"), false);
});

test("duplicate sends share one create/post and recovery queries the original request on the side session", async () => {
  const gate = deferred<{ id: string; agent_id: string }>();
  const created: unknown[] = [], sent: unknown[] = [], observed: string[][] = [];
  const { chat } = fixture({ create: async config => { created.push(structuredClone(config)); await gate.promise; return { id: "side", agent_id: "side-main" }; },
    chat: async (...args) => { sent.push(structuredClone(args)); throw new Error("delivery receipt lost"); },
    recover: async (...args) => { observed.push(args); return observed.length === 1 ? null : { status: "already_delivered", reply_id: "reply" }; } });
  const captured = { ...capturedChoices(), model_id: "captured-model", runtime_overrides: { ...capturedChoices().runtime_overrides, permission: { preset: "readonly", paths: ["/allowed"] } } };
  const first = chat.send(message(), captured);
  assert.equal(chat.send({ ...message(), sourceText: "duplicate" }), first);
  const rejection = assert.rejects(first, /receipt lost/);
  gate.resolve({ id: "side", agent_id: "side-main" });
  await rejection;
  captured.model_id = "new-left-model";
  captured.runtime_overrides.permission.paths.push("/new-left-path");
  const originalRequest = chat.state.operation!.intent.requestId;
  await assert.rejects(chat.retry(), /未能确认|无法确认|不能确认|尚未确认/);
  assert.equal(chat.state.operation?.intent.requestId, originalRequest);
  const receipt = await chat.retry();
  assert.equal(created.length, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(observed, [["side", originalRequest], ["side", originalRequest]]);
  assert.equal(receipt.requestId, originalRequest);
  assert.equal(receipt.newlyAccepted, false);
  assert.equal((sent[0] as any)[0], "side");
  assert.equal((sent[0] as any)[2].model_id, "captured-model");
  assert.equal(chat.state.operation, null);
});

test("lost create response stays uncertain and retries the same frozen creation", async () => {
  const creates: unknown[] = [];
  let fail = true;
  const { chat, calls } = fixture({ create: async config => { creates.push(structuredClone(config)); if (fail) throw new Error("create response lost"); return { id: "side", agent_id: "side-main" }; } });
  await assert.rejects(chat.send(message()), /create response lost/);
  assert.equal(chat.state.creationUncertain, true);
  assert.equal(await chat.beforeClose(async () => { throw new Error("must not confirm an unknown identity"); }), false);
  assert.equal(chat.state.phase, "failed");
  assert.equal(calls.some(call => call.kind === "delete"), false);
  fail = false;
  await chat.retry();
  assert.deepEqual(creates[0], creates[1]);
  assert.equal(creates.length, 2);
  assert.deepEqual(chat.state.binding, { sessionId: "side", agentId: "side-main" });
});

test("closing during the first-message create closes without a deletion prompt", async () => {
  const create = deferred<{ id: string; agent_id: string }>();
  const { chat, calls } = fixture({ create: () => create.promise });
  const send = chat.send(message());
  const rejected = assert.rejects(send, { name: "AbortError" });
  let confirmations = 0;
  const close = chat.beforeClose(async () => { confirmations++; return true; });
  create.resolve({ id: "side", agent_id: "side-main" });
  await rejected;
  // The create completed before the abort won, so the side session is real: closing must archive and delete it.
  assert.equal(await close, true);
  assert.equal(confirmations, 1);
  assert.deepEqual(calls.filter(call => ["archive", "delete"].includes(call.kind)).map(call => call.kind), ["archive", "delete"]);
});

test("close in flight waits for creation, stops late first post and confirms the real binding", async () => {
  const create = deferred<{ id: string; agent_id: string }>();
  const { chat, calls } = fixture({ create: () => create.promise });
  const send = chat.send(message());
  const rejected = assert.rejects(send, { name: "AbortError" });
  await flush();
  const confirmations: string[] = [];
  const close = chat.beforeClose(async binding => { confirmations.push(binding.sessionId); return true; });
  assert.equal(chat.beforeClose(async () => false), close);
  create.resolve({ id: "side", agent_id: "side-main" });
  await rejected;
  assert.equal(await close, true);
  assert.deepEqual(confirmations, ["side"]);
  assert.equal(calls.some(call => call.kind === "chat"), false);
  assert.deepEqual(calls.filter(call => ["archive", "delete"].includes(call.kind)).map(call => call.kind), ["archive", "delete"]);
});

test("a lost create response while closing retains the tab and never sends or deletes", async () => {
  const create = deferred<{ id: string; agent_id: string }>();
  const { chat, calls } = fixture({ create: () => create.promise });
  const failed = assert.rejects(chat.send(message()), /lost/);
  await flush();
  const close = chat.beforeClose(async () => true);
  create.reject(new Error("lost"));
  await failed;
  assert.equal(await close, false);
  assert.equal(chat.state.creationUncertain, true);
  assert.equal(calls.some(call => ["chat", "archive", "delete"].includes(call.kind)), false);
});

test("unmount/suspend retains identity, cancels a late delivery and never deletes the session", async () => {
  const image = deferred<[]>();
  const { chat, calls } = fixture({ images: () => image.promise });
  const send = chat.send(message());
  const rejected = assert.rejects(send, { name: "AbortError" });
  await flush();
  chat.suspend();
  image.resolve([]);
  await rejected;
  assert.equal(chat.state.binding?.sessionId, "side");
  assert.equal(calls.some(call => ["chat", "archive", "delete"].includes(call.kind)), false);
  await chat.retry();
  assert.equal(calls.filter(call => call.kind === "create").length, 1);
  assert.equal(calls.filter(call => call.kind === "chat").length, 1);
});

test("archive failure retains an active binding and forbids delete; malformed receipts cannot report success", async () => {
  for (const receipt of [
    { updated: [], archived: true, failed: [{ id: "side", code: "ARCHIVE_FAILED" }] },
    { updated: ["other"], archived: true, failed: [] },
    {},
  ]) {
    const { chat, calls } = fixture({ archive: async () => receipt }, true);
    assert.equal(await chat.beforeClose(async () => true), false);
    assert.equal(chat.state.archived, false);
    assert.equal(chat.state.binding?.sessionId, "side");
    assert.equal(calls.some(call => call.kind === "delete"), false);
  }
});

test("archive success plus deletion failure retains archived identity; retry skips confirmed archive", async () => {
  let fail = true;
  const { chat, calls } = fixture({ delete: async ids => { calls.push({ kind: "delete", args: [ids] });
    return fail ? { deleted: [], missing: [], failed: [{ id: "side", code: "DELETE_FAILED", message: "retry" }], engine_archive_failed: [] }
      : { deleted: ids, missing: [], failed: [], engine_archive_failed: [] }; } }, true);
  assert.equal(await chat.beforeClose(async () => true), false);
  assert.equal(chat.state.archived, true);
  assert.equal(chat.state.binding?.agentId, "side-main");
  fail = false;
  assert.equal(await chat.beforeClose(async () => true), true);
  assert.equal(calls.filter(call => call.kind === "archive").length, 1);
  assert.equal(calls.filter(call => call.kind === "delete").length, 2);
});

test("missing or unconfirmed deletion is not successful close", async () => {
  for (const receipt of [{ deleted: [], missing: ["side"], failed: [], engine_archive_failed: [] }, {}]) {
    const { chat } = fixture({ delete: async () => receipt }, true);
    assert.equal(await chat.beforeClose(async () => true), false);
    assert.equal(chat.state.archived, true);
    assert.notEqual(chat.state.phase, "closed");
  }
});

test("later messages use their own session and choices without rereading the source", async () => {
  const { chat, calls, send } = fixture();
  await chat.send(message());
  await chat.send({ ...message(2), sourceText: "second", content: "second", overrides: { model_id: "side-model", thinking: "off", runtime_overrides: { permission: { preset: "full_ask" } } } });
  assert.equal(calls.filter(call => call.kind === "create").length, 1);
  const posts = calls.filter(call => call.kind === "chat");
  assert.equal(posts.length, 2);
  assert.equal(posts[1].args[0], "side");
  assert.equal((posts[1].args[2] as any).model_id, "side-model");
  assert.notEqual((posts[0].args[1] as any).request_id, (posts[1].args[1] as any).request_id);
});

test("a new identical message after navigation gets a fresh request even when the composer revision restarts", async () => {
  const { chat, calls } = fixture({}, true);
  const first = await chat.send(message(1));
  chat.acknowledgeAccepted(first.requestId);
  chat.suspend();
  const second = await chat.send(message(1));
  assert.notEqual(first.requestId, second.requestId);
  assert.equal(calls.filter(call => call.kind === "chat").length, 2);
});

test("an accidental source binding cannot post", async () => {
  const source = fixture({ create: async () => ({ id: "source", agent_id: "source-main" }) });
  await assert.rejects(source.chat.send(message()));
  assert.equal(source.calls.some(call => call.kind === "chat"), false);
  assert.equal(source.chat.state.creationUncertain, true);
});

test("owner change rejects late create adoption and all subsequent close mutations", async () => {
  const gate = deferred<{ id: string; agent_id: string }>();
  const { chat, calls } = fixture({ create: () => gate.promise });
  const send = chat.send(message());
  const rejected = assert.rejects(send, { name: "AbortError" });
  await flush();
  adoptUserScope("next-side-chat-owner");
  gate.resolve({ id: "side", agent_id: "side-main" });
  await rejected;
  assert.equal(chat.state.binding, null);
  assert.equal(await chat.beforeClose(async () => true), false);
  assert.equal(calls.some(call => ["chat", "archive", "delete"].includes(call.kind)), false);
});

test("the side create stays separate from ordinary message preparation through receipt recovery", async () => {
  for (const bound of [false, true]) {
    const sources: string[] = [], payloads: any[] = [], preparedInputs: any[] = [];
    let imagesRead = 0;
    const { chat } = fixture({
      create: async (config: { side_chat_source?: { session_id?: string } }) => {
        assert.ok(config.side_chat_source && typeof config.side_chat_source.session_id === "string");
        assert.equal(config.side_chat_source.session_id, "source");
        sources.push(config.side_chat_source.session_id);
        return { id: "side", agent_id: "side-main" };
      },
      images: async images => { imagesRead++; return images.map(image => ({ id: image.id, name: image.name, media_type: image.media_type!, data: image.data! })); },
      prepareMessage: async (snapshot, images) => {
        preparedInputs.push(structuredClone([snapshot, images]));
        return { content: `ordinary:${snapshot.content}`, images, metadata: { prepared: snapshot.sourceText, imageIds: images.map(image => image.id) } };
      },
      chat: async (sessionId, input) => {
        assert.equal(sessionId, "side"); payloads.push(input);
        if (payloads.length === 1) throw new Error("delivery response lost");
        return { status: "delivered", reply_id: "reply" };
      },
    }, bound);
    const first = { ...message(1), images: [{ id: "first-image", name: "first.png", media_type: "image/png", data: "frozen-image-data" }] };
    await assert.rejects(chat.send(first), /response lost/);
    first.content = "outside text changed"; first.images[0].data = "outside image changed";
    await chat.retry();
    assert.equal(payloads.length, 1);
    assert.ok(Object.isFrozen(payloads[0])); assert.ok(Object.isFrozen(payloads[0].metadata)); assert.ok(Object.isFrozen(payloads[0].images));
    assert.equal(payloads[0].content, "ordinary:first message");
    assert.deepEqual(payloads[0].metadata, { prepared: "first message", imageIds: ["first-image"] });
    assert.equal(payloads[0].images[0].data, "frozen-image-data");
    assert.equal(preparedInputs.length, 1); assert.equal(imagesRead, 1);
    const second = { ...message(2), sourceText: "second message", content: "second message" };
    await chat.send(second);
    assert.equal(preparedInputs.length, 2); assert.equal(imagesRead, 2);
    assert.equal(payloads[1].content, "ordinary:second message");
    assert.deepEqual(payloads[1].metadata, { prepared: "second message", imageIds: [] });
    assert.deepEqual(sources, bound ? [] : ["source"]);
    chat.dispose();
  }
});

test("model A/high/readonly defaults are sent completely on every message and a thinking-only change preserves the other choices", async () => {
  const choices = capturedChoices();
  choices.model_id = "model-A";
  const { chat, calls, send } = fixture();
  await chat.send({ ...message(1) }, structuredClone(choices));
  choices.model_id = "model-B";
  choices.thinking = "off";
  choices.runtime_overrides.permission = { preset: "full_access" };
  choices.runtime_overrides.workspaces[0].path = "/source-later";
  await chat.send(message(2));
  const posts = calls.filter(call => call.kind === "chat");
  for (const post of posts) assert.deepEqual(post.args[2], { model_id: "model-A", thinking: "high", runtime_overrides: {
    permission: { preset: "readonly" }, workspaces: [{ id: "workspace", device_id: "remote", path: "/source" }], active_workspace_id: "workspace" } });
  chat.updateChoices({ thinking: "off" });
  await chat.send(message(3));
  const changed = calls.filter(call => call.kind === "chat")[2].args[2] as any;
  assert.equal(changed.model_id, "model-A"); assert.equal(changed.thinking, "off");
  assert.deepEqual(changed.runtime_overrides.permission, { preset: "readonly" });
  assert.equal(changed.runtime_overrides.workspaces[0].path, "/source");
});

test("ordinary side snapshot restores a bound session's keys, while pending choices reject stale echoes until their own config ACK", async () => {
  const { deps, calls } = fixture({}, true);
  const chat = createSideChat({ sourceSessionId: "source", sourceAgentId: "source-main", binding: { sessionId: "side", agentId: "side-main" }, deps });
  await assert.rejects(chat.send(message()), /模型/);
  assert.equal(calls.some(call => call.kind === "chat"), false);
  const snapshot = { model: { id: "model-A", name: "A", provider: "provider", thinking_level: "high" }, permission: { preset: "readonly", name: null },
    workspace: { id: "own", cwd: "/side", spaces: [{ id: "own", device: "remote", cwd: "/side" }] }, configRequestId: null, pendingConfigRequestId: null } as any;
  chat.applyAgentChoices(snapshot);
  chat.updateChoices({ thinking: "off" });
  const receipt = await chat.send(message(2));
  chat.applyAgentChoices({ ...snapshot, model: { ...snapshot.model, id: "model-B" }, permission: { preset: "full_access" } });
  assert.equal(chat.state.choices.model_id, "model-A"); assert.equal(chat.state.choices.thinking, "off");
  assert.deepEqual(chat.state.choices.runtime_overrides?.permission, { preset: "readonly" });
  chat.applyAgentChoices({ ...snapshot, model: { ...snapshot.model, thinking_level: "off" }, configRequestId: receipt.requestId });
  assert.equal(chat.choiceTouched("permission"), false);
  assert.equal(chat.state.choices.runtime_overrides?.workspaces?.[0].path, "/side");
  chat.dispose();
});

test("copied product selections and local directory edits survive retained remount without following source input changes", async () => {
  const { deps, calls } = fixture();
  const initial = capturedChoices();
  initial.model_id = "model-A"; initial.runtime_overrides.permission = { preset: "full_access" };
  const chat = retainedSideChat("retained-choices", () => createSideChat({ sourceSessionId: "source", sourceAgentId: "source-main", choices: initial, deps }));
  initial.model_id = "model-B"; initial.runtime_overrides.workspaces[0].path = "/changed-source";
  chat.updateChoices({ runtime_overrides: { workspaces: [{ id: "own", device_id: "remote", path: "/side-picked" }], active_workspace_id: "own" } });
  chat.suspend();
  const remounted = retainedSideChat("retained-choices", () => { throw new Error("must retain local choices"); });
  await remounted.send(message());
  const sent = calls.find(call => call.kind === "chat")!.args[2] as any;
  assert.equal(sent.model_id, "model-A"); assert.equal(sent.thinking, "high");
  assert.deepEqual(sent.runtime_overrides.permission, { preset: "full_access" });
  assert.deepEqual(sent.runtime_overrides.workspaces, [{ id: "own", device_id: "remote", path: "/side-picked" }]);
  assert.equal(sent.runtime_overrides.active_workspace_id, "own");
  forgetSideChat("retained-choices");
});

test("confirmed source closure retires both drafts and bound sides without confirmation or mutations", async () => {
  for (const bound of [false, true]) {
    const { chat, calls } = fixture({}, bound);
    notifySessionResourcesClosed(["unrelated"]);
    assert.notEqual(chat.state.phase, "closed");
    notifySessionResourcesClosed(["source"]);
    assert.equal(chat.state.phase, "closed");
    assert.equal(chat.state.serverClosed, true);
    assert.equal(await chat.beforeClose(async () => { throw new Error("must not confirm server closure"); }), true);
    await assert.rejects(chat.send(message()), { name: "AbortError" });
    assert.deepEqual(calls, []);
  }
});

test("host closure drops the retained controller and prevents a late create receipt from binding or posting", async () => {
  const gate = deferred<{ id: string; agent_id: string }>();
  const { chat, calls, deps } = fixture({ create: () => gate.promise });
  retainedSideChat("server-closed-instance", () => chat);
  const rejected = assert.rejects(chat.send(message()), { name: "AbortError" });
  await flush();
  notifySessionResourcesClosed(["source"]);
  assert.equal(chat.state.phase, "closed");
  gate.resolve({ id: "late-side", agent_id: "late-main" });
  await rejected;
  assert.equal(chat.state.phase, "closed");
  assert.equal(chat.state.binding, null);
  assert.equal(chat.state.operation, null);
  assert.equal(calls.some(call => ["chat", "archive", "delete"].includes(call.kind)), false);
  const replacement = retainedSideChat("server-closed-instance", () => createSideChat({ sourceSessionId: "other-source", sourceAgentId: "main", deps }));
  assert.notEqual(replacement, chat, "server-closed instances must no longer be retained");
  forgetSideChat("server-closed-instance");
});

test("confirmed permanent self-deletion closes its side even when the source is absent from the closure", async () => {
  const { chat, calls } = fixture({}, true);
  notifySessionResourcesClosed([], [], ["another-side"]);
  assert.equal(chat.state.phase, "ready");
  notifySessionResourcesClosed([], [], ["side"]);
  assert.equal(chat.state.phase, "closed");
  assert.equal(chat.state.serverClosed, true);
  assert.equal(await chat.beforeClose(async () => false), true);
  assert.deepEqual(calls, []);
});

test("server closure wins over a late accepted chat receipt and cannot revive ready or accepted state", async () => {
  const delivery = deferred<any>();
  const { chat } = fixture({ chat: () => delivery.promise }, true);
  const rejected = assert.rejects(chat.send(message()), { name: "AbortError" });
  await flush();
  notifySessionResourcesClosed(["source"], [], ["side"]);
  delivery.resolve({ status: "delivered", reply_id: "late-reply" });
  await rejected;
  assert.equal(chat.state.phase, "closed");
  assert.equal(chat.state.accepted, null);
  assert.equal(chat.state.busy, false);
});

test("self archive events preserve the running beforeClose deletion chain", async () => {
  let archives = 0, deletions = 0;
  const { chat } = fixture({ archive: async ids => {
    archives++;
    notifySessionResourcesClosed(ids);
    return { updated: ids, archived: true, failed: [] };
  }, delete: async ids => {
    deletions++;
    return { deleted: ids, missing: [], failed: [], engine_archive_failed: [] };
  } }, true);
  assert.equal(await chat.beforeClose(async () => true), true);
  assert.equal(archives, 1);
  assert.equal(deletions, 1);
  assert.equal(chat.state.serverClosed, false);
});

test("external self archive retains the controller for a confirmed delete retry", async () => {
  const { chat, calls } = fixture({}, true);
  notifySessionResourcesClosed(["side"]);
  assert.equal(chat.state.archived, true);
  assert.equal(chat.state.phase, "archived");
  assert.equal(chat.state.serverClosed, false);
  assert.equal(await chat.beforeClose(async () => true), true);
  assert.equal(calls.some(call => call.kind === "archive"), false);
  assert.equal(calls.filter(call => call.kind === "delete").length, 1);
});

test("source closure during an existing close confirmation skips all remaining archive/delete work", async () => {
  const confirmation = deferred<boolean>();
  const { chat, calls } = fixture({}, true);
  const close = chat.beforeClose(() => confirmation.promise);
  await flush();
  notifySessionResourcesClosed(["source"], [], ["side"]);
  confirmation.resolve(true);
  assert.equal(await close, true);
  assert.equal(chat.state.phase, "closed");
  assert.deepEqual(calls, []);
});

test("live tab registry retains the pending IDs per instance and separates independent identities", async () => {
  const one = fixture({}, true);
  const first = retainedSideChat("instance-one", () => one.chat);
  assert.equal(retainedSideChat("instance-one", () => { throw new Error("must reuse"); }), first);
  const second = retainedSideChat("instance-two", () => createSideChat({ sourceSessionId: "source", sourceAgentId: "source-main", binding: { sessionId: "second-side", agentId: "second-main" }, choices: capturedChoices(), deps: one.deps }));
  await Promise.all([first.send(message()), second.send(message())]);
  assert.deepEqual(one.calls.filter(call => call.kind === "chat").map(call => call.args[0]).sort(), ["second-side", "side"]);
  forgetSideChat("instance-one");
  forgetSideChat("instance-two");
});
