import { X509Certificate } from "node:crypto";
import path from "node:path";
import { productConfig } from "../config";
import { getDb } from "../db";
import { httpDeviceToken } from "./device-headers";
import type { DeviceDetail } from "./device-resolver";
import { engineFailure } from "./engine/context";
import { normalizeDeviceTlsCa } from "./device-tls-config";
import { invalidArgument } from "./engine-errors";
import { EngineCredentialVault, hasSealedHttpDeviceToken, type HttpDeviceTokenBinding } from "./engine/credential-vault";
import { normalizeSshDeviceConfig, type SshDeviceConfig } from "./ssh-device-config";

function bindingFor(binding: HttpDeviceTokenBinding): HttpDeviceTokenBinding {
  return { ...binding, tlsCaPem: normalizeDeviceTlsCa(binding.tlsCaPem, binding.endpoint) };
}

export function prepareHttpDeviceToken({ token, ...binding }: HttpDeviceTokenBinding & { token: unknown }): string {
  if (typeof token !== "string" || !token || token.length > 8192 || /[^!-~]/.test(token)) {
    throw invalidArgument("Enter a valid Device Runtime access token", "DEVICE_TOKEN_INVALID");
  }
  return new EngineCredentialVault(getDb(), productConfig.dataRoot).sealHttpDeviceToken(bindingFor(binding), token);
}

/** The installer records completed installations independently of request replay metadata. */
export function isInstalledHttpsConfig(config: Record<string, unknown>): boolean {
  return config.https_installed === true;
}

/**
 * Installer-owned Runtime management fields. Ordinary create/update can neither supply them nor drop them:
 * `devices.ts` rejects a body that carries any of them and copies the saved values across an edit.
 * The Runtime identity and artifact facts are written by the Rust installer.
 */
export const httpsRuntimeConfigFields = ["https_runtime_mode", "https_install_root", "https_autostart",
  "https_runtime_implementation", "https_runtime_artifact_digest", "https_runtime_device_sha256",
  "https_runtime_protocol_version"] as const;

/**
 * Which program manages an installed HTTPS Runtime. Omitted for every installation made before the Rust
 * cutover and for a reused or reinstalled released Runtime; those keep the released Node management path.
 */
export type HttpsRuntimeImplementation = "rust";

/**
 * A saved Rust installation record, when the row carries one that is not damaged.
 *
 * THE THREE STATES. `undefined` is a released Node row: no Rust declaration at all. `null` is a damaged
 * declaration: the implementation is not `rust`, or a value the record carries that is malformed. Anything
 * else is a sound record, and each optional fact is present exactly when an installer wrote it.
 *
 * WHY AN ABSENT FACT IS NOT DAMAGE. Three installer generations are in use, each a prefix of the next. The
 * first recorded the archive digest alone. The second (`393cd52`) added the executable digest and paired the
 * Runtime by a contract digest. The third (`6827bdc`) replaced that contract digest with the protocol version
 * the Runtime speaks, and every upgrade since writes one. A record from an earlier generation is older, not
 * broken. Neither is a reason to refuse an action: the device locates the package it runs from its own
 * record, so an older Runtime and one whose record carries a malformed value are both upgraded the same way.
 * Reading "older" as "damaged" used to refuse those devices the one action that fixes them. The distinction
 * is kept because it is true — a malformed value is damage, since the installer never wrote one, and a value
 * that was simply not recorded yet is not — not because it decides anything. The retired contract digest is
 * not read at all.
 *
 * WHAT IS NEVER DONE. No absent fact is filled in with a guess. A protocol version is not made up for a
 * record that lacks one; a caller that needs a fact asks for it and treats its absence as its own state.
 */
