import { isIP } from "node:net";
import { normalizeSshRootConfig } from "./device-data-root";
import { sshDeviceError } from "./ssh-device-config";

export const sshDeviceSystemPath = "/usr/sbin:/usr/bin:/sbin:/bin";

export function normalizeHttpsEndpointHost(input: unknown): string | undefined {
  if (typeof input !== "string" || !input.length || input.length > 253 || input.includes("%")) return;
  let host = input.toLowerCase();
  const ip = isIP(host);
  if (ip === 6) host = new URL("https://[" + host + "]").hostname.slice(1, -1);
  if (host === "::" || host === "0.0.0.0") return;
  if (!ip && (!host.split(".").every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))
    || URL.parse("https://" + host)?.hostname !== host)) return;
  return host;
}

export interface SshHttpsRuntimeConfiguration {
  deviceId: string;
  endpointHost: string;
  port: number;
  root: string;
}

export function normalizeSshHttpsRuntimeConfiguration(input: SshHttpsRuntimeConfiguration): SshHttpsRuntimeConfiguration {
  const invalid = () => sshDeviceError("INVALID_ARGUMENT", "Enter a valid device identity, HTTPS host, port and Linux data root", 400);
  if (!input || typeof input !== "object") return invalid();
  const { deviceId, port, root } = input;
  const endpointHost = normalizeHttpsEndpointHost(input.endpointHost);
  if (typeof deviceId !== "string" || !/^[\w.:-]{1,128}$/.test(deviceId) || !Number.isInteger(port) || port < 1 || port > 65535
    || !endpointHost || typeof root !== "string" || Buffer.byteLength(root) > 4095) return invalid();
  return { deviceId, endpointHost, port, root: normalizeSshRootConfig(root) };
}
