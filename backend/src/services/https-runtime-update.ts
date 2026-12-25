import type { HttpsRuntimeUpdate } from "../../../contracts/device-catalog";
import { getDb } from "../db";
import { readManualHttpsRuntimeConfig } from "./http-device-config";
import { assertSshDeviceHost, sshDevicesAvailable } from "./ssh-device-host";
import { readRustDeviceArtifact } from "./ssh-device-transport";

/**
 * Whether each installed Runtime matches the package this Anywhere build carries.
 *
 * WHAT THIS IS FOR. A Runtime installed months ago keeps working, but the desktop app has moved on. Without a
 * declared fact, a client would have to guess "needs an update" from versions, dates or error text. The server
 * compares two digests it alone holds and names the answer.
 *
 * HOW IT DECIDES. The recorded package digest is compared with the bundled package's digest. Equal means
 * `current`; different means `available`. `unknown` is honest, not a failure: it covers a machine that is not
 * the desktop app (no bundled package), a package that cannot be read, and a row whose record does not carry
 * the digest. A client must not treat `unknown` as either of the other two.
 *
 * WHAT IT DOES NOT DO. It reads only the bundled package's manifest, never verifies the archive, and never
 * contacts the device. Only the three-state answer leaves this function; neither digest does.
 */
export async function runtimeUpdatesFor(deviceIds: readonly string[]): Promise<Map<string, HttpsRuntimeUpdate>> {
  const updates = new Map<string, HttpsRuntimeUpdate>();
  if (!deviceIds.length) return updates;
  const installed = new Map<string, string>();
  {
    const db = getDb();
    for (const id of deviceIds) {
      const row = db.prepare("SELECT config FROM devices WHERE device_id = ? AND type = 'http'").get(id) as { config: string } | undefined;
      if (!row) { updates.set(id, "unknown"); continue; }
      let config: Record<string, unknown> = {};
      try { config = JSON.parse(row.config) as Record<string, unknown>; } catch { updates.set(id, "unknown"); continue; }
      const digest = typeof config.https_runtime_artifact_digest === "string" ? config.https_runtime_artifact_digest : undefined;
      if (!readManualHttpsRuntimeConfig(config) || !digest) { updates.set(id, "unknown"); continue; }
      installed.set(id, digest);
    }
  }
  if (!installed.size) return updates;
  let bundled: string | undefined;
  if (sshDevicesAvailable()) {
    const directory = assertSshDeviceHost().rustArtifactDirectory;
    if (directory) bundled = (await readRustDeviceArtifact(directory).catch(() => undefined))?.digest;
  }
  for (const [id, digest] of installed) updates.set(id, bundled ? (digest === bundled ? "current" : "available") : "unknown");
  return updates;
}
