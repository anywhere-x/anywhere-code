import assert from "node:assert/strict";
import test from "node:test";
import * as api from "../src/api";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";
import type { SessionMetadataDTO } from "../../contracts/session-catalog";
import { adoptUserScope } from "../src/utils/userScope";
import { activeEngineSession, captureEngineView, currentEngine, homeEngine, leaveEngineSession, loadEngineDirectory, openResolvedEngineSession, resolveEngineSession, sessionEngineNamespace } from "../src/services/engineSelection";
import { filterSessionMetadata } from "../src/caches/sessionMetadata";
import { sessionsCache } from "../src/caches/resources";
import { createSendIntents } from "../src/composables/sendIntent";

// Current product DTOs deliberately contain no deployment or identity-schema revision.
const connection = (id = "local"): EngineConnectionDTO => ({ connection_id: id, owner_user_id: "dto-owner", name: id, kind: "builtin_local", endpoint: "http://fixture.invalid", product_id: "product", connection_revision: "177", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: true, created_at: "", updated_at: "" });
const session = (id: string): SessionMetadataDTO => ({ id, binding_state: "bound", connection_id: "local", product_id: "product", engine_session_id: `engine-${id}`, agent_id: "main", title: id, group_name: null, project_path: null, project_id: null, pinned: 0, archived: 0, created_at: "", updated_at: "", forked_from_session_id: null, forked_from_reply_id: null, last_read_completed_run_id: null, last_read_completed_rev: 0 });
function reset() { adoptUserScope("reset-dto"); adoptUserScope("dto-owner"); }
function mockSessions(read: () => SessionMetadataDTO[]) {
  const metadata = api.sessions.metadata, paged = api.sessions.listCursor, version = api.sessions.catalogVersion;
  api.sessions.metadata = async id => { const item = read().find(item => item.id === id); if (!item) throw new Error("SESSION_NOT_FOUND"); return { item }; };
  api.sessions.listCursor = async () => ({ items: read(), has_more: false, next_cursor: null, catalog_version: JSON.stringify(read()) });
  api.sessions.catalogVersion = async () => ({ catalog_version: JSON.stringify(read()) });
  return () => { api.sessions.metadata = metadata; api.sessions.listCursor = paged; api.sessions.catalogVersion = version; };
}
for (const id of ["s-migrated-history", "ps_new-product-session"]) {
  test(`current bound DTO resolves and commits ${id} without deleted identity fields`, async () => {
    reset(); const listConnections = api.engineConnections.list; const restore = mockSessions(() => [session(id)]);
    api.engineConnections.list = async () => ({ connections: [connection()] });
    try {
      const resolved = await resolveEngineSession(id);
      assert.equal(resolved.identity.engine_session_id, `engine-${id}`);
      openResolvedEngineSession(resolved); assert.equal(activeEngineSession.value?.id, id);
      assert.equal(sessionEngineNamespace(activeEngineSession.value!)?.connection_id, "local");
      assert.equal(currentEngine.value?.connection_id, "local");
      assert.deepEqual(captureEngineView(), resolved.state.capture(resolved.identity));
      assert.equal(captureEngineView()?.product_session_id, id);
    } finally { api.engineConnections.list = listConnections; restore(); }
  });
}
test("owner catalog retains authorized history independently of execution routing", () => {
  reset();
  const legacy = { ...session("legacy"), binding_state: "legacy_unresolved" as const, connection_id: null, product_id: null, engine_session_id: null };
  const rows = [legacy, session("s-old"), session("ps_new"), { ...session("foreign"), owner_user_id: "other" }, { ...session("other-connection"), connection_id: "other" }, { ...session("other-product"), product_id: "other" }, { ...legacy, id: "malformed-legacy", connection_id: "local" }];
  assert.deepEqual(filterSessionMetadata(rows, "dto-owner").map(row => row.id), ["legacy", "s-old", "ps_new", "other-connection", "other-product"]);
  assert.equal(sessionEngineNamespace(legacy), null);
  for (const key of ["connection_id", "product_id", "engine_session_id"] as const) assert.equal(sessionEngineNamespace({ ...session("missing"), [key]: null }), null);
});
test("history cannot commit a mismatched product or an unowned connection", async () => {
  for (const patch of [{ product_id: "other" }, { connection_id: "unowned" }]) {
    reset(); const listConnections = api.engineConnections.list; const restore = mockSessions(() => [{ ...session("mismatch"), ...patch }]);
    api.engineConnections.list = async () => ({ connections: [connection()] });
    try { await assert.rejects(resolveEngineSession("mismatch"), /ENGINE_BINDING_MISMATCH/); assert.equal(activeEngineSession.value, null); }
    finally { api.engineConnections.list = listConnections; restore(); }
  }
});
test("a captured home draft creates on its original engine even when the home choice changes before history opens", async () => {
  reset(); const listConnections = api.engineConnections.list;
  const created = session("ps_created"); let published = false; let request = 0;
  const restore = mockSessions(() => published ? [created] : []);
  api.engineConnections.list = async () => ({ connections: [connection(), { ...connection("other"), kind: "manual_remote", endpoint: "https://other.fixture.invalid" }] });
  try {
    const directory = await loadEngineDirectory();
    leaveEngineSession(true);
    const origin = directory.capture();
    const selection = directory.newSessionSelection("captured-create");
    const sends = createSendIntents({ requestId: () => `request-${++request}`, images: async () => [], create: async input => {
      assert.equal(input.connection_id, "local"); assert.equal(input.window_id, selection.window_id); assert.equal(input.selection_revision, selection.selection_revision);
      assert.equal(input.request_id, intent.createRequestId); published = true; return created;
    }, chat: async id => { assert.equal(id, created.id); return { status: "delivered", reply_id: "fixture-only" }; } });
    const intent = sends.capture("home", 1, { sessionId: null, sourceText: "fixture", content: "fixture", images: [], selectionVersion: 1, workspaceChoiceVersion: 1, overrides: {}, create: selection });

    directory.select("other");
    assert.equal(directory.isCurrent(origin), false);
    const receipt = await sends.send(intent);
    const rows = await sessionsCache.get(true);
    assert.equal(rows.find(row => row.id === receipt.sessionId)?.binding_state, "bound");
    const resolved = await resolveEngineSession(receipt.sessionId);
    openResolvedEngineSession(resolved);
    assert.equal(activeEngineSession.value?.id, created.id);
    assert.equal(captureEngineView()?.connection_id, "local");
    assert.equal(captureEngineView()?.product_session_id, created.id);
    assert.equal(homeEngine.value?.connection_id, "other");
    leaveEngineSession(true);
    assert.equal(currentEngine.value?.connection_id, "other");
  } finally { api.engineConnections.list = listConnections; restore(); }
});
