import { assertWindowsPrivate } from "../../../../desktop/test/windows-permission-fixture";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SCHEMA_SQL } from "../../db/schema";
import { EngineCredentialVault } from "./credential-vault";

let db: Database.Database, root: string, vault: EngineCredentialVault;
const endpoint = `dep_${"a".repeat(32)}`;
const binding = { ownerUserId: "alice", connectionId: "connection-a", productId: "product", deviceRef: "local", engineUrl: "https://a.test" };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-reverse-vault-"));
  db = new Database(":memory:"); db.exec(SCHEMA_SQL);
  vault = new EngineCredentialVault(db, root);
});
afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe("trusted reverse device credential storage", () => {
  const reverseOperations = {
    reserve: () => vault.reserveReverseDevice(binding),
    read: () => vault.readRegisteredReverseDevice(binding),
    save: () => vault.saveReverseDeviceEndpoint(binding, "fixture-device", endpoint),
  };

  it.each(Object.entries(reverseOperations))("rejects %s on a v1 database missing the reverse-device table without writing credentials", (_name, invoke) => {
    db.exec("DROP TABLE engine_reverse_devices; PRAGMA user_version = 1");
    const schema = db.prepare("SELECT name, sql FROM main.sqlite_schema ORDER BY name");
    const before = schema.all();
    const changes = db.prepare("SELECT total_changes()").pluck();
    const priorChanges = changes.get();
    expect(db.pragma("user_version", { simple: true })).toBe(1);

    expect(invoke).toThrowError(expect.objectContaining({
      code: "PRODUCT_DB_SCHEMA_MISMATCH", status: 503, retryable: false,
      message: "The product database does not match the current schema",
    }));
    expect(schema.all()).toEqual(before);
    expect(changes.get()).toBe(priorChanges);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it.each(Object.entries(reverseOperations))("preserves other SQLite errors from %s", (_name, invoke) => {
    db.exec("ALTER TABLE engine_reverse_devices RENAME COLUMN endpoint TO fixture_endpoint");
    expect(invoke).toThrowError(expect.objectContaining({ code: "SQLITE_ERROR" }));
  });

  it("persists stable identity, an encrypted operation bearer and the engine-issued endpoint across host restarts", () => {
    const first = vault.reserveReverseDevice(binding);
    expect(first.deviceId).toBeTruthy(); expect(first.credential.length).toBeGreaterThanOrEqual(32);
    expect(first.endpoint).toBeUndefined();
    vault.saveReverseDeviceEndpoint(binding, first.deviceId, endpoint);
    expect(new EngineCredentialVault(db, root).reserveReverseDevice(binding)).toEqual({ ...first, endpoint });
    expect(JSON.stringify(db.prepare("SELECT * FROM engine_reverse_devices").get())).not.toContain(first.credential);
    const keyPath = path.join(root, "secrets", "engine-credentials.key");
    if (process.platform === "win32") assertWindowsPrivate([path.dirname(keyPath), keyPath]);
    else expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);
  });

  it("cannot replace the first endpoint with a late acknowledgement for the same binding", () => {
    const { deviceId } = vault.reserveReverseDevice(binding);
    const restarted = new EngineCredentialVault(db, root);
    vault.saveReverseDeviceEndpoint(binding, deviceId, endpoint);
    restarted.saveReverseDeviceEndpoint(binding, deviceId, endpoint);
    expect(() => vault.saveReverseDeviceEndpoint(binding, deviceId, `dep_${"b".repeat(32)}`))
      .toThrowError(expect.objectContaining({ code: "ENGINE_DEVICE_IDENTITY_MISMATCH" }));
    expect(restarted.readRegisteredReverseDevice(binding)?.endpoint).toBe(endpoint);
  });

  it.each(["ownerUserId", "connectionId", "productId", "deviceRef", "engineUrl"] as const)("isolates identity and credentials by %s", field => {
    const first = vault.reserveReverseDevice(binding);
    vault.saveReverseDeviceEndpoint(binding, first.deviceId, endpoint);
    const other = vault.reserveReverseDevice({ ...binding, [field]: `${binding[field]}-other` });
    expect(other.deviceId).not.toBe(first.deviceId); expect(other.credential).not.toBe(first.credential);
    expect(other.endpoint).toBeUndefined();
  });

  it("refuses foreign endpoint writes and credential ciphertext transplanted between bindings", () => {
    const first = vault.reserveReverseDevice(binding);
    const otherBinding = { ...binding, connectionId: "connection-b" };
    const other = vault.reserveReverseDevice(otherBinding);
    expect(() => vault.saveReverseDeviceEndpoint(binding, other.deviceId, endpoint)).toThrow();
    db.prepare("UPDATE engine_reverse_devices SET sealed_json=(SELECT sealed_json FROM engine_reverse_devices WHERE connection_id=?) WHERE connection_id=?").run(binding.connectionId, otherBinding.connectionId);
    expect(() => vault.reserveReverseDevice(otherBinding)).toThrowError(expect.objectContaining({ code: "ENGINE_CREDENTIAL_UNAVAILABLE" }));
    expect(vault.reserveReverseDevice(binding)).toEqual(first);
  });

  it.each(["https://engine.test/device", "dep_short", "bearer secret", "de_fixture", ""])("refuses a non-contract endpoint %j", value => {
    const first = vault.reserveReverseDevice(binding);
    expect(() => vault.saveReverseDeviceEndpoint(binding, first.deviceId, value)).toThrowError(expect.objectContaining({ code: "ENGINE_DEVICE_ENDPOINT_INVALID" }));
    expect(vault.reserveReverseDevice(binding).endpoint).toBeUndefined();
  });

  it("refuses to regenerate a missing encryption key when only reverse device credentials remain", () => {
    vault.reserveReverseDevice(binding);
    fs.unlinkSync(path.join(root, "secrets", "engine-credentials.key"));
    expect(() => vault.reserveReverseDevice(binding)).toThrowError(expect.objectContaining({ code: "ENGINE_CREDENTIAL_KEY_UNAVAILABLE" }));
  });
});
