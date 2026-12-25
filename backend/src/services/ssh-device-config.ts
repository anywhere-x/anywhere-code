import { isIP } from "node:net";

export interface SshDeviceAddress {
  host: string;
  port: number;
  username: string;
}

export interface SshDeviceConfig extends SshDeviceAddress {
  /** Internal trust record. Not accepted from settings requests or exposed in their responses. */
  host_key_fingerprint?: string;
}

export function publicSshDeviceAddress(config: SshDeviceConfig): SshDeviceAddress {
  const { host, port, username } = config;
  return { host, port, username };
}

/**
 * A refusal a caller can branch on.
 *
 * `detail` carries what the remote said when it refused, in its own words. It is for showing beside the
 * message, never for branching: the code is the one thing a caller keys on, and the detail may change with the
 * command or its version. It is absent when the remote said nothing.
 */
export function sshDeviceError(code: string, message: string, status = 503, retryable = false, detail?: string): never {
  throw Object.assign(new Error(message), { code, status, retryable, ...(detail ? { detail } : {}) });
}

export function normalizeSshDeviceConfig(input: unknown, { stored = false } = {}): SshDeviceConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return sshDeviceError("INVALID_ARGUMENT", "SSH connection settings are required", 400);
  }
  const { host, port = 22, username, ...rest } = input as Record<string, unknown>;
  const validHost = typeof host === "string" && host.length <= 253 && (
    isIP(host) || host.split(".").every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))
  );
  const pin = stored ? rest.host_key_fingerprint : undefined;
  if (stored) delete rest.host_key_fingerprint;
  if (!validHost || typeof host !== "string" || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535
    || typeof username !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(username)
    || (pin !== undefined && (typeof pin !== "string" || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(pin)))
    || Object.keys(rest).length) {
    return sshDeviceError("INVALID_ARGUMENT", "Enter a valid SSH host, port and user", 400);
  }
  return { host: host.toLowerCase(), port, username, ...(typeof pin === "string" ? { host_key_fingerprint: pin } : {}) };
}
