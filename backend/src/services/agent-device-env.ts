import type { EnvironmentRequest } from "../../../contracts/product-tools";
import type Database from "better-sqlite3";
import { getDb } from "../db";
import { productConfig } from "../config";
import { catalogueDevices, requireDeviceForEngine, type DeviceDetail } from "./device-resolver";
import { sealSecret } from "./engine/seal";
import { decryptEnvironmentValue, encryptEnvironmentValue, loadEnvironmentKey, type StoredEnvSecret, type EnvSecretIdentity } from "./session-device-env-crypto";

export const AGENT_ENV_LIMITS = Object.freeze({ keys: 256, nameBytes: 256, valueBytes: 64 * 1024, totalBytes: 1024 * 1024 });
type Scope = "public" | "device";
type Plain = { secret: false; value: string };
type Stored = Record<string, Plain | StoredEnvSecret>;
type PublicEnv = Record<string, { secret: false; value: string } | { secret: true; has_value: true }>;
export interface AgentDeviceEnvironments { public_env: PublicEnv; devices: Array<{ device_id: string; env: PublicEnv }> }
export interface AgentDeviceEnvironmentWrite { scope: Scope; device_id?: string; env: unknown }
/** A Device's script environment as plain values, ready for one terminal launch. */
export type TerminalEnvironment = Record<string, string>;
export interface AgentDeviceEnvironmentDependencies {
  db: () => Database.Database;
  dataRoot: () => string;
  resolveDevice: (id: string, owner: string) => DeviceDetail;
  catalogue: (owner: string) => Array<Record<string, unknown>>;
  seal: (value: string) => Promise<{ $enc: string }>;
}
function invalid(message: string): Error { return Object.assign(new Error(message), { status: 400, code: "INVALID_ARGUMENT", retryable: false }); }
function unavailable(): Error { return Object.assign(new Error("Stored Agent environment is unavailable"), { status: 503, code: "ENV_SECRET_UNAVAILABLE", retryable: false }); }
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value));
}
function validName(name: string): boolean { return !!name && name !== "$enc" && name !== "$secret" && !/[=\0]/.test(name) && Buffer.byteLength(name) <= AGENT_ENV_LIMITS.nameBytes; }
// Agent execution on a selected WS device can receive this dictionary through its Engine context.
function supportsAgentEnvironment(type: unknown): boolean { return type === "local" || type === "http" || type === "ssh" || type === "ws"; }
function parseStored(text: string): Stored {
  try {
    const value: unknown = JSON.parse(text);
    if (!object(value) || Object.keys(value).length > AGENT_ENV_LIMITS.keys) throw unavailable();
    const result: Stored = Object.create(null);
    for (const [name, item] of Object.entries(value)) {
      if (!validName(name) || !object(item)) throw unavailable();
      if (item.secret === false) {
        if (Object.keys(item).length !== 2 || typeof item.value !== "string" || item.value.includes("\0") || Buffer.byteLength(item.value) > AGENT_ENV_LIMITS.valueBytes) throw unavailable();
      } else if (item.secret === true) {
        if (Object.keys(item).length !== 5 || item.version !== 1 || typeof item.nonce !== "string" || !/^[A-Za-z0-9+/]{16}$/.test(item.nonce) || typeof item.tag !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(item.tag) || typeof item.ciphertext !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(item.ciphertext)) throw unavailable();
      } else throw unavailable();
      result[name] = item as unknown as Plain | StoredEnvSecret;
    }
    return result;
  } catch { throw unavailable(); }
}

