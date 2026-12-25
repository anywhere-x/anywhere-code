import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { closeSshDeviceHost, configureSshDeviceHost } from "./ssh-device-host";
import { runtimeUpdatesFor } from "./https-runtime-update";
import { rustPackage } from "../test-utils/ssh-device-remote-fixture";

/**
 * Whether an installed Runtime is behind the bundled package.
 *
 * The answer is declared by comparing two digests the server alone holds. These tests cover the three answers
 * and, more importantly, the cases where the caller must not be told either "current" or "available": a machine
 * that is not the desktop app, a package that cannot be read, and a row that records no digest.
 */

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../db", () => ({ getDb: () => state.db }));

let scratch: string;
/** Two valid packages with different digests: the installed one, and what a newer desktop build would carry. */
let installedPackage: Awaited<ReturnType<typeof rustPackage>>;
let bundledPackage: Awaited<ReturnType<typeof rustPackage>>;

beforeAll(async () => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-runtime-update-")));
  installedPackage = await rustPackage(scratch, scratch, path.join(scratch, "device-a.log"));
  bundledPackage = await rustPackage(scratch, scratch, path.join(scratch, "device-b.log"));
  expect(installedPackage.digest).not.toBe(bundledPackage.digest);
});
afterAll(() => { closeSshDeviceHost(); fs.rmSync(scratch, { recursive: true, force: true }); });
beforeEach(() => { closeSshDeviceHost(); state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL); });
afterEach(() => { closeSshDeviceHost(); state.db.close(); });

const manualConfig = { root_path: "/srv/data", https_installed: true, https_runtime_mode: "manual", https_install_root: "/srv/data",
  https_autostart: false, https_runtime_implementation: "rust" };

/** Insert a device row with the given config. */
function insertRow(config: Record<string, unknown>) {
  const id = `dev_${randomUUID().slice(0, 12)}`, deviceId = randomBytes12(), ts = new Date().toISOString();
  state.db.prepare(`INSERT INTO devices (id,owner_user_id,device_id,name,description,type,base_url,headers,config,enabled,sandbox_enabled,created_at,updated_at)
    VALUES (?,?,?,'Device','','http','https://device.example.test:9443','{}',?,1,1,?,?)`).run(id, "local-user", deviceId, JSON.stringify(config), ts, ts);
  return deviceId;
}
/** The catalogue's own device-id shape: 12 base64url characters. */
function randomBytes12(): string {
  return createHash("sha256").update(randomUUID()).digest("base64url").slice(0, 12).replaceAll("+", "-").replaceAll("/", "_");
}

describe("the declared Runtime update state", () => {
  it("is unknown when this machine carries no bundled package, such as a non-desktop host", async () => {
    const id = insertRow({ ...manualConfig, https_runtime_artifact_digest: installedPackage.digest });
    expect((await runtimeUpdatesFor([id])).get(id)).toBe("unknown");
  });

  it("is current when the installed package is the bundled one", async () => {
    configureSshDeviceHost({ rustArtifactDirectory: bundledPackage.directory });
    const id = insertRow({ ...manualConfig, https_runtime_artifact_digest: bundledPackage.digest });
    expect((await runtimeUpdatesFor([id])).get(id)).toBe("current");
  });

  it("is available when the installed package differs from the bundled one", async () => {
    configureSshDeviceHost({ rustArtifactDirectory: bundledPackage.directory });
    const id = insertRow({ ...manualConfig, https_runtime_artifact_digest: installedPackage.digest });
    expect((await runtimeUpdatesFor([id])).get(id)).toBe("available");
  });

  it("is unknown, not available, when the row records no package digest", async () => {
    configureSshDeviceHost({ rustArtifactDirectory: bundledPackage.directory });
    const id = insertRow(manualConfig);
    expect((await runtimeUpdatesFor([id])).get(id)).toBe("unknown");
  });

  it("is unknown when the row is not a manual installation", async () => {
    configureSshDeviceHost({ rustArtifactDirectory: bundledPackage.directory });
    // The digest is there, but the row is not a Runtime Anywhere installed and manages over SSH.
    const id = insertRow({ ...manualConfig, https_runtime_mode: "other", https_runtime_artifact_digest: installedPackage.digest });
    expect((await runtimeUpdatesFor([id])).get(id)).toBe("unknown");
  });

  it("is unknown when the bundled package cannot be read", async () => {
    configureSshDeviceHost({ rustArtifactDirectory: path.join(scratch, "no-such-package") });
    const id = insertRow({ ...manualConfig, https_runtime_artifact_digest: installedPackage.digest });
    expect((await runtimeUpdatesFor([id])).get(id)).toBe("unknown");
  });

  it("answers unknown for a device it does not have, and nothing at all for no devices", async () => {
    configureSshDeviceHost({ rustArtifactDirectory: bundledPackage.directory });
    expect((await runtimeUpdatesFor(["missing-device"])).get("missing-device")).toBe("unknown");
    expect(await runtimeUpdatesFor([])).toEqual(new Map());
  });
});
