import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ensureLocalEngineIdentity } from "@anywhere-code/local-engine-identity";
import { SCHEMA_SQL } from "../../db/schema";
import { EngineConnectionStore } from "../../db/engine-connections";
import { EngineCredentialVault } from "./credential-vault";
import { canInitializeLocalEngineProfile, hasLocalEngineProfileHistory } from "./local-profile-initialization";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-local-history-")), db = new Database(":memory:");
  db.pragma("foreign_keys=ON"); db.exec(SCHEMA_SQL);
  fs.mkdirSync(path.join(root, "engine"));
  cleanups.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const vault = new EngineCredentialVault(db, root);
  return { root, db, vault, store: new EngineConnectionStore(db, vault) };
}
const connection = { owner_user_id: "other-owner", name: "Local", kind: "builtin_local" as const, endpoint: "http://127.0.0.1:1234", product_id: "local-product", product_auth_version: "1", product_key_version: "1", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "trusted_host_loopback", principal_scope: "backend_service" as const, engine_subject: "other-owner", transport_key_revision: "local-transport", private_key_pem: "FIXTURE-PRIVATE" };

it.each(["reserved", "registered", "local-reference", "removed-local-reference"])("protects a missing identity from %s evidence even without legacy history", evidence => {
  const { root, db, vault, store } = fixture();
  if (evidence === "reserved" || evidence === "registered") {
    const reservation = vault.reserveLocalRegistration("other-owner");
    if (evidence === "registered") vault.saveLocalRegistration("other-owner", reservation.connectionId, reservation.productId, "FIXTURE-PRIVATE");
  } else {
    const local = store.create(connection);
    if (evidence === "removed-local-reference") db.prepare("UPDATE engine_connections SET state='removed' WHERE connection_id=?").run(local.connection_id);
  }
  expect(db.prepare("SELECT 1 FROM sessions UNION ALL SELECT 1 FROM product_credentials UNION ALL SELECT 1 FROM product_credentials_history LIMIT 1").get()).toBeUndefined();
  expect(canInitializeLocalEngineProfile(root)).toBe(true);
  expect(hasLocalEngineProfileHistory(db)).toBe(true);
  const before = db.serialize();
  expect(() => ensureLocalEngineIdentity(root, { initializeNewProfile: canInitializeLocalEngineProfile(root), hasHistoricalData: hasLocalEngineProfileHistory(db) })).toThrowError(expect.objectContaining({ code: "ENGINE_LOCAL_IDENTITY_UNRESOLVED" }));
  expect(fs.readdirSync(path.join(root, "engine"))).toEqual([]);
  expect(db.serialize()).toEqual(before);
});

it.each(["session", "credential", "credential-history"])("preserves the existing %s history guard", evidence => {
  const { db } = fixture();
  if (evidence === "session") db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES ('old','main','other-owner','','')").run();
  if (evidence === "credential") db.prepare("INSERT INTO product_credentials(id,product_code,private_key,engine_url,created_at,updated_at) VALUES (1,'old','FIXTURE','https://old.invalid','','')").run();
  if (evidence === "credential-history") db.prepare("INSERT INTO product_credentials_history(product_code,private_key,engine_url,replaced_at) VALUES ('old','FIXTURE','https://old.invalid','')").run();
  expect(hasLocalEngineProfileHistory(db)).toBe(true);
});

it("permits an empty baseline left by a failed first launch", () => {
  const { root, db } = fixture();
  expect(hasLocalEngineProfileHistory(db)).toBe(false);
  expect(canInitializeLocalEngineProfile(root)).toBe(true);
  expect(fs.readdirSync(path.join(root, "engine"))).toEqual([]);
  ensureLocalEngineIdentity(root, { initializeNewProfile: canInitializeLocalEngineProfile(root), hasHistoricalData: hasLocalEngineProfileHistory(db) });
  expect(fs.existsSync(path.join(root, "engine", "local-identity.json"))).toBe(true);
});

it.each(["active", "removed"])("does not infer local identity history from an %s remote connection and its vault", state => {
  const { root, db, store } = fixture();
  const remote = store.create({ ...connection, kind: "manual_remote", endpoint: "https://remote.invalid", endpoint_policy: "verified_https" });
  if (state === "removed") store.remove(connection.owner_user_id, remote.connection_id, remote.connection_revision);
  expect(db.prepare("SELECT 1 FROM engine_credential_vault").get()).toBeDefined();
  expect(hasLocalEngineProfileHistory(db)).toBe(false);
  ensureLocalEngineIdentity(root, { initializeNewProfile: canInitializeLocalEngineProfile(root), hasHistoricalData: hasLocalEngineProfileHistory(db) });
  expect(fs.existsSync(path.join(root, "engine", "local-identity.json"))).toBe(true);
});
