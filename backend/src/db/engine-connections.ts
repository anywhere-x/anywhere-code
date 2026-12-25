import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { EngineConnectionDTO, EngineSessionBindingDTO, ProductEngineSessionDTO } from "../../../contracts/engine-connections";
import { engineFailure, requireRevision, type EngineConnectionRecord, type EngineContextStore } from "../services/engine/context";
import type { EngineCredentialVault } from "../services/engine/credential-vault";

/** The two authorizations a user gives a remote Engine. They are granted and withdrawn independently. */
export type SharingScope = "configuration_snapshot" | "local_device";
export type VerifiedEngineConnectionInput = Omit<EngineConnectionRecord, "connection_id" | "connection_revision" | "credential_ref" | "state" | "credential_configured" | "configuration_sharing_allowed" | "local_device_allowed" | "created_at" | "updated_at"> & { private_key_pem: string };
export function connectionDTO(record: EngineConnectionRecord): EngineConnectionDTO {
  const { connection_id, owner_user_id, name, kind, endpoint, product_id, connection_revision, product_auth_version, product_key_version, state, credential_configured, created_at, updated_at } = record;
  return { connection_id, owner_user_id, name, kind, endpoint, product_id, connection_revision, product_auth_version, product_key_version, state, credential_configured,
    configuration_sharing_allowed: record.configuration_sharing_allowed, local_device_allowed: record.local_device_allowed, created_at, updated_at };
}
export function publicSessionEngineBinding(db: Database.Database, owner: string, sessionId: string): Omit<ProductEngineSessionDTO, "id"> {
  const row = db.prepare("SELECT b.connection_id,b.product_id,b.engine_session_id FROM engine_session_bindings b JOIN sessions s ON s.id=b.product_session_id AND s.owner_user_id=b.owner_user_id WHERE b.owner_user_id=? AND b.product_session_id=?").get(owner, sessionId) as { connection_id: string; product_id: string; engine_session_id: string } | undefined;
  return row ? { binding_state: "bound", ...row } : { binding_state: "legacy_unresolved", connection_id: null, product_id: null, engine_session_id: null };
}
/** Identity is verified before short transactions; targets are product-owned connection IDs. */
export class EngineConnectionStore implements EngineContextStore {
  constructor(private readonly db: Database.Database, private readonly vault: EngineCredentialVault) {}
  connection(ownerUserId: string, connectionId: string): EngineConnectionRecord | undefined {
    // Read the endpoint and both sharing grants from the same SQLite snapshot.
    const row = this.db.prepare(`SELECT c.*,
      EXISTS(SELECT 1 FROM engine_credential_vault v WHERE v.credential_ref=c.credential_ref) AS credential_configured,
      EXISTS(SELECT 1 FROM engine_resource_sharing s WHERE s.owner_user_id=c.owner_user_id AND s.connection_id=c.connection_id AND s.scope='configuration_snapshot') AS configuration_sharing_allowed,
      EXISTS(SELECT 1 FROM engine_resource_sharing s WHERE s.owner_user_id=c.owner_user_id AND s.connection_id=c.connection_id AND s.scope='local_device') AS local_device_allowed
      FROM engine_connections c WHERE c.owner_user_id=? AND c.connection_id=?`).get(ownerUserId, connectionId) as EngineConnectionRecord | undefined;
    return row ? { ...row, credential_configured: Boolean(row.credential_configured), configuration_sharing_allowed: Boolean(row.configuration_sharing_allowed),
      local_device_allowed: row.kind === "builtin_local" || Boolean(row.local_device_allowed) } : undefined;
  }
  /** Only active connections are selectable; removed rows stay readable for history but never list again. */
  list(ownerUserId: string): EngineConnectionDTO[] {
    const rows = this.db.prepare("SELECT connection_id FROM engine_connections WHERE owner_user_id=? AND state='active' ORDER BY created_at, connection_id").all(ownerUserId) as { connection_id: string }[];
    return rows.map(row => connectionDTO(this.connection(ownerUserId, row.connection_id)!));
  }
  /** One builtin per owner, including removed rows; duplicate data is an offline repair issue. */
  ownedBuiltin(owner: string): EngineConnectionRecord | undefined {
    const rows = this.db.prepare("SELECT connection_id FROM engine_connections WHERE owner_user_id=? AND kind='builtin_local' LIMIT 2").all(owner) as { connection_id: string }[];
    if (rows.length > 1) engineFailure("ENGINE_LOCAL_PRIMARY_UNRESOLVED", "Multiple local references require offline consolidation");
    const record = rows[0] ? this.connection(owner, rows[0].connection_id) : undefined;
    if (record && (record.endpoint_policy !== "trusted_host_loopback" || record.state !== "active" || !record.credential_configured)) engineFailure("ENGINE_LOCAL_PRIMARY_UNRESOLVED", "Owned local reference is unavailable or inconsistent");
    return record;
  }
  /** Registration identifies the host's current product; it never selects from competing local references. */
  primaryBuiltin(owner: string): EngineConnectionRecord | undefined {
    const registration = this.db.prepare("SELECT connection_id,product_id FROM engine_local_registrations WHERE owner_user_id=?").get(owner) as { connection_id: string; product_id: string } | undefined;
    if (!registration) return undefined;
    const host = this.ownedBuiltin(owner);
    if (!host || host.connection_id !== registration.connection_id || host.product_id !== registration.product_id) engineFailure("ENGINE_LOCAL_PRIMARY_UNRESOLVED", "Registered host primary connection is unavailable or inconsistent");
    return host;
  }
  create(input: VerifiedEngineConnectionInput, connectionId: string = randomUUID(), allowConfigurationSnapshot = false): EngineConnectionDTO {
    requireRevision(input.product_auth_version); requireRevision(input.product_key_version);
    const now = new Date().toISOString();
    const { private_key_pem, ...publicInput } = input;
    const remote = input.kind === "manual_remote";
    const sharingAllowed = remote && allowConfigurationSnapshot === true;
    // Adding a remote connection means this computer joins that Engine, matching the built-in Engine, which
    // reaches this computer directly. The user turns it off per connection when they want isolation.
    const record: EngineConnectionRecord = { ...publicInput, connection_id: connectionId, credential_ref: randomUUID(), connection_revision: "1", state: "active", credential_configured: true, configuration_sharing_allowed: sharingAllowed, local_device_allowed: true, created_at: now, updated_at: now };
    return this.db.transaction(() => {
      this.db.prepare(`INSERT INTO engine_connections(connection_id,owner_user_id,name,kind,endpoint,product_id,connection_revision,product_auth_version,product_key_version,engine_api_version,client_sdk_version,endpoint_policy,principal_scope,engine_subject,transport_key_revision,credential_ref,state,created_at,updated_at) VALUES (@connection_id,@owner_user_id,@name,@kind,@endpoint,@product_id,@connection_revision,@product_auth_version,@product_key_version,@engine_api_version,@client_sdk_version,@endpoint_policy,@principal_scope,@engine_subject,@transport_key_revision,@credential_ref,@state,@created_at,@updated_at)`).run(record);
      this.vault.save(record, private_key_pem);
      if (sharingAllowed) this.writeSharing(record.owner_user_id, connectionId, "configuration_snapshot", true);
      if (remote) this.writeSharing(record.owner_user_id, connectionId, "local_device", true);
      return connectionDTO(record);
    })();
  }
  private current(owner: string, id: string, expectedRevision: string): EngineConnectionRecord {
    requireRevision(expectedRevision);
    const record = this.connection(owner, id);
    if (!record) engineFailure("ENGINE_CONNECTION_NOT_FOUND", "Engine connection not found", 404);
    if (record.connection_revision !== expectedRevision) engineFailure("ENGINE_CONTEXT_STALE", "Engine connection changed; refresh before editing");
    return record;
  }
  edit(owner: string, id: string, expectedRevision: string, changes: { name?: string; verified?: VerifiedEngineConnectionInput; allowConfigurationSnapshot?: boolean }): EngineConnectionDTO {
    return this.db.transaction(() => {
      const old = this.current(owner, id, expectedRevision);
      if (old.state !== "active") engineFailure("ENGINE_CONNECTION_REMOVED", "Engine connection has been removed");
      const verified = changes.verified;
      if (verified && (verified.owner_user_id !== old.owner_user_id || verified.product_id !== old.product_id || verified.kind !== old.kind || verified.engine_subject !== old.engine_subject || verified.principal_scope !== old.principal_scope)) engineFailure("ENGINE_CONNECTION_IDENTITY_MISMATCH", "A different owner or product requires a new connection");
      // Configuration sharing is consent to send configuration to one address, so it cannot follow a remote
      // connection to a different address without the user saying so again.
      // Device access is different: adding a connection means this computer joins that Engine, and that stays
      // true when only the address is corrected. The connection is re-verified before any channel is opened.
      let sharingChoice: boolean | undefined;
      if (verified && old.kind === "manual_remote") {
        sharingChoice = changes.allowConfigurationSnapshot;
        if (sharingChoice === undefined && verified.endpoint !== old.endpoint) sharingChoice = false;
      }
      const next: EngineConnectionRecord = {
        ...old,
        ...(verified ? { endpoint: verified.endpoint, product_auth_version: verified.product_auth_version, product_key_version: verified.product_key_version, engine_api_version: verified.engine_api_version, client_sdk_version: verified.client_sdk_version, principal_scope: verified.principal_scope, transport_key_revision: verified.transport_key_revision, endpoint_policy: verified.endpoint_policy, credential_ref: randomUUID() } : {}),
        name: changes.name ?? verified?.name ?? old.name,
        connection_revision: String(BigInt(old.connection_revision) + 1n),
        configuration_sharing_allowed: sharingChoice ?? old.configuration_sharing_allowed,
        local_device_allowed: old.local_device_allowed,
        updated_at: new Date().toISOString(),
      };
      if (verified) this.vault.save(next, verified.private_key_pem);
      this.db.prepare(`UPDATE engine_connections SET name=@name,endpoint=@endpoint,connection_revision=@connection_revision,product_auth_version=@product_auth_version,product_key_version=@product_key_version,engine_api_version=@engine_api_version,client_sdk_version=@client_sdk_version,principal_scope=@principal_scope,endpoint_policy=@endpoint_policy,transport_key_revision=@transport_key_revision,credential_ref=@credential_ref,updated_at=@updated_at WHERE connection_id=@connection_id AND owner_user_id=@owner_user_id`).run(next);
      if (sharingChoice !== undefined) this.writeSharing(owner, id, "configuration_snapshot", sharingChoice);
      return connectionDTO(next);
    })();
  }
  /**
   * Removing a connection is a user-level decision that must always be possible: the confirm copy
   * promises history is kept and never re-bound. Historical session bindings stay exactly as they
   * are so old sessions keep resolving their original engine; the row only stops being selectable.
   */
  remove(owner: string, id: string, expectedRevision: string): void {
    this.db.transaction(() => {
      const old = this.current(owner, id, expectedRevision);
      if (old.kind === "builtin_local") engineFailure("ENGINE_BUILTIN_PROTECTED", "The built-in local connection cannot be removed");
      this.db.prepare("UPDATE engine_connections SET state='removed',connection_revision=?,updated_at=? WHERE connection_id=? AND owner_user_id=?").run(String(BigInt(old.connection_revision) + 1n), new Date().toISOString(), id, owner);
    }).immediate();
  }
  allowsConfigurationSnapshot(owner: string, id: string): boolean {
    return this.readSharing(owner, id, "configuration_snapshot");
  }
  /** Whether the user lets this Engine use this computer as a device. The built-in Engine needs no grant. */
  allowsLocalDevice(owner: string, id: string): boolean {
    const kind = (this.db.prepare("SELECT kind FROM engine_connections WHERE owner_user_id=? AND connection_id=?").get(owner, id) as { kind: string } | undefined)?.kind;
    return kind === "builtin_local" || (kind === "manual_remote" && this.readSharing(owner, id, "local_device"));
  }
  /** Remote connections the user currently lets use this computer as a device. Drives which channels stay open. */
  localDeviceConnections(owner: string): EngineConnectionRecord[] {
    return this.list(owner).filter(record => record.state === "active" && record.kind === "manual_remote" && record.local_device_allowed)
      .map(record => this.connection(owner, record.connection_id)!);
  }
  private readSharing(owner: string, id: string, scope: SharingScope): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM engine_resource_sharing WHERE owner_user_id=? AND connection_id=? AND scope=?").get(owner, id, scope));
  }
  private writeSharing(owner: string, id: string, scope: SharingScope, allow: boolean): void {
    if (allow) {
      this.db.prepare(`INSERT INTO engine_resource_sharing(owner_user_id,connection_id,scope) VALUES (?,?,?)
        ON CONFLICT(owner_user_id,connection_id,scope) DO NOTHING`).run(owner, id, scope);
    } else {
      this.db.prepare("DELETE FROM engine_resource_sharing WHERE owner_user_id=? AND connection_id=? AND scope=?").run(owner, id, scope);
    }
  }
  setConfigurationSharing(owner: string, id: string, expectedRevision: string, allow: boolean): EngineConnectionDTO {
    return this.setSharing(owner, id, expectedRevision, "configuration_snapshot", allow);
  }
  /** Persist the user's choice independently of whether the current target can authenticate. */
  setLocalDeviceAllowed(owner: string, id: string, expectedRevision: string, allow: boolean): EngineConnectionDTO {
    return this.setSharing(owner, id, expectedRevision, "local_device", allow);
  }
  private setSharing(owner: string, id: string, expectedRevision: string, scope: SharingScope, allow: boolean): EngineConnectionDTO {
    return this.db.transaction(() => {
      const old = this.current(owner, id, expectedRevision);
      if (old.state !== "active") engineFailure("ENGINE_CONNECTION_REMOVED", "Engine connection has been removed");
      if (old.kind !== "manual_remote") engineFailure("ENGINE_BUILTIN_PROTECTED", "The built-in Engine reaches this computer directly and has no sharing switches", 400);
      if (scope === "configuration_snapshot" && allow && !old.credential_configured) engineFailure("ENGINE_CREDENTIAL_UNAVAILABLE", "Engine credential is unavailable", 503);
      this.writeSharing(owner, id, scope, allow);
      this.db.prepare("UPDATE engine_connections SET connection_revision=?,updated_at=? WHERE owner_user_id=? AND connection_id=?").run(String(BigInt(old.connection_revision) + 1n), new Date().toISOString(), owner, id);
      return connectionDTO(this.connection(owner, id)!);
    }).immediate();
  }
  ownsSession(owner: string, sessionId: string): boolean { return Boolean(this.db.prepare("SELECT 1 FROM sessions WHERE id=? AND owner_user_id=?").get(sessionId, owner)); }
  sessionArchived(owner: string, sessionId: string): boolean {
    return Boolean((this.db.prepare("SELECT archived FROM sessions WHERE id=? AND owner_user_id=?").get(sessionId, owner) as { archived: number } | undefined)?.archived);
  }
  session(owner: string, sessionId: string): EngineSessionBindingDTO | undefined {
    return this.db.prepare("SELECT b.* FROM engine_session_bindings b JOIN sessions s ON s.id=b.product_session_id AND s.owner_user_id=b.owner_user_id WHERE b.owner_user_id=? AND b.product_session_id=?").get(owner, sessionId) as EngineSessionBindingDTO | undefined;
  }
  sessionByEngineId(owner: string, connectionId: string, productId: string, engineSessionId: string): EngineSessionBindingDTO | undefined {
    return this.db.prepare("SELECT * FROM engine_session_bindings WHERE owner_user_id=? AND connection_id=? AND product_id=? AND engine_session_id=?").get(owner, connectionId, productId, engineSessionId) as EngineSessionBindingDTO | undefined;
  }
  bindSession(binding: EngineSessionBindingDTO): void {
    this.db.transaction(() => {
      if (!this.ownsSession(binding.owner_user_id, binding.product_session_id)) engineFailure("SESSION_NOT_FOUND", "Session not found", 404);
      const c = this.connection(binding.owner_user_id, binding.connection_id);
      if (!c || c.state !== "active" || c.product_id !== binding.product_id) engineFailure("ENGINE_BINDING_MISMATCH", "Session engine binding does not match the connection");
      requireRevision(binding.binding_revision);
      this.db.prepare(`INSERT INTO engine_session_bindings(product_session_id,owner_user_id,connection_id,product_id,engine_session_id,main_agent_id,binding_revision) VALUES (@product_session_id,@owner_user_id,@connection_id,@product_id,@engine_session_id,@main_agent_id,@binding_revision)`).run(binding);
    })();
  }
}
