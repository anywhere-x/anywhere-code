import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureEngineScope, fixtureEngineServices } from "../../test-fixtures/engine-services";
import { productConfig } from "../config";
import { SCHEMA_SQL } from "../db/schema";
import { buildEngineWorkspaces } from "../routes/_sessionHelpers";
import { toDeviceDefinition } from "./device-definition";
import { probeDevicesChunked, probeEngineHostedDevice } from "./device-probe";
import { catalogueDevices, requireDeviceForEngine } from "./device-resolver";
import { createDirectEngineAuthorizationAuthority, type DirectEngineAuthorization } from "./engine/context";
import { EngineCredentialVault } from "./engine/credential-vault";
import { assertDeviceDefinitionCurrent, withEngineRequest } from "./engine/request-context";
import { normalizeWsDeviceTarget, prepareWsDeviceHeaders, wsDeviceConfig } from "./ws-device-config";

const fixture = vi.hoisted(() => ({ db: undefined as Database.Database | undefined }));
vi.mock("../db", () => ({ getDb: () => fixture.db }));

const productPrivateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const transportKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
const transportRevision = "sha256-spki-der:" + createHash("sha256").update(transportKey.export({ type: "spki", format: "der" })).digest("hex");
const source = { engine_url: "https://source.test/engine", product_id: "source-product", endpoint: `dep_${"a".repeat(43)}` };
const operationToken = "test-device-credential";
const deviceId = "fixture-ws", rowId = "row-ws", ownerUserId = "alice";
const defaultRoot = productConfig.dataRoot;
const owner = { owner_user_id: ownerUserId, authentication_mode: "trusted_local_single_user" as const, principal_epoch: "1" };
let dataRoot: string;
let services: ReturnType<typeof fixtureEngineServices>;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-imported-ws-"));
  productConfig.dataRoot = dataRoot;
  fixture.db = new Database(":memory:");
  fixture.db.exec(SCHEMA_SQL);
  services = fixtureEngineServices(fixture.db, dataRoot);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fixture.db?.close();
  productConfig.dataRoot = defaultRoot;
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

function storeDevice(deviceToken = operationToken) {
  const config = wsDeviceConfig({ root_path: "/runtime/data/../device" }, source);
  const headers = prepareWsDeviceHeaders({ ownerUserId, rowId, target: source, deviceToken });
  fixture.db!.prepare(`INSERT INTO devices (id,owner_user_id,device_id,name,type,config,headers,created_at,updated_at)
    VALUES (?,?,?,'Imported WS','ws',?,?,'','')`).run(rowId, ownerUserId, deviceId, JSON.stringify(config), headers);
  return { headers, config };
}

function scopeFor(target = source, opt: { sharing?: boolean; user?: string } = {}) {
  const principal = { ...owner, owner_user_id: opt.user ?? ownerUserId };
  const connection = services.store.create({ owner_user_id: principal.owner_user_id, name: "Selected Engine", kind: "manual_remote",
    endpoint: target.engine_url, product_id: target.product_id, product_auth_version: "7", product_key_version: "11",
    transport_key_revision: transportRevision, engine_api_version: "1", client_sdk_version: services.sdk.version,
    endpoint_policy: "verified_https", principal_scope: "user", engine_subject: principal.owner_user_id, private_key_pem: productPrivateKey });
  if (opt.sharing !== false) services.store.setConfigurationSharing(principal.owner_user_id, connection.connection_id, connection.connection_revision, true);
  return fixtureEngineScope(services, services.resolver.resolveForNewSession(principal, {
    connection_id: connection.connection_id, window_id: "ws-fixture", selection_revision: "1", request_id: "ws-fixture-request",
  }));
}

function response(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}

