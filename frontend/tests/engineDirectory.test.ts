import assert from "node:assert/strict";
import test from "node:test";
import { createEngineDirectoryState } from "../src/stores/engineDirectory";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";
const local: EngineConnectionDTO = { connection_id: "local", owner_user_id: "u", name: "Builtin", kind: "builtin_local", endpoint: "http://127.0.0.1", product_id: "p", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: true, created_at: "", updated_at: "" };
const listed = (connections: EngineConnectionDTO[] = [local]) => ({ connections });
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (value: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
test("directory distinguishes initial loading, successful empty and offline failure; retry restores builtin", async () => {
  const pending = deferred<ReturnType<typeof listed>>();
  let reply = () => pending.promise;
  const state = createEngineDirectoryState("u", "window", { list: () => reply() });
  assert.equal(state.status.value, "idle");
  const load = state.load(); assert.equal(state.status.value, "loading"); assert.equal(state.empty.value, false);
  pending.resolve(listed([])); await load; assert.equal(state.status.value, "ready"); assert.equal(state.empty.value, true);
  reply = async () => { throw { code: "ENGINE_UNREACHABLE", retryable: true, message: "secret upstream text" }; };
  await state.load(); assert.equal(state.status.value, "error"); assert.equal(state.empty.value, false);
  assert.deepEqual(state.error.value, { code: "ENGINE_UNREACHABLE", retryable: true });
  reply = async () => listed(); await state.load(); assert.equal(state.selected.value?.connection_id, "local"); assert.equal(state.error.value, null);
});
test("failed refresh retains original directory and selection; it does not claim online status", async () => {
  let failed = false;
  const state = createEngineDirectoryState("u", "window", { list: async () => { if (failed) throw new TypeError("offline"); return listed(); } });
  await state.load(); failed = true; await state.load();
  assert.equal(state.items.value.length, 1); assert.equal(state.selected.value?.connection_id, "local"); assert.equal(state.status.value, "error");
});
test("an old refresh cannot replace a newer response or clear its loading/error state", async () => {
  const first = deferred<ReturnType<typeof listed>>(); const second = deferred<ReturnType<typeof listed>>(); let count = 0;
  const state = createEngineDirectoryState("u", "window", { list: () => (++count === 1 ? first.promise : second.promise) });
  const oldLoad = state.load(); const newLoad = state.load(); second.resolve(listed()); await newLoad;
  first.resolve(listed([])); await oldLoad; assert.equal(state.selected.value?.connection_id, "local"); assert.equal(state.status.value, "ready");
});
test("account reset clears secret draft and selection and rejects an inflight directory result", async () => {
  const pending = deferred<ReturnType<typeof listed>>();
  const state = createEngineDirectoryState("u", "window", { list: () => pending.promise });
  const draft = state.openDraft(); draft.privateKeyPEM = "sensitive"; const load = state.load();
  state.reset(); assert.equal(draft.privateKeyPEM, ""); assert.equal(state.draft.value, null);
  pending.resolve(listed()); await load; assert.equal(state.items.value.length, 0); assert.equal(state.selected.value, null); assert.equal(state.status.value, "idle");
});
test("a committed connection mutation cannot be overwritten by an older in-flight list or stale mutation response", async () => {
  const pending = deferred<ReturnType<typeof listed>>(); let first = true;
  const state = createEngineDirectoryState("u", "window", { list: () => { if (first) { first = false; return Promise.resolve(listed()); } return pending.promise; } });
  await state.load(); const refresh = state.load();
  assert.equal(state.acceptConnection({ ...local, name: "Updated", connection_revision: "2" }), true);
  pending.resolve(listed()); await refresh;
  assert.equal(state.selected.value?.connection_revision, "2"); assert.equal(state.items.value[0].name, "Updated");
  assert.equal(state.acceptConnection(local), false);
  assert.throws(() => state.acceptConnection({ ...local, owner_user_id: "other" }), /ENGINE_OWNER_MISMATCH/);
  assert.throws(() => state.acceptConnection({ ...local, product_id: "other" }), /ENGINE_BINDING_MISMATCH/);
});
test("a connection created during initial loading survives its older snapshot without claiming the directory ready early", async () => {
  const pending = deferred<ReturnType<typeof listed>>();
  const state = createEngineDirectoryState("u", "window", { list: () => pending.promise }); const load = state.load();
  const added = { ...local, connection_id: "added", kind: "manual_remote" as const, configuration_sharing_allowed: false };
  state.acceptConnection(added); assert.equal(state.status.value, "loading"); assert.equal(state.empty.value, false);
  pending.resolve(listed()); await load;
  assert.deepEqual(state.items.value.map(c => c.connection_id), ["local", "added"]); assert.equal(state.selected.value?.connection_id, "local");
  state.dispose(); assert.equal(state.acceptConnection(added), false); assert.deepEqual(state.items.value, []);
});
test("closing or replacing an editor wipes the original draft object including the key", () => {
  const state = createEngineDirectoryState("u", "window", { list: async () => listed([]) });
  const previous = state.openDraft(); previous.privateKeyPEM = "sensitive";
  state.openDraft(local); assert.equal(previous.privateKeyPEM, "");
  const edit = state.draft.value!; edit.privateKeyPEM = "replacement"; state.closeDraft(); assert.equal(edit.privateKeyPEM, ""); assert.equal(state.draft.value, null);
});
test("checking a remote binding leaves the builtin home default intact, while an explicit home choice survives refresh", async () => {
  const remote = { ...local, connection_id: 'remote', kind: 'manual_remote' as const, endpoint: 'https://remote.fixture.invalid', product_id: 'remote-product' };
  const state = createEngineDirectoryState('u', 'one-builtin', { list: async () => listed([remote, local]) });
  await state.load();
  assert.equal(state.selected.value?.connection_id, 'local');
  const capture = state.capture({ product_session_id: 'remote-product-session', owner_user_id: 'u', connection_id: 'remote', product_id: 'remote-product', engine_session_id: 'remote-engine-session', main_agent_id: 'main' });
  assert.equal(capture.connection_id, 'remote');
  assert.equal(state.newSessionSelection('builtin-draft').connection_id, 'local');

  state.select('remote');
  await state.load();
  assert.equal(state.selected.value?.connection_id, 'remote');
  assert.equal(state.newSessionSelection('remote-draft').connection_id, 'remote');
});