/** Owner-level product settings. Each Agent request takes a fresh merged snapshot; no session state is read here. */
export function createAgentDeviceEnvironmentService(deps: AgentDeviceEnvironmentDependencies) {
  function readStored(owner: string, scope: Scope, device = ""): Stored {
    const row = scope === "public"
      ? deps.db().prepare("SELECT public_env_json AS env_json FROM agent_exec_env_settings WHERE owner_user_id = ?").get(owner)
      : deps.db().prepare("SELECT env_json FROM device_exec_env WHERE owner_user_id = ? AND device_id = ?").get(owner, device);
    return row ? parseStored((row as { env_json: string }).env_json) : Object.create(null);
  }
  function hasSecrets(): boolean {
    const rows = deps.db().prepare("SELECT public_env_json AS env_json FROM agent_exec_env_settings UNION ALL SELECT env_json FROM device_exec_env UNION ALL SELECT env_json FROM session_device_exec_env").all() as { env_json: string }[];
    // Legacy ciphertext must also prevent regenerating a missing key, without promoting its scope or decrypting it.
    return rows.some(row => {
      try { const env: unknown = JSON.parse(row.env_json); if (!object(env)) throw unavailable(); return Object.values(env).some(item => object(item) && item.secret === true); }
      catch { throw unavailable(); }
    });
  }
  function key(): Buffer { return loadEnvironmentKey(deps.dataRoot(), hasSecrets); }
  function identity(owner: string, scope: Scope, device: string, name: string): EnvSecretIdentity { return { owner, scope, device: scope === "public" ? "" : device, name }; }
  function decode(item: Plain | StoredEnvSecret, owner: string, scope: Scope, device: string, name: string): string {
    return item.secret ? decryptEnvironmentValue(item, identity(owner, scope, device, name), key()) : item.value;
  }
  function masked(env: Stored): PublicEnv {
    const output: PublicEnv = Object.create(null);
    for (const [name, item] of Object.entries(env)) output[name] = item.secret ? { secret: true, has_value: true } : { secret: false, value: item.value };
    return output;
  }
  function windows(detail: DeviceDetail): boolean {
    const os = (detail as DeviceDetail & { os?: string }).os || detail.config?.os;
    return os === "windows" || os === "win32" || (detail.type === "local" && process.platform === "win32");
  }
  function validateNames(env: Stored, detail: DeviceDetail): void {
    const names = Object.keys(env);
    if (windows(detail) && new Set(names.map(name => name.toUpperCase())).size !== names.length) throw invalid("Environment names collide on Windows");
  }
  function catalogueDetail(owner: string, device: string): DeviceDetail {
    const row = deps.catalogue(owner).find(item => String(item.device_id || "") === device);
    if (!row) return deps.resolveDevice(device, owner);
    if (row.type === undefined) return deps.resolveDevice(device, owner);
    if (!supportsAgentEnvironment(row.type)) throw invalid("Device is not available in the device catalogue");
    const config = object(row.config) ? row.config : {};
    return { device_id: device, name: String(row.name || device), description: String(row.description || ""), type: String(row.type), config };
  }
  function getAgentDeviceEnvironments(owner: string, selected?: ReadonlySet<string>): AgentDeviceEnvironments {
    return { public_env: masked(readStored(owner, "public")), devices: deps.catalogue(owner).flatMap(row => {
      const id = String(row.device_id || "");
      if (!id || (selected && !selected.has(id)) || (row.type !== undefined && !supportsAgentEnvironment(row.type))) return [];
      return [{ device_id: id, env: masked(readStored(owner, "device", id)) }];
    }) };
  }
  function prepareReplacement(owner: string, request: AgentDeviceEnvironmentWrite) {
    if (!object(request) || (request.scope !== "public" && request.scope !== "device")) throw invalid("scope must be public or device");
    const scope = request.scope;
    const device = scope === "device" && typeof request.device_id === "string" ? request.device_id.trim() : "";
    if (scope === "device" && !device) throw invalid("device_id is required for device scope");
    if (scope === "public" && request.device_id !== undefined) throw invalid("public scope does not accept device_id");
    const detail = scope === "device" ? catalogueDetail(owner, device) : undefined;
    if (!object(request.env)) throw invalid("env must be an object");
    const names = Object.keys(request.env);
    if (names.length > AGENT_ENV_LIMITS.keys) throw invalid("env exceeds the 256-variable limit");
    const previous = readStored(owner, scope, device);
    const next: Stored = Object.create(null);
    let total = 0;
    for (const name of names) {
      if (!validName(name)) throw invalid("Invalid environment variable name");
      const value = request.env[name];
      let plain: string; let secret = false;
      if (typeof value === "string") plain = value;
      else if (object(value) && value.keep === true && Object.keys(value).length === 1) {
        if (!Object.hasOwn(previous, name)) throw invalid("Cannot preserve an environment variable that does not exist in this scope");
        next[name] = previous[name]; secret = next[name].secret;
        plain = decode(next[name], owner, scope, device, name);
      } else if (object(value) && value.secret === true && typeof value.value === "string" && Object.keys(value).length === 2) { plain = value.value; secret = true; }
      else throw invalid("Environment values must be strings, explicit secrets or keep markers");
      if (plain.includes("\0") || Buffer.byteLength(plain) > AGENT_ENV_LIMITS.valueBytes) throw invalid("Environment value exceeds limits or contains NUL");
      total += Buffer.byteLength(name) + Buffer.byteLength(plain);
      if (total > AGENT_ENV_LIMITS.totalBytes) throw invalid("env exceeds the 1 MiB limit");
      if (!Object.hasOwn(next, name)) next[name] = secret ? encryptEnvironmentValue(plain, identity(owner, scope, device, name), key()) : { secret: false, value: plain };
    }
    if (detail) validateNames(next, detail);
    return { scope, device, next, previous };
  }
  function persist(owner: string, { scope, device, next }: ReturnType<typeof prepareReplacement>) {
    const db = deps.db(); const stamp = new Date().toISOString();
    if (scope === "public") db.prepare("INSERT INTO agent_exec_env_settings (owner_user_id, public_env_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(owner_user_id) DO UPDATE SET public_env_json=excluded.public_env_json, updated_at=excluded.updated_at").run(owner, JSON.stringify(next), stamp);
    else if (!Object.keys(next).length) db.prepare("DELETE FROM device_exec_env WHERE owner_user_id=? AND device_id=?").run(owner, device);
    else db.prepare("INSERT INTO device_exec_env (owner_user_id, device_id, env_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(owner_user_id,device_id) DO UPDATE SET env_json=excluded.env_json, updated_at=excluded.updated_at").run(owner, device, JSON.stringify(next), stamp);
  }
  function replaceAgentDeviceEnvironment(owner: string, request: AgentDeviceEnvironmentWrite): void {
    persist(owner, prepareReplacement(owner, request));
  }
  // Seal and validate the whole merged snapshot before publishing any settings change.
  async function prepareEnvironmentEdit(owner: string, request: EnvironmentRequest, values: unknown, deviceIds: string[]) {
    if (!object(values) || Object.keys(values).length !== request.keys.length || !request.keys.every(name =>
      Object.hasOwn(values, name) && typeof values[name] === "string" && values[name].length > 0)) throw invalid("Expected exactly the requested environment values");
    const env: Record<string, unknown> = Object.create(null);
    for (const name of Object.keys(readStored(owner, request.scope, request.device_id))) env[name] = { keep: true };
    for (const name of request.keys) env[name] = { secret: true, value: values[name] };
    const edit = prepareReplacement(owner, { scope: request.scope, device_id: request.device_id, env });
    const environments = await sealSnapshot(owner, deviceIds, edit);
    return { environments, save: () => deps.db().transaction(() => {
      if (JSON.stringify(readStored(owner, edit.scope, edit.device)) !== JSON.stringify(edit.previous)) {
        throw invalid("Environment settings changed during confirmation");
      }
      persist(owner, edit);
    }).immediate() };
  }
  function sealAgentDeviceEnvironments(owner: string, deviceIds: string[]) {
    return sealSnapshot(owner, deviceIds);
  }
  async function sealSnapshot(owner: string, deviceIds: string[], edit?: ReturnType<typeof prepareReplacement>): Promise<Record<string, { env: Record<string, string | { $enc: string }> }>> {
    const common = edit?.scope === "public" ? edit.next : readStored(owner, "public");
    const output: Record<string, { env: Record<string, string | { $enc: string }> }> = Object.create(null);
    // Capture every selected device's stored rows synchronously before sealing can yield to another settings edit.
    const snapshots = [...new Set(deviceIds)].map(device => {
      const detail = deps.resolveDevice(device, owner);
      const specific = edit?.scope === "device" && edit.device === device ? edit.next : readStored(owner, "device", device);
      validateNames(common, detail); validateNames(specific, detail);
      const merged = new Map<string, { name: string; item: Plain | StoredEnvSecret; scope: Scope }>();
      for (const [name, item] of Object.entries(common)) merged.set(windows(detail) ? name.toUpperCase() : name, { name, item, scope: "public" });
      for (const [name, item] of Object.entries(specific)) merged.set(windows(detail) ? name.toUpperCase() : name, { name, item, scope: "device" });
      return { device, values: [...merged.values()] };
    });
    for (const { device, values } of snapshots) {
      if (!values.length) continue;
      if (values.length > AGENT_ENV_LIMITS.keys) throw invalid("Merged environment exceeds the 256-variable limit");
      const env: Record<string, string | { $enc: string }> = Object.create(null); let total = 0;
      for (const { name, item, scope } of values) {
        const plain = decode(item, owner, scope, device, name);
        total += Buffer.byteLength(name) + Buffer.byteLength(plain);
        if (total > AGENT_ENV_LIMITS.totalBytes) throw invalid("Merged environment exceeds the 1 MiB limit");
        env[name] = item.secret ? await deps.seal(plain) : plain;
      }
      output[device] = { env };
    }
    return output;
  }
  /** The merged table for one Device, decrypted for the terminal that is about to start.
   * Product decision: an interactive terminal inherits the configured script environment,
   * the same table an Agent script on that Device gets (device scope over public scope),
   * and the settings are its only source. Values exist only for this launch and are never
   * returned by a read API. Returns `undefined` when nothing is configured, so the caller
   * sends no `env` at all. */
  function terminalEnvironment(owner: string, device: string): TerminalEnvironment | undefined {
    const detail = deps.resolveDevice(device, owner);
    const common = readStored(owner, "public");
    const specific = readStored(owner, "device", device);
    validateNames(common, detail); validateNames(specific, detail);
    const merged = new Map<string, { name: string; item: Plain | StoredEnvSecret; scope: Scope }>();
    for (const [name, item] of Object.entries(common)) merged.set(windows(detail) ? name.toUpperCase() : name, { name, item, scope: "public" });
    for (const [name, item] of Object.entries(specific)) merged.set(windows(detail) ? name.toUpperCase() : name, { name, item, scope: "device" });
    if (!merged.size) return undefined;
    if (merged.size > AGENT_ENV_LIMITS.keys) throw invalid("Merged environment exceeds the 256-variable limit");
    const env: TerminalEnvironment = Object.create(null);
    let total = 0;
    for (const { name, item, scope } of merged.values()) {
      const plain = decode(item, owner, scope, device, name);
      total += Buffer.byteLength(name) + Buffer.byteLength(plain);
      if (total > AGENT_ENV_LIMITS.totalBytes) throw invalid("Merged environment exceeds the 1 MiB limit");
      env[name] = plain;
    }
    return env;
  }
  return { getAgentDeviceEnvironments, replaceAgentDeviceEnvironment, prepareEnvironmentEdit, sealAgentDeviceEnvironments,
    terminalEnvironment };
}
const service = createAgentDeviceEnvironmentService({ db: getDb, dataRoot: () => productConfig.dataRoot,
  resolveDevice: requireDeviceForEngine, catalogue: catalogueDevices, seal: sealSecret });
export const { getAgentDeviceEnvironments, replaceAgentDeviceEnvironment, prepareEnvironmentEdit, sealAgentDeviceEnvironments,
  terminalEnvironment } = service;
