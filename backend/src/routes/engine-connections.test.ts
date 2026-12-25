import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { EngineConnectionStore } from "../db/engine-connections";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { EngineConnectionDirectory } from "../services/engine/connection-directory";
import { EngineIdentityVerifier, type EngineIdentitySDK } from "../services/engine/identity";
import { createProject, getProject } from "../services/projects-service";
import { createEngineConnectionsRouter } from "./engine-connections";
vi.mock("../config", () => ({ productConfig: { auth: { authEnabled: true } } }));
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-route-"));
  const db = new Database(":memory:"); db.pragma("foreign_keys=ON"); db.exec(SCHEMA_SQL);
  cleanups.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const identity = { nonce: "", product_id: "prod-a", product_auth_version: "2", product_key_version: "3", engine_api_version: "1" };
  const sdk: EngineIdentitySDK = { version: "0.4.0", discover: vi.fn(async () => ({ engine_api_version: "1", transport_key_revision: "1", public_key_pem: "PUBLIC", algorithm: "rsa-oaep-sha256+aes-256-gcm" })), identity: vi.fn(async ({ nonce }) => ({ ...identity, nonce })), createIdentityProbe: vi.fn(() => ({ token: "probe", nonce: "generated-nonce" })), signProductJwt: vi.fn(() => "jwt") };
  const vault = new EngineCredentialVault(db, root), store = new EngineConnectionStore(db, vault);
  const directory = new EngineConnectionDirectory(store, vault, new EngineIdentityVerifier(sdk));
  const app = express(); app.use(express.json());
  // Represents the trusted authentication middleware's output; request body/header cannot override it.
  app.use((req, _res, next) => { (req as typeof req & { authUserId: string }).authUserId = "alice"; next(); });
  app.use("/connections", createEngineConnectionsRouter(directory));
  return { app, sdk, identity, store, db };
}
const input = { name: "A", endpoint: "https://a.test", product_id: "prod-a", product_key_version: "3", private_key_pem: "PRIVATE-SECRET" };
const revisionOf = (db: Database.Database) => db.prepare("SELECT total_changes()").pluck().get();

