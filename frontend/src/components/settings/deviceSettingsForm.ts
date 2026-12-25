import type { DeviceSettingsWrite, HttpsDeviceHostCheckRequest, ManagedDevice, ProductDeviceType, WsDeviceConfig } from "../../api";

const DEFAULT_SSH_PORT = "22";
const DEFAULT_HTTPS_PORT = "9443";
const DEFAULT_SSH_ROOT_PATH = "~/.anywhere-code/device-ws";
const TLS_CA_PEM_MAX_BYTES = 64 * 1024;
const CERTIFICATE_PEM = /-----BEGIN CERTIFICATE-----[ \t]*\n(?:[A-Za-z0-9+/=]+[ \t]*\n)+-----END CERTIFICATE-----/g;
export const WS_ENDPOINT = /^dep_[A-Za-z0-9_-]{32,128}$/;
const WIN_DRIVE_ROOT = /^[A-Za-z]:[\\/]/;
const WIN_UNC_ROOT = /^\\\\([^\\/]+)[\\/]+([^\\/]+)(?:[\\/]|$)/;

export type CreateDeviceType = "http" | "https-install" | "ws";

export type EditableDeviceType = Exclude<ProductDeviceType, "ssh">;

export type DeviceFormState = {
  root_path: string;
  device_id: string;
  name: string;
  description: string;
  enabled: boolean;
  host: string;
  port: string;
  username: string;
  https_port: string;
  base_url: string;
  tls_ca_pem: string;
  /** The one credential an HTTPS Runtime checks. Sent as `device_token`; `headers` is no longer offered. */
  device_token: string;
  ws: WsDeviceConfig;
} & ({ type: "local" } | { type: "http" } | { type: "ws" } | { type: "https-install" });

function newDeviceId(): string {
  // Match the server's 12-character base64url UID, once per draft rather than per submission.
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(9)))).replace(/\+/g, "-").replace(/\//g, "_");
}

export function defaultDeviceRoot(type: CreateDeviceType): string {
  return type === "https-install" ? DEFAULT_SSH_ROOT_PATH : "";
}

export function deviceFormFrom(row?: ManagedDevice & { type: EditableDeviceType }): DeviceFormState {
  return {
    type: row?.type ?? "http",
    device_id: row?.device_id ?? newDeviceId(),
    name: row?.name ?? "",
    description: row?.description ?? "",
    root_path: row?.config?.root_path ?? "",
    enabled: row?.enabled ?? true,
    host: "",
    port: DEFAULT_SSH_PORT,
    username: "",
    https_port: DEFAULT_HTTPS_PORT,
    base_url: row?.base_url ?? "",
    tls_ca_pem: row?.tls_ca_pem ?? "",
    ws: {
      engine_url: row?.ws?.engine_url ?? "",
      product_id: row?.ws?.product_id ?? "",
      endpoint: row?.ws?.endpoint ?? "",
    },
    device_token: "",
  };
}

function normalizedWsEngineUrl(value: string): string | undefined {
  try {
    const url = new URL(value.trim());
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
      && !url.href.includes("?") && !url.href.includes("#")) return url.href.replace(/\/+$/, "");
  } catch { /* An invalid URL has no canonical form. */ }
}

