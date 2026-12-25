import { assertWindowsPrivate } from "../../../desktop/test/windows-permission-fixture";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SCHEMA_SQL } from "./schema";
import { EngineConnectionStore } from "./engine-connections";
import { EngineCredentialVault } from "../services/engine/credential-vault";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-directory-")); roots.push(root);
  const db = new Database(":memory:"); db.pragma("foreign_keys=ON"); db.exec(SCHEMA_SQL);
  const vault = new EngineCredentialVault(db, root);
  return { db, root, vault, store: new EngineConnectionStore(db, vault) };
}
const input = { owner_user_id: "alice", name: "Remote A", kind: "manual_remote" as const, endpoint: "https://a.test", product_id: "product-a", product_auth_version: "1", product_key_version: "1", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https" as const, principal_scope: "user" as const, engine_subject: "remote-alice", transport_key_revision: "1", private_key_pem: "PRIVATE-PEM" };
describe("engine directory and credential vault", () => {
  it("encrypts credentials, hides handles and ciphertext in DTOs, and enforces owner", () => {
    const { db, store, vault } = setup();
    const result = store.create(input);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE-PEM|ciphertext|credential_ref/);
    expect(store.list("bob")).toEqual([]);
    const record = store.connection("alice", result.connection_id)!;
    expect(vault.read(record)).toBe("PRIVATE-PEM");
    const dump = JSON.stringify(db.prepare("SELECT * FROM engine_credential_vault").all());
    expect(dump).not.toContain("PRIVATE-PEM");
    expect(() => vault.read({ ...record, owner_user_id: "bob" })).toThrow();
    db.close();
  });
  it("rolls back connection and vault writes when a create grant fails", () => {
    const { db, store } = setup();
    try {
      db.exec(`CREATE TEMP TRIGGER fail_grant BEFORE INSERT ON engine_resource_sharing
        BEGIN SELECT RAISE(ABORT, 'fixture sharing write failed'); END`);
      expect(() => store.create(input, undefined, true)).toThrow("fixture sharing write failed");
      expect(store.list("alice")).toEqual([]);
      expect(db.prepare("SELECT * FROM engine_credential_vault").all()).toEqual([]);
      expect(db.prepare("SELECT * FROM engine_resource_sharing").all()).toEqual([]);
    } finally { db.close(); }
  });
  it.each([
    { blocked: "INSERT", initiallyAllowed: false, choice: true },
    { blocked: "DELETE", initiallyAllowed: true, choice: undefined },
  ])("rolls back endpoint, revision and credential when sharing $blocked fails on an edit", ({ blocked, initiallyAllowed, choice }) => {
    const { db, store, vault } = setup();
    try {
      const { connection_id: id } = store.create(input, undefined, initiallyAllowed);
      const original = store.connection("alice", id)!;
      const originalVault = db.prepare("SELECT * FROM engine_credential_vault").all();
      db.exec(`CREATE TEMP TRIGGER fail_edit_sharing BEFORE ${blocked} ON engine_resource_sharing
        BEGIN SELECT RAISE(ABORT, 'fixture sharing write failed'); END`);
      expect(() => store.edit("alice", id, "1", {
        verified: { ...input, endpoint: "https://new.test", private_key_pem: "NEW-KEY" }, allowConfigurationSnapshot: choice,
      })).toThrow("fixture sharing write failed");
      expect(store.connection("alice", id)).toEqual(original);
      expect(store.allowsConfigurationSnapshot("alice", id)).toBe(initiallyAllowed);
      expect(db.prepare("SELECT * FROM engine_credential_vault").all()).toEqual(originalVault);
      expect(vault.read(original)).toBe(input.private_key_pem);
    } finally { db.close(); }
  });
  it("removes a referenced connection while its historical sessions keep resolving the original engine", () => {
    const { db, store } = setup(); const a = store.create(input); const b = store.create({ ...input, endpoint: "https://b.test" });
    for (const [sid, c] of [["p-a", a], ["p-b", b]] as const) {
      db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES (?, 'main', 'alice', '', '')").run(sid);
      store.bindSession({ product_session_id: sid, owner_user_id: "alice", connection_id: c.connection_id, product_id: c.product_id, engine_session_id: "same-id", main_agent_id: "main", binding_revision: "1" });
    }
    expect(store.session("alice", "p-a")?.connection_id).toBe(a.connection_id);
    // The confirm copy promises history is kept: removal must succeed even with bindings present.
    store.remove("alice", a.connection_id, "1");
    // The binding row survives so the historical session still names its original engine.
    expect(store.session("alice", "p-a")?.connection_id).toBe(a.connection_id);
    expect(store.connection("alice", a.connection_id)?.state).toBe("removed");
    // A removed connection never appears in the selectable list again, even after re-reading.
    expect(store.list("alice").map(dto => dto.connection_id)).toEqual([b.connection_id]);
    expect(() => store.bindSession({ ...store.session("alice", "p-a")!, connection_id: b.connection_id })).toThrow();
    expect(store.session("bob", "p-a")).toBeUndefined();
    db.prepare("DELETE FROM sessions WHERE id='p-a' AND owner_user_id='alice'").run();
    expect(store.session("alice", "p-a")).toBeUndefined();
    // Removing again with the fresh revision is idempotent: the row stays removed, never an error loop.
    store.remove("alice", a.connection_id, "2");
    expect(store.connection("alice", a.connection_id)?.state).toBe("removed");
    expect(store.connection("alice", a.connection_id)?.connection_revision).toBe("3");
    db.close();
  });
  it("rejects CAS conflicts, deployment changes and built-in removal", () => {
    const { db, store } = setup(); const a = store.create(input);
    store.edit("alice", a.connection_id, "1", { name: "Renamed" });
    expect(() => store.edit("alice", a.connection_id, "1", { name: "Lost update" })).toThrowError(expect.objectContaining({ code: "ENGINE_CONTEXT_STALE" }));
    expect(() => store.setConfigurationSharing("alice", a.connection_id, "1", true)).toThrowError(expect.objectContaining({ code: "ENGINE_CONTEXT_STALE" }));
    expect(() => store.setConfigurationSharing("bob", a.connection_id, "2", true)).toThrowError(expect.objectContaining({ code: "ENGINE_CONNECTION_NOT_FOUND" }));
    expect(store.connection("alice", a.connection_id)?.configuration_sharing_allowed).toBe(false);
    const local = store.create({ ...input, kind: "builtin_local", endpoint: "http://127.0.0.1:1234", endpoint_policy: "trusted_host_loopback" });
    expect(() => store.remove("alice", local.connection_id, "1")).toThrowError(expect.objectContaining({ code: "ENGINE_BUILTIN_PROTECTED" })); db.close();
  });
  it("does not recreate a lost key with stored ciphertext and uses a separate purpose key", () => {
    const { db, store, root, vault } = setup(); const a = store.create(input); const record = store.connection("alice", a.connection_id)!;
    const keyPath = path.join(root, "secrets", "engine-credentials.key");
    if (process.platform === "win32") assertWindowsPrivate([path.dirname(keyPath), keyPath]);
    else expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);
    fs.unlinkSync(keyPath);
    expect(() => vault.read(record)).toThrowError(expect.objectContaining({ code: "ENGINE_CREDENTIAL_KEY_UNAVAILABLE" }));
    expect(fs.existsSync(keyPath)).toBe(false); db.close();
  });
});

