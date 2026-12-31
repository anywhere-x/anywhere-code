import { secureWindowsStorage } from "@anywhere-code/local-engine-identity";
import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { WsDeviceConfig } from "../../../../contracts/device-catalog";
import { engineFailure, type EngineConnectionRecord } from "./context";

type Identity = Pick<EngineConnectionRecord, "credential_ref" | "owner_user_id" | "connection_id" | "product_id" | "product_auth_version" | "product_key_version" | "principal_scope" | "engine_subject">;
function aad(identity: Identity): Buffer {
  return Buffer.from(JSON.stringify(["engine-product-credential/v2", identity.owner_user_id, identity.connection_id, identity.product_id, identity.product_auth_version, identity.product_key_version, identity.principal_scope, identity.engine_subject, identity.credential_ref]));
}
/** Independent purpose key; mirrors the environment vault's atomic publish and missing-key refusal. */
function loadKey(root: string, hasSecrets: () => boolean, windowsAcl: { stamp?: string }): Buffer {
  const directory = path.join(root, "secrets"), target = path.join(directory, "engine-credentials.key");
  const unavailable = () => engineFailure("ENGINE_CREDENTIAL_KEY_UNAVAILABLE", "Engine credential encryption key is unavailable", 503);
  const read = () => {
    if (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink()) return unavailable();
    if (!fs.lstatSync(target).isFile()) return unavailable();
    const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      if (!fs.fstatSync(fd).isFile()) return unavailable();
      if (process.platform === "win32") {
        // Cache only the expensive ACL check. Always open and read the current key,
        // including after deletion, replacement or a change of directory.
        const stamp = () => {
          const dir = fs.lstatSync(directory, { bigint: true });
          const file = fs.fstatSync(fd, { bigint: true });
          return [dir.dev, dir.ino, dir.ctimeNs, file.dev, file.ino, file.ctimeNs, file.mtimeNs].join(":");
        };
        if (windowsAcl.stamp !== stamp()) {
          secureWindowsStorage(directory, target);
          windowsAcl.stamp = stamp();
        }
      }
      const key = fs.readFileSync(fd); if (key.length !== 32) return unavailable();
      if (process.platform !== "win32") { fs.chmodSync(directory, 0o700); fs.fchmodSync(fd, 0o600); }
      return key;
    } finally { fs.closeSync(fd); }
  };
  try { return read(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unavailable(); }
  if (hasSecrets()) return unavailable();
  let temporary: string | undefined;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(directory).isSymbolicLink()) return unavailable();
    if (process.platform !== "win32") fs.chmodSync(directory, 0o700);
    temporary = path.join(directory, `.engine-credentials-${randomUUID()}.tmp`);
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      if (process.platform === "win32") secureWindowsStorage(directory, temporary);
      fs.writeFileSync(fd, randomBytes(32));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    try { fs.linkSync(temporary, target); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (process.platform !== "win32") {
      const dirFd = fs.openSync(directory, fs.constants.O_RDONLY);
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    }
    return read();
  } catch { return unavailable(); }
  finally { if (temporary) { try { fs.unlinkSync(temporary); } catch { /* our losing temporary key only */ } } }
}
export interface LocalRegistration {
  connectionId: string;
  productId: string;
  privateKeyPem?: string;
}
export interface ReverseDeviceBinding {
  ownerUserId: string;
  connectionId: string;
  productId: string;
  deviceRef: string;
  engineUrl: string;
}
export interface ReverseDeviceCredential {
  deviceId: string;
  credential: string;
  endpoint?: string;
}
function reverseBindingValues(binding: ReverseDeviceBinding): string[] {
  const values = [binding.ownerUserId, binding.connectionId, binding.productId, binding.deviceRef, binding.engineUrl];
  if (values.some(value => typeof value !== "string" || !value.trim())) engineFailure("ENGINE_DEVICE_BINDING_REQUIRED", "An explicit reverse device binding is required", 400);
  return values;
}
function reverseAad(binding: ReverseDeviceBinding, deviceId: string): Buffer {
  return Buffer.from(JSON.stringify(["engine-reverse-device-credential/v1", ...reverseBindingValues(binding), deviceId]));
}
/** WS catalogue credentials occupy devices.headers with their own authenticated purpose. */
const NO_WS_DEVICE_TOKEN = "{}";
export function hasWsDeviceToken(headers: unknown): headers is string {
  return typeof headers === "string" && headers.length > 0 && headers !== NO_WS_DEVICE_TOKEN;
}
export interface WsDeviceTokenBinding {
  ownerUserId: string;
  rowId: string;
  target: WsDeviceConfig;
}
function wsTokenAad({ ownerUserId, rowId, target }: WsDeviceTokenBinding): Buffer {
  return Buffer.from(JSON.stringify(["ws-device-token/v1", ownerUserId, rowId,
    target.endpoint, target.engine_url, target.product_id]));
}

