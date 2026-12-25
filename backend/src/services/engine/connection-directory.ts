import { ProtocolError, TransportError } from "@anywhere-x/engine-sdk";
import type { CreateEngineConnectionInput, EditEngineConnectionInput, EngineConnectionCandidateInput, EngineConnectionDTO, EngineConnectionTestDTO, StoredEngineConnectionTestInput } from "../../../../contracts/engine-connections";
import { connectionDTO, EngineConnectionStore, type VerifiedEngineConnectionInput } from "../../db/engine-connections";
import { EngineCredentialVault } from "./credential-vault";
import { EngineIdentityVerifier } from "./identity";
import { engineFailure, requireRevision, type EngineConnectionRecord, type TrustedEnginePrincipal } from "./context";

/**
 * Keeps this computer's device channel in step with a connection's `local_device` grant. Supplied by the service
 * owner so that neither the store nor this directory depends on the channel host. A verified revision is only
 * supplied for a create/edit that just committed an authenticated target. Otherwise `open` explicitly retries.
 */
export interface LocalDeviceChannelSync {
  open(principal: TrustedEnginePrincipal, connectionId: string, verifiedRevision?: string): Promise<void>;
  close(owner: string, connectionId: string): Promise<void>;
}

export class EngineConnectionDirectory {
  constructor(readonly store: EngineConnectionStore, private readonly vault: EngineCredentialVault, private readonly verifier: EngineIdentityVerifier,
    private readonly channels?: LocalDeviceChannelSync) {}
  list(principal: TrustedEnginePrincipal): EngineConnectionDTO[] { return this.store.list(principal.owner_user_id); }
  private async verified(principal: TrustedEnginePrincipal, input: EngineConnectionCandidateInput, trustedBuiltin = false, engineSubject = principal.owner_user_id, principalScope: "user" | "backend_service" = "backend_service"): Promise<VerifiedEngineConnectionInput> {
    if (!input.name?.trim() || input.name.length > 256 || !input.product_id?.trim() || !input.private_key_pem?.trim()) engineFailure("ENGINE_CONNECTION_INVALID", "Name, product ID and private key are required", 400);
    const result = await this.verifier.verify(principal, { ...input, trusted_builtin: trustedBuiltin });
    const endpointPolicy = trustedBuiltin ? "trusted_host_loopback" : result.endpoint.startsWith("http://") ? "explicit_http" : "verified_https";
    return { owner_user_id: principal.owner_user_id, name: input.name.trim(), kind: trustedBuiltin ? "builtin_local" : "manual_remote", endpoint: result.endpoint, product_id: result.identity.product_id, product_auth_version: result.identity.product_auth_version, product_key_version: result.identity.product_key_version, engine_api_version: result.identity.engine_api_version, client_sdk_version: this.verifier.sdk.version, principal_scope: principalScope, engine_subject: engineSubject, transport_key_revision: result.discovery.transport_key_revision, endpoint_policy: endpointPolicy, private_key_pem: input.private_key_pem };
  }
  private testDTO(verified: VerifiedEngineConnectionInput): EngineConnectionTestDTO {
    const { product_id, product_auth_version, product_key_version, engine_api_version } = verified;
    return { product_id, product_auth_version, product_key_version, engine_api_version };
  }
  async test(principal: TrustedEnginePrincipal, input: EngineConnectionCandidateInput): Promise<EngineConnectionTestDTO> {
    return this.testDTO(await this.verified(principal, input));
  }
  async testStored(principal: TrustedEnginePrincipal, id: string, input: StoredEngineConnectionTestInput): Promise<EngineConnectionTestDTO> {
    const record = this.store.connection(principal.owner_user_id, id);
    if (!record) engineFailure("ENGINE_CONNECTION_NOT_FOUND", "Engine connection not found", 404);
    if (record.connection_revision !== input.expected_revision) engineFailure("ENGINE_CONTEXT_STALE", "Engine connection changed; refresh before testing");
    if (record.state !== "active") engineFailure("ENGINE_CONNECTION_REMOVED", "Engine connection has been removed");
    if (record.kind === "builtin_local" && input.endpoint !== undefined && input.endpoint.replace(/\/+$/, "") !== record.endpoint) engineFailure("ENGINE_BUILTIN_PROTECTED", "Only the trusted host may change the built-in endpoint");
    const verified = await this.verified(principal, { name: input.name ?? record.name, endpoint: input.endpoint ?? record.endpoint, product_id: record.product_id, private_key_pem: input.private_key_pem ?? this.vault.read(record), product_key_version: input.product_key_version }, record.kind === "builtin_local", record.engine_subject, record.principal_scope);
    if (this.store.connection(principal.owner_user_id, id)?.connection_revision !== input.expected_revision) engineFailure("ENGINE_CONTEXT_STALE", "Engine connection changed during testing");
    return this.testDTO(verified);
  }
  async create(principal: TrustedEnginePrincipal, input: CreateEngineConnectionInput): Promise<EngineConnectionDTO> {
    const { allow_configuration_snapshot = true, ...candidate } = input;
    const verified = await this.verified(principal, candidate);
    const created = this.store.create(verified, undefined, allow_configuration_snapshot);
    // Adding a remote connection means this computer joins that Engine; its identity was just verified.
    if (this.channels && created.kind === "manual_remote" && created.local_device_allowed) {
      await this.openLocalDevice(principal, created);
    }
    return created;
  }
  /** An explicit choice can make an older or stopped remote connection usable for its current target. */
  async select(principal: TrustedEnginePrincipal, id: string, expectedRevision: string): Promise<EngineConnectionDTO> {
    requireRevision(expectedRevision);
    const owner = principal.owner_user_id;
    const record = this.store.connection(owner, id);
    if (!record) engineFailure("ENGINE_CONNECTION_NOT_FOUND", "Engine connection not found", 404);
    if (record.connection_revision !== expectedRevision) engineFailure("ENGINE_CONTEXT_STALE", "Engine connection changed; refresh before selecting");
    if (record.state !== "active") engineFailure("ENGINE_CONNECTION_REMOVED", "Engine connection has been removed");
    const privateKey = this.vault.read(record);
    if (record.kind === "builtin_local" || record.configuration_sharing_allowed) return connectionDTO(record);

    await this.assertStoredTargetVerified(principal, record, privateKey);
    // A concurrent edit, credential rotation, removal, or revocation must win over this in-flight proof.
    return this.store.setConfigurationSharing(owner, id, expectedRevision, true);
  }
  /**
   * Prove the stored target and credential still identify the same Engine. Only the registered target is used;
   * identity verification sends no product configuration. Throws `ENGINE_REVALIDATION_REQUIRED` when it changed.
   */
  private async assertStoredTargetVerified(principal: TrustedEnginePrincipal, record: EngineConnectionRecord, privateKey: string): Promise<void> {
    const verified = await this.verified(principal, {
      name: record.name, endpoint: record.endpoint, product_id: record.product_id,
      private_key_pem: privateKey, product_key_version: record.product_key_version,
    }, false, record.engine_subject, record.principal_scope);
    if (verified.endpoint !== record.endpoint || verified.product_auth_version !== record.product_auth_version
      || verified.transport_key_revision !== record.transport_key_revision || verified.engine_api_version !== record.engine_api_version) {
      engineFailure("ENGINE_REVALIDATION_REQUIRED", "Engine identity changed; revalidate the connection before selecting");
    }
  }
  async revalidate(principal: TrustedEnginePrincipal, id: string, expectedRevision: string): Promise<EngineConnectionDTO> {
    const record = this.store.connection(principal.owner_user_id, id);
    if (!record) engineFailure("ENGINE_CONNECTION_NOT_FOUND", "Engine connection not found", 404);
    if (record.connection_revision !== expectedRevision) engineFailure("ENGINE_CONTEXT_STALE", "Engine connection changed; refresh before revalidating");
    if (record.state !== "active") engineFailure("ENGINE_CONNECTION_REMOVED", "Engine connection has been removed");
    const verified = await this.verified(principal, { name: record.name, endpoint: record.endpoint, product_id: record.product_id, private_key_pem: this.vault.read(record) }, record.kind === "builtin_local", record.engine_subject, record.principal_scope);
    const result = this.store.edit(principal.owner_user_id, id, expectedRevision, { verified });
    await this.openLocalDevice(principal, result);
    return result;
  }
  /** Identity-only probe for the exact persisted target the host is trying to admit. */
  async verifyLocalDeviceTarget(principal: TrustedEnginePrincipal, record: EngineConnectionRecord): Promise<void> {
    try {
      await this.assertStoredTargetVerified(principal, record, this.vault.read(record));
    } catch (error) {
      if (error instanceof TransportError) {
        const cause = error.cause as { name?: string } | undefined;
        const timedOut = cause?.name === "TimeoutError" || cause?.name === "AbortError";
        engineFailure(timedOut ? "ENGINE_TIMEOUT" : "ENGINE_UNAVAILABLE", "The Engine identity probe could not connect", timedOut ? 504 : 503);
      }
      if (error instanceof ProtocolError) engineFailure("ENGINE_PROTOCOL", "The Engine identity response was invalid", 502);
      throw error;
    }
  }
  private async openLocalDevice(principal: TrustedEnginePrincipal, record: EngineConnectionDTO): Promise<void> {
    if (record.kind === "manual_remote" && record.local_device_allowed) {
      await this.channels?.open(principal, record.connection_id, record.connection_revision)
        .catch(() => { console.error("[device-host] Product device channel could not be opened"); });
    }
  }
  async edit(principal: TrustedEnginePrincipal, id: string, input: EditEngineConnectionInput): Promise<EngineConnectionDTO> {
    const record = this.store.connection(principal.owner_user_id, id);
    if (!record) engineFailure("ENGINE_CONNECTION_NOT_FOUND", "Engine connection not found", 404);
    if (input.name !== undefined && (!input.name.trim() || input.name.length > 256)) engineFailure("ENGINE_CONNECTION_INVALID", "A nonempty connection name is required", 400);
    const allowConfigurationSnapshot = input.allow_configuration_snapshot;
    if (allowConfigurationSnapshot !== undefined && input.endpoint === undefined) {
      engineFailure("ENGINE_CONNECTION_INVALID", "Sharing choice requires an explicit engine endpoint", 400);
    }
    if (input.endpoint === undefined && input.private_key_pem === undefined && input.product_key_version === undefined) {
      return this.store.edit(principal.owner_user_id, id, input.expected_revision, { name: input.name?.trim() });
    }
    if (record.connection_revision !== input.expected_revision) engineFailure("ENGINE_CONTEXT_STALE", "Engine connection changed; refresh before editing");
    if (record.kind === "builtin_local") engineFailure("ENGINE_BUILTIN_PROTECTED", "Only the trusted host may update the built-in endpoint");
    const verified = await this.verified(principal, { name: input.name ?? record.name, endpoint: input.endpoint ?? record.endpoint, product_id: record.product_id, product_key_version: input.product_key_version, private_key_pem: input.private_key_pem ?? this.vault.read(record) }, false, record.engine_subject, record.principal_scope);
    const edited = this.store.edit(principal.owner_user_id, id, input.expected_revision, { verified, allowConfigurationSnapshot });
    // A corrected address keeps the device grant. The new target was verified above, so the channel follows it.
    await this.openLocalDevice(principal, edited);
    return edited;
  }
  remove(principal: TrustedEnginePrincipal, id: string, expectedRevision: string): Promise<void> {
    const owner = principal.owner_user_id;
    this.store.remove(owner, id, expectedRevision);
    // A removed connection no longer exists; its channel ends. Jobs on this computer keep running.
    return this.channels?.close(owner, id).catch(() => { console.error("[device-host] Product device disconnection remains unconfirmed"); }) ?? Promise.resolve();
  }
  /**
   * Turns this computer's device access for one remote connection on or off. The grant is written first so that
   * a failed proof leaves it on. Turning it on requires the stored target to still identify the same Engine: only
   * then is a channel opened. A failed proof or an unreachable Engine is recorded for the status stream and
   * never raised here, because the user's choice itself succeeded.
   */
  async setLocalDeviceAllowed(principal: TrustedEnginePrincipal, id: string, expectedRevision: string, allow: boolean): Promise<EngineConnectionDTO> {
    const owner = principal.owner_user_id;
    const result = this.store.setLocalDeviceAllowed(owner, id, expectedRevision, allow);
    const channels = this.channels;
    if (!channels) return result;
    if (!allow) { await channels.close(owner, id).catch(() => { console.error("[device-host] Product device disconnection remains unconfirmed"); }); return result; }
    // Calling synchronously after the write fences ordinary requests before starting the proof. The host owns
    // both verification and activation, so a delayed result cannot affect a new grant or a different target.
    await channels.open(principal, id).catch(() => { /* The channel's status stream reports the result. */ });
    return result;
  }
  /** Host-only lifecycle entry: one immutable local product reference per owner. */
  async ensureBuiltin(principal: TrustedEnginePrincipal, input: EngineConnectionCandidateInput, reservedConnectionId?: string): Promise<EngineConnectionDTO> {
    const existingRecord = this.store.ownedBuiltin(principal.owner_user_id);
    if (existingRecord && (existingRecord.product_id !== input.product_id || reservedConnectionId !== undefined && existingRecord.connection_id !== reservedConnectionId)) engineFailure("ENGINE_LOCAL_PRIMARY_UNRESOLVED", "Explicit local connection does not match the owner current product");
    if (!existingRecord && reservedConnectionId !== undefined && this.store.connection(principal.owner_user_id, reservedConnectionId)) engineFailure("ENGINE_LOCAL_PRIMARY_UNRESOLVED", "Reserved local connection is already used");
    const verified = await this.verified(principal, input, true, existingRecord?.engine_subject, existingRecord?.principal_scope);
    return existingRecord ? this.store.edit(principal.owner_user_id, existingRecord.connection_id, existingRecord.connection_revision, { verified }) : this.store.create(verified, reservedConnectionId);
  }
}
