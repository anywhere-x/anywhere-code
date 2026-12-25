import assert from "node:assert/strict";
import test from "node:test";
import type { EngineConnectionDTO, EngineSessionBindingDTO } from "../../contracts/engine-connections";
import { createEngineWindowState, engineNamespaceKey, engineSessionNamespace, createEngineConnectionDraft, engineConnectionPayload } from "../src/utils/engineConnections";

const connection = (id = "a", patch: Partial<EngineConnectionDTO> = {}): EngineConnectionDTO => ({ connection_id: id, owner_user_id: "u", name: id, kind: "manual_remote", endpoint: "https://example.test", product_id: "product", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: false, created_at: "", updated_at: "", ...patch });
const binding = (id = "a"): EngineSessionBindingDTO => ({ product_session_id: "same", owner_user_id: "u", connection_id: id, product_id: "product", engine_session_id: "same", main_agent_id: "same", binding_revision: "1" });
const storage = () => { const values = new Map<string, string>(); return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } }; };

test("an empty window rejects competing builtin data while normal manual remotes remain explicit choices", () => {
  const state = createEngineWindowState("u", "single-local-window", storage());
  const local = connection("local", { kind: "builtin_local" });
  state.setConnections([local, connection("invalid-local", { kind: "builtin_local", state: "removed" })]);
  assert.equal(state.selection(), null);
  state.setConnections([connection("remote-a"), local, connection("remote-b")]);
  assert.equal(state.selection()?.connection_id, "local");
  state.select("remote-a"); const original = state.capture();
  state.select("remote-b"); assert.equal(state.isCurrent(original), false);
  assert.equal(state.newSessionSelection("new-remote").connection_id, "remote-b");
});
test("window selection defaults only to the actual builtin connection, never the first remote", () => {
  const state = createEngineWindowState("u", "window", storage());
  state.setConnections([connection()]);
  assert.equal(state.selection(), null);
  state.setConnections([connection(), connection("local", { kind: "builtin_local" })]);
  assert.equal(state.selection()?.connection_id, "local");
});
test("a reopened window restores the account's latest home choice while an open window retains its own draft", () => {
  const memory = storage();
  const connections = [connection("local", { kind: "builtin_local" }), connection("a"), connection("b")];
  const first = createEngineWindowState("u", "one", memory);
  first.setConnections(connections);
  first.select("a");
  const stillOpen = createEngineWindowState("u", "two", memory);
  stillOpen.setConnections(connections);
  assert.equal(stillOpen.selection()?.connection_id, "a");
  const existingDraft = stillOpen.capture();

  first.select("b");
  stillOpen.setConnections(connections);
  assert.equal(stillOpen.selection()?.connection_id, "a");
  assert.equal(stillOpen.isCurrent(existingDraft), true);
  first.reset();

  const reopened = createEngineWindowState("u", "three", memory);
  reopened.setConnections(connections);
  assert.equal(reopened.selection()?.connection_id, "b");
  assert.equal(reopened.newSessionSelection("new-draft").window_id, "three");
  const other = createEngineWindowState("other", "one", memory);
  other.setConnections(connections.map(item => ({ ...item, owner_user_id: "other" })));
  assert.equal(other.selection()?.connection_id, "local");
});

