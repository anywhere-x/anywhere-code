import { getDb } from "../../db";
import { productConfig } from "../../config";
import { EngineConnectionStore } from "../../db/engine-connections";
import { EngineCredentialVault } from "./credential-vault";
import { EngineContextResolver, type TrustedEnginePrincipal } from "./context";
import { EngineConnectionDirectory } from "./connection-directory";
import { ScopedTransportKeyCache } from "./scoped-seal";
import { ScopedEngineClients } from "./scoped-clients";
import { EngineIdentityVerifier, type EngineIdentitySDK } from "./identity";
import { installedEngineIdentitySDK } from "./sdk-identity-adapter";
import { homedir } from "node:os";
import { createHostedDevice } from "@anywhere-x/device";
import { ReverseDeviceHost } from "./reverse-device-host";
import { preparedLocalDeviceExecutable, productLocalRuntimeScope, requirePreparedLocalDeviceExecutable } from "../local-device-runtime";
import { requireDeviceForEngine } from "../device-resolver";
import { defaultUserId } from "../default-user";

let identitySDK: EngineIdentitySDK = installedEngineIdentitySDK();
let services: ReturnType<typeof createServices> | undefined;

function createServices() {
  const db = getDb();
  const vault = new EngineCredentialVault(db, productConfig.dataRoot);
  const store = new EngineConnectionStore(db, vault);
  const resolver = new EngineContextResolver(store);
  const verifier = new EngineIdentityVerifier(identitySDK);
  // Set once the host has been closed for this process. No grant change may reopen a channel afterwards.
  let reverseDevicesClosed = false;
  const reverseDevices: ReverseDeviceHost = new ReverseDeviceHost({ vault, getScope: productLocalRuntimeScope,
    resolveContext: (principal, connectionId) => resolver.resolveForNewSession(principal, { connection_id: connectionId, window_id: "product-device-host", selection_revision: "1", request_id: "product-device-host" }),
    verifyTarget: (principal, connection) => directory.verifyLocalDeviceTarget(principal, connection),
    assertContext: context => resolver.assertCurrent(context), resolveDevice: requireDeviceForEngine,
    signProductToken: context => identitySDK.signProductJwt({ privateKeyPem: vault.read(context.connection), productId: context.connection.product_id, productKeyVersion: context.connection.product_key_version, productAuthVersion: context.connection.product_auth_version }),
    // The host awaits this before the factory below runs, on every path that opens a channel.
    prepareDevice: async () => { await preparedLocalDeviceExecutable(); },
    createDevice: options => createHostedDevice({
      ...options,
      // The executable was settled by `prepareDevice`. A Device that is missing refuses here with
      // its own reason; the product never starts another program in its place.
      executablePath: requirePreparedLocalDeviceExecutable(),
      commandDirectory: homedir(),
      allowHttpMcp: true,
    }),
  });
  // The directory tells the host when a connection's device grant changes; neither it nor the store imports the host.
  const directory = new EngineConnectionDirectory(store, vault, verifier, {
    open: (principal, connectionId, verifiedRevision) => reverseDevicesClosed ? Promise.resolve() : reverseDevices.enable(principal, connectionId,
      verifiedRevision === undefined ? { retry: true } : { verifiedRevision }),
    close: (owner, connectionId) => reverseDevicesClosed ? Promise.resolve() : reverseDevices.disable(owner, connectionId),
  });
  const keys = new ScopedTransportKeyCache(identitySDK, context => resolver.assertCurrent(context));
  const clients = new ScopedEngineClients(identitySDK, vault, context => resolver.assertCurrent(context));
  return { vault, store, resolver, verifier, directory, keys, clients, reverseDevices, sdk: identitySDK,
    closeReverseDevices: async () => { reverseDevicesClosed = true; await reverseDevices.close(); } };
}
/** Trusted SDK owner installs the production adapter once before serving. No request can change this. */
export function installEngineIdentitySDK(sdk: EngineIdentitySDK): void {
  if (services) throw new Error("Engine identity SDK must be installed before the connection services are used");
  identitySDK = sdk;
}
/** Test-only injection: swap the singleton for fixture-owned services (no production caller). */
export function installEngineBackendServicesForTests(replacement: ReturnType<typeof createServices> | undefined): void {
  services = replacement;
}
export function engineBackendServices(): ReturnType<typeof createServices> {
  return services ??= createServices();
}
/**
 * The principal the running process acts for when no request is in flight. It is the same trusted host identity
 * `bootstrap` hands to the built-in connection: the profile's own user (`defaultUserId`), never taken from a
 * request or a body. There is exactly one such owner, so only that owner's connections can be opened without a
 * request; another account's channel opens on that account's first request.
 */
export function hostPrincipal(): TrustedEnginePrincipal {
  return Object.freeze({ owner_user_id: defaultUserId(), authentication_mode: "trusted_local_single_user", principal_epoch: "1" });
}
/**
 * Open this computer's channel for every remote connection the host owner currently lets use it. Called once after
 * bootstrap. It starts every channel and returns without waiting for any of them: startup must not depend on a
 * remote Engine being reachable. Verify the stored target before dialing, and leave transient recovery to
 * the host. A failure is published to that connection's status stream and logged, never raised.
 */
export function startEngineReverseDevices(): void {
  const backend = engineBackendServices();
  const principal = hostPrincipal();
  const connections = backend.store.localDeviceConnections(principal.owner_user_id);
  for (const connection of connections) {
    void backend.reverseDevices.enable(principal, connection.connection_id)
      .catch(error => { console.error(`[device-host] channel to Engine connection ${connection.connection_id} did not open: ${(error as { code?: unknown })?.code ?? "DEVICE_UNAVAILABLE"}`); });
  }
}
/**
 * Shutdown must never initialize services or read a different profile. After it, no grant change reopens a channel.
 */
export async function closeEngineReverseDevices(): Promise<void> {
  // The closer is what marks this host closed for the process, so grant changes cannot reopen a channel afterwards.
  // Fixture-installed services without it own no production host and are left to the fixture.
  const current = services as (ReturnType<typeof createServices> & { closeReverseDevices?: () => Promise<void> }) | undefined;
  await current?.closeReverseDevices?.();
}
