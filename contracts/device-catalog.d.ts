export type ProductDeviceType = "local" | "http" | "ssh" | "ws";

/** Public identity of a device registered with a cloud engine and product. */
export interface WsDeviceConfig {
  engine_url: string;
  product_id: string;
  endpoint: string;
}

/** Public SSH target; excludes credentials and host key material. */
export interface SshDeviceConfig {
  host: string;
  port: number;
  username: string;
}

/** Install a permanent HTTPS Runtime over a one-time SSH connection. */
export interface HttpsDeviceHostCheckRequest {
  connection_id: string;
  request_id: string;
  name: string;
  ssh: SshDeviceConfig;
  https_port: number;
  root_path: string;
}
export interface HttpsDeviceHostCheckResult {
  confirmation_id: string;
  host: string;
  port: number;
  fingerprint: string;
  /** A remembered password already covers this account; the client need not ask for one. */
  password_remembered?: true;
  /**
   * The SSH account is root. Installing a long-running service as root is a deliberate risk the user must
   * accept explicitly: the client shows the warning and only continues when the user confirms, sending
   * `accept_root_risk` with the install request. Absent when the account is not root.
   */
  root_warning?: true;
  /**
   * What the host already listens with on the HTTPS port the installation would use.
   *
   * Present only when the port is taken. The installation cannot bind it, so the client must not let the
   * user continue without changing it: `holder` names what answered when the host could say, and
   * `suggested_port` is an unused port on the same host the user can take instead. A check that omits both
   * means the port is free, or that the host could not tell — which is not evidence of a conflict.
   */
  port_conflict?: {
    holder: string;
    suggested_port?: number;
  };
}
export interface HttpsDeviceInstallRequest {
  connection_id: string;
  request_id: string;
  /** The user confirmed installing as root after seeing the risk warning. Required when the account is root. */
  accept_root_risk?: boolean;
  confirmation_id: string;
  /** Omit when `password_remembered` was reported; the server then supplies its remembered password. */
  password?: string;
  /** Keep a password that completes this installation for thirty minutes. Root is never kept. */
  remember_password?: boolean;
}
export interface HttpsDeviceInstallResult {
  /** The catalogue row for the installed Runtime. */
  id: string;
  /** Stable identity shared by the catalogue and the installed Runtime. */
  device_id: string;
  created: true;
}

/**
 * Remove the installed Runtime from the device: every package this product carried and the private
 * directory under the data root. The Runtime is manually managed, so there is no service and no service
 * unit to remove. The user's own files in the data root are never touched, and the catalogue entry is the
 * caller's own to delete once the Runtime is gone.
 *
 * The request and confirmation are the start route's own shapes with `action: "uninstall"`; only the reply is
 * named here.
 */
export interface HttpsRuntimeUninstallResult {
  id: string;
  device_id: string;
  uninstalled: true;
  /** How much was removed: how many package directories, and whether the private directory was there. */
  removed: { packages: number; privateDirectory: boolean };
}

/** Stop supplying a remembered password before it expires. */
export interface SshPasswordForgetRequest {
  host: string;
  port: number;
  username: string;
}


/** Create a dedicated non-root account on a checked host, signing in as the checked root account. */
export interface HttpsDeviceCreateAccountRequest {
  connection_id: string;
  request_id: string;
  /** The confirmation that reported `account_blocker: "root"`. */
  confirmation_id: string;
  /** The checked root account's password. Used once, never stored. */
  password: string;
  /** Account to create. It must not exist on the host. */
  username: string;
  /** The new account's password. Later install, start, stop and upgrade sign in with it. */
  new_password: string;
  /** Remember the new account's password for thirty minutes. */
  remember_password?: boolean;
}
export interface HttpsDeviceCreateAccountResult {
  /** The account the host now has. Install with it through the ordinary host check. */
  username: string;
  /** The new account's password is being supplied for thirty minutes. */
  password_remembered?: true;
}

/**
 * An uninstall is offered in the same dialog and follows the same confirmation as start, stop and upgrade, so
 * it rides the same request field. It removes the installation rather than changing its state.
 *
 * WHAT EACH ACTION NEEDS FROM THE SAVED INSTALLATION RECORD. Every action needs the install location, because
 * it is where management on the device starts. A start also needs the digest of the archive the device was
 * installed from, and an upgrade the digest of the executable inside it as well, because the host switches
 * between two named packages and puts the first back if the second is refused. A stop and an uninstall take
 * no package from the record: they are carried out by the package this build carries or the device's own
 * binary.
 *
 * An older record is not a damaged one. Since Runtimes were paired by protocol version the installer records
 * the executable digest and the protocol version alongside the archive digest; before that it recorded the
 * archive digest alone. No action requires the protocol version: its absence is why such a Runtime is
 * incompatible, and what its upgrade supplies. A record that carries a malformed value, or that cannot give
 * an action the digest it needs, is refused before SSH as `HTTPS_UPGRADE_RECORD_DAMAGED` and the Runtime has
 * to be installed again. That refusal never covers a stop or an uninstall, so the way out it names stays open.
 */
export type HttpsDeviceRuntimeAction = "upgrade" | "stop" | "uninstall";

/** Explicit, product-owned SSH access to an existing HTTPS Runtime. */
export interface HttpsDeviceStartHostCheckRequest {
  id: string;
  connection_id: string;
  /** Connection revision shown when the user opened the dialog. */
  expected_connection_revision: string;
  /** Device catalogue version shown when the user opened the dialog. */
  expected_updated_at: string;
  action?: HttpsDeviceRuntimeAction;
}
export interface HttpsDeviceStartHostCheckResult extends HttpsDeviceHostCheckResult {
  /** The SSH fingerprint is the one approved during installation. */
  trusted: true;
}