describe("this computer's device grant is independent of configuration sharing", () => {
  const remote = { ...input, owner_user_id: "alice" as string, kind: "manual_remote" as const };
  it("is on by default for a remote connection and lists exactly the connections that may use this computer", () => {
    const { store, db } = setup();
    const a = store.create(remote, "conn-a"), b = store.create(remote, "conn-b");
    expect(a).toMatchObject({ configuration_sharing_allowed: false, local_device_allowed: true });
    expect(store.localDeviceConnections("alice").map(record => record.connection_id)).toEqual(["conn-a", "conn-b"]);
    expect(store.localDeviceConnections("bob")).toEqual([]);
    expect(store.allowsLocalDevice("alice", "conn-a")).toBe(true);
    store.setLocalDeviceAllowed("alice", "conn-a", a.connection_revision, false);
    expect(store.localDeviceConnections("alice").map(record => record.connection_id)).toEqual(["conn-b"]);
    // Turning the device grant off leaves configuration sharing, and the stored credential, exactly as they were.
    expect(store.connection("alice", "conn-a")).toMatchObject({ local_device_allowed: false, configuration_sharing_allowed: false, credential_configured: true, state: "active" });
    // A removed connection no longer uses this computer even though its grant row is untouched.
    store.remove("alice", "conn-b", b.connection_revision);
    expect(store.localDeviceConnections("alice")).toEqual([]);
    db.close();
  });
  it("does not follow configuration sharing in either direction", () => {
    const { store, db } = setup();
    const a = store.create(remote);
    store.setConfigurationSharing("alice", a.connection_id, a.connection_revision, true);
    expect(store.connection("alice", a.connection_id)).toMatchObject({ configuration_sharing_allowed: true, local_device_allowed: true });
    const turnedOff = store.setLocalDeviceAllowed("alice", a.connection_id, "2", false);
    expect(turnedOff).toMatchObject({ configuration_sharing_allowed: true, local_device_allowed: false });
    const sharedOff = store.setConfigurationSharing("alice", a.connection_id, turnedOff.connection_revision, false);
    expect(sharedOff).toMatchObject({ configuration_sharing_allowed: false, local_device_allowed: false });
    db.close();
  });
  it("requires the expected revision, an active remote connection and a usable credential", () => {
    const { store, db } = setup();
    const a = store.create(remote);
    expect(() => store.setLocalDeviceAllowed("alice", a.connection_id, "9", false)).toThrowError(expect.objectContaining({ code: "ENGINE_CONTEXT_STALE" }));
    expect(() => store.setLocalDeviceAllowed("bob", a.connection_id, "1", false)).toThrowError(expect.objectContaining({ code: "ENGINE_CONNECTION_NOT_FOUND" }));
    const local = store.create({ ...remote, kind: "builtin_local", endpoint_policy: "trusted_host_loopback" });
    expect(() => store.setLocalDeviceAllowed("alice", local.connection_id, "1", false)).toThrowError(expect.objectContaining({ code: "ENGINE_BUILTIN_PROTECTED" }));
    // The built-in Engine reaches this computer directly and needs no grant.
    expect(store.connection("alice", local.connection_id)?.local_device_allowed).toBe(true);
    expect(store.allowsLocalDevice("alice", local.connection_id)).toBe(true);
    db.prepare("DELETE FROM engine_credential_vault WHERE credential_ref=?").run(store.connection("alice", a.connection_id)!.credential_ref);
    expect(store.setLocalDeviceAllowed("alice", a.connection_id, "1", true)).toMatchObject({ local_device_allowed: true, credential_configured: false });
    expect(() => store.setConfigurationSharing("alice", a.connection_id, "2", true)).toThrowError(expect.objectContaining({ code: "ENGINE_CREDENTIAL_UNAVAILABLE" }));
    expect(store.setLocalDeviceAllowed("alice", a.connection_id, "2", false)).toMatchObject({ local_device_allowed: false });
    store.remove("alice", a.connection_id, "3");
    expect(() => store.setLocalDeviceAllowed("alice", a.connection_id, "4", true)).toThrowError(expect.objectContaining({ code: "ENGINE_CONNECTION_REMOVED" }));
    db.close();
  });
});
