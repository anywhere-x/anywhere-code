import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DEVICE_CONTRACT_DIGEST, generateKeyPair, registerProduct, type V11Facts } from "@anywhere-x/engine-sdk";
import { startEngine, type EngineProcess } from "@anywhere-x/engine-runtime";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceShareConfiguration, DeviceShareImportResult } from "../../../contracts/device-catalog";
import { fixtureEngineServices } from "../../test-fixtures/engine-services";
import { startRustHttpDevice } from "../../test-fixtures/rust-backend";
import { productConfig } from "../config";
import { SCHEMA_SQL } from "../db/schema";
import { authMiddleware } from "../middleware/auth";
import { authService, AuthUnauthorizedError } from "../services/auth-service";
import { connectProductDevice } from "../services/device-runtime-client";
import { prepareHttpDeviceToken } from "../services/http-device-config";
import { createDeviceRoutes } from "./devices";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import { reserveHttpsRuntime } from "./https-device-install";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../db", () => ({ getDb: () => state.db }));

const importPath = "/api/devices/share/import";
const common = { format: "anywhere-device", version: 1, name: "Fixture device" } as const;
const host = "127.0.0.1";
const token = `dc1_${randomBytes(32).toString("base64url")}`;
const stableId = "physical-runtime-fixture";
let profile: string;
let previousProfile: string;
let previousAuth: boolean;
const revoked = new Set<string>();

