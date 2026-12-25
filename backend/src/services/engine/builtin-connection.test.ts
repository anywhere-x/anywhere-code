import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../../db/schema";
import { EngineConnectionStore } from "../../db/engine-connections";
import { EngineCredentialVault } from "./credential-vault";
import { EngineConnectionDirectory } from "./connection-directory";
import { EngineIdentityVerifier, type EngineIdentitySDK } from "./identity";
import { initializeBuiltinEngineConnection, ensureBuiltinReferenceForPrincipal } from "./builtin-connection";
import type { engineBackendServices } from "./backend-context";
const { register } = vi.hoisted(() => ({ register: vi.fn() }));
vi.mock("@anywhere-x/engine-sdk", async original => ({ ...await original<typeof import("@anywhere-x/engine-sdk")>(), registerProduct: register }));
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); register.mockReset(); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-builtin-")), db = new Database(":memory:"); db.pragma("foreign_keys=ON"); db.exec(SCHEMA_SQL);
  cleanups.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const vault = new EngineCredentialVault(db, root), store = new EngineConnectionStore(db, vault);
  const sdk: EngineIdentitySDK = { version: "0.4.0", discover: vi.fn(async () => ({ transport_key_revision: "spki-revision", engine_api_version: "1", algorithm: "rsa-oaep-sha256+aes-256-gcm", public_key_pem: "PUBLIC" })), createIdentityProbe: () => ({ token: "probe", nonce: "nonce" }), identity: vi.fn(async input => ({ product_id: input.product_id, product_auth_version: "9", product_key_version: "3", engine_api_version: "1", nonce: input.nonce })), signProductJwt: () => "jwt" };
  const directory = new EngineConnectionDirectory(store, vault, new EngineIdentityVerifier(sdk));
  register.mockImplementation(async input => ({ product_id: input.productId, private_key_pem: "ONCE-PRIVATE" }));
  return { backend: { vault, store, directory, sdk } as ReturnType<typeof engineBackendServices>, db, sdk };
}
const input = { principal: { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" } as const, endpoint: "http://127.0.0.1:1234", initializeNewProfile: true, hasHistoricalData: false };
describe("trusted host builtin directory initialization", () => {
  it("registers a new profile once and reuses connection/product credentials across ports", async () => {
    const { backend, db } = fixture();
    const a = await initializeBuiltinEngineConnection(backend, input);
    const b = await initializeBuiltinEngineConnection(backend, { ...input, endpoint: "http://127.0.0.1:5432", initializeNewProfile: false, hasHistoricalData: true });
    expect(b.connection_id).toBe(a.connection_id); expect(b.product_id).toBe(a.product_id); expect(register).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(db.prepare("SELECT * FROM engine_local_registrations").all())).not.toContain("ONCE-PRIVATE");
    expect(JSON.stringify(b)).not.toMatch(/ONCE-PRIVATE|deployment_id|identity_revision/);
  });
  it("keeps backend credentials private and each user's reference stable across host port changes", async () => {
    const { backend } = fixture(); await initializeBuiltinEngineConnection(backend, input);
    const user = { owner_user_id: "alice", authentication_mode: "authenticated_user", principal_epoch: "2" } as const;
    ensureBuiltinReferenceForPrincipal(backend, user, "local-user");
    const first = backend.store.list("alice")[0];
    expect(first).toMatchObject({ kind: "builtin_local", owner_user_id: "alice" });
    expect(backend.store.connection("alice", first.connection_id)).toMatchObject({ engine_subject: "alice", principal_scope: "backend_service" });
    expect(JSON.stringify(first)).not.toMatch(/ONCE-PRIVATE|credential_ref|sealed_json/);
    await initializeBuiltinEngineConnection(backend, { ...input, endpoint: "http://127.0.0.1:5678", initializeNewProfile: false, hasHistoricalData: true });
    ensureBuiltinReferenceForPrincipal(backend, user, "local-user");
    expect(backend.store.list("alice")[0]).toMatchObject({ connection_id: first.connection_id, endpoint: "http://127.0.0.1:5678", product_id: first.product_id });
    ensureBuiltinReferenceForPrincipal(backend, { ...user, owner_user_id: "spoofed", authentication_mode: "trusted_local_single_user" }, "local-user");
    expect(backend.store.list("spoofed")).toEqual([]);
  });
  it("revalidates a historical subject without changing persisted private metadata", async () => {
    const { backend } = fixture();
    const user = { owner_user_id: "alice", authentication_mode: "authenticated_user", principal_epoch: "2" } as const;
    const historical = backend.store.create({ owner_user_id: "alice", name: "Historical remote", kind: "manual_remote", endpoint: "https://old.test", product_id: "historical-product", product_auth_version: "9", product_key_version: "3", engine_api_version: "1", client_sdk_version: "0.4.0", principal_scope: "user", engine_subject: "remote-alice", transport_key_revision: "spki-revision", endpoint_policy: "verified_https", private_key_pem: "HISTORICAL-PRIVATE" });
    expect(backend.vault.read(backend.store.connection("alice", historical.connection_id)!)).toBe("HISTORICAL-PRIVATE");
    const updated = await backend.directory.edit(user, historical.connection_id, { expected_revision: "1", endpoint: "https://new.test" });
    expect(updated).toMatchObject({ connection_id: historical.connection_id, endpoint: "https://new.test" });
    const record = backend.store.connection("alice", historical.connection_id)!;
    expect(record.engine_subject).toBe("remote-alice"); expect(record.principal_scope).toBe('user');
    expect(backend.vault.read(record)).toBe("HISTORICAL-PRIVATE");
    await backend.directory.revalidate(user, historical.connection_id, "2");
    const revalidated = backend.store.connection("alice", historical.connection_id)!;
    expect(revalidated.engine_subject).toBe("remote-alice"); expect(revalidated.principal_scope).toBe('user');
    expect(backend.vault.read(revalidated)).toBe('HISTORICAL-PRIVATE');
  });
  it("retains a received key after probe failure and retries validation without registration", async () => {
    const { backend, sdk } = fixture(); vi.mocked(sdk.identity).mockRejectedValueOnce(new Error("temporary identity failure"));
    await expect(initializeBuiltinEngineConnection(backend, input)).rejects.toThrow("temporary identity failure");
    expect(backend.vault.readLocalRegistration("local-user")?.privateKeyPem).toBe("ONCE-PRIVATE");
    await initializeBuiltinEngineConnection(backend, input); expect(register).toHaveBeenCalledTimes(1);
  });
  it("recovers a lost response by replacing the same reserved product key, never choosing another product", async () => {
    const { backend } = fixture(); register.mockRejectedValueOnce(new Error("lost response"));
    await expect(initializeBuiltinEngineConnection(backend, input)).rejects.toThrow("lost response");
    const reserved = backend.vault.readLocalRegistration("local-user")!;
    const result = await initializeBuiltinEngineConnection(backend, { ...input, initializeNewProfile: false, hasHistoricalData: true });
    expect(register).toHaveBeenCalledTimes(2);
    expect(register.mock.calls.map(([call]) => call.productId)).toEqual([reserved.productId, reserved.productId]);
    expect(result).toMatchObject({ product_id: reserved.productId, connection_id: reserved.connectionId });
  });
  it("refuses corrupted credentials without silently registering another key", async () => {
    const { backend, db, sdk } = fixture(); vi.mocked(sdk.identity).mockRejectedValueOnce(new Error("temporary"));
    await expect(initializeBuiltinEngineConnection(backend, input)).rejects.toThrow("temporary");
    db.prepare("UPDATE engine_local_registrations SET sealed_json='{}'").run();
    await expect(initializeBuiltinEngineConnection(backend, input)).rejects.toMatchObject({ code: "ENGINE_CREDENTIAL_UNAVAILABLE" });
    expect(register).toHaveBeenCalledTimes(1);
  });
  it("never adopts historical singleton/session data or registers without host authorization", async () => {
    const { backend } = fixture();
    await expect(initializeBuiltinEngineConnection(backend, { ...input, hasHistoricalData: true })).rejects.toMatchObject({ code: "ENGINE_LEGACY_UNRESOLVED" });
    await expect(initializeBuiltinEngineConnection(backend, { ...input, initializeNewProfile: false })).rejects.toMatchObject({ code: "ENGINE_LEGACY_UNRESOLVED" });
    expect(register).not.toHaveBeenCalled();
  });
});