export interface RustHttpsRuntimeConfig {
  implementation: "rust";
  /** The archive the device was installed from. Every Rust declaration has one. It names the package for a
   * management script's arguments, and is compared with nothing: the device finds the package it runs from
   * its own record. */
  artifactDigest: string;
  /** The executable inside that archive, as the installer hashed it. Recorded since `393cd52`. It is the
   * second of the two digests a management script takes as arguments, and is compared with nothing. */
  deviceSha256?: string;
  /** Recorded since Runtimes were paired by protocol version, and by every upgrade since. Its absence on a
   * record that carries the executable digest is what makes that Runtime incompatible, and the upgrade
   * supplies one. */
  protocolVersion?: number;
}

/**
 * Read the Rust installation record of a device row. The three states are those of `RustHttpsRuntimeConfig`.
 * A record that declares none of the Rust fields is a released Node row.
 */
export function readRustHttpsRuntimeConfig(config: Record<string, unknown>): RustHttpsRuntimeConfig | null | undefined {
  const declares = (field: typeof httpsRuntimeConfigFields[number]): boolean => Object.hasOwn(config, field);
  if (!declares("https_runtime_implementation") && !declares("https_runtime_artifact_digest")
      && !declares("https_runtime_device_sha256") && !declares("https_runtime_protocol_version")) return undefined;
  const { https_runtime_implementation: implementation, https_runtime_artifact_digest: artifactDigest,
    https_runtime_device_sha256: deviceSha256, https_runtime_protocol_version: protocolVersion } = config;
  const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  // What a Rust declaration must carry to name a package at all.
  if (implementation !== "rust" || !digest(artifactDigest)) return null;
  // What it carries only when a later installer wrote it. Absent is older; present and malformed is damaged.
  if (deviceSha256 !== undefined && !digest(deviceSha256)) return null;
  // A protocol version is a positive whole number; it is not a hash and is never formatted as one.
  if (protocolVersion !== undefined && (!Number.isInteger(protocolVersion) || (protocolVersion as number) < 1)) return null;
  return { implementation, artifactDigest,
    ...(deviceSha256 === undefined ? {} : { deviceSha256 }),
    ...(protocolVersion === undefined ? {} : { protocolVersion: protocolVersion as number }) };
}

/** The Anywhere installer issues exactly one self-signed CA per Runtime. */
export function installedHttpsCa(value: unknown, endpoint: string, requireCurrent: boolean) {
  const pem = normalizeDeviceTlsCa(value, endpoint);
  if (!pem || pem.indexOf("-----BEGIN CERTIFICATE-----", 1) !== -1) throw new Error("Expected one Runtime CA");
  const ca = new X509Certificate(pem);
  if (!ca.checkIssued(ca) || !ca.verify(ca.publicKey)) throw new Error("Expected a self-signed Runtime CA");
  if (requireCurrent && (Date.parse(ca.validFrom) > Date.now() || Date.parse(ca.validTo) <= Date.now())) {
    throw new Error("The Runtime CA is not currently valid");
  }
  return { pem, fingerprint: ca.fingerprint256 };
}

/** The installer and management commands share a canonical, absolute Linux path. */
export function isHttpsInstallRoot(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0") && Buffer.byteLength(value) <= 4095
    && path.posix.isAbsolute(value) && path.posix.resolve(value) === value;
}

export function readManualHttpsRuntimeConfig(config: Record<string, unknown>): { root: string; autostart: boolean } | undefined {
  const { https_runtime_mode: mode, https_install_root: root, https_autostart: autostart } = config;
  if (mode === "manual" && isHttpsInstallRoot(root) && typeof autostart === "boolean") return { root, autostart };
}

/** The Engine's HTTP expected identity is a bounded, exact, printable ASCII value. */
export function isHttpsRuntimeDeviceId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128 && !/[^!-~]/.test(value);
}

export function readHttpsRuntimeDeviceId(config: Record<string, unknown>, catalogueDeviceId: string): string | undefined {
  if (Object.hasOwn(config, "https_runtime_device_id")) {
    if (!isHttpsRuntimeDeviceId(config.https_runtime_device_id)) {
      engineFailure("DEVICE_SETTINGS_CHANGED", "The saved HTTPS Runtime identity is invalid");
    }
    return config.https_runtime_device_id;
  }
  return isInstalledHttpsConfig(config) ? catalogueDeviceId : undefined;
}

