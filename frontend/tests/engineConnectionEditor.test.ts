import assert from "node:assert/strict";
import test from "node:test";
import { createEngineConnectionEditor } from "../src/stores/engineConnectionEditor";
import type { CreateEngineConnectionInput, EditEngineConnectionInput, EngineConnectionCandidateInput, EngineConnectionDTO, EngineConnectionTestDTO, StoredEngineConnectionTestInput } from "../../contracts/engine-connections";
const connection: EngineConnectionDTO = { connection_id: "remote", owner_user_id: "u", name: "Remote", kind: "manual_remote", endpoint: "https://example.test", deployment_id: "d", product_id: "p", connection_revision: "3", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: false, created_at: "", updated_at: "" };
const verified: EngineConnectionTestDTO = { deployment_id: "d", product_id: "p", product_auth_version: "1", product_key_version: "1", engine_api_version: "1", identity_schema_revision: "1" };
const api = () => ({ create: async () => connection, edit: async () => connection, test: async () => verified, testStored: async () => verified });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
test("existing-key test uses owner-scoped stored-key route with revision and does not import an empty key", async () => {
  let sent: unknown; const transport = api(); transport.testStored = async (...args: unknown[]) => { sent = args; return verified; };
  const editor = createEngineConnectionEditor(transport); editor.open(connection);
  await editor.test(); assert.deepEqual(sent, ["remote", { expected_revision: "3", name: "Remote", endpoint: "https://example.test" }]);
  assert.equal(editor.testResult.value?.deployment_id, "d"); assert.equal(editor.draft.value?.privateKeyPEM, "");
});
test("changing any candidate field invalidates a successful connection test immediately", async () => {
  const editor = createEngineConnectionEditor(api()); const draft = editor.open(connection); await editor.test();
  assert.ok(editor.testResult.value); draft.endpoint = "https://changed.test"; assert.equal(editor.testResult.value, null);
});
test("save retains key by omission and clears secrets only when the matching save succeeds", async () => {
  let sent: unknown; const transport = api(); transport.edit = async (...args: unknown[]) => { sent = args; return connection; };
  const editor = createEngineConnectionEditor(transport); const draft = editor.open(connection); draft.privateKeyPEM = "unused-secret";
  const saved = await editor.save(); assert.equal(saved?.connection_id, "remote");
  assert.deepEqual(sent, ["remote", { expected_revision: "3", name: "Remote", endpoint: "https://example.test" }]);
  assert.equal(draft.privateKeyPEM, ""); assert.equal(editor.draft.value, null);
});
test("testing is read-only and adding makes one create call with just the connection fields", async () => {
  const tests: EngineConnectionCandidateInput[] = [];
  const creates: CreateEngineConnectionInput[] = [];
  const transport = {
    ...api(),
    test: async (input: EngineConnectionCandidateInput) => { tests.push(input); return verified; },
    create: async (input: CreateEngineConnectionInput) => { creates.push(input); return { ...connection, configuration_sharing_allowed: true }; },
  };
  const editor = createEngineConnectionEditor(transport);
  const draft = editor.open();
  Object.assign(draft, { name: "Remote", endpoint: "http://example.test", productId: "p", privateKeyPEM: "fixture-key" });
  await editor.test();
  assert.deepEqual(tests, [{ name: "Remote", endpoint: "http://example.test", product_id: "p", private_key_pem: "fixture-key" }]);
  assert.deepEqual(creates, []);
  assert.equal((await editor.save())?.configuration_sharing_allowed, true);
  assert.deepEqual(creates, tests);
});