/**
 * Whether an installed Runtime speaks the protocol this Anywhere build requires.
 *
 * WHERE IT IS. On the device STATUS item (`POST /api/devices/status`), never on the catalogue row: it is
 * read from the device, and the status read is the one that reaches it.
 *
 * HOW IT IS DECIDED. By the protocol version the device reported in that read, and by nothing else — not by
 * a package digest, a date or the product's own copy of what was installed. Two builds of one protocol are
 * one Runtime as far as pairing goes. `current`: the device reported this build's version. `available`: it
 * reported another. `unknown`: it reported none it could be judged by — it did not answer, or its protocol
 * did not pair (the refusal code says so; this field does not repeat it). A client must not treat `unknown`
 * as either of the other two. Clients show an upgrade entry from this field and never infer it.
 */
export type HttpsRuntimeUpdate = "current" | "available" | "unknown";
export interface HttpsDeviceStartRequest {
  id: string;
  connection_id: string;
  confirmation_id: string;
  /** Omit when a remembered password covers the saved SSH account; the server then supplies it. */
  password?: string;
  /** Keep a password that completes this action for thirty minutes. Root is never kept. */
  remember_password?: boolean;
  action?: HttpsDeviceRuntimeAction;
}
export type HttpsDeviceStartResult = { id: string; device_id: string } & (
  | { started: true }
  | { stopped: true }
  | { updated: true; running: boolean }
  | { uninstalled: true; removed: { packages: number; privateDirectory: boolean } }
);

/**
 * Check a WebSocket device against the Engine it will belong to, before it is saved.
 *
 * The Engine address and product come from the chosen Engine connection, never typed in, so they cannot be
 * wrong. What is left to check is the two things only the user knows: the endpoint the Engine issued for this
 * device, and its token. The selected Engine is asked whether that pair reaches a live device of its own.
 */
export interface WsDeviceCheckRequest {
  /** The already-configured Engine connection this device belongs to. */
  connection_id: string;
  /** The endpoint the Engine issued for this device. Named for the device: an Engine `endpoint` is a different thing. */
  device_endpoint: string;
  /** The device's access token. Checked and discarded; nothing is saved. */
  device_token: string;
  /** The data directory the device will use. It is part of what the Engine is asked to reach. */
  root_path: string;
}
export interface WsDeviceCheckResult {
  /** The Engine reached the device and it answered with the expected identity. */
  ok: true;
  /** The device's reported identity facts, for display only. */
  system_info?: { os?: string; arch?: string; hostname?: string };
}
export interface WsDeviceCheckFailure {
  ok: false;
  /** A declared code naming why the check failed. Clients branch on it, never on the message. */
  code: string;
  error: string;
}

/** Portable connection settings. This document carries a Device access credential. */
interface DeviceShareFields {
  format: "anywhere-device";
  version: 1;
  name: string;
  root_path: string;
  device_token: string;
}

export type DeviceShareConfiguration = DeviceShareFields & (
  | { type: "http"; base_url: string; tls_ca_pem?: string; runtime_device_id?: string }
  | { type: "ws"; ws: WsDeviceConfig }
);

export interface DeviceShareExportRequest {
  id: string;
  expected_updated_at: string;
}

/** The current window's active device-host claim is supplied by the product client. */
export interface LocalDeviceShareExportRequest {
  connection_id: string;
}

export interface DeviceShareImportRequest {
  connection_id: string;
  /** Engine revision displayed when confirming the destination of this import. */
  expected_connection_revision: string;
  request_id: string;
  configuration: DeviceShareConfiguration;
  /** Recipient's own remark, never part of the portable connection information. */
  description?: string;
}

export interface DeviceShareImportResult {
  id: string;
  device_id: string;
  created: boolean;
}

export type SshDeviceErrorCode =
  | "SSH_DEVICE_DISCONNECTED"
  | "SSH_DEVICE_UNSUPPORTED"
  | "SSH_DEVICE_NOT_INSTALLED"
  | "SSH_DEVICE_INSTALL_FAILED"
  | "SSH_DEVICE_AUTH_REQUIRED"
  | "SSH_DEVICE_HOST_KEY_MISMATCH"
  | "SSH_DEVICE_HOST_TRUST_REQUIRED"
  | "SSH_DEVICE_HOST_CONFIRMATION_EXPIRED"
  | "SSH_DEVICE_CONNECT_FAILED"
  | "SSH_DEVICE_HANDSHAKE_FAILED"
  | "SSH_DEVICE_REMOTE_EXEC_FAILED"
  | "SSH_DEVICE_REMOTE_ROOT_INVALID"
  | "SSH_DEVICE_RUNTIME_START_FAILED"
  | "SSH_DEVICE_FORWARD_FAILED"
  | "SSH_DEVICE_ARTIFACT_UNAVAILABLE"
  | "SSH_DEVICE_TARGET_UNSUPPORTED";

interface DeviceSettingsFields {
  /** Omit on create to have the server allocate an ID. An existing ID cannot be changed. */
  device_id?: string;
  name: string;
  description: string;
  config: { root_path: string };
  enabled: boolean;
}

export type DeviceSettingsWrite = DeviceSettingsFields & (
  | { type: "local" }
  | ({ type: "http"; base_url: string; tls_ca_pem?: string | null } & (
      | { headers?: Record<string, string>; device_token?: never }
      | { device_token: string; headers?: never }
    ))
  /** Write-only token. Required on create. Omit on update to keep the stored token. */
  | { type: "ws"; ws: WsDeviceConfig; device_token?: string }
);

export type DeviceSettingsUpdate = { id: string } & (DeviceSettingsWrite | { enabled: boolean; type?: never });