test("legacy home selection is read only for the same account and window, with account preference taking precedence", () => {
  const memory = storage();
  const legacy = storage();
  legacy.setItem(`anywhere:engine-selection:${JSON.stringify(["u", "one"])}`, "b");
  const connections = [connection("local", { kind: "builtin_local" }), connection("a"), connection("b")];

  const otherWindow = createEngineWindowState("u", "two", memory, legacy);
  otherWindow.setConnections(connections);
  assert.equal(otherWindow.selection()?.connection_id, "local");
  const otherOwner = createEngineWindowState("other", "one", memory, legacy);
  otherOwner.setConnections(connections.map(item => ({ ...item, owner_user_id: "other" })));
  assert.equal(otherOwner.selection()?.connection_id, "local");

  const sameWindow = createEngineWindowState("u", "one", memory, legacy);
  sameWindow.setConnections(connections);
  assert.equal(sameWindow.selection()?.connection_id, "b");
  sameWindow.select("a");
  const withAccountPreference = createEngineWindowState("u", "one", memory, legacy);
  withAccountPreference.setConnections(connections);
  assert.equal(withAccountPreference.selection()?.connection_id, "a");
});
test("checking a fixed binding neither chooses a home engine nor borrows the configured home engine", () => {
  const state = createEngineWindowState("u", "window", storage());
  state.setConnections([connection(), connection("b")]);
  const original = state.capture(binding());
  assert.equal(original.connection_id, "a");
  assert.equal(original.product_session_id, "same");
  assert.equal(state.selection(), null);

  state.select("b");
  assert.deepEqual(state.capture(binding()), original);
  assert.equal(state.selection()?.connection_id, "b");
  assert.throws(() => state.capture({ ...binding(), product_id: "wrong" }), /ENGINE_BINDING_MISMATCH/);
  assert.throws(() => state.capture({ ...binding(), owner_user_id: "other" }), /ENGINE_BINDING_MISMATCH/);
});
test("full namespaces separate identical session/agent ids and delimiter-containing ids", () => {
  const a = engineSessionNamespace(binding()); const b = engineSessionNamespace(binding("b"));
  assert.notEqual(engineNamespaceKey(a), engineNamespaceKey(b));
  assert.notEqual(engineNamespaceKey({ ...a, owner_user_id: "other" }), engineNamespaceKey(a));
  assert.notEqual(engineNamespaceKey({ ...a, connection_id: "a:b", product_id: "c" }), engineNamespaceKey({ ...a, connection_id: "a", product_id: "b:c" }));
});
test("old results cannot return to a newer selection even after A to B to A; reset invalidates all captures", () => {
  const state = createEngineWindowState("u", "window", storage()); state.setConnections([connection(), connection("b")]); state.select("a");
  const pending = state.capture(); state.select("b"); state.select("a"); assert.equal(state.isCurrent(pending), false);
  const current = state.capture(); state.reset(); assert.equal(state.isCurrent(current), false); assert.equal(state.selection(), null);
});
test("new-session selection captures only the shared public routing fields and preserves its stable request id", () => {
  const state = createEngineWindowState("u", "window", storage()); state.setConnections([connection(), connection("b")]); state.select("a");
  const input = state.newSessionSelection("stable-request");
  assert.deepEqual(input, { connection_id: "a", window_id: "window", selection_revision: state.capture().selection_revision, request_id: "stable-request" });
  state.select("b"); assert.equal(input.connection_id, "a");
  assert.throws(() => state.newSessionSelection(""), /INVALID_REQUEST_ID/);
});
test("bindings on the same engine yield separate session captures without revising the home draft", () => {
  const state = createEngineWindowState("u", "window", storage());
  state.setConnections([connection()]);
  state.select("a");
  const draft = state.capture();
  const old = state.capture(binding());
  const next = state.capture({ ...binding(), product_session_id: "next", engine_session_id: "next-engine" });
  assert.notEqual(engineNamespaceKey(old), engineNamespaceKey(next));
  assert.equal(old.product_session_id, "same");
  assert.equal(next.engine_session_id, "next-engine");
  assert.equal(state.isCurrent(draft), true);
});
test("changed connection revisions invalidate an inflight view without changing its captured namespace", () => {
  const state = createEngineWindowState("u", "window", storage()); state.setConnections([connection()]); state.select("a"); const pending = state.capture();
  state.setConnections([connection("a", { connection_revision: "2" })]); assert.equal(state.isCurrent(pending), false);
  assert.equal(pending.connection_revision, "1");
});
test("removed/unconfigured/foreign connections cannot become a new-session target", () => {
  const state = createEngineWindowState("u", "window", storage());
  state.setConnections([connection("removed", { state: "removed" }), connection("no-key", { credential_configured: false }), connection("foreign", { owner_user_id: "other" })]);
  for (const id of ["removed", "no-key", "foreign"]) assert.throws(() => state.select(id), /ENGINE_CONNECTION_UNAVAILABLE/);
});
test("an unavailable selected remote never falls back to builtin execution", () => {
  const state = createEngineWindowState("u", "window", storage());
  const builtin = connection("local", { kind: "builtin_local" });
  state.setConnections([builtin, connection()]); state.select("a");
  state.setConnections([builtin, connection("a", { state: "removed" })]);
  assert.equal(state.selection(), null); assert.throws(() => state.capture(), /ENGINE_CONNECTION_UNAVAILABLE/);
});
test("editing starts with no key, keeps it by omission and requires explicit nonempty replacement", () => {
  const draft = createEngineConnectionDraft(connection());
  assert.equal(draft.privateKeyPEM, ""); assert.equal(draft.replaceKey, false);
  assert.deepEqual(engineConnectionPayload(draft), { expected_revision: "1", name: "a", endpoint: "https://example.test" });
  draft.privateKeyPEM = "uncommitted secret";
  assert.equal("private_key_pem" in engineConnectionPayload(draft), false);
  draft.replaceKey = true; draft.privateKeyPEM = " "; assert.throws(() => engineConnectionPayload(draft), /ENGINE_PRIVATE_KEY_REQUIRED/);
  draft.privateKeyPEM = "new secret"; assert.equal(engineConnectionPayload(draft).private_key_pem, "new secret");
  draft.clear(); assert.equal(draft.privateKeyPEM, ""); assert.equal(draft.name, ""); assert.equal(draft.productId, "");
});
test("new connection maps all four fields to the shared input contract without persisting its key", () => {
  const draft = createEngineConnectionDraft(); draft.name = "Remote"; draft.endpoint = "https://example.test"; draft.productId = "p"; draft.privateKeyPEM = "private";
  assert.deepEqual(engineConnectionPayload(draft), { name: "Remote", endpoint: "https://example.test", product_id: "p", private_key_pem: "private" });
  draft.clear(); assert.throws(() => engineConnectionPayload(draft), /ENGINE_CONNECTION_FIELDS_REQUIRED/);
});
