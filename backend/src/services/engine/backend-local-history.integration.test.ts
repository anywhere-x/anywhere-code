/** Real entry regression: product-side local history must protect a lost engine directory. */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { generateKeyPair } from "@anywhere-x/engine-sdk";
import { CURRENT_SCHEMA_VERSION, SCHEMA_SQL } from "../../db/schema";
import { EngineConnectionStore } from "../../db/engine-connections";
import { EngineCredentialVault } from "./credential-vault";
import { createRustBackendFixture } from "../../../test-fixtures/rust-backend";

function profileFixture() {
  const fixture = createRustBackendFixture("history-fixture");
  return { ...fixture, database: () => new Database(path.join(fixture.root, "product.db")) };
}

function credentialSnapshot(db: Database.Database) {
  return {
    registrations: db.prepare("SELECT * FROM engine_local_registrations ORDER BY owner_user_id").all(),
    connections: db.prepare("SELECT * FROM engine_connections ORDER BY connection_id").all(),
    vault: db.prepare("SELECT * FROM engine_credential_vault ORDER BY credential_ref").all(),
  };
}

it.each(["missing", "empty"])("real backend refuses to recreate a registered sessionless profile with a %s engine directory", async layout => {
  const fixture = profileFixture();
  try {
    await fixture.launch(true);
    expect(await fixture.stop()).toBe(0);
    const engineRoot = path.join(fixture.root, "engine"), identityPath = path.join(engineRoot, "local-identity.json");
    const db = fixture.database();
    let before: ReturnType<typeof credentialSnapshot>;
    try {
      before = credentialSnapshot(db);
      expect(before.registrations).toHaveLength(1);
      expect(before.connections).toHaveLength(1);
      expect(before.vault).toHaveLength(1);
      expect(db.prepare("SELECT 1 FROM sessions UNION ALL SELECT 1 FROM product_credentials UNION ALL SELECT 1 FROM product_credentials_history LIMIT 1").get()).toBeUndefined();
    } finally { db.close(); }
    const keyPath = path.join(fixture.root, "secrets", "engine-credentials.key"), key = fs.readFileSync(keyPath);
    // Fault injection only in the temporary profile, after a successful real registration.
    fs.rmSync(engineRoot, { recursive: true });
    if (layout === "empty") fs.mkdirSync(engineRoot);
    const exitCode = await fixture.launch(false);
    const identityCreated = fs.existsSync(identityPath);
    console.log(`[backend-local-history] ${layout}: exit=${exitCode}; identity-created=${identityCreated}`);
    expect({ exitCode, identityCreated }).toEqual({ exitCode: 1, identityCreated: false });
    expect(fixture.output()).toContain("Missing local engine identity requires offline profile confirmation");
    expect(fixture.output()).not.toContain("[engine-runtime] engine started:");
    expect(fs.existsSync(engineRoot)).toBe(layout === "empty");
    if (layout === "empty") expect(fs.readdirSync(engineRoot)).toEqual([]);
    const after = fixture.database();
    try { expect(credentialSnapshot(after)).toEqual(before); } finally { after.close(); }
    expect(fs.readFileSync(keyPath)).toEqual(key);
    expect(fs.existsSync(path.join(fixture.home, ".anywhere-code"))).toBe(false);
    expect(fs.existsSync(path.join(fixture.home, ".anywhere-code-dev"))).toBe(false);
  } finally { await fixture.cleanup(); }
}, 40_000);

it("real backend allows first local initialization with only a manual remote connection and vault", async () => {
  const fixture = profileFixture();
  try {
    fs.mkdirSync(fixture.root);
    const db = fixture.database();
    let before: ReturnType<typeof credentialSnapshot>;
    try {
      db.pragma("foreign_keys=ON");
      db.exec(SCHEMA_SQL);
      expect(db.pragma("user_version", { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
      const vault = new EngineCredentialVault(db, fixture.root), store = new EngineConnectionStore(db, vault);
      const remote = store.create({ owner_user_id: "history-fixture", name: "Remote only", kind: "manual_remote",
        endpoint: "http://127.0.0.1:0", product_id: "remote-product", product_auth_version: "1", product_key_version: "1",
        engine_api_version: "1", client_sdk_version: "0.6.0", endpoint_policy: "explicit_http", principal_scope: "backend_service",
        engine_subject: "history-fixture", transport_key_revision: "remote-transport", private_key_pem: generateKeyPair().privatePem });
      // This profile tests local initialization, independently of a new remote channel's default grant.
      store.setLocalDeviceAllowed("history-fixture", remote.connection_id, remote.connection_revision, false);
      before = credentialSnapshot(db);
    } finally { db.close(); }
    const keyPath = path.join(fixture.root, "secrets", "engine-credentials.key"), key = fs.readFileSync(keyPath);
    await fixture.launch(true);
    expect(await fixture.stop()).toBe(0);
    expect(fs.existsSync(path.join(fixture.root, "engine", "local-identity.json"))).toBe(true);
    const after = fixture.database();
    try {
      const snapshot = credentialSnapshot(after);
      expect(snapshot.registrations).toHaveLength(1);
      expect(snapshot.connections).toHaveLength(2);
      expect(snapshot.connections).toEqual(expect.arrayContaining(before.connections));
      expect(snapshot.vault).toHaveLength(2);
      expect(snapshot.vault).toEqual(expect.arrayContaining(before.vault));
    } finally { after.close(); }
    expect(fs.readFileSync(keyPath)).toEqual(key);
  } finally { await fixture.cleanup(); }
}, 30_000);
