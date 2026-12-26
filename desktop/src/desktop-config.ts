import fs from "node:fs";
import path from "node:path";
import { DEVICE_OPERATION_GRANTS } from "@anywhere-x/device-protocol/v11";
import { ensureLocalEngineIdentity, secureWindowsStorage } from "@anywhere-code/local-engine-identity";

/** Host-owned stable sealing and transport keys; the shared owner persists one record for every launcher. */
export interface EngineSecrets { masterKey: string; transportKey: string; kid: "product" }
function engineDir(userDataDir: string): string { return path.join(userDataDir, "engine"); }
export function ensureEngineSecrets(userDataDir: string): EngineSecrets {
  const identity = ensureLocalEngineIdentity(userDataDir, { initializeNewProfile: true, hasHistoricalData: false });
  return { masterKey: identity.master_key.key, transportKey: identity.transport_private_key_pem, kid: identity.master_key.kid };
}
export function engineConfigPath(userDataDir: string): string { return path.join(engineDir(userDataDir), "engine-config.json"); }

/**
 * Write the engine deployment config of the desktop layout. Explicit loopback registration enables
 * the local host flow and disables admin. The shell itself starts no engine; this is the same
 * identity and shape the backend starts the engine with, written out for a host that runs it from a file.
 */
export function writeEngineConfig(userDataDir: string, enginePort: number): { configPath: string; sqlitePath: string } {
  const dir = engineDir(userDataDir);
  const secrets = ensureEngineSecrets(userDataDir);
  const doc = {
    server: {
      deployment_mode: "single",
      allow_archive_delete: true,
      transport_key: secrets.transportKey,
      host: "127.0.0.1", port: enginePort, local_devices: "allow",
      local_runtime: { profile_dir: path.join(dir, "local-runtime"), scope: { operations: [...DEVICE_OPERATION_GRANTS], read_roots: [path.parse(dir).root], write_roots: [path.parse(dir).root], deny_roots: [], allow_unsandboxed: true } },
      master_keys: { active: secrets.kid, keys: [{ kid: secrets.kid, key: secrets.masterKey }] },
    },
    auth: { allow_product_registration: true },
    components: { store: { type: "sqlite", config: { path: path.join(dir, "engine.db") } }, message_bus: { type: "in_process", config: {} } },
  };
  const configPath = engineConfigPath(userDataDir);
  writePrivateConfig(configPath, JSON.stringify(doc, null, 2));
  return { configPath, sqlitePath: doc.components.store.config.path };
}

/** Set permissions on the file before any secret is written, including on restart. */
function writePrivateConfig(configPath: string, json: string): void {
  const previous = fs.lstatSync(configPath, { bigint: true, throwIfNoEntry: false });
  const isSingleLinkFile = (stat: fs.BigIntStats) => stat.isFile() && stat.nlink === 1n;
  if (previous && !isSingleLinkFile(previous)) throw new Error("Engine config must be a single-link regular file");

  const { O_RDWR, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(configPath, O_RDWR | O_NOFOLLOW | O_NONBLOCK | (previous ? 0 : O_CREAT | O_EXCL), 0o600);
  try {
    const verifyFile = () => {
      const held = fs.fstatSync(fd, { bigint: true });
      const named = fs.lstatSync(configPath, { bigint: true });
      const sameFileAsHeld = (stat: fs.BigIntStats) => stat.dev === held.dev && stat.ino === held.ino;
      if (!isSingleLinkFile(held) || !isSingleLinkFile(named) || !sameFileAsHeld(named) || (previous && !sameFileAsHeld(previous))) {
        throw new Error("Engine config changed before private write");
      }
    };
    verifyFile();
    if (process.platform === "win32") secureWindowsStorage(path.dirname(configPath), configPath);
    else fs.fchmodSync(fd, 0o600);
    verifyFile();
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, json, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}