const HTTP_DEVICE_TOKEN_PURPOSE = "http-device-token/v1";
export interface HttpDeviceTokenBinding {
  ownerUserId: string;
  rowId: string;
  endpoint: string;
  tlsCaPem?: string;
}
function httpDeviceTokenAad({ ownerUserId, rowId, endpoint, tlsCaPem }: HttpDeviceTokenBinding): Buffer {
  return Buffer.from(JSON.stringify([HTTP_DEVICE_TOKEN_PURPOSE, ownerUserId, rowId, endpoint, tlsCaPem ?? null]));
}
/** Distinguish sealed credentials from historical manually configured HTTP headers. */
export function hasSealedHttpDeviceToken(headers: unknown): headers is string {
  if (typeof headers !== "string") return false;
  try { return JSON.parse(headers)?.purpose === HTTP_DEVICE_TOKEN_PURPOSE; }
  catch { return false; }
}

export function isReverseDeviceEndpoint(value: unknown): value is string {
  return typeof value === "string" && /^dep_[A-Za-z0-9_-]{32,128}$/.test(value);
}

export class EngineCredentialVault {
  private readonly windowsAcl: { stamp?: string } = {};
  constructor(private readonly db: Database.Database, private readonly dataRoot: string) {}
  private key(): Buffer {
    return loadKey(this.dataRoot, () => Boolean(this.db.prepare(`SELECT 1 FROM engine_credential_vault
      UNION ALL SELECT 1 FROM engine_local_registrations WHERE sealed_json IS NOT NULL
      UNION ALL SELECT 1 FROM engine_reverse_devices
      UNION ALL SELECT 1 FROM devices WHERE type = 'ws' AND headers <> ?
      UNION ALL SELECT 1 FROM devices WHERE type = 'http'
        AND json_extract(CASE WHEN json_valid(headers) THEN headers ELSE '{}' END, '$.purpose') = ?
      LIMIT 1`).get(NO_WS_DEVICE_TOKEN, HTTP_DEVICE_TOKEN_PURPOSE)), this.windowsAcl);
  }
  sealWsDeviceToken(binding: WsDeviceTokenBinding, token: string): string {
    if (!token.trim()) engineFailure("WS_DEVICE_TOKEN_REQUIRED", "A WebSocket device token is required", 400);
    return this.seal(token, wsTokenAad(binding));
  }
  openWsDeviceToken(binding: WsDeviceTokenBinding, sealed: string): string {
    if (!hasWsDeviceToken(sealed)) engineFailure("WS_DEVICE_TOKEN_UNAVAILABLE", "The WebSocket device token is not configured", 409);
    try { return this.open(sealed, wsTokenAad(binding)); }
    catch { return engineFailure("WS_DEVICE_TOKEN_UNAVAILABLE", "The saved WebSocket device token cannot be opened", 503); }
  }
  sealHttpDeviceToken(binding: HttpDeviceTokenBinding, token: string): string {
    return this.seal(token, httpDeviceTokenAad(binding), HTTP_DEVICE_TOKEN_PURPOSE);
  }
  openHttpDeviceToken(binding: HttpDeviceTokenBinding, sealed: string): string {
    try { return this.open(sealed, httpDeviceTokenAad(binding)); }
    catch { return engineFailure("DEVICE_TOKEN_UNAVAILABLE", "The saved device token cannot be opened", 503); }
  }
  private assertReverseDeviceSchema(): void {
    // A version stamp alone cannot prove that the required table exists.
    const present = this.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'engine_reverse_devices'").get();
    if (!present) engineFailure("PRODUCT_DB_SCHEMA_MISMATCH", "The product database does not match the current schema", 503);
  }
  /** Trusted host only. Catalogue references never double as physical identity or operation credentials. */
  reserveReverseDevice(binding: ReverseDeviceBinding): ReverseDeviceCredential {
    const values = reverseBindingValues(binding);
    return this.db.transaction(() => {
      this.assertReverseDeviceSchema();
      let row = this.db.prepare("SELECT device_id,endpoint,sealed_json FROM engine_reverse_devices WHERE owner_user_id=? AND connection_id=? AND product_id=? AND device_ref=? AND engine_url=?").get(...values) as { device_id: string; endpoint: string | null; sealed_json: string } | undefined;
      if (!row) {
        const deviceId = `product-device-${randomUUID()}`, credential = randomBytes(32).toString("base64url");
        const sealed = this.seal(credential, reverseAad(binding, deviceId)), now = new Date().toISOString();
        this.db.prepare("INSERT INTO engine_reverse_devices(owner_user_id,connection_id,product_id,device_ref,engine_url,device_id,sealed_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)").run(...values, deviceId, sealed, now, now);
        row = { device_id: deviceId, endpoint: null, sealed_json: sealed };
      }
      return { deviceId: row.device_id, credential: this.open(row.sealed_json, reverseAad(binding, row.device_id)), ...(row.endpoint === null ? {} : { endpoint: row.endpoint }) };
    })();
  }
  /** Read an already registered endpoint without reserving or exposing unregistered credentials. */
  readRegisteredReverseDevice(binding: ReverseDeviceBinding): (ReverseDeviceCredential & { endpoint: string }) | undefined {
    const values = reverseBindingValues(binding);
    this.assertReverseDeviceSchema();
    const row = this.db.prepare(`SELECT device_id,endpoint,sealed_json FROM engine_reverse_devices
      WHERE owner_user_id=? AND connection_id=? AND product_id=? AND device_ref=? AND engine_url=? AND endpoint IS NOT NULL`)
      .get(...values) as { device_id: string; endpoint: string; sealed_json: string } | undefined;
    if (!row) return undefined;
    if (!isReverseDeviceEndpoint(row.endpoint)) engineFailure("ENGINE_DEVICE_ENDPOINT_INVALID", "The saved device endpoint is invalid", 503);
    return { deviceId: row.device_id, endpoint: row.endpoint, credential: this.open(row.sealed_json, reverseAad(binding, row.device_id)) };
  }
  saveReverseDeviceEndpoint(binding: ReverseDeviceBinding, deviceId: string, endpoint: string): void {
    if (!isReverseDeviceEndpoint(endpoint)) engineFailure("ENGINE_DEVICE_ENDPOINT_INVALID", "Engine returned an invalid device endpoint", 502);
    const values = reverseBindingValues(binding);
    this.assertReverseDeviceSchema();
    const result = this.db.prepare(`UPDATE engine_reverse_devices SET endpoint=?,updated_at=?
      WHERE owner_user_id=? AND connection_id=? AND product_id=? AND device_ref=? AND engine_url=? AND device_id=?
        AND (endpoint IS NULL OR endpoint=?)`).run(endpoint, new Date().toISOString(), ...values, deviceId, endpoint);
    if (!result.changes) engineFailure("ENGINE_DEVICE_IDENTITY_MISMATCH", "Reverse device binding changed during connection");
  }
  private sealPrivateKey(privateKey: string, additionalData: Buffer): string {
    if (!privateKey.trim()) engineFailure("ENGINE_PRIVATE_KEY_REQUIRED", "A private key is required", 400);
    return this.seal(privateKey, additionalData);
  }
  private seal(secret: string, additionalData: Buffer, purpose?: string): string {
    const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.key(), nonce);
    cipher.setAAD(additionalData);
    const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return JSON.stringify({ version: 2, ...(purpose ? { purpose } : {}), nonce: nonce.toString("base64"),
      ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64") });
  }
  private open(value: string, additionalData: Buffer): string {
    const key = this.key();
    try {
      const sealed = JSON.parse(value);
      if (sealed.version !== 2) throw new Error();
      const nonce = Buffer.from(sealed.nonce, "base64"), tag = Buffer.from(sealed.tag, "base64");
      if (nonce.length !== 12 || tag.length !== 16) throw new Error();
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(additionalData); decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64")), decipher.final()]).toString("utf8");
    } catch { return engineFailure("ENGINE_CREDENTIAL_UNAVAILABLE", "Engine credential cannot be decrypted; explicit offline recovery is required", 503); }
  }
  save(identity: Identity, privateKey: string): void {
    const sealed = this.sealPrivateKey(privateKey, aad(identity));
    this.db.prepare(`INSERT INTO engine_credential_vault (credential_ref,owner_user_id,connection_id,product_id,product_auth_version,product_key_version,principal_scope,sealed_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)`).run(identity.credential_ref, identity.owner_user_id, identity.connection_id, identity.product_id, identity.product_auth_version, identity.product_key_version, identity.principal_scope, sealed, new Date().toISOString());
  }
  reserveLocalRegistration(owner: string): LocalRegistration {
    this.db.prepare("INSERT OR IGNORE INTO engine_local_registrations(owner_user_id,connection_id,product_id) VALUES (?,?,?)").run(owner, randomUUID(), randomUUID());
    return this.readLocalRegistration(owner)!;
  }
  saveLocalRegistration(owner: string, connectionId: string, productId: string, privateKey: string): void {
    const sealed = this.sealPrivateKey(privateKey, Buffer.from(JSON.stringify(["engine-local-registration/v2", owner, connectionId, productId])));
    const result = this.db.prepare("UPDATE engine_local_registrations SET sealed_json=? WHERE owner_user_id=? AND connection_id=? AND product_id=? AND sealed_json IS NULL").run(sealed, owner, connectionId, productId);
    if (!result.changes) engineFailure("ENGINE_LOCAL_REGISTRATION_CONFLICT", "Local product registration changed concurrently");
  }
  readLocalRegistration(owner: string): LocalRegistration | undefined {
    const row = this.db.prepare("SELECT connection_id,product_id,sealed_json FROM engine_local_registrations WHERE owner_user_id=?").get(owner) as { connection_id: string; product_id: string; sealed_json: string | null } | undefined;
    if (!row) return undefined;
    return { connectionId: row.connection_id, productId: row.product_id, ...(row.sealed_json === null ? {} : { privateKeyPem: this.open(row.sealed_json, Buffer.from(JSON.stringify(["engine-local-registration/v2", owner, row.connection_id, row.product_id]))) }) };
  }
  read(identity: Identity): string {
    const row = this.db.prepare("SELECT sealed_json FROM engine_credential_vault WHERE credential_ref=? AND owner_user_id=? AND connection_id=? AND product_id=? AND product_auth_version=? AND product_key_version=? AND principal_scope=?").get(identity.credential_ref, identity.owner_user_id, identity.connection_id, identity.product_id, identity.product_auth_version, identity.product_key_version, identity.principal_scope) as { sealed_json: string } | undefined;
    if (!row) engineFailure("ENGINE_CREDENTIAL_UNAVAILABLE", "Engine credential is unavailable", 503);
    return this.open(row.sealed_json, aad(identity));
  }
}
