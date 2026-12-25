/**
 * Quit-status authority through the real product read path: memory product DB + real connection store,
 * resolver, vault and scoped SDK clients; the Engine is a loopback HTTP fixture that verifies the product
 * JWT (iss/aud/versions/signature) exactly like the engine's authenticated read surface. No engine private
 * database is opened, no real profile is touched, and the shared SDK dist is only consumed, never rebuilt.
 */
import { createServer, type Server } from "node:http";
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { generateKeyPair } from "@anywhere-x/engine-sdk";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../../db/schema";
import { EngineConnectionStore } from "../../db/engine-connections";
import { EngineCredentialVault } from "./credential-vault";
import { EngineContextResolver } from "./context";
import { ScopedEngineClients } from "./scoped-clients";
import { installedEngineIdentitySDK } from "./sdk-identity-adapter";
import { installEngineBackendServicesForTests, type engineBackendServices } from "./backend-context";
import { readLocalWorkingCount, QUIT_STATUS_BATCH_SIZE } from "./quit-status";

const fixture = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../../db", () => ({ getDb: () => fixture.db }));

interface EngineFixture {
  base: string;
  /** session_id → committed summary working flag; "archived"/"not_found" model the other engine answers. */
  statuses: Map<string, boolean | "archived" | "not_found">;
  requests: { productId: string; ids: string[] }[];
  failNext: boolean;
  hangNext: boolean;
  close(): Promise<void>;
}
const product = generateKeyPair();

function verifyProductJwt(header: string | undefined, productId: string): boolean {
  const token = /^Bearer (.+)$/.exec(header ?? "")?.[1];
  if (!token) return false;
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) return false;
  const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as Record<string, unknown>;
  if (claims.iss !== productId || claims.aud !== "anywhere-engine"
    || claims.product_auth_version !== "1" || claims.product_key_version !== "1") return false;
  if (typeof claims.exp !== "number" || claims.exp * 1000 < Date.now()) return false;
  return verifySignature("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey(product.publicPem), Buffer.from(s, "base64url"));
}

async function startEngineFixture(productId: string): Promise<EngineFixture> {
  const state: EngineFixture = { base: "", statuses: new Map(), requests: [], failNext: false, hangNext: false, close: async () => {} };
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      if (req.url !== "/sessions/status/read" || req.method !== "POST") { res.writeHead(404).end(); return; }
      if (!verifyProductJwt(req.headers.authorization, productId)) {
        res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "PRODUCT_AUTH_INVALID", detail: "fixture rejects the credential" }));
        return;
      }
      if (state.failNext) { state.failNext = false; res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "ENGINE_UNAVAILABLE", detail: "fixture failure" })); return; }
      if (state.hangNext) { state.hangNext = false; return; } // Never answer: the reader's timeout must decide.
      const ids = (JSON.parse(body) as { session_ids: string[] }).session_ids;
      state.requests.push({ productId, ids });
      const items = ids.map(id => {
        const status = state.statuses.get(id);
        if (status === undefined || status === "not_found") return { session_id: id, result: "not_found" };
        if (status === "archived") return { session_id: id, result: "ok", lifecycle: "archived", activity: "idle", main_agent_id: "m", pending_block_count: 0 };
        return { session_id: id, result: "ok", lifecycle: "active", activity: status ? "running" : "idle", main_agent_id: "m", pending_block_count: 0,
          summary: { rev: 1, agent_rev: 1, working: status, last_completed: null, last_outcome: null, last_activity_at: null, attention: [] } };
      });
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ items }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  state.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
  return state;
}

let root: string;
let engines: EngineFixture[];
let services: ReturnType<typeof engineBackendServices>;
let store: EngineConnectionStore;

