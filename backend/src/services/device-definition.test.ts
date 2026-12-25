/**Device catalogue → engine `DeviceDefinition` mapping unit test (the new engine's device passthrough shape).
 *
  * Locks four things:
  *   1. a local device's root directory is the engine's visibility boundary (`root`), and a missing root is rejected explicitly;
  *   2. an HTTP device's `Authorization` token must be sealed into a `$enc` envelope (the engine rejects plaintext);
  *   3. anything the new protocol cannot express (extra headers, virtualfs) **fails explicitly** rather than being silently dropped;
  *   4. with no auth header the `token` field is not delivered at all (rather than an empty string).
 *
  * Sealing uses real engine/seal.ts, an authorized immutable fixture EngineContext, real scoped key fetch and RSA crypto.
  * Only the controlled discovery HTTP response/config and test-owned connection evidence are fixtures; no global target fallback.
 */

import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { fixtureEngineServices, fixtureEngineScope } from "../../test-fixtures/engine-services";
import { installEngineBackendServicesForTests } from "./engine/backend-context";
import { withEngineRequest, type EngineRequestScope } from "./engine/request-context";

const { publicKeyPem, transportRevision } = (() => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    transportRevision: "sha256-spki-der:" + createHash("sha256").update(pair.publicKey.export({ type: "spki", format: "der" })).digest("hex"),
  };
})();
const productPrivateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const endpoint = "https://engine.test";
let fixtureRoot: string, fixtureDb: Database.Database, scope: EngineRequestScope, localScope: EngineRequestScope;

vi.mock("../config", async (importActual) => {
  const actual = await importActual<typeof import("../config")>();
  return { ...actual, productConfig: { ...actual.productConfig, engineUrl: "http://engine.test" } };
});

const ssh = vi.hoisted(() => ({ endpoint: vi.fn() }));
vi.mock("./ssh-device-host", () => ({ sshDeviceEndpoint: ssh.endpoint }));

import type { DeviceDetail } from "./device-resolver";
import { toDeviceDefinition, toWorkspaceDefinition } from "./device-definition";

/** Outbound log (only /v1/transport-key should ever appear: the mapping must not send anything else). */
const outbound: string[] = [];

