import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const DEFAULT_BROWSER_BRIDGE_PORT = 9003;
export const BROWSER_SERVICE_PORT_FILE = "browser-service-port.json";
/** Legacy state file whose token was OS-keychain-encrypted; only its port preference is still honoured. */
const LEGACY_STATE_FILE = "browser-service-state.json";

export interface BrowserServiceState {
  port: number;
  token: string;
}

/**
 * The bridge token is generated fresh on every launch and lives only in memory.
 *
 * Persisting it (OS-keychain-encrypted via Electron safeStorage) made every app start read the
 * login keychain, which on macOS can prompt the user for their account password — adhoc-signed
 * builds change identity on every rebuild, so even "Always Allow" cannot stick. All token
 * consumers are child processes of this app (engine + product backend) that restart together
 * with it and receive the token through their environment, so a per-launch token is sufficient.
 * Only the preferred port is persisted, and the port is not a secret (loopback-only, discoverable
 * by any local process): it is stored as plain JSON under the same strict 0600/0700 hygiene.
 */
export function loadBrowserServiceState(userDataDir: string): BrowserServiceState {
  assertDirectories(userDataDir);
  return { port: readPreferredPort(userDataDir), token: randomBytes(32).toString("hex") };
}

function readPreferredPort(userDataDir: string): number {
  const candidates = [path.join(userDataDir, BROWSER_SERVICE_PORT_FILE), path.join(userDataDir, LEGACY_STATE_FILE)];
  for (const file of candidates) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: unknown; port?: unknown };
      if (parsed && parsed.version === 1 && Number.isInteger(parsed.port) &&
          (parsed.port as number) >= 1 && (parsed.port as number) <= 65535) {
        return parsed.port as number;
      }
    } catch {
      // A missing, unreadable or corrupt preference file is not a security boundary (the port is
      // not a secret); fall through to the next candidate and finally the default port.
    }
  }
  return DEFAULT_BROWSER_BRIDGE_PORT;
}

function assertDirectories(directory: string): void {
  const absolute = path.resolve(directory);
  const parts = absolute.slice(path.parse(absolute).root.length).split(path.sep).filter(Boolean);
  let current = path.parse(absolute).root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("浏览器服务状态目录不能包含链接或非目录路径");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      fs.mkdirSync(current, { mode: 0o700 });
    }
  }
  const stat = fs.lstatSync(absolute);
  if (process.platform !== "win32" &&
      ((typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
       (stat.mode & 0o022) !== 0 || (stat.mode & 0o700) !== 0o700)) {
    throw new Error("浏览器服务状态目录权限不安全或不可写");
  }
}

function assertStateFile(stat: fs.Stats): void {
  // Windows stat modes/uid are synthetic; the port file carries no secret on any platform.
  const unsafePosixPermissions = process.platform !== "win32" &&
    ((typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
     (stat.mode & 0o077) !== 0 || (stat.mode & 0o600) !== 0o600);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || unsafePosixPermissions) {
    throw new Error("浏览器服务状态文件必须是当前用户独占读写的普通文件，不能是链接");
  }
}

function checkExistingFile(file: string): boolean {
  try {
    assertStateFile(fs.lstatSync(file));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Atomic replacement and file fsync everywhere; POSIX also enforces private modes and directory fsync. */
export function savePreferredBridgePort(userDataDir: string, port: number): void {
  assertDirectories(userDataDir);
  const file = path.join(userDataDir, BROWSER_SERVICE_PORT_FILE);
  if (checkExistingFile(file)) {
    // The port is a preference, not per-launch state. Avoid two disk flushes on an
    // ordinary restart; a changed port still uses the durable atomic write below.
    const raw = fs.readFileSync(file, "utf8");
    try {
      const existing = JSON.parse(raw) as { version?: unknown; port?: unknown } | null;
      if (existing?.version === 1 && existing.port === port) return;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const data = JSON.stringify({ version: 1, port }) + "\n";
  const temporary = path.join(userDataDir, `.${BROWSER_SERVICE_PORT_FILE}.${randomBytes(16).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, data, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    assertDirectories(userDataDir);
    checkExistingFile(file);
    fs.renameSync(temporary, file);
    // Windows does not support opening/fsyncing directory handles through Node's fs API.
    // File fsync + atomic rename remain mandatory on every platform; other errors propagate.
    if (process.platform !== "win32") {
      const directoryFd = fs.openSync(userDataDir, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