function builtin(owner: string, id: string, engine: EngineFixture, productId: string) {
  return store.create({ owner_user_id: owner, name: `Local ${owner}`, kind: "builtin_local", endpoint: engine.base, product_id: productId,
    product_auth_version: "1", product_key_version: "1", engine_api_version: "1", client_sdk_version: "0.6.0",
    endpoint_policy: "trusted_host_loopback", principal_scope: "backend_service", engine_subject: owner,
    transport_key_revision: "fixture-transport", private_key_pem: product.privatePem }, id);
}
function remote(owner: string, id: string, engine: EngineFixture, productId: string) {
  return store.create({ owner_user_id: owner, name: `Remote ${owner}`, kind: "manual_remote", endpoint: engine.base, product_id: productId,
    product_auth_version: "1", product_key_version: "1", engine_api_version: "1", client_sdk_version: "0.6.0",
    endpoint_policy: "explicit_http", principal_scope: "backend_service", engine_subject: owner,
    transport_key_revision: "fixture-transport", private_key_pem: product.privatePem }, id);
}
function session(owner: string, productSessionId: string, connectionId: string, productId: string, engineSessionId: string, archived = 0) {
  fixture.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at,archived) VALUES (?,'m',?,'','',?)").run(productSessionId, owner, archived);
  store.bindSession({ product_session_id: productSessionId, owner_user_id: owner, connection_id: connectionId, product_id: productId,
    engine_session_id: engineSessionId, main_agent_id: "m", binding_revision: "1" });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "quit-status-"));
  fixture.db = new Database(":memory:"); fixture.db.pragma("foreign_keys=ON"); fixture.db.exec(SCHEMA_SQL);
  const sdk = installedEngineIdentitySDK();
  const vault = new EngineCredentialVault(fixture.db, root);
  store = new EngineConnectionStore(fixture.db, vault);
  const resolver = new EngineContextResolver(store);
  const clients = new ScopedEngineClients(sdk, vault, context => resolver.assertCurrent(context));
  services = { store, resolver, vault, clients } as ReturnType<typeof engineBackendServices>;
  installEngineBackendServicesForTests(services);
  engines = [];
});
afterEach(async () => {
  installEngineBackendServicesForTests(undefined);
  for (const engine of engines) await engine.close();
  fixture.db.close();
  fs.rmSync(root, { recursive: true, force: true });
});
async function engine(productId: string): Promise<EngineFixture> {
  const started = await startEngineFixture(productId);
  engines.push(started);
  return started;
}

