/** Real Rust executable startup and restart with isolated SQLite and loopback. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { SCHEMA_SQL } from "../../db/schema";
import { EngineConnectionStore } from "../../db/engine-connections";
import { EngineCredentialVault } from "./credential-vault";
import { EngineContextResolver } from "./context";
import { EngineConnectionDirectory } from "./connection-directory";
import { EngineIdentityVerifier } from "./identity";
import { ScopedEngineClients } from "./scoped-clients";
import { ScopedTransportKeyCache } from "./scoped-seal";
import { installedEngineIdentitySDK } from "./sdk-identity-adapter";
import { localTransportMaterials } from "./local-identity";
import { startRustFixtureEngine } from "../../../test-fixtures/rust-backend";
import { initializeBuiltinEngineConnection } from "./builtin-connection";

it("bootstraps an isolated profile and preserves connection, product and transport across process restarts", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "engine-local-bootstrap-real-")));
  const material = localTransportMaterials(root, { initializeNewProfile: true, hasHistoricalData: false });
  const sdk = installedEngineIdentitySDK();
  const db = new Database(":memory:"); db.pragma("foreign_keys=ON"); db.exec(SCHEMA_SQL);
  const vault = new EngineCredentialVault(db, root), store = new EngineConnectionStore(db, vault), resolver = new EngineContextResolver(store);
  const verifier = new EngineIdentityVerifier(sdk), directory = new EngineConnectionDirectory(store, vault, verifier);
  const clients = new ScopedEngineClients(sdk, vault, ctx => resolver.assertCurrent(ctx)), keys = new ScopedTransportKeyCache(sdk, ctx => resolver.assertCurrent(ctx));
  const backend = { sdk, vault, store, resolver, verifier, directory, clients, keys };
  let engine: Awaited<ReturnType<typeof startRustFixtureEngine>> | undefined;
  async function stop() {
    const current = engine;
    engine = undefined;
    if (current) expect(await current.stop()).toEqual({ how: "terminated", code: 0 });
  }
  async function start(restart = false): Promise<string> {
    engine = await startRustFixtureEngine(root, { restart, transportKey: material.transport_private_key_pem });
    return engine.baseUrl;
  }
  try {
    const principal = { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" } as const;
    const endpoint = await start();
    const first = await initializeBuiltinEngineConnection(backend, { principal, endpoint, initializeNewProfile: true, hasHistoricalData: false });
    const context = resolver.resolveForNewSession(principal, { connection_id: first.connection_id, window_id: "fixture-window", selection_revision: "1", request_id: "real-bootstrap-session" });
    const client = clients.get(context), created = await client.createSessionNext({ main_agent_id: "explicit-main", request_id: context.request_id });
    expect(created.session_id).toBeTruthy();
    expect((await client.readSessionTimeline(created.session_id)).snapshot.session_id).toBe(created.session_id);
    const publicKey = await keys.publicKey(context);
    await stop();
    const restartedEndpoint = await start(true);
    const restored = await initializeBuiltinEngineConnection(backend, { principal, endpoint: restartedEndpoint, initializeNewProfile: false, hasHistoricalData: true });
    expect(restored.connection_id).toBe(first.connection_id); expect(restored.product_id).toBe(first.product_id);
    const restoredContext = resolver.resolveForNewSession(principal, { connection_id: restored.connection_id, window_id: "fixture-window", selection_revision: "2", request_id: "reconnect" });
    expect(await keys.publicKey(restoredContext)).toBe(publicKey);
    expect((await clients.get(restoredContext).readSessionTimeline(created.session_id)).snapshot.session_id).toBe(created.session_id);
  } finally { await stop(); db.close(); fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);
