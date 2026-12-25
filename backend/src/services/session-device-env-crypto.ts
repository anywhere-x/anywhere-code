import { secureWindowsStorage } from "@anywhere-code/local-engine-identity";
import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";

export interface StoredEnvSecret { secret: true; version: 1; nonce: string; ciphertext: string; tag: string }
export type EnvSecretIdentity = { owner: string; session: string; device: string; name: string } | { owner: string; scope: "public" | "device"; device: string; name: string };

function unavailable(): Error {
  return Object.assign(new Error("Environment encryption key is missing or unavailable"), { status: 503, code: "ENV_KEY_UNAVAILABLE", retryable: false });
}
function corrupt(): Error {
  return Object.assign(new Error("Environment secret cannot be decrypted"), { status: 503, code: "ENV_SECRET_UNAVAILABLE", retryable: false });
}

/** A key is published atomically only after its complete contents are flushed. No process can read a half-written key. */
export function loadEnvironmentKey(dataRoot: string, hasPersistedSecrets: () => boolean): Buffer {
  const directory = path.join(dataRoot, "secrets");
  const target = path.join(directory, "session-device-env.key");
  function read(): Buffer {
    let fd: number | undefined;
    try {
      const directoryStat = fs.lstatSync(directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw unavailable();
      if (process.platform !== "win32") fs.chmodSync(directory, 0o700);
      if (!fs.lstatSync(target).isFile()) throw unavailable();
      fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      if (!fs.fstatSync(fd).isFile()) throw unavailable();
      if (process.platform === "win32") secureWindowsStorage(directory, target);
      const key = fs.readFileSync(fd);
      if (key.length !== 32) throw unavailable();
      if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
      return key;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  try { return read(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw unavailable();
  }
  // Never replace a lost key if any sealed row remains. A new random key would silently make those rows unrecoverable.
  if (hasPersistedSecrets()) throw unavailable();
  let temp: string | undefined;
  let fd: number | undefined;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(directory).isSymbolicLink()) throw unavailable();
    if (process.platform !== "win32") fs.chmodSync(directory, 0o700);
    temp = path.join(directory, `.session-device-env-${randomUUID()}.tmp`);
    fd = fs.openSync(temp, "wx", 0o600);
    if (process.platform === "win32") secureWindowsStorage(directory, temp);
    fs.writeFileSync(fd, randomBytes(32)); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    try {
      fs.linkSync(temp, target);
      if (process.platform !== "win32") {
        const directoryFd = fs.openSync(directory, fs.constants.O_RDONLY);
        try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    // A concurrent process may have won. Always load the published key, never the losing temporary bytes.
    return read();
  } catch { throw unavailable(); }
  finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (temp) { try { fs.unlinkSync(temp); } catch { /* best effort removal of our own unused key */ } }
  }
}

function aad(identity: EnvSecretIdentity): Buffer {
  const parts = "scope" in identity
    ? ["agent-device-exec-env/v1", identity.owner, identity.scope, identity.device, identity.name]
    : ["session-device-exec-env/v1", identity.owner, identity.session, identity.device, identity.name];
  return Buffer.from(JSON.stringify(parts), "utf8");
}
export function encryptEnvironmentValue(value: string, identity: EnvSecretIdentity, key: Buffer): StoredEnvSecret {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad(identity));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return { secret: true, version: 1, nonce: nonce.toString("base64"), ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}
export function decryptEnvironmentValue(value: StoredEnvSecret, identity: EnvSecretIdentity, key: Buffer): string {
  try {
    if (value.version !== 1 || typeof value.nonce !== "string" || typeof value.ciphertext !== "string" || typeof value.tag !== "string") throw corrupt();
    const nonce = Buffer.from(value.nonce, "base64"), tag = Buffer.from(value.tag, "base64");
    if (nonce.length !== 12 || tag.length !== 16) throw corrupt();
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aad(identity)); decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(value.ciphertext, "base64")), decipher.final()]).toString("utf8");
  } catch { throw corrupt(); }
}