function stubEngineProbe(reachable: boolean) {
  const calls: unknown[] = [];
  const fetch = vi.fn(async (input: URL | string | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${source.engine_url}/v1/transport-key`) return response({
      engine_api_version: "1", transport_key_revision: transportRevision,
      public_key_pem: transportKey.export({ type: "spki", format: "pem" }), algorithm: "rsa-oaep-sha256+aes-256-gcm",
    });
    if (url === `${source.engine_url}/v1/devices/probe`) {
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer /);
      calls.push(JSON.parse(String(init?.body)));
      return response(reachable ? { reachable: true, capabilities: { os: "linux", token: operationToken }, system_info: { os: "windows", token: operationToken } }
        : { reachable: false, error: operationToken, detail: operationToken });
    }
    throw new Error("Unexpected Engine fixture request");
  });
  vi.stubGlobal("fetch", fetch);
  // Both the transport-key cache and HTTP requests use the stub, including their post-dispatch guards.
  services = fixtureEngineServices(fixture.db!, dataRoot);
  return { calls, fetch };
}

describe("imported WS devices", () => {
  it("validates the source and endpoint offline and retains a seal only for unchanged normalized targets", () => {
    const { headers } = storeDevice();
    const alias = normalizeWsDeviceTarget({ ...source, engine_url: " HTTPS://SOURCE.test:443/engine/// ", endpoint: ` ${source.endpoint} ` });
    expect(alias).toEqual(source);
    expect(prepareWsDeviceHeaders({ ownerUserId, rowId, target: alias, previous: { target: source, headers } })).toBe(headers);
    for (const target of [{ ...source, product_id: "other" }, { ...source, engine_url: "https://source.test/other" }, { ...source, endpoint: `dep_${"b".repeat(43)}` }]) {
      expect(() => prepareWsDeviceHeaders({ ownerUserId, rowId, target, previous: { target: source, headers } }))
        .toThrowError(expect.objectContaining({ code: "WS_DEVICE_TOKEN_REQUIRED" }));
      const resealed = prepareWsDeviceHeaders({ ownerUserId, rowId, target, deviceToken: "replacement" });
      expect(services.vault.openWsDeviceToken({ ownerUserId, rowId, target }, resealed)).toBe("replacement");
    }
    for (const engine_url of ["wss://source.test", "https://source.test/?", "https://source.test/#", "https://user:pw@source.test", "https:///source.test", "https://source.test\\other"]) {
      expect(() => normalizeWsDeviceTarget({ ...source, engine_url })).toThrowError(expect.objectContaining({ code: "WS_DEVICE_TARGET_INVALID" }));
    }
    expect(() => normalizeWsDeviceTarget({ ...source, endpoint: "wss://source.test" })).toThrowError(expect.objectContaining({ code: "WS_DEVICE_TARGET_INVALID" }));
    expect(() => wsDeviceConfig({ root_path: "relative" }, source)).toThrowError(expect.objectContaining({ code: "DEVICE_ROOT_PATH_INVALID" }));
    expect(() => prepareWsDeviceHeaders({ ownerUserId, rowId, target: source, deviceToken: "" })).toThrowError(expect.objectContaining({ code: "WS_DEVICE_TOKEN_INVALID" }));
  });

  it("keeps only public catalogue metadata and authenticates owner, row and every target field in the vault", () => {
    const { headers } = storeDevice();
    const binding = { ownerUserId, rowId, target: source };
    expect(headers).not.toContain(operationToken);
    expect(services.vault.openWsDeviceToken(binding, headers)).toBe(operationToken);
    expect(services.vault.openWsDeviceToken({ ...binding }, headers)).toBe(operationToken);
    for (const variant of [{ ...binding, ownerUserId: "bob" }, { ...binding, rowId: "different-row" },
      ...Object.keys(source).map(field => ({ ...binding, target: { ...source, [field]: "changed" } }))]) {
      expect(() => services.vault.openWsDeviceToken(variant, headers)).toThrowError(expect.objectContaining({ code: "WS_DEVICE_TOKEN_UNAVAILABLE" }));
    }
    expect(catalogueDevices("bob").some(item => item.type === "ws")).toBe(false);
    const item = catalogueDevices(ownerUserId).find(item => item.type === "ws");
    expect(item).toMatchObject({ ws: source, config: { root_path: "/runtime/device" }, device_token_configured: true });
    expect(item).not.toHaveProperty("headers");
    expect(JSON.stringify(item)).not.toContain(operationToken);
    expect(JSON.stringify(item)).not.toContain(JSON.parse(headers).ciphertext);
    const key = path.join(dataRoot, "secrets", "engine-credentials.key");
    fs.unlinkSync(key);
    expect(() => services.vault.sealWsDeviceToken(binding, "new-token")).toThrowError(expect.objectContaining({ code: "ENGINE_CREDENTIAL_KEY_UNAVAILABLE" }));
    expect(fs.existsSync(key)).toBe(false);
  });

  it("reads only already registered reverse credentials for the exact binding", () => {
    const binding = { ownerUserId, connectionId: "selected", productId: source.product_id, deviceRef: "local", engineUrl: source.engine_url };
    expect(services.vault.readRegisteredReverseDevice(binding)).toBeUndefined();
    expect(fixture.db!.prepare("SELECT count(*) AS count FROM engine_reverse_devices").get()).toEqual({ count: 0 });
    expect(fs.existsSync(path.join(dataRoot, "secrets"))).toBe(false);
    const reserved = services.vault.reserveReverseDevice(binding);
    expect(services.vault.readRegisteredReverseDevice(binding)).toBeUndefined();
    services.vault.saveReverseDeviceEndpoint(binding, reserved.deviceId, source.endpoint);
    expect(new EngineCredentialVault(fixture.db!, dataRoot).readRegisteredReverseDevice(binding)).toEqual({ ...reserved, endpoint: source.endpoint });
    for (const key of Object.keys(binding)) expect(services.vault.readRegisteredReverseDevice({ ...binding, [key]: "other" })).toBeUndefined();
    expect(fixture.db!.prepare("SELECT count(*) AS count FROM engine_reverse_devices").get()).toEqual({ count: 1 });
  });

  it("checks the captured Engine and owner before trying transport sealing", async () => {
    const { fetch } = stubEngineProbe(true);
    storeDevice();
    const detail = requireDeviceForEngine(deviceId, ownerUserId);
    await expect(toDeviceDefinition(detail)).rejects.toMatchObject({ code: "ENGINE_CONTEXT_REQUIRED" });
    for (const target of [{ ...source, product_id: "different-product" }, { ...source, engine_url: "https://source.test/another-prefix" }]) {
      await withEngineRequest(scopeFor(target), () => expect(toDeviceDefinition(detail)).rejects.toMatchObject({ code: "WS_DEVICE_ENGINE_MISMATCH" }));
    }
    await withEngineRequest(scopeFor(source, { sharing: false }), () => expect(toDeviceDefinition(detail)).rejects.toMatchObject({ code: "ENGINE_RESOURCE_SHARING_REQUIRED" }));
    await withEngineRequest(scopeFor(source, { user: "bob" }), () => expect(toDeviceDefinition(detail)).rejects.toMatchObject({ code: "ENGINE_OWNER_MISMATCH" }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("projects the existing root and sealed token for chat, and fences destination or import changes", async () => {
    const { calls } = stubEngineProbe(true);
    storeDevice();
    const scope = scopeFor();
    await withEngineRequest(scope, async () => {
      const { section, bindings } = await buildEngineWorkspaces([{ device_id: deviceId, id: "chosen", path: "/runtime/workspace" }], "chosen", ownerUserId);
      const [device] = section.devices.list;
      expect(device).toEqual({ id: deviceId, type: "ws", root: "/runtime/device", endpoint: source.endpoint,
        name: "Imported WS", token: { $enc: expect.any(String) } });
      expect(bindings).toEqual([{ id: "chosen", name: "", device_id: deviceId, type: "ws", path: "/runtime/workspace" }]);
      expect(JSON.stringify(section)).not.toContain(operationToken);
      expect(calls).toHaveLength(0);
      expect(() => assertDeviceDefinitionCurrent(device)).not.toThrow();
      expect(() => assertDeviceDefinitionCurrent(device, { ...scope.context! })).toThrowError(expect.objectContaining({ code: "ENGINE_CONTEXT_STALE" }));
      fixture.db!.prepare("DELETE FROM devices WHERE id=?").run(rowId);
      expect(() => assertDeviceDefinitionCurrent(device)).toThrowError(expect.objectContaining({ code: "WS_DEVICE_CHANGED" }));
    });
  });

  it.each([true, false])("uses the authenticated Engine SDK probe (reachable: %s) and emits no raw credential fields", async reachable => {
    const { calls, fetch } = stubEngineProbe(reachable);
    storeDevice();
    const detail = requireDeviceForEngine(deviceId, ownerUserId);
    const other = { ...detail, device_id: "incompatible", ws: { ...source, product_id: "mismatched-product" } };
    expect(await probeEngineHostedDevice(detail)).toMatchObject({ online: false, error_code: "ENGINE_CONTEXT_REQUIRED" });
    expect(fetch).not.toHaveBeenCalled();
    const scope = scopeFor();
    const results = await withEngineRequest(scope, () => probeDevicesChunked([detail, other], ownerUserId));
    expect(results[0]).toMatchObject(reachable
      ? { device_id: deviceId, online: true, direct: false, root_path: "/runtime/device", capabilities: { os: "linux" } }
      : { device_id: deviceId, online: false, direct: false, error_code: "WS_DEVICE_UNREACHABLE" });
    expect(results[0]).not.toHaveProperty("system_info");
    expect(results[1]).toMatchObject({ device_id: "incompatible", online: false, direct: false, error_code: "WS_DEVICE_ENGINE_MISMATCH" });
    expect(calls).toEqual([{ authorization_context_id: expect.any(String), capabilities_only: true, workspace: {
      id: `ws-${deviceId}`, path: "/runtime/device", device: { id: deviceId, type: "ws", root: "/runtime/device", endpoint: source.endpoint, token: { $enc: expect.any(String) } },
    } }]);
    const explicit = await withEngineRequest(scope, () => probeEngineHostedDevice(detail));
    expect(calls.at(-1)).not.toHaveProperty("capabilities_only");
    expect(explicit).toEqual(reachable ? { ...results[0], system_info: { os: "windows" } } : results[0]);
    expect(JSON.stringify({ calls, results, explicit })).not.toContain(operationToken);
  });
});

it("fences WS direct projections to the authorized device identity and canonical root", async () => {
  const { fetch } = stubEngineProbe(true);
  storeDevice();
  const detail = requireDeviceForEngine(deviceId, ownerUserId);
  const root = "/runtime/device";
  const { context: selected } = scopeFor();
  const connection = selected!.connection;
  const claimed = { owner_user_id: ownerUserId, connection_id: connection.connection_id,
    product_id: connection.product_id, device_ref: deviceId, authorization_context_id: "direct-selection", root };
  const identity = { device_endpoint: source.endpoint };
  const capture = async (authorization: DirectEngineAuthorization) => {
    const authority = createDirectEngineAuthorizationAuthority(async () => authorization);
    return fixtureEngineScope(services, services.resolver.resolveForDirectDevice(owner,
      await authority.resolve(owner, "fixture-selection"), "direct-projection"));
  };
  for (const mismatched of [{ ...claimed, device_endpoint: `dep_${"b".repeat(43)}` }, { ...claimed, ...identity, device_ref: "other" },
    { ...claimed, ...identity, root: `${root}/.` }, { ...claimed, ...identity, root: "/other" },
    { ...claimed, device_id: "runtime", authorization_revision: "1", authorization_context_ref: "generic" }]) {
    await withEngineRequest(await capture(mismatched), () => expect(toDeviceDefinition(detail)).rejects.toMatchObject({
      status: 403, code: "ENGINE_DEVICE_AUTHORIZATION_MISMATCH",
    }));
  }
  expect(fetch).not.toHaveBeenCalled();
  await withEngineRequest(await capture({ ...claimed, ...identity }), () =>
    expect(toDeviceDefinition(detail)).resolves.toMatchObject({ id: deviceId, root, type: "ws" }));
});