function validHttpsDeviceUrl(value: string): boolean {
  const address = value.trim();
  const authority = /^https:\/\/([^/?#]+)/i.exec(address)?.[1];
  if (!authority || authority.includes("@") || /[\s\\?#\p{Cc}]/u.test(address)) return false;
  try {
    return !!new URL(address).hostname;
  } catch { return false; }
}

function validPort(value: string): boolean {
  const port = value.trim();
  return /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

/** The host becomes both the SSH address and the HTTPS certificate name. */
function sshInstallHost(value: string): string | undefined {
  const host = value.trim().toLowerCase();
  if (!host || host.length > 253) return;
  try {
    if (host.includes(":")) {
      const literal = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
      if (!/^[a-f\d:.]+$/.test(literal)) return;
      return new URL(`https://[${literal}]`).hostname.slice(1, -1);
    }
    if (host.split(".").every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))
      && new URL(`https://${host}`).hostname === host) return host;
  } catch { /* An address that cannot be used as a certificate name is invalid. */ }
}

function isSshHomeSubdirectory(root: string): boolean {
  if (!root.startsWith("~/")) return false;
  let depth = 0;
  for (const part of root.slice(2).split("/")) {
    if (!part || part === ".") continue;
    depth += part === ".." ? -1 : 1;
    if (depth < 0) return false;
  }
  return depth > 0;
}

function normalizedCaPem(value?: string | null): string {
  const pem = value?.replace(/\r\n/g, "\n").trim() ?? "";
  const blocks = pem.match(CERTIFICATE_PEM);
  return blocks?.length && blocks.length <= 32 && !pem.replace(CERTIFICATE_PEM, "").trim() ? blocks.join("\n") : "";
}

export function isUnchangedLegacyHttpDevice(form: Pick<DeviceFormState, "base_url">, row?: ManagedDevice | null): boolean {
  const address = form.base_url.trim();
  return row?.type === "http" && row.base_url === address && /^http:\/\//i.test(address);
}

/**
 * An Engine connection a new WebSocket device may be attached to. A WS device belongs to an Engine the user has
 * already configured: the Engine's address and product are taken from it, never typed in.
 */
export interface EngineChoice { connection_id: string; endpoint: string; product_id: string }

export function validateDeviceForm(form: DeviceFormState, row?: ManagedDevice | null, engines?: readonly EngineChoice[]): string | undefined {
  if (!form.name.trim()) return "settings.devices.errName";
  const usesSsh = form.type === "https-install";
  if (usesSsh) {
    if (!form.host.trim()) return "settings.devices.ssh.errHost";
    if (form.type === "https-install" && !sshInstallHost(form.host)) return "settings.devices.httpsInstall.errHostFormat";
    if (!validPort(form.port)) return "settings.devices.ssh.errPort";
    if (!form.username.trim()) return "settings.devices.ssh.errUsername";
  }
  if (form.type === "https-install") {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(form.username.trim())) return "settings.devices.httpsInstall.errUsernameFormat";
    if (!validPort(form.https_port)) return "settings.devices.httpsInstall.errPort";
  }
  if (form.type === "http" && !isUnchangedLegacyHttpDevice(form, row)) {
    if (!validHttpsDeviceUrl(form.base_url)) return "settings.devices.https.errUrl";
    if (new TextEncoder().encode(form.tls_ca_pem).byteLength > TLS_CA_PEM_MAX_BYTES) return "settings.devices.https.errCaSize";
    const ca = normalizedCaPem(form.tls_ca_pem);
    if (form.tls_ca_pem.trim() && !ca) return "settings.devices.https.errCaPem";
    const token = httpsAccessToken(form.device_token);
    if (token && (token.length > 8192 || /[^!-~]/.test(token))) return "settings.devices.https.errTokenInvalid";
    // An installed Runtime always checks a token, so a device added by hand must present one. A device being
    // edited already has its saved token and may leave this blank to keep it.
    if (!row && !token) return "settings.devices.https.errTokenRequiredNew";
    // Leaving it blank keeps the saved credential, unless the address or CA changes: a credential is bound to both.
    if ((row?.device_token_configured || row?.headers_configured) && !token
      && (row.base_url !== form.base_url.trim() || normalizedCaPem(row.tls_ca_pem) !== ca)) {
      return "settings.devices.https.errTokenRequired";
    }
  }
  if (form.type === "ws") {
    // For a new device the Engine is chosen from the configured connections, so its address and product are the
    // chosen Engine's. A device being edited already names its Engine and only needs the endpoint checked.
    if (!row && !engines?.some(matchesEngineChoice(form.ws))) return "settings.devices.ws.errEngine";
    if (!WS_ENDPOINT.test(form.ws.endpoint.trim())) return "settings.devices.ws.errEndpoint";
    if (!row && !form.device_token.trim()) return "settings.devices.ws.errToken";
  }
  const root = form.root_path.trim();
  if (!root) return "settings.devices.errRootPath";
  if (usesSsh && (root.includes("\0") || (!root.startsWith("/") && !isSshHomeSubdirectory(root)))) {
    return "settings.devices.ssh.errRootPath";
  }
  if ((form.type === "http" || form.type === "ws") && (root.includes("\0") || !(root.startsWith("/") || WIN_DRIVE_ROOT.test(root) || WIN_UNC_ROOT.test(root)))) {
    return "settings.devices.errAbsoluteRootPath";
  }
}

/** Whether an Engine connection is the one a WS target names: the same address and product. */
export function matchesEngineChoice(target: Pick<WsDeviceConfig, "engine_url" | "product_id">) {
  return (engine: EngineChoice) => {
    const source = normalizedWsEngineUrl(target.engine_url);
    return !!source && normalizedWsEngineUrl(engine.endpoint) === source && engine.product_id === target.product_id.trim();
  };
}

function sshTarget(form: DeviceFormState) {
  return { host: form.host.trim().toLowerCase(), port: Number(form.port.trim()), username: form.username.trim() };
}

export function buildHttpsDeviceHostCheck(form: Extract<DeviceFormState, { type: "https-install" }>, connection_id: string, request_id: string): HttpsDeviceHostCheckRequest {
  const ssh = sshTarget(form);
  // The server returns a canonical IPv6 literal in the host confirmation.
  ssh.host = sshInstallHost(form.host) ?? ssh.host;
  return {
    connection_id, request_id, name: form.name.trim(), ssh, https_port: Number(form.https_port.trim()), root_path: form.root_path.trim(),
  };
}

type EditableDeviceForm = Exclude<DeviceFormState, { type: "https-install" }>;
type EditableDeviceWrite = DeviceSettingsWrite & { device_id: string };
type PublicHttpDeviceWrite = Omit<Extract<EditableDeviceWrite, { type: "http" }>, "headers" | "device_token">;
type PublicWsDeviceWrite = Omit<Extract<EditableDeviceWrite, { type: "ws" }>, "device_token">;
export type DeviceCreationWrite = PublicHttpDeviceWrite | PublicWsDeviceWrite;
type PublicDeviceWrite = Extract<EditableDeviceWrite, { type: "local" }> | DeviceCreationWrite;

// Keep the immutable create/reconcile payload safe to store for the life of a draft.
export function buildDevicePayload(form: Extract<DeviceFormState, { type: "http" | "ws" }>, previous?: ManagedDevice | null): DeviceCreationWrite;
export function buildDevicePayload(form: EditableDeviceForm, previous?: ManagedDevice | null): PublicDeviceWrite;
export function buildDevicePayload(form: EditableDeviceForm, previous?: ManagedDevice | null): PublicDeviceWrite {
  const fields = {
    config: { root_path: form.root_path.trim() },
    device_id: form.device_id,
    name: form.name.trim(),
    description: form.description.trim(),
    enabled: form.enabled,
  };
  if (form.type === "local") return { ...fields, type: "local" };
  if (form.type === "http") {
    const http = { ...fields, type: "http" as const, base_url: form.base_url.trim() };
    if (isUnchangedLegacyHttpDevice(form, previous)) return http;
    const ca = normalizedCaPem(form.tls_ca_pem);
    return { ...http, ...(ca ? { tls_ca_pem: ca } : previous?.tls_ca_pem ? { tls_ca_pem: null } : {}) };
  }
  return { ...fields, type: "ws", ws: {
    engine_url: normalizedWsEngineUrl(form.ws.engine_url) ?? form.ws.engine_url.trim(),
    product_id: form.ws.product_id.trim(),
    endpoint: form.ws.endpoint.trim(),
  } };
}

/**
 * The access token an HTTPS Runtime checks, as the user typed it.
 *
 * A token copied from somewhere else often arrives with its scheme in front, as `Bearer abc123`. The Runtime
 * wants the token itself, so the scheme is removed here by the same rule the server applies to an
 * `Authorization` header: the leading `Bearer`, once, is not part of the credential. Everything after it is
 * kept exactly, and a value with no scheme is left alone. Only an HTTPS device's token is treated this way; a
 * WebSocket device's token is issued by the Engine and is used as it stands.
 */
export function httpsAccessToken(value: string): string {
  const token = value.trim();
  return token.replace(/^bearer(?:\s+|$)/i, "").trim();
}

export function deviceWriteRequest(payload: PublicDeviceWrite, draft: Pick<DeviceFormState, "device_token">): EditableDeviceWrite {
  if (payload.type === "http") {
    const device_token = httpsAccessToken(draft.device_token);
    if (/^https:\/\//i.test(payload.base_url) && device_token) return { ...payload, device_token };
  }
  const device_token = draft.device_token.trim();
  return payload.type === "ws" && device_token ? { ...payload, device_token } : payload;
}

function normalizedAbsoluteParts(segments: string[]): string[] {
  const parts: string[] = [];
  for (const part of segments) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts;
}

function absoluteRootForComparison(root: string): string {
  if (root.startsWith("/")) {
    const parts = normalizedAbsoluteParts(root.split("/"));
    return `/${parts.join("/")}${parts.length && root.endsWith("/") ? "/" : ""}`;
  }
  // Interpret the device's path even when this browser runs on a different OS.
  const drive = WIN_DRIVE_ROOT.exec(root);
  const unc = WIN_UNC_ROOT.exec(root);
  const match = drive ?? unc;
  if (!match) return root;
  const prefix = unc ? `\\\\${unc[1]}\\${unc[2]}` : root.slice(0, 2);
  const parts = normalizedAbsoluteParts(root.slice(match[0].length).split(/[\\/]+/));
  return `${prefix}\\${parts.join("\\")}${parts.length && /[\\/]$/.test(root) ? "\\" : ""}`;
}

/** Verify an ambiguous create against an owned, non-deployment row in the authenticated catalogue. */
export function matchesDeviceCreation(row: ManagedDevice, payload: DeviceCreationWrite, suppliedCredential: boolean): boolean {
  if (row.managed_by || row.type !== payload.type || row.device_id !== payload.device_id
    || row.name !== payload.name || row.description !== payload.description || row.enabled !== payload.enabled
    || row.config?.root_path !== absoluteRootForComparison(payload.config.root_path)) return false;
  if (payload.type === "ws") {
    return row.ws?.engine_url === payload.ws.engine_url && row.ws.product_id === payload.ws.product_id
      && row.ws.endpoint === payload.ws.endpoint && row.device_token_configured === true;
  }
  return row.base_url === payload.base_url && normalizedCaPem(row.tls_ca_pem) === normalizedCaPem(payload.tls_ca_pem)
    && (!suppliedCredential || row.headers_configured || row.device_token_configured === true);
}

export function sshHostAddress(host: string, port: number): string {
  const displayHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${displayHost}:${port}`;
}

export function sshDeviceAddress(ssh: ManagedDevice["ssh"]): string {
  return ssh ? `${ssh.username}@${sshHostAddress(ssh.host, ssh.port)}` : "";
}