describe("Engine connection Route → identity SDK → encrypted store", () => {
  it.each([true, false, undefined])("registers a verified connection for use unless intentionally opted out (%s)", async (choice) => {
    const { app, db, sdk, store } = setup();
    const body = choice === undefined ? input : { ...input, allow_configuration_snapshot: choice };
    const { body: created } = await request(app).post("/connections").send(body).expect(200);
    const sharingAllowed = choice !== false;
    // Configuration sharing follows the caller's choice; joining the Engine with this computer is on by default.
    expect(created).toMatchObject({ connection_revision: "1", configuration_sharing_allowed: sharingAllowed,
      local_device_allowed: true, credential_configured: true });
    expect(store.list("alice")).toEqual([created]);
    expect(store.list("bob")).toEqual([]);
    const grants = (db.prepare("SELECT connection_id, scope FROM engine_resource_sharing ORDER BY scope").all() as Array<{ connection_id: string; scope: string }>)
      .map(({ scope }) => scope);
    expect(grants).toEqual(sharingAllowed ? ["configuration_snapshot", "local_device"] : ["local_device"]);
    expect(db.prepare("SELECT connection_id FROM engine_credential_vault").all()).toEqual([{ connection_id: created.connection_id }]);
    expect(sdk.identity).toHaveBeenCalledOnce();
  });
  it("rejects malformed create consent and never writes consent for a failed identity proof", async () => {
    const { app, db, sdk, identity } = setup();
    const initial = revisionOf(db);
    for (const allow_configuration_snapshot of ["true", 1, null, {}]) {
      const failed = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot }).expect(400);
      expect(failed.body.code).toBe("ENGINE_CONNECTION_INVALID");
    }
    expect(sdk.discover).not.toHaveBeenCalled();
    identity.product_id = "other-product";
    const failed = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot: true }).expect(409);
    expect(failed.body.code).toBe("ENGINE_IDENTITY_MISMATCH");
    expect(revisionOf(db)).toBe(initial);
  });
  it("keeps candidate and stored tests read-only and rejects both values of the sharing field", async () => {
    const { app, db, sdk } = setup();
    let before = revisionOf(db);
    for (const allow_configuration_snapshot of [true, false]) {
      await request(app).post("/connections/test").send({ ...input, allow_configuration_snapshot }).expect(400);
    }
    expect(sdk.discover).not.toHaveBeenCalled();
    await request(app).post("/connections/test").send(input).expect(200);
    expect(revisionOf(db)).toBe(before);

    const { body: { connection_id: id } } = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot: true }).expect(200);
    vi.mocked(sdk.identity).mockClear();
    before = revisionOf(db);
    const draft = { expected_revision: "1", endpoint: "https://draft.test", private_key_pem: "UNSAVED-KEY" };
    for (const allow_configuration_snapshot of [true, false]) {
      await request(app).post(`/connections/${id}/test`).send({ ...draft, allow_configuration_snapshot }).expect(400);
    }
    await request(app).post(`/connections/${id}/revalidate`).send({ expected_revision: "1", allow_configuration_snapshot: false }).expect(400);
    expect(sdk.identity).not.toHaveBeenCalled();
    await request(app).post(`/connections/${id}/test`).send(draft).expect(200);
    expect(sdk.identity).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: draft.endpoint }));
    expect(revisionOf(db)).toBe(before);
  });
  it("tests without persistence, creates, lists safe DTOs, edits with CAS, then tombstones", async () => {
    const { app, store, sdk } = setup();
    await request(app).post("/connections/test").send(input).expect(200);
    expect(store.list("alice")).toEqual([]);
    const created = await request(app).post("/connections").send(input).expect(200);
    expect(created.body).toMatchObject({ owner_user_id: "alice", product_id: "prod-a", credential_configured: true });
    expect(JSON.stringify(created.body)).not.toMatch(/PRIVATE-SECRET|credential_ref|ciphertext/);
    const id = created.body.connection_id;
    const list = await request(app).get("/connections").set("X-User-Id", "bob").expect(200);
    expect(list.body.connections).toHaveLength(1);
    await request(app).patch(`/connections/${id}`).send({ expected_revision: "1", name: "renamed" }).expect(200);
    await request(app).patch(`/connections/${id}`).send({ expected_revision: "1", name: "lost" }).expect(409);
    await request(app).delete(`/connections/${id}`).send({ expected_revision: "2" }).expect(200);
    expect(store.connection("alice", id)?.state).toBe("removed");
    expect(sdk.identity).toHaveBeenCalledTimes(2);
  });
  it("tests, creates and revalidates explicitly configured HTTP with the same identity proof", async () => {
    const { app, store, sdk } = setup();
    const endpoint = "http://engine.test:8000/proxy";
    const candidate = { ...input, endpoint: `${endpoint}/` };
    await request(app).post("/connections/test").send(candidate).expect(200);
    expect(store.list("alice")).toEqual([]);
    const created = await request(app).post("/connections").send(candidate).expect(200);
    const id = created.body.connection_id;
    expect(created.body).toMatchObject({ endpoint, kind: "manual_remote", product_id: input.product_id });
    expect(store.connection("alice", id)?.endpoint_policy).toBe("explicit_http");
    await request(app).post(`/connections/${id}/revalidate`).send({ expected_revision: "1" }).expect(200);
    expect(store.connection("alice", id)?.endpoint_policy).toBe("explicit_http");
    expect(vi.mocked(sdk.identity).mock.calls.map(([args]) => args.baseUrl)).toEqual([endpoint, endpoint, endpoint]);
    await request(app).patch(`/connections/${id}`).send({ expected_revision: "2", endpoint: "https://engine.test/proxy" }).expect(200);
    expect(store.connection("alice", id)?.endpoint_policy).toBe("verified_https");
  });
  it("retains the only credential on auth failure and never auto-registers", async () => {
    const { app, sdk, store } = setup();
    const created = await request(app).post("/connections").send(input).expect(200);
    const id = created.body.connection_id, original = store.connection("alice", id)!;
    vi.mocked(sdk.identity).mockRejectedValue(Object.assign(new Error("PRIVATE-SECRET must not echo"), { code: "UNAUTHORIZED", status: 401 }));
    const failed = await request(app).patch(`/connections/${id}`).send({ expected_revision: "1", private_key_pem: "wrong" }).expect(401);
    expect(JSON.stringify(failed.body)).not.toContain("PRIVATE-SECRET");
    expect(store.connection("alice", id)).toEqual(original);
  });
  it("rejects another product's proof and preserves the old connection", async () => {
    const { app, db, sdk, identity, store } = setup();
    const { body: { connection_id: id } } = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot: true }).expect(200);
    const original = store.connection("alice", id);
    const before = revisionOf(db);
    vi.mocked(sdk.signProductJwt).mockClear(); identity.product_id = "prod-b";
    const failed = await request(app).patch(`/connections/${id}`).send({ expected_revision: "1", endpoint: "https://b.test", allow_configuration_snapshot: true }).expect(409);
    expect(failed.body.code).toBe("ENGINE_IDENTITY_MISMATCH"); expect(sdk.signProductJwt).not.toHaveBeenCalled();
    expect(store.connection("alice", id)).toEqual(original);
    expect(revisionOf(db)).toBe(before);
  });
  it.each([true, false, undefined])("scopes sharing to the new canonical address with edit choice %s", async (choice) => {
    const { app, sdk, store } = setup();
    const { body: created } = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot: true }).expect(200);
    const sibling = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot: true }).expect(200);
    const body = { expected_revision: "1", endpoint: "HTTPS://A.TEST:443/new-prefix/" };
    const edited = await request(app).patch(`/connections/${created.connection_id}`)
      .send(choice === undefined ? body : { ...body, allow_configuration_snapshot: choice }).expect(200);
    const canonical = "https://a.test/new-prefix";
    expect(sdk.identity).toHaveBeenLastCalledWith(expect.objectContaining({ baseUrl: canonical }));
    expect(edited.body).toMatchObject({
      connection_id: created.connection_id, connection_revision: "2", endpoint: canonical, configuration_sharing_allowed: choice === true,
    });
    expect(store.connection("alice", created.connection_id)).toMatchObject(edited.body);
    expect(store.connection("alice", sibling.body.connection_id)).toMatchObject(sibling.body);
    const returned = await request(app).patch(`/connections/${created.connection_id}`).send({ expected_revision: "2", endpoint: input.endpoint }).expect(200);
    expect(returned.body).toMatchObject({ endpoint: input.endpoint, configuration_sharing_allowed: false });
  });
  it("preserves sharing during rename, credential edit, revalidation and canonical-equivalent address edit", async () => {
    const { app, sdk } = setup();
    const { body: { connection_id: id } } = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot: true }).expect(200);
    const renamed = await request(app).patch(`/connections/${id}`).send({ expected_revision: "1", name: "Renamed" }).expect(200);
    expect(renamed.body.configuration_sharing_allowed).toBe(true);
    const rotated = await request(app).patch(`/connections/${id}`).send({ expected_revision: "2", private_key_pem: "NEW-KEY" }).expect(200);
    expect(rotated.body.configuration_sharing_allowed).toBe(true);
    const revalidated = await request(app).post(`/connections/${id}/revalidate`).send({ expected_revision: "3" }).expect(200);
    expect(revalidated.body.configuration_sharing_allowed).toBe(true);
    const alias = await request(app).patch(`/connections/${id}`).send({ expected_revision: "4", endpoint: "HTTPS://A.TEST:443/" }).expect(200);
    expect(alias.body).toMatchObject({ endpoint: input.endpoint, configuration_sharing_allowed: true, connection_revision: "5" });
    expect(vi.mocked(sdk.identity).mock.calls.map(([args]) => args.baseUrl)).toEqual(Array(4).fill(input.endpoint));
  });
  it("requires an explicit endpoint and a boolean choice on edits with sharing", async () => {
    const { app, db, sdk } = setup();
    const { body: { connection_id: id } } = await request(app).post("/connections").send(input).expect(200);
    vi.mocked(sdk.identity).mockClear();
    const before = revisionOf(db);
    for (const allow_configuration_snapshot of [true, false]) {
      await request(app).patch(`/connections/${id}`).send({ expected_revision: "1", private_key_pem: "NEW-KEY", allow_configuration_snapshot }).expect(400);
    }
    await request(app).patch(`/connections/${id}`).send({ expected_revision: "1", endpoint: "https://draft.test", allow_configuration_snapshot: "true" }).expect(400);
    expect(sdk.identity).not.toHaveBeenCalled();
    expect(revisionOf(db)).toBe(before);
  });
  it("cannot overwrite a sharing revocation made while a proposed address is being verified", async () => {
    const { app, db, sdk, identity, store } = setup();
    const { body: { connection_id: id } } = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot: true }).expect(200);
    vi.mocked(sdk.identity).mockImplementationOnce(async ({ nonce }) => {
      store.setConfigurationSharing("alice", id, "1", false);
      return { ...identity, nonce };
    });
    const failed = await request(app).patch(`/connections/${id}`).send({ expected_revision: "1", endpoint: "https://b.test", allow_configuration_snapshot: true }).expect(409);
    expect(failed.body.code).toBe("ENGINE_CONTEXT_STALE");
    expect(store.connection("alice", id)).toMatchObject({ endpoint: input.endpoint, configuration_sharing_allowed: false, connection_revision: "2" });
    expect(db.prepare("SELECT connection_id FROM engine_credential_vault").all()).toEqual([{ connection_id: id }]);
  });
  it("tests a saved credential without returning or requiring its secret and never saves draft edits", async () => {
    const { app, store } = setup();
    const created = await request(app).post("/connections").send(input).expect(200), id = created.body.connection_id;
    const original = store.connection("alice", id);
    const tested = await request(app).post(`/connections/${id}/test`).send({ expected_revision: "1", name: "unsaved draft" }).expect(200);
    expect(tested.body).toMatchObject({ product_id: "prod-a", product_key_version: "3" });
    expect(JSON.stringify(tested.body)).not.toMatch(/PRIVATE-SECRET|credential_ref|ciphertext/);
    expect(store.connection("alice", id)).toEqual(original);
    await request(app).post(`/connections/${id}/test`).send({ expected_revision: "999" }).expect(409);
  });
  it("refreshes product versions only through explicit revalidation while retaining the stored secret", async () => {
    const { app, store, identity } = setup(); const created = await request(app).post("/connections").send(input).expect(200), id = created.body.connection_id;
    identity.product_auth_version = "17";
    const tested = await request(app).post(`/connections/${id}/test`).send({ expected_revision: "1" }).expect(200);
    expect(tested.body.product_auth_version).toBe("17"); expect(store.connection("alice", id)?.product_auth_version).toBe("2");
    const refreshed = await request(app).post(`/connections/${id}/revalidate`).send({ expected_revision: "1" }).expect(200);
    expect(refreshed.body).toMatchObject({ product_auth_version: "17", connection_revision: "2", credential_configured: true });
    expect(JSON.stringify(refreshed.body)).not.toMatch(/PRIVATE-SECRET|credential_ref|ciphertext/);
  });
  it("verifies only the explicitly selected legacy target and returns a ready DTO without an extra probe on later selections", async () => {
    const { app, sdk, db, store } = setup();
    const { body: created } = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot: false }).expect(200);
    const { body: sibling } = await request(app).post("/connections").send({ ...input, name: "Other", allow_configuration_snapshot: false }).expect(200);
    const target = `/connections/${created.connection_id}/select`;
    vi.mocked(sdk.identity).mockClear();
    const before = revisionOf(db);
    const listed = await request(app).get("/connections").expect(200);
    expect(listed.body.connections).toHaveLength(2);
    for (const invalid of [{}, { expected_revision: 1 }, { expected_revision: "1", endpoint: "https://other.test" }, { expected_revision: "1", private_key_pem: "fake" }]) {
      await request(app).post(target).send(invalid).expect(400);
    }
    expect(sdk.identity).not.toHaveBeenCalled();
    expect(revisionOf(db)).toBe(before);

    const allowed = await request(app).post(target).send({ expected_revision: "1" }).expect(200);
    expect(allowed.body).toMatchObject({ ...created, updated_at: expect.any(String), configuration_sharing_allowed: true, connection_revision: "2" });
    expect(JSON.stringify(allowed.body)).not.toMatch(/PRIVATE-SECRET|credential_ref|ciphertext/);
    expect(sdk.identity).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ baseUrl: input.endpoint, product_id: input.product_id }));
    expect(store.connection("alice", sibling.connection_id)).toMatchObject(sibling);
    const after = revisionOf(db);
    const repeated = await request(app).post(target).send({ expected_revision: "2" }).expect(200);
    expect(repeated.body).toEqual(allowed.body);
    expect(sdk.identity).toHaveBeenCalledOnce();
    expect(revisionOf(db)).toBe(after);

    await request(app).post(`/connections/${created.connection_id}/sharing`).send({ expected_revision: "2", allow_configuration_snapshot: false }).expect(200);
    await request(app).post(target).send({ expected_revision: "2" }).expect(409);
    expect(store.connection("alice", created.connection_id)).toMatchObject({ configuration_sharing_allowed: false, connection_revision: "3" });
    expect(sdk.identity).toHaveBeenCalledOnce();
    const resumed = await request(app).post(target).send({ expected_revision: "3" }).expect(200);
    expect(resumed.body).toMatchObject({ connection_revision: "4", configuration_sharing_allowed: true });
    expect(sdk.identity).toHaveBeenCalledTimes(2);
  });
  it("rejects unavailable credentials, foreign ownership and removed entries without probing", async () => {
    const { app, sdk, db, store } = setup();
    const { body: { connection_id: id } } = await request(app).post("/connections").send(input).expect(200);
    vi.mocked(sdk.identity).mockClear();
    db.prepare("UPDATE engine_connections SET owner_user_id='bob' WHERE connection_id=?").run(id);
    await request(app).post(`/connections/${id}/select`).set("X-User-Id", "bob").send({ expected_revision: "1" }).expect(404);
    db.prepare("UPDATE engine_connections SET owner_user_id='alice' WHERE connection_id=?").run(id);
    const credentialRef = store.connection("alice", id)!.credential_ref;
    db.prepare("DELETE FROM engine_credential_vault WHERE credential_ref=?").run(credentialRef);
    const missing = await request(app).post(`/connections/${id}/select`).send({ expected_revision: "1" }).expect(503);
    expect(missing.body.code).toBe("ENGINE_CREDENTIAL_UNAVAILABLE");
    await request(app).delete(`/connections/${id}`).send({ expected_revision: "1" }).expect(200);
    await request(app).post(`/connections/${id}/select`).send({ expected_revision: "2" }).expect(409);
    expect(sdk.identity).not.toHaveBeenCalled();
  });
  it("does not activate an old connection when the remote product or credentials changed", async () => {
    const { app, sdk, db, store, identity } = setup();
    const { body: created } = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot: false }).expect(200);
    const target = `/connections/${created.connection_id}/select`, before = revisionOf(db);
    identity.product_key_version = "77";
    const mismatch = await request(app).post(target).send({ expected_revision: "1" }).expect(409);
    expect(mismatch.body.code).toBe("ENGINE_IDENTITY_MISMATCH");
    identity.product_key_version = input.product_key_version;
    identity.product_auth_version = "77";
    const changed = await request(app).post(target).send({ expected_revision: "1" }).expect(409);
    expect(changed.body.code).toBe("ENGINE_REVALIDATION_REQUIRED");
    vi.mocked(sdk.identity).mockRejectedValueOnce(Object.assign(new Error("PRIVATE-SECRET"), { code: "UNAUTHORIZED", status: 401 }));
    const rejected = await request(app).post(target).send({ expected_revision: "1" }).expect(401);
    expect(JSON.stringify(rejected.body)).not.toContain("PRIVATE-SECRET");
    expect(store.connection("alice", created.connection_id)).toMatchObject(created);
    expect(revisionOf(db)).toBe(before);
  });
  it.each(["revocation", "target change"])("an in-flight selection cannot undo a concurrent %s", async (change) => {
    const { app, sdk, identity, store } = setup();
    const { body: { connection_id: id } } = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot: false }).expect(200);
    const endpoint = change === "revocation" ? input.endpoint : "https://new.test";
    vi.mocked(sdk.identity).mockImplementationOnce(async ({ nonce }) => {
      if (change === "revocation") await request(app).post(`/connections/${id}/sharing`).send({ expected_revision: "1", allow_configuration_snapshot: false }).expect(200);
      else await request(app).patch(`/connections/${id}`).send({ expected_revision: "1", endpoint }).expect(200);
      return { ...identity, nonce };
    });
    const rejected = await request(app).post(`/connections/${id}/select`).send({ expected_revision: "1" }).expect(409);
    expect(rejected.body.code).toBe("ENGINE_CONTEXT_STALE");
    expect(store.connection("alice", id)).toMatchObject({ configuration_sharing_allowed: false, connection_revision: "2", endpoint });
  });
  it("allows connection removal with a retired project marker and preserves projects and sharing revocation", async () => {
    const { app, db, store } = setup();
    const { body: { connection_id: id } } = await request(app).post("/connections").send({ ...input, allow_configuration_snapshot: true }).expect(200);
    const project = createProject(db, "alice", { workspaces: [{ device_id: "fixture", path: "/project" }] });
    db.prepare("INSERT INTO settings VALUES ('alice', ?, ?, '')").run(`internal.project_engine_owner.v1:${project.id}`, id);

    const revoked = await request(app).post(`/connections/${id}/sharing`).send({ expected_revision: "1", allow_configuration_snapshot: false }).expect(200);
    expect(revoked.body).toMatchObject({ state: "active", connection_revision: "2", configuration_sharing_allowed: false });
    await request(app).delete(`/connections/${id}`).send({ expected_revision: "2" }).expect(200);
    expect(store.connection("alice", id)).toMatchObject({ state: "removed", connection_revision: "3" });
    expect(getProject(db, "alice", project.id)).toEqual(project);
  });
  it("rejects owner/context/URL injection fields", async () => {
    const { app, sdk } = setup();
    await request(app).post("/connections").send({ ...input, owner_user_id: "bob", context: { endpoint: "https://b.test" } }).expect(400);
    expect(sdk.discover).not.toHaveBeenCalled();
  });
});