beforeEach(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "device-definition-engine-context-"));
  fixtureDb = new Database(":memory:"); fixtureDb.exec(SCHEMA_SQL);
  outbound.length = 0;
  ssh.endpoint.mockReset();
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = String(input); outbound.push(url.replace(endpoint, ""));
    return Promise.resolve(new Response(JSON.stringify({ engine_api_version: "1", transport_key_revision: transportRevision, public_key_pem: publicKeyPem, algorithm: "rsa-oaep-sha256+aes-256-gcm" }), { status: 200, headers: { "content-type": "application/json" } }));
  }));
  const services = fixtureEngineServices(fixtureDb, fixtureRoot);
  // sealFor resolves the singleton backend services; point it at this fixture's own store/keys.
  installEngineBackendServicesForTests(services);
  const connection = services.store.create({ owner_user_id: "local-user", name: "Scoped crypto fixture", kind: "manual_remote", endpoint, product_id: "definition-fixture", product_auth_version: "7", product_key_version: "11", transport_key_revision: transportRevision, engine_api_version: "1", client_sdk_version: services.sdk.version, endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "local-user", private_key_pem: productPrivateKeyPem });
  services.store.setConfigurationSharing("local-user", connection.connection_id, connection.connection_revision, true);
  const context = services.resolver.resolveForNewSession({ owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" }, { connection_id: connection.connection_id, window_id: "crypto-fixture-window", selection_revision: "1", request_id: "crypto-fixture" });
  scope = fixtureEngineScope(services, context);
  const local = services.store.create({ owner_user_id: "local-user", name: "Host bound local Engine", kind: "builtin_local", endpoint: "http://127.0.0.1:19199", product_id: "local-definition-fixture", product_auth_version: "7", product_key_version: "11", transport_key_revision: transportRevision, engine_api_version: "1", client_sdk_version: services.sdk.version, endpoint_policy: "trusted_host_loopback", principal_scope: "user", engine_subject: "local-user", private_key_pem: productPrivateKeyPem });
  localScope = fixtureEngineScope(services, services.resolver.resolveForNewSession({ owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" }, { connection_id: local.connection_id, window_id: "local-fixture-window", selection_revision: "1", request_id: "local-crypto-fixture" }));
});
afterEach(() => {
  vi.unstubAllGlobals(); installEngineBackendServicesForTests(undefined); fixtureDb.close(); fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

function localDevice(overrides: Partial<DeviceDetail> = {}): DeviceDetail {
  return {
    device_id: "dev-local",
    name: "Local",
    description: "",
    type: "local",
    config: { root_path: "/product-root" },
    ...overrides,
  };
}

function httpDevice(headers: Record<string, string> | undefined): DeviceDetail {
  return {
    device_id: "dev-http",
    name: "Remote",
    description: "",
    type: "http",
    config: { root_path: "/remote/data" },
    endpoints: { base_url: "https://device.example.test", headers: headers ?? {} },
  };
}

describe("toDeviceDefinition", () => {
  const sshDetail = (sshOwner = "local-user"): DeviceDetail => ({
    device_id: "dev-ssh", type: "ssh", name: "SSH", description: "", sshOwner,
    config: { root_path: "/ssh/data" },
  });
  const retired = { code: "DEVICE_UNSUPPORTED", status: 409, retryable: false };

  it("rejects retired SSH workspaces before projection on either Engine", async () => {
    const lookupSelected = vi.fn();
    await withEngineRequest(localScope, () =>
      expect(toWorkspaceDefinition(sshDetail())).rejects.toMatchObject({
        ...retired, message: expect.stringContaining("Add a new Rust HTTPS device"),
      }));
    await withEngineRequest({ ...scope, reverseDevices: { lookupSelected } }, () =>
      expect(toDeviceDefinition(sshDetail())).rejects.toMatchObject(retired));
    expect(lookupSelected).not.toHaveBeenCalled();
    expect(ssh.endpoint).not.toHaveBeenCalled();
    expect(outbound).toEqual([]);
  });

  it("preserves owner and remote device authorization before rejecting a retired SSH device", async () => {
    const lookupSelected = vi.fn();
    const remote = { ...scope, reverseDevices: { lookupSelected } };
    await withEngineRequest(remote, () =>
      expect(toDeviceDefinition(sshDetail("another-user"))).rejects.toMatchObject({ code: "ENGINE_OWNER_MISMATCH", status: 403 }));
    const denied = { ...remote, context: { ...scope.context!, connection: { ...scope.context!.connection, local_device_allowed: false } } };
    await withEngineRequest(denied, () =>
      expect(toDeviceDefinition(sshDetail())).rejects.toMatchObject({ code: "LOCAL_DEVICE_NOT_SHARED", status: 403 }));
    expect(lookupSelected).not.toHaveBeenCalled();
    expect(ssh.endpoint).not.toHaveBeenCalled();
    expect(outbound).toEqual([]);
  });
  it("keeps local execution in the engine without creating a product Runtime or sealing credentials", async () => withEngineRequest(localScope, async () => {
    const definition = await toDeviceDefinition(localDevice());
    expect(definition).toEqual({ id: "dev-local", type: "local", root: "/product-root" });
    expect(outbound).toEqual([]);
  }));

  it("refuses local execution without a captured host-bound Engine authorization", async () => {
    await expect(toDeviceDefinition(localDevice())).rejects.toMatchObject({ code: "ENGINE_CONTEXT_REQUIRED" });
    await withEngineRequest(scope, async () => {
      await expect(toDeviceDefinition(localDevice())).rejects.toMatchObject({ code: "DEVICE_UNAVAILABLE" });
    });
    expect(outbound).toEqual([]);
  });

  it("projects a remote local catalogue entry only through an authenticated ws endpoint and sealed operation token", async () => {
    const lookupSelected = vi.fn(async () => ({ deviceId: "physical-fixture", endpoint: "de_fixture", credential: "operation-secret" }));
    await withEngineRequest({ ...scope, reverseDevices: { lookupSelected } }, async () => {
      const definition = await toDeviceDefinition(localDevice());
      expect(definition).toEqual({ id: "dev-local", type: "ws", root: "/product-root", endpoint: "de_fixture", token: { $enc: expect.any(String) } });
      expect(JSON.stringify(definition)).not.toContain("operation-secret");
      expect(definition).not.toHaveProperty("base_url");
    });
    expect(lookupSelected).toHaveBeenCalledWith(scope.context, localDevice(), undefined);
  });

  it("local device without root_path → DEVICE_UNSUPPORTED (never guesses a root)", async () => {
    await expect(toDeviceDefinition(localDevice({ config: {} }))).rejects.toMatchObject({
      code: "DEVICE_UNSUPPORTED",
      status: 400,
      retryable: false,
    });
  });

  it("keeps the HTTP device endpoint and sealed bearer for a remote engine without a reverse-device lookup", async () => {
    const lookupSelected = vi.fn();
    await withEngineRequest({ ...scope, reverseDevices: { lookupSelected } }, async () => {
      const definition = await toDeviceDefinition(httpDevice({ Authorization: "Bearer secret-token" }));
      expect(definition).toMatchObject({ id: "dev-http", type: "http", root: "/remote/data", base_url: "https://device.example.test" });
      expect(definition.token?.$enc).toBeTruthy();
      expect(JSON.stringify(definition)).not.toContain("secret-token");
      expect(lookupSelected).not.toHaveBeenCalled();
      expect(outbound).toEqual(["/v1/transport-key"]);
    });
  });

  it("a token already prefixed with Bearer is stripped; with no auth header no token field is delivered", async () => withEngineRequest(scope, async () => {
    const sealed = await toDeviceDefinition(httpDevice({ authorization: "token-only" }));
    expect(sealed.token?.$enc).toBeTruthy();
    const bare = await toDeviceDefinition(httpDevice(undefined));
    expect(bare).toEqual({ id: "dev-http", type: "http", root: "/remote/data", base_url: "https://device.example.test" });
    expect("token" in bare).toBe(false);
  }));

  it("the default HTTP workspace path uses the declared data root, and an explicit working directory is preserved", async () => {
    const detail = httpDevice(undefined);
    expect(await toWorkspaceDefinition(detail)).toMatchObject({ path: "/remote/data", device: { root: "/remote/data" } });
    expect(await toWorkspaceDefinition(detail, "/remote/project")).toMatchObject({ path: "/remote/project", device: { root: "/remote/data" } });
  });

  it.each([undefined, "", "   ", "relative/path", "~/data", null])("an illegal HTTP device data root %j is rejected before sealing or any outbound call", async (root) => {
    await expect(toDeviceDefinition({ ...httpDevice({ Authorization: "Bearer secret" }), config: { root_path: root } }))
      .rejects.toMatchObject({ status: 400 });
    expect(outbound).toEqual([]);
  });

  it("extra request headers have no slot in the new protocol → DEVICE_UNSUPPORTED (never silently dropped)", async () => {
    await expect(
      toDeviceDefinition(httpDevice({ Authorization: "Bearer t", "X-Api-Key": "k" })),
        ).rejects.toThrow(/custom headers/);
  });

  it("a virtualfs device has no passthrough shape → DEVICE_UNSUPPORTED", async () => {
    await expect(
      toDeviceDefinition({
        device_id: "dev-s3",
        name: "Cloud",
        description: "",
        type: "virtualfs",
        config: { endpoint: "https://s3.example.test", bucket: "files", space_id: "space" },
      }),
    ).rejects.toMatchObject({ code: "DEVICE_UNSUPPORTED" });
  });
});