describe("quit-status working count", () => {
  it("counts committed working sessions across all local owners, including side chats; remote and archived stay out", async () => {
    const a = await engine("product-a"), b = await engine("product-b"), r = await engine("product-remote");
    builtin("alice", "local-a", a, "product-a");
    builtin("bob", "local-b", b, "product-b");
    remote("alice", "remote-a", r, "product-remote");
    session("alice", "ps-a1", "local-a", "product-a", "es-a1");
    session("alice", "ps-a-side", "local-a", "product-a", "es-a-side"); // a side chat is an ordinary bound session
    session("alice", "ps-a-idle", "local-a", "product-a", "es-a-idle");
    session("alice", "ps-a-arch", "local-a", "product-a", "es-a-arch", 1);
    session("bob", "ps-b1", "local-b", "product-b", "es-b1");
    session("alice", "ps-remote", "remote-a", "product-remote", "es-remote");
    a.statuses.set("es-a1", true); a.statuses.set("es-a-side", true); a.statuses.set("es-a-idle", false); a.statuses.set("es-a-arch", true);
    b.statuses.set("es-b1", true);
    r.statuses.set("es-remote", true);
    expect(await readLocalWorkingCount()).toBe(3);
    // One authenticated batch per local engine; the remote engine is never contacted.
    expect(a.requests).toHaveLength(1);
    expect([...a.requests[0].ids].sort()).toEqual(["es-a-idle", "es-a-side", "es-a1"]);
    expect(b.requests).toEqual([{ productId: "product-b", ids: ["es-b1"] }]);
    expect(r.requests).toEqual([]);
  });

  it("no bound local sessions means a committed zero without any engine call", async () => {
    const r = await engine("product-remote");
    remote("alice", "remote-a", r, "product-remote");
    session("alice", "ps-remote", "remote-a", "product-remote", "es-remote");
    r.statuses.set("es-remote", true);
    expect(await readLocalWorkingCount()).toBe(0);
    expect(r.requests).toEqual([]);
  });

  it("reads in bounded batches of at most 200 deduplicated engine ids, resolving each group once", async () => {
    const a = await engine("product-a");
    builtin("alice", "local-a", a, "product-a");
    const total = QUIT_STATUS_BATCH_SIZE * 2 + 5;
    fixture.db.transaction(() => {
      for (let i = 0; i < total; i++) session("alice", `ps-${i}`, "local-a", "product-a", `es-${i}`);
    })();
    for (let i = 0; i < total; i++) a.statuses.set(`es-${i}`, i % 3 === 0);
    const resolve = vi.spyOn(services.resolver, "resolveForNewSession");
    const connectionRead = vi.spyOn(store, "connection");
    try {
      expect(await readLocalWorkingCount()).toBe(Math.ceil(total / 3));
      expect(resolve).toHaveBeenCalledTimes(1);
      // One selection read per group; the rest are the resolver/scoped-client authorization fences
      // (capture, client get, auth injection and batch re-assert). The invariant is a fixed cost per
      // group + batch, never one read per session: 405 sessions must stay far below one-read-per-row.
      const batchCount = Math.ceil(total / QUIT_STATUS_BATCH_SIZE);
      expect(connectionRead.mock.calls.length).toBeLessThanOrEqual(3 + 3 * batchCount);
      expect(connectionRead.mock.calls.length).toBeLessThan(total / 10);
    } finally { resolve.mockRestore(); connectionRead.mockRestore(); }
    expect(a.requests.map(request => request.ids.length).sort((x, y) => y - x)).toEqual([QUIT_STATUS_BATCH_SIZE, QUIT_STATUS_BATCH_SIZE, 5]);
    expect(new Set(a.requests.flatMap(request => request.ids)).size).toBe(total);
  });

  it("a failed engine read is unknown (null), never a partial count or zero", async () => {
    const a = await engine("product-a"), b = await engine("product-b");
    builtin("alice", "local-a", a, "product-a");
    builtin("bob", "local-b", b, "product-b");
    session("alice", "ps-a1", "local-a", "product-a", "es-a1");
    session("bob", "ps-b1", "local-b", "product-b", "es-b1");
    a.statuses.set("es-a1", true); b.statuses.set("es-b1", true);
    b.failNext = true;
    expect(await readLocalWorkingCount()).toBeNull();
  });

  it("a missing, archived or malformed item for a bound active session keeps the answer unknown", async () => {
    const a = await engine("product-a");
    builtin("alice", "local-a", a, "product-a");
    session("alice", "ps-a1", "local-a", "product-a", "es-a1");
    session("alice", "ps-a2", "local-a", "product-a", "es-a2");
    a.statuses.set("es-a1", false);
    a.statuses.set("es-a2", "not_found");
    expect(await readLocalWorkingCount()).toBeNull();
    a.statuses.set("es-a2", "archived");
    expect(await readLocalWorkingCount()).toBeNull();
    a.statuses.set("es-a2", true);
    expect(await readLocalWorkingCount()).toBe(1);
  });

  it("an unresponsive engine is bounded by the read timeout and answered as unknown", async () => {
    const a = await engine("product-a");
    builtin("alice", "local-a", a, "product-a");
    session("alice", "ps-a1", "local-a", "product-a", "es-a1");
    a.statuses.set("es-a1", true);
    a.hangNext = true;
    const started = Date.now();
    expect(await readLocalWorkingCount()).toBeNull();
    expect(Date.now() - started).toBeLessThan(3_000);
  }, 10_000);

  it("a credential the engine rejects is unknown, not zero", async () => {
    const a = await engine("different-product");
    builtin("alice", "local-a", a, "product-a");
    session("alice", "ps-a1", "local-a", "product-a", "es-a1");
    a.statuses.set("es-a1", true);
    expect(await readLocalWorkingCount()).toBeNull();
    expect(a.requests).toEqual([]);
  });

  it("a revoked credential or removed connection makes the answer unknown without dialing", async () => {
    const a = await engine("product-a");
    builtin("alice", "local-a", a, "product-a");
    session("alice", "ps-a1", "local-a", "product-a", "es-a1");
    a.statuses.set("es-a1", true);
    fixture.db.prepare("DELETE FROM engine_credential_vault WHERE connection_id='local-a'").run();
    expect(await readLocalWorkingCount()).toBeNull();
    expect(a.requests).toEqual([]);
  });
});
