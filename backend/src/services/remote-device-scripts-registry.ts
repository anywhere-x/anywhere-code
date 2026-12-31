import { installScript } from "./remote-device-scripts/install.sh";
import { packagePublishScript } from "./remote-device-scripts/package-publish.sh";
import { packageVerifyScript } from "./remote-device-scripts/package-verify.sh";
import { preflightScript } from "./remote-device-scripts/preflight.sh";
import { renewScript } from "./remote-device-scripts/renew.sh";
import { startScript } from "./remote-device-scripts/start.sh";
import { statusScript } from "./remote-device-scripts/status.sh";
import { storageScript } from "./remote-device-scripts/storage.sh";
import { stopScript } from "./remote-device-scripts/stop.sh";
import { uninstallScript } from "./remote-device-scripts/uninstall.sh";
import { upgradeScript } from "./remote-device-scripts/upgrade.sh";

/**
 * The remote scripts the product sends over SSH, as one named table.
 *
 * WHY THIS EXISTS. Installing, starting, stopping, upgrading and uninstalling a
 * Device Runtime used to be four subcommands of the Device binary. Those are
 * gone: by the project's ruling the Device program only speaks the device
 * protocol, and every management step is the product's to do, over SSH, with
 * shell. The scripts live in `remote-device-scripts/` as TypeScript modules
 * that export their own text; this table is the one place that says which
 * module a step comes from.
 *
 * WHAT IT GUARANTEES. A script reaches the wire only by name, never by a path
 * the caller chose, and only with the arguments its own header declares. The
 * product never sends a loose command that changes remote state: it sends one
 * of these whole scripts, or a read-only query.
 */

export type RemoteScriptName =
  | "preflight"
  | "storage"
  | "package-publish"
  | "package-verify"
  | "install"
  | "start"
  | "stop"
  | "upgrade"
  | "renew"
  | "uninstall"
  | "status";

/** A script the product knows about but whose text is not in this build. */
export class RemoteScriptMissingError extends Error {
  readonly code = "SSH_DEVICE_REMOTE_SCRIPT_MISSING";
  readonly status = 502;
  readonly retryable = false;
  constructor(readonly script: RemoteScriptName, cause?: unknown) {
    super(`The remote script "${script}" is not available in this build`, cause ? { cause } : undefined);
    this.name = "RemoteScriptMissingError";
  }
}

// ssh2 carries the entire exec request in one packet (35,000 bytes including
// framing). These three scripts inline the full listener lifecycle. Remove
// standalone commentary from those fixed templates, retaining line numbers.
// No caller input is included here. Arguments are quoted separately.
function listenerScript(text: string): string {
  return text.replace(/^[ \t]*# [^\n]*/gm, "");
}

/**
 * Each script's text, by name.
 *
 * The type allows `undefined` on purpose: a script that has not been written yet is reported by name,
 * never substituted, and an empty or blank text counts as missing too — nothing half written ever
 * reaches a host. All eleven are present now; `remote-device-scripts.test.ts` keeps it that way.
 *
 * TWO ENTRIES THE PRODUCT DOES NOT SEND, AND WHY THEY ARE HERE ANYWAY. `preflight` and `package-verify`
 * are the same account, tool, platform and package checks that every other script inlines for itself.
 * The management functions do not send them on their own: doing so would run each check twice, once in
 * the standalone script and again inside the script that does the work. They stay in this table because
 * they are the way to run those checks on their own — by a person at a shell, or by a diagnostic tool
 * that wants to know whether a host can carry a Runtime, or whether a package on it is whole, without
 * changing anything. So a product-side reference count of zero is not a reason to remove them.
 */
const texts: Record<RemoteScriptName, string | undefined> = {
  /** Standalone entry to the shared checks. Not sent by the management functions; see above. */
  preflight: preflightScript,
  "package-publish": packagePublishScript,
  /** Standalone entry to the shared checks. Not sent by the management functions; see above. */
  "package-verify": packageVerifyScript,
  storage: storageScript,
  install: installScript,
  start: listenerScript(startScript),
  stop: stopScript,
  upgrade: listenerScript(upgradeScript),
  renew: listenerScript(renewScript),
  uninstall: uninstallScript,
  status: statusScript,
};

/** The text of one remote script, exactly as its module declares it. */
export function remoteScript(name: RemoteScriptName): string {
  const text = texts[name];
  if (typeof text !== "string" || !text.trim()) throw new RemoteScriptMissingError(name);
  return text;
}

/** Every script name, for the tests that check the table against the directory. */
export const remoteScriptNames: readonly RemoteScriptName[] = Object.keys(texts) as RemoteScriptName[];