/** Read the installer-owned SSH address only when it carries a valid host pin. */
export function readHttpsInstallSsh(value: unknown): (SshDeviceConfig & { host_key_fingerprint: string }) | undefined {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, "port")) return undefined;
  try {
    const address = normalizeSshDeviceConfig(value, { stored: true });
    const { host_key_fingerprint } = address;
    if (host_key_fingerprint) return { ...address, host_key_fingerprint };
  } catch {
    // A malformed record must not advertise SSH management or make the catalogue unreadable.
    return undefined;
  }
}

export function isStoredHttpDeviceToken(headers: string): boolean {
  return hasSealedHttpDeviceToken(headers);
}

export function httpCredentialForDevice(detail: DeviceDetail): string | null {
  const row = detail.httpRow;
  if (row && hasSealedHttpDeviceToken(row.headers)) {
    const endpoints = detail.endpoints;
    if (!endpoints) engineFailure("DEVICE_TOKEN_UNAVAILABLE", "The saved device has no address", 503);
    const binding = bindingFor({ ...row, endpoint: endpoints.base_url, tlsCaPem: endpoints.tls_ca_pem });
    return new EngineCredentialVault(getDb(), productConfig.dataRoot).openHttpDeviceToken(binding, row.headers);
  }
  return httpDeviceToken(detail.endpoints?.headers, detail.device_id);
}

export function assertHttpDeviceCurrent(detail: DeviceDetail): void {
  if (detail.httpsRuntimeDeviceId !== undefined && !/^https:\/\//i.test(detail.endpoints?.base_url ?? "")) {
    engineFailure("DEVICE_TLS_HTTPS_REQUIRED", "The pinned Device Runtime requires HTTPS", 400);
  }
  const row = detail.httpRow;
  if (!row) return;
  const current = getDb().prepare(`SELECT config, headers, base_url FROM devices
    WHERE id=? AND owner_user_id=? AND device_id=? AND type='http' AND enabled=1`)
    .get(row.rowId, row.ownerUserId, detail.device_id) as { config: string; headers: string; base_url: string } | undefined;
  if (!current || current.config !== row.config || current.headers !== row.headers || current.base_url !== detail.endpoints?.base_url) {
    engineFailure("DEVICE_SETTINGS_CHANGED", "The HTTP device settings changed during this request");
  }
}

/** For settings writes, bind new HTTPS credentials to both the URL and its trust roots. */
export function deviceHttpHeaders(binding: HttpDeviceTokenBinding, deviceId: string, body: Record<string, unknown>, previous?: {
  endpoint: string;
  tlsCaPem?: string;
  headers: string;
}): string {
  const hasToken = Object.hasOwn(body, "device_token"), hasHeaders = Object.hasOwn(body, "headers");
  if (hasToken && hasHeaders) throw invalidArgument("Supply either the access token or the connection headers");
  if (hasToken) {
    if (!/^https:\/\//i.test(binding.endpoint)) {
      throw invalidArgument("Use an HTTPS address with a device access token", "DEVICE_TLS_HTTPS_REQUIRED");
    }
    return prepareHttpDeviceToken({ ...binding, token: body.device_token });
  }
  if (hasHeaders) {
    const token = httpDeviceToken(body.headers, deviceId);
    if (token && /^https:\/\//i.test(binding.endpoint)) return prepareHttpDeviceToken({ ...binding, token });
    return JSON.stringify(body.headers ?? {});
  }
  if (!previous) return "{}";
  const containsToken = isStoredHttpDeviceToken(previous.headers)
    || Boolean(httpDeviceToken(JSON.parse(previous.headers || "{}"), deviceId));
  if (containsToken && (previous.endpoint !== binding.endpoint || previous.tlsCaPem !== binding.tlsCaPem)) {
    throw invalidArgument("Enter the device token for the new HTTPS address or CA", "DEVICE_TOKEN_REQUIRED");
  }
  return previous.headers;
}