beforeEach(() => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-share-profile-"));
  previousProfile = productConfig.dataRoot;
  previousAuth = productConfig.auth.authEnabled;
  productConfig.dataRoot = profile;
  productConfig.auth.authEnabled = true;
  state.db = new Database(":memory:");
  state.db.exec(SCHEMA_SQL);
  vi.spyOn(authService, "requireUser").mockImplementation(async headers => {
    const owner = /^Bearer fixture-(alice|bob)$/.exec(headers.authorization ?? "")?.[1];
    if (!owner || revoked.has(owner)) throw new AuthUnauthorizedError();
    return { userId: owner, username: owner, displayName: owner, createTime: 0 };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  revoked.clear();
  state.db.close();
  productConfig.dataRoot = previousProfile;
  productConfig.auth.authEnabled = previousAuth;
  fs.rmSync(profile, { recursive: true, force: true });
});

type Services = ReturnType<typeof fixtureEngineServices>;
type StoredRow = { id: string; owner_user_id: string; device_id: string; base_url: string | null; config: string; headers: string; name: string; enabled: number };
function rows(): StoredRow[] {
  return state.db.prepare<[], StoredRow>("SELECT id,owner_user_id,device_id,base_url,config,headers,name,enabled FROM devices ORDER BY owner_user_id").all();
}
function makeApi(services: Services, dropFirstCreate = false) {
  const app = express().use(express.json(), authMiddleware());
  if (dropFirstCreate) app.use((req, res, next) => {
    if (req.path === importPath) {
      const json = res.json.bind(res);
      res.json = (body: DeviceShareImportResult) => {
        if (dropFirstCreate && body.created === true) {
          dropFirstCreate = false;
          res.destroy();
          return res;
        }
        return json(body);
      };
    }
    next();
  });
  const ensureBuiltin = vi.fn();
  app.use("/api/devices", createDeviceRoutes(createEngineSessionContextMiddleware(() => services, ensureBuiltin)));
  const api = request(app);
  const post = (route: string, body: object, owner = "alice") => api.post(route).set("Authorization", `Bearer fixture-${owner}`).send(body);
  const importShare = (configuration: unknown, connection_id: string, owner = "alice", request_id: string = randomUUID(),
    expected_connection_revision = "1") => post(importPath, { connection_id, expected_connection_revision, request_id, configuration }, owner);
  return { api, post, importShare, ensureBuiltin };
}

function assertRedacted(text: string) {
  for (const value of [token, "BEGIN CERTIFICATE", "ciphertext", "fixture-secret-response"]) expect(text).not.toContain(value);
}

const wsTarget = { engine_url: "https://source-engine.invalid/tenant", product_id: "fixture-product", endpoint: `dep_${"A".repeat(43)}` };
const wsShare = { ...common, type: "ws", root_path: "/device", device_token: token, ws: wsTarget } as const;
const wsKeys = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" } });
const wsKeyRevision = `sha256-spki-der:${createHash("sha256").update(createPublicKey(wsKeys.publicKey).export({ format: "der", type: "spki" })).digest("hex")}`;
const wsFacts: V11Facts = {
  protocol_version: 11, contract_digest: DEVICE_CONTRACT_DIGEST, device_id: "ws-physical-fixture", runtime_instance_id: "ws-instance-fixture",
  runtime_version: "fixture", os: "linux", arch: "x64", shell: "/bin/sh", directories: { home: "/device" },
  directory_status: { home: "available", tmp: "missing", desktop: "unsupported", downloads: "unsupported", documents: "missing",
    pictures: "unknown", music: "error", movies: "unsupported" },
  sandbox: "none", sandbox_reason: "fixture",
  scan_no_follow_symlinks: true, request_dedupe: false,
  admission_clock: { domain: "device_runtime_monotonic", clock_id: "fixture-clock", sample_id: "fixture-sample",
    runtime_instance_id: "ws-instance-fixture", probe_request_id: "fixture-request", device_sent_at: "2026-01-01T00:00:00.000Z",
    sample_expires_at: "2026-01-01T00:05:00.000Z", precision_ms: 1, max_rate_error_ppm: 1000,
    default_admission_horizon_ms: 30000, max_admission_horizon_ms: 300000 },
};
const wsProbeReply = () => Response.json({ reachable: true, root: wsShare.root_path, protocol_version: 11, capabilities: wsFacts });
function wsFixture(dropFirstCreate = false) {
  const probe = vi.fn(async (_init: RequestInit) => wsProbeReply());
  const list = vi.fn(async (_init: RequestInit) => Response.json({ results: [{ path: wsShare.root_path, ok: true,
    entries: [{ name: "fixture-secret-response", type: "file", size: 0, modified_at: "2026-01-01T00:00:00.000Z" }] }] }));
  const fetchStub = vi.fn<typeof fetch>(async (input, init) => {
    if (String(input) === `${wsTarget.engine_url}/v1/transport-key`) return Response.json({
      engine_api_version: "1", algorithm: "rsa-oaep-sha256+aes-256-gcm", transport_key_revision: wsKeyRevision, public_key_pem: wsKeys.publicKey,
    });
    if (String(input) === `${wsTarget.engine_url}/v1/devices/probe`) return probe(init ?? {});
    if (String(input) === `${wsTarget.engine_url}/v1/devices/files/list`) return list(init ?? {});
    throw new Error("Unexpected network dispatch in share fixture");
  });
  vi.stubGlobal("fetch", fetchStub);
  const services = fixtureEngineServices(state.db, profile);
  const connection = (id: string, { owner = "alice", endpoint = wsTarget.engine_url, product = wsTarget.product_id, sharing = true,
    kind = "manual_remote" as "manual_remote" | "builtin_local" } = {}) =>
    services.store.create({ owner_user_id: owner, name: id, kind, endpoint, product_id: product,
      product_auth_version: "1", product_key_version: "1", engine_api_version: "1", client_sdk_version: services.sdk.version,
      endpoint_policy: kind === "builtin_local" ? "trusted_host_loopback" : "verified_https", principal_scope: "backend_service",
      engine_subject: owner, transport_key_revision: wsKeyRevision, private_key_pem: wsKeys.privateKey }, id, sharing).connection_id;
  return { ...makeApi(services, dropFirstCreate), services, connection, probe, list, fetchStub };
}

describe("import WS device through its authorized Engine", () => {
  it("rejects input outside the share contract and never contacts the claimed or selected Engine", async () => {
    const { importShare, post, connection, fetchStub, ensureBuiltin } = wsFixture();
    const selected = connection("source");
    const noConsent = connection("no-consent", { sharing: false });
    const foreign = connection("foreign", { owner: "bob" });
    const wrongUrl = connection("wrong-url", { endpoint: "https://other-engine.invalid/tenant" });
    const wrongProduct = connection("wrong-product", { product: "another-product" });
    for (const [id, status, code] of [[noConsent, 403, "ENGINE_RESOURCE_SHARING_REQUIRED"], [foreign, 404, "ENGINE_CONNECTION_NOT_FOUND"],
      [wrongUrl, 409, "WS_DEVICE_ENGINE_MISMATCH"], [wrongProduct, 409, "WS_DEVICE_ENGINE_MISMATCH"]] as const) {
      const response = await importShare(wsShare, id).expect(status);
      expect(response.body.code).toBe(code);
      assertRedacted(response.text);
    }
    for (const invalid of [{ ...wsShare, type: "ssh" }, { ...wsShare, engine_url: wsTarget.engine_url },
      { ...wsShare, ws: { ...wsTarget, password: token } }, { ...wsShare, ws: { ...wsTarget, endpoint: "https://absent.invalid" } },
      { ...wsShare, name: "长".repeat(100) }, { ...wsShare, root_path: "relative" }, { ...wsShare, device_token: "x".repeat(8193) },
      { ...common, type: "http", base_url: "http://localhost", root_path: "/device", device_token: token },
      { ...common, type: "http", base_url: "https://localhost", root_path: "/device", device_token: token, tls_ca_pem: "-----BEGIN PRIVATE KEY-----" }]) {
      assertRedacted((await importShare(invalid, selected).expect(400)).text);
    }
    await post(importPath, { connection_id: selected, expected_connection_revision: "1", configuration: wsShare }).expect(400);
    await post(importPath, { connection_id: selected, expected_connection_revision: "1", request_id: "req", configuration: wsShare,
      headers: { Authorization: token } }).expect(400);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(ensureBuiltin).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });

  it("requires a current, positive decimal Engine revision before key discovery or device I/O", async () => {
    const { importShare, post, connection, services, fetchStub } = wsFixture();
    const selected = connection("source");
    const input = { connection_id: selected, request_id: "fixture-request", configuration: wsShare };
    await post(importPath, input).expect(400);
    for (const expected_connection_revision of [1, "0", "01", "1.0", " 1", "1\n", "1".repeat(33)]) {
      assertRedacted((await post(importPath, { ...input, expected_connection_revision }).expect(400)).text);
    }
    services.store.edit("alice", selected, "1", { name: "New Engine revision" });
    const stale = await importShare(wsShare, selected).expect(409);
    expect(stale.body.code).toBe("ENGINE_CONTEXT_STALE");
    expect(fetchStub).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });

  it("requires the root's successful list item and fences the listing before persistence", async () => {
    const { importShare, connection, probe, list, services } = wsFixture();
    const selected = connection("source");
    for (const failedList of [Response.json({ results: [{ path: wsShare.root_path, ok: false, error: token }] }),
      Response.json({ results: [{ path: "/wrong", ok: true, entries: [] }] }),
      Response.json({ results: [{ path: wsShare.root_path, ok: true }] }),
      Response.json({ error: "DEVICE_UNAVAILABLE", detail: "fixture-secret-response" }, { status: 502 })]) {
      list.mockResolvedValueOnce(failedList);
      const response = await importShare(wsShare, selected, "alice", "root-access-proof").expect(422);
      expect(response.body.code).toBe("DEVICE_SHARE_ROOT_UNAVAILABLE");
      assertRedacted(response.text);
      expect(rows()).toEqual([]);
    }
    list.mockImplementationOnce(async () => {
      services.store.edit("alice", selected, "1", { name: "Revised during root probe" });
      return Response.json({ results: [{ path: wsShare.root_path, ok: true, entries: [] }] });
    });
    expect((await importShare(wsShare, selected).expect(409)).body.code).toBe("ENGINE_CONTEXT_STALE");
    expect(rows()).toEqual([]);
    const probeBody = JSON.parse(String(probe.mock.calls[0][0].body));
    const listBody = JSON.parse(String(list.mock.calls[0][0].body));
    expect(listBody).toEqual({ ...probeBody, paths: [wsShare.root_path] });
  });

  it("demands compatible facts, redacts reachability errors, and checks principal and connection again after probe", async () => {
    const { importShare, connection, probe, services } = wsFixture();
    const selected = connection("source");
    probe.mockResolvedValueOnce(Response.json({ reachable: true, root: wsShare.root_path, protocol_version: 11,
      capabilities: { ...wsFacts, contract_digest: "0".repeat(64) } }));
    const incompatible = await importShare(wsShare, selected).expect(409);
    expect(incompatible.body.code).toBe("DEVICE_PROTOCOL_INCOMPATIBLE");
    probe.mockResolvedValueOnce(Response.json({ reachable: false, error: token, detail: "fixture-secret-response" }));
    const unreachable = await importShare(wsShare, selected).expect(502);
    expect(unreachable.body.code).toBe("WS_DEVICE_UNREACHABLE");
    probe.mockResolvedValueOnce(Response.json({ error: "UNAUTHORIZED", detail: token }, { status: 401 }));
    const engineAuth = await importShare(wsShare, selected).expect(502);
    expect(engineAuth.body.code).toBe("ENGINE_AUTHENTICATION_FAILED");
    probe.mockImplementationOnce(async () => {
      services.store.edit("alice", selected, "1", { name: "New Engine revision" });
      return wsProbeReply();
    });
    const changed = await importShare(wsShare, selected).expect(409);
    expect(changed.body.code).toBe("ENGINE_CONTEXT_STALE");
    probe.mockImplementationOnce(async () => { revoked.add("alice"); return wsProbeReply(); });
    const signedOut = await importShare(wsShare, selected, "alice", "revoked-login-probe", "2");
    expect(signedOut.status, signedOut.body.code).toBe(401);
    expect(signedOut.body.code).toBe("UNAUTHORIZED");
    for (const response of [incompatible, unreachable, engineAuth, changed, signedOut]) assertRedacted(response.text);
    expect(rows()).toEqual([]);
  });

  it("commits one row for concurrent paste and preserves the original probe request ids", async () => {
    const { importShare, connection, probe, services } = wsFixture();
    const selected = connection("source");
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let waiting = 0;
    probe.mockImplementation(async () => {
      if (++waiting === 2) arrived.resolve();
      await release.promise;
      return wsProbeReply();
    });
    const first = importShare(wsShare, selected, "alice", "first-request").expect(200).then(response => response);
    const alias = { ...wsShare, name: "Friendly alias", root_path: "/parent/../device", ws: { ...wsTarget, engine_url: `${wsTarget.engine_url}/` } };
    const second = importShare(alias, selected, "alice", "Second-request").expect(200).then(response => response);
    await arrived.promise;
    expect(rows()).toEqual([]);
    release.resolve();
    const replies = await Promise.all([first, second]);
    const [a, b] = replies.map(reply => reply.body as DeviceShareImportResult);
    expect(a).toMatchObject({ id: b.id, device_id: b.device_id });
    expect(a.device_id).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(rows()).toHaveLength(1);
    const [stored] = rows();
    expect(JSON.parse(stored.config)).toEqual({ root_path: wsShare.root_path, ws: wsTarget });
    expect(stored.headers).not.toContain(token);
    expect(services.vault.openWsDeviceToken({ ownerUserId: "alice", rowId: stored.id, target: wsTarget }, stored.headers)).toBe(token);
    const requestIds = probe.mock.calls.map(([init]) => {
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toMatch(/^Bearer \S+/);
      expect(String(init.body)).not.toContain(token);
      const body = JSON.parse(String(init.body));
      expect(body.workspace.device).toEqual({ id: expect.any(String), root: wsShare.root_path, type: "ws",
        endpoint: wsTarget.endpoint, token: { $enc: expect.any(String) } });
      return body.authorization_context_id;
    });
    expect(requestIds.sort()).toEqual(["Second-request", "first-request"]);
    for (const response of replies) assertRedacted(response.text);
    const conflict = await importShare({ ...wsShare, device_token: "another-token" }, selected).expect(409);
    expect(conflict.body.code).toBe("DEVICE_SHARE_CONFLICT");
    expect(rows()).toEqual([stored]);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("rejects a built-in source and refuses ambiguous authorized sources before or during probe", async () => {
    const { importShare, connection, probe, fetchStub } = wsFixture();
    const local = "http://127.0.0.1:4040";
    const builtin = connection("builtin", { endpoint: local, kind: "builtin_local" });
    const localShare = { ...wsShare, ws: { ...wsTarget, engine_url: local } };
    expect((await importShare(localShare, builtin).expect(409)).body.code).toBe("WS_DEVICE_ENGINE_MISMATCH");
    const selected = connection("source");
    connection("unshared-copy", { sharing: false });
    connection("different-owner-copy", { owner: "bob" });
    expect(fetchStub).not.toHaveBeenCalled();
    probe.mockImplementationOnce(async () => {
      connection("ambiguous-copy");
      return wsProbeReply();
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await importShare(wsShare, selected).expect(409);
      expect(response.body.code).toBe("WS_DEVICE_SOURCE_AMBIGUOUS");
    }
    expect(probe).toHaveBeenCalledOnce();
    expect(rows()).toEqual([]);
  });

  it("stores the recipient's form description only for the new device", async () => {
    const { post, connection } = wsFixture();
    const input = { connection_id: connection("source"), expected_connection_revision: "1", request_id: randomUUID(), configuration: wsShare };
    const created = await post(importPath, { ...input, description: "  Shared lab computer  " }).expect(200);
    expect(created.body.created).toBe(true);
    const reused = await post(importPath, { ...input, request_id: randomUUID(), description: "Do not replace an existing description" }).expect(200);
    expect(reused.body).toEqual({ ...created.body, created: false });
    expect(state.db.prepare("SELECT description FROM devices WHERE id=?").pluck().get(created.body.id)).toBe("Shared lab computer");
  });

  it("verifies again and returns the committed row after a lost reply and a fresh request identity", async () => {
    const { importShare, connection, probe } = wsFixture(true);
    const selected = connection("source");
    await expect(importShare(wsShare, selected, "alice", "lost-reply")).rejects.toThrow();
    const [stored] = rows();
    probe.mockResolvedValueOnce(Response.json({ reachable: false, error: "DEVICE_UNREACHABLE" }));
    expect((await importShare(wsShare, selected, "alice", "unreachable-retry").expect(502)).body.code).toBe("WS_DEVICE_UNREACHABLE");
    const replay = await importShare(wsShare, selected, "alice", "retry-new-request").expect(200).expect("Cache-Control", "no-store");
    expect(replay.body).toEqual({ id: stored.id, device_id: stored.device_id, created: false });
    expect(probe).toHaveBeenCalledTimes(3);
    expect(rows()).toEqual([stored]);
  });
});

function tlsFiles(directory: string) {
  const config = "fixture.cnf";
  fs.writeFileSync(path.join(directory, config), `[req]
 distinguished_name=dn
[dn]
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
subjectAltName=DNS:localhost,IP:${host}
`);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: directory, timeout: 5_000, stdio: "pipe" });
  const keyArgs = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes"];
  openssl("req", "-new", "-x509", ...keyArgs, "-sha256", "-days", "1",
    "-config", config, "-extensions", "ca", "-subj", "/CN=Device share CA", "-keyout", "ca.key", "-out", "ca.pem");
  openssl("req", "-new", ...keyArgs, "-config", config, "-subj", "/CN=Device share fixture", "-keyout", "leaf.key", "-out", "leaf.csr");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-days", "1", "-sha256", "-extfile", config, "-extensions", "leaf", "-out", "leaf.pem");
  const read = (name: string) => fs.readFileSync(path.join(directory, name), "utf8");
  return { ca: read("ca.pem"), tls: { key: read("leaf.key"), cert: read("leaf.pem") } };
}

describe("import HTTPS device through a real Engine and TLS Runtime", () => {
  let directory: string;
  let engine: EngineProcess | undefined;
  let engineUrl: string;
  let registration: Awaited<ReturnType<typeof registerProduct>>;
  let server: Server | undefined;
  let runtime: Awaited<ReturnType<typeof startRustHttpDevice>> | undefined;
  let credentialPath: string;
  let endpoint: string;
  let root: string;
  let certificates: ReturnType<typeof tlsFiles>;
  const hits: Array<{ method: string | undefined; path: string | undefined; hasCredential: boolean }> = [];
  const rootLists: Array<{ deviceId: string; productId?: string; root: string; path: string }> = [];

  async function stopRuntime() {
    const current = runtime;
    runtime = undefined;
    await current?.stop();
  }

  async function startRuntime(deviceId: string) {
    await stopRuntime();
    runtime = await startRustHttpDevice(directory, credentialPath, deviceId);
  }

  beforeAll(async () => {
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-share-runtime-")));
    root = path.join(directory, "device");
    fs.mkdirSync(root);
    certificates = tlsFiles(directory);
    credentialPath = path.join(directory, "credential.digest");
    fs.writeFileSync(credentialPath, createHash("sha256").update(token).digest("hex"), { mode: 0o600, flag: "wx" });
    const executablePath = process.env.ANYWHERE_ENGINE_BIN;
    if (!executablePath?.trim()) throw new Error("Set ANYWHERE_ENGINE_BIN to the matching Rust anywhere-engine executable");
    engine = await startEngine({ executablePath, host, port: 0, dataDir: path.join(directory, "engine"), config: {
      server: {
        deployment_mode: "single", local_devices: "deny", transport_key: generateKeyPair().privatePem,
        master_keys: { active: "fixture", keys: [{ kid: "fixture", key: randomBytes(32).toString("base64") }] },
      },
      components: { store: { type: "sqlite" }, message_bus: { type: "in_process" } },
      auth: { allow_product_registration: true },
    } });
    engineUrl = engine.baseUrl;
    registration = await registerProduct({ baseUrl: engineUrl, name: "device-share-fixture" });
    server = createServer({ ...certificates.tls, minVersion: "TLSv1.2" }, (req, res) => {
      if (!runtime) { res.writeHead(503).end(); return; }
      hits.push({ method: req.method, path: req.url, hasCredential: req.headers.authorization !== undefined || Number(req.headers["content-length"] ?? 0) > 0 });
      if (req.method === "POST" && req.url === "/v1/device") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.once("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (body.operation === "file.list") rootLists.push({ deviceId: body.device_id,
            productId: body.authorization.auth_context.product_id, root: body.params.root, path: body.params.path });
        });
      }
      const upstream = httpRequest({ host, port: runtime.address.port, path: req.url, method: req.method,
        headers: { ...req.headers, host: runtime.address.host, connection: "close" }, agent: false,
        signal: AbortSignal.timeout(5_000) }, reply => {
        reply.on("error", () => res.destroy());
        res.writeHead(reply.statusCode ?? 500, reply.headers);
        reply.pipe(res);
      });
      upstream.on("error", () => res.destroy());
      res.once("close", () => upstream.destroy());
      req.pipe(upstream);
    });
    server.listen(0, host);
    await once(server, "listening");
    endpoint = `https://${host}:${(server.address() as AddressInfo).port}`;
  }, 15_000);

  beforeEach(async () => { hits.length = 0; rootLists.length = 0; await startRuntime(stableId); });
  afterEach(stopRuntime);
  afterAll(async () => {
    try {
      if (server?.listening) {
        const listening = server;
        await new Promise<void>((resolve, reject) => {
          listening.close(error => error ? reject(error) : resolve());
          listening.closeAllConnections();
        });
      }
    } finally {
      try {
        if (engine) expect(await engine.stop()).toEqual({ how: "terminated", code: 0 });
      } finally {
        if (directory) fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  });

  function share(): Extract<DeviceShareConfiguration, { type: "http" }> {
    return { ...common, type: "http", root_path: root, base_url: endpoint, tls_ca_pem: certificates.ca, device_token: token, runtime_device_id: stableId };
  }
  async function realApi() {
    const services = fixtureEngineServices(state.db, profile);
    const connection = async (owner: string) => (await services.directory.create({ owner_user_id: owner, authentication_mode: "authenticated_user", principal_epoch: "1" }, {
      name: "HTTPS share Engine", endpoint: engineUrl, product_id: registration.product_id,
      private_key_pem: registration.private_key_pem, allow_configuration_snapshot: true,
    })).connection_id;
    return { ...makeApi(services), vault: services.vault, connection };
  }

  it("pins before any bearer and retains the separate physical identity for Engine and direct Product connections", async () => {
    const { importShare, post, connection, vault } = await realApi();
    const selected = await connection("alice");
    const wrong = await importShare({ ...share(), runtime_device_id: "different-physical-runtime" }, selected).expect(502);
    // DV-40: a mismatched anonymous candidate must not get a device credential.
    assertRedacted(wrong.text);
    expect(hits).toEqual([{ method: "GET", path: "/v1/device/identity", hasCredential: false }]);
    expect(rows()).toEqual([]);
    expect(wrong.body.code).toBe("DEVICE_PROTOCOL_VIOLATION");
    const result = await importShare(share(), selected).expect(200).expect("Cache-Control", "no-store");
    const [stored] = rows();
    expect(result.body).toEqual({ id: stored.id, device_id: stored.device_id, created: true });
    expect(stored.device_id).toMatch(/^[A-Za-z0-9_-]{12}$/);
    assertRedacted(result.text);
    expect(stored.headers).not.toContain(token);
    expect(JSON.parse(stored.config)).toEqual({ root_path: root, tls_ca_pem: certificates.ca, https_runtime_device_id: stableId });
    expect(vault.openHttpDeviceToken({ ownerUserId: "alice", rowId: stored.id, endpoint, tlsCaPem: certificates.ca }, stored.headers)).toBe(token);
    await post("/api/devices/update", { id: stored.id, name: "Renamed" }).expect(200);
    expect(rows()[0]).toEqual({ ...stored, name: "Renamed" });
    const listing = await post("/api/devices/list", {}).expect(200);
    expect(listing.body.devices.find((device: { id: string }) => device.id === stored.id).config).toEqual({ root_path: root });
    await post("/api/devices/test", { id: stored.id, connection_id: selected }).expect(200);
    await expect((await connectProductDevice(stored.device_id, "alice", root, { authorizationContextId: "direct" })).capabilities())
      .resolves.toMatchObject({ protocol_version: 11, contract_digest: DEVICE_CONTRACT_DIGEST, device_id: stableId });
    const bob = await connection("bob");
    const bobResult = await importShare(share(), bob, "bob").expect(200);
    expect(bobResult.body).toMatchObject({ created: true });
    expect(bobResult.body.device_id).not.toBe(stored.device_id);
    expect(rows().map(row => row.owner_user_id)).toEqual(["alice", "bob"]);
    await startRuntime("replacement-physical-runtime");
    hits.length = 0;
    await post("/api/devices/test", { id: stored.id, connection_id: selected }).expect(502);
    await expect(connectProductDevice(stored.device_id, "alice", root, { authorizationContextId: "direct" }))
      .rejects.toMatchObject({ code: "DEVICE_PROTOCOL_VIOLATION" });
    expect(hits).toEqual(Array(2).fill({ method: "GET", path: "/v1/device/identity", hasCredential: false }));
  });

  it("requires the product SDK to browse the pinned root after a successful Engine probe", async () => {
    const { importShare, connection } = await realApi();
    const selected = await connection("alice");
    const missingRoot = path.join(root, "missing-root");
    const response = await importShare({ ...share(), root_path: missingRoot }, selected).expect(422);
    expect(response.body.code).toBe("DEVICE_SHARE_ROOT_UNAVAILABLE");
    assertRedacted(response.text);
    expect(rootLists).toEqual([{ deviceId: stableId, productId: undefined, root: missingRoot, path: missingRoot }]);
    expect(rows()).toEqual([]);
  });

  it("validates before pinning a matching legacy row and preserves its address, settings and vault binding", async () => {
    const { importShare, connection } = await realApi();
    const selected = await connection("alice");
    const id = "legacy-row", deviceId = "legacy-catalogue-id", alias = endpoint.replace("https://", "HTTPS://") + "//";
    const storedHeaders = prepareHttpDeviceToken({ ownerUserId: "alice", rowId: id, endpoint: alias, tlsCaPem: certificates.ca, token });
    const config = { root_path: root, tls_ca_pem: certificates.ca, resources_read_only: true };
    state.db.prepare(`INSERT INTO devices (id,owner_user_id,device_id,name,type,base_url,headers,config,enabled,created_at,updated_at)
      VALUES (?,'alice',?,'Legacy device','http',?,?,?,0,'fixture','fixture')`).run(id, deviceId, alias, storedHeaders, JSON.stringify(config));
    const [original] = rows();
    await importShare({ ...share(), runtime_device_id: "unrelated-physical-runtime" }, selected).expect(502);
    expect(hits).toEqual([{ method: "GET", path: "/v1/device/identity", hasCredential: false }]);
    expect(rows()).toEqual([original]);
    const receipt = await importShare(share(), selected).expect(200);
    expect(receipt.body).toEqual({ id, device_id: deviceId, created: false });
    const [pinned] = rows();
    expect(pinned).toEqual({ ...original, config: expect.any(String) });
    expect(JSON.parse(pinned.config)).toEqual({ ...config, https_runtime_device_id: stableId });
    expect(state.db.prepare("SELECT updated_at FROM devices WHERE id=?").pluck().get(id)).not.toBe("fixture");
    const hitCount = hits.length;
    for (const change of [{ device_token: "different-token" }, { root_path: "/different-root" }, { tls_ca_pem: undefined },
      { runtime_device_id: "unrelated-physical-runtime" }]) {
      const failure = await importShare({ ...share(), ...change }, selected).expect(409);
      expect(failure.body.code).toBe("DEVICE_SHARE_CONFLICT");
      assertRedacted(failure.text);
    }
    expect(hits).toHaveLength(hitCount);
    expect(rows()).toEqual([pinned]);
  });

  it("checks lifecycle reservations before probing and persists the verified identity when the share omits it", async () => {
    const { importShare, connection } = await realApi();
    const selected = await connection("alice");
    const { runtime_device_id: _pin, ...unpinned } = share();
    const release = reserveHttpsRuntime([stableId], endpoint);
    try {
      const response = await importShare(unpinned, selected).expect(409);
      expect(response.body).toMatchObject({ code: "SSH_DEVICE_INSTALL_IN_PROGRESS", retryable: true });
      expect(hits).toEqual([]);
      expect(rows()).toEqual([]);
    } finally { release(); }
    const response = await importShare(unpinned, selected).expect(200);
    expect(response.body.created).toBe(true);
    expect(JSON.parse(rows()[0].config).https_runtime_device_id).toBe(stableId);
    const requestCount = hits.length;
    const replay = await importShare(unpinned, selected).expect(200);
    expect(replay.body).toEqual({ ...response.body, created: false });
    expect(hits.length).toBeGreaterThan(requestCount);
    await startRuntime("replacement-physical-runtime");
    hits.length = 0;
    await importShare(unpinned, selected).expect(502);
    expect(hits).toEqual([{ method: "GET", path: "/v1/device/identity", hasCredential: false }]);
    expect(rows()).toHaveLength(1);
  });
});
