import { sshDeviceError } from "./ssh-device-config";

interface LocalHost {
  rustArtifactDirectory?: string;
}

let host: LocalHost | undefined;

/** Only the trusted Desktop bootstrap selects the SSH management package. */
export function configureSshDeviceHost(input: LocalHost): void {
  if (host) throw new Error("SSH device management is already configured");
  host = { ...input };
}

export function sshDevicesAvailable(): boolean {
  return host !== undefined;
}

export function assertSshDeviceHost(): LocalHost {
  return host ?? sshDeviceError("SSH_DEVICE_UNSUPPORTED", "SSH Runtime management requires the Desktop App", 409);
}

export function closeSshDeviceHost(): void {
  host = undefined;
}