test("testing and saving a new address submit the verified target fields without enabling the connection", async () => {
  const edits: EditEngineConnectionInput[] = [];
  const tests: StoredEngineConnectionTestInput[] = [];
  const newAddress = { ...connection, endpoint: "http://example.test", connection_revision: "4" };
  const transport = {
    ...api(),
    testStored: async (_id: string, input: StoredEngineConnectionTestInput) => { tests.push(input); return verified; },
    edit: async (_id: string, input: EditEngineConnectionInput) => { edits.push(input); return newAddress; },
  };
  const editor = createEngineConnectionEditor(transport);
  const draft = editor.open({ ...connection, configuration_sharing_allowed: true });
  draft.endpoint = newAddress.endpoint;
  await editor.test();
  assert.deepEqual(tests, [{ expected_revision: "3", name: "Remote", endpoint: newAddress.endpoint }]);
  assert.deepEqual(edits, []);
  assert.deepEqual(await editor.save(), newAddress);
  assert.deepEqual(edits, tests);
});

test("failed authentication retains the candidate for recovery but never exposes upstream messages", async () => {
  const transport = api(); transport.test = async () => { throw { code: "ENGINE_AUTHENTICATION_FAILED", message: "fixture-private-key", retryable: false }; };
  const editor = createEngineConnectionEditor(transport); const draft = editor.open(); draft.name = "Remote"; draft.endpoint = "https://example.test"; draft.productId = "p"; draft.privateKeyPEM = "fixture-private-key";
  await editor.test(); assert.equal(editor.testResult.value, null); assert.equal(editor.busy.value, null);
  assert.deepEqual(editor.error.value, { code: "ENGINE_AUTHENTICATION_FAILED", retryable: false }); assert.equal(draft.privateKeyPEM, "fixture-private-key");
  editor.close(); assert.equal(draft.privateKeyPEM, ""); assert.equal(editor.error.value, null);
});
test("all fields can be present while the service rejects the address; only editing that field clears its error", async () => {
  const transport = api();
  const badAddress = async (): Promise<never> => { throw { code: "ENGINE_ENDPOINT_INVALID", message: "fixture-upstream-detail" }; };
  transport.test = badAddress;
  transport.create = badAddress;
  const editor = createEngineConnectionEditor(transport);
  const draft = editor.open();
  Object.assign(draft, { name: "Remote", endpoint: "http://example.test#invalid", productId: "p", privateKeyPEM: "fixture-key" });
  await editor.test();
  assert.deepEqual(editor.error.value, { code: "ENGINE_ENDPOINT_INVALID", field: "endpoint", retryable: false });
  assert.equal(editor.testResult.value, null);
  draft.name = "Renamed";
  assert.equal(editor.error.value?.code, "ENGINE_ENDPOINT_INVALID");
  draft.endpoint = "https://example.test?invalid=1";
  assert.equal(editor.error.value, null);
  assert.equal(await editor.save(), null);
  assert.deepEqual(editor.error.value, { code: "ENGINE_ENDPOINT_INVALID", field: "endpoint", retryable: false });
  assert.equal(editor.draft.value, draft);
  assert.equal(draft.privateKeyPEM, "fixture-key");
});

test("old test/save results cannot update or close an editor opened after account/reset or close", async () => {
  const pending = deferred<EngineConnectionDTO>(); const transport = api(); transport.edit = () => pending.promise;
  const editor = createEngineConnectionEditor(transport); const old = editor.open(connection); old.replaceKey = true; old.privateKeyPEM = "fixture-only";
  const save = editor.save(); assert.equal(editor.busy.value, "save"); editor.close(); const current = editor.open(); current.name = "New";
  pending.resolve(connection); assert.equal(await save, null); assert.equal(editor.draft.value, current); assert.equal(old.privateKeyPEM, "");
});
test("editing while a test is inflight cannot mark the changed candidate as verified", async () => {
  const pending = deferred<EngineConnectionTestDTO>(); const transport = api(); transport.testStored = () => pending.promise;
  const editor = createEngineConnectionEditor(transport); const draft = editor.open(connection); const run = editor.test(); draft.name = "Changed";
  pending.resolve(verified); await run; assert.equal(editor.testResult.value, null); assert.equal(editor.busy.value, null);
});
