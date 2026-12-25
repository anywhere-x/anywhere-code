import fs from "node:fs";
import path from "node:path";
import { secureWindowsStorage } from "./private-storage";
import { DatabaseSync } from "node:sqlite";
import type { IpcMain } from "electron";
import type { StorageWriteResult } from "../../contracts/desktop-storage";

/** Refuse links rather than reading/writing another profile through a canonical name. */
function regularFile(file: string, allowUnlinked = false): boolean {
  try {
    const stat = fs.lstatSync(file);
    // SQLite can unlink a transient sidecar while lstat is examining its inode.
    if (allowUnlinked && stat.isFile() && stat.nlink === 0) return false;
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe storage file");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Initialize only this profile. No sibling profile or legacy namespace is consulted. */
export function initializeWebStorage(userDataDir: string): string {
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(userDataDir).isDirectory()) throw new Error("Unsafe storage directory");
  fs.chmodSync(userDataDir, 0o700);
  const file = path.join(userDataDir, "web-storage.sqlite");
  if (!regularFile(file)) {
    try { fs.closeSync(fs.openSync(file, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  if (!regularFile(file)) throw new Error("Storage file disappeared");
  fs.chmodSync(file, 0o600);
  if (process.platform === "win32") secureWindowsStorage(userDataDir, file);
  return file;
}

type StorageFileSystem = Pick<typeof fs, "readFileSync">;

/** FULL SQLite commits are the durable receipt; no in-memory value can mask a failed commit. */
export function createWebStorage(file: string, io: StorageFileSystem = fs) {
  if (!regularFile(file)) throw new Error("Initialize web storage before opening it");
  for (const suffix of ["-journal", "-wal", "-shm"]) regularFile(`${file}${suffix}`, true);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=1000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;");
    db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;");
    // Check the tiny marker first: completed profiles never stat/read/parse the old JSON again.
    const migrated = db.prepare("SELECT value FROM metadata WHERE key='json-import-v1'");
    if (!migrated.get()) {
      db.exec("BEGIN IMMEDIATE");
      try {
        // A second process may have completed migration while this one waited for the lock.
        if (!migrated.get()) {
          const legacy = path.join(path.dirname(file), "web-storage.json");
          if (regularFile(legacy)) {
            const raw = io.readFileSync(legacy, "utf8");
            let parsed: unknown;
            try { parsed = raw.trim() === "" ? {} : JSON.parse(raw); }
            catch { throw new SyntaxError("Invalid legacy web storage JSON"); }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid legacy web storage object");
            const insert = db.prepare("INSERT OR IGNORE INTO kv(key,value) VALUES (?,?)");
            for (const [key, value] of Object.entries(parsed)) {
              if (typeof value !== "string") throw new Error("Invalid legacy web storage value");
              insert.run(key, value);
            }
          }
          db.exec("INSERT INTO metadata(key,value) VALUES ('json-import-v1','complete')");
        }
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    }
  } catch (error) { db.close(); throw error; }
  const read = db.prepare("SELECT value FROM kv WHERE key=?");
  const write = db.prepare("INSERT INTO kv(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  const remove = db.prepare("DELETE FROM kv WHERE key=?");
  let unavailable = false;
  let closed = false;
  function close(): void {
    unavailable = true;
    if (closed) return;
    db.close();
    closed = true;
  }
  function commit(mutate: () => void): StorageWriteResult {
    if (unavailable) return { status: "failed", code: "WRITE_FAILED" };
    try {
      db.exec("BEGIN IMMEDIATE");
      mutate();
      db.exec("COMMIT");
      return { status: "persisted" };
    } catch {
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
      } catch {
        // The transaction's state is uncertain. Never serve its unacknowledged values.
        // close invalidates first; if native close fails, shutdown can retry it later.
        try { close(); } catch { /* The owner remains unavailable even if closing fails. */ }
      }
      return { status: "failed", code: "WRITE_FAILED" };
    }
  }
  return {
    get(key: unknown): string | null {
      if (unavailable) throw new Error("READ_FAILED");
      return typeof key === "string" ? (read.get(key)?.value as string | undefined) ?? null : null;
    },
    set(key: unknown, value: unknown): StorageWriteResult {
      if (typeof key !== "string" || typeof value !== "string") return { status: "failed", code: "INVALID_ARGUMENT" };
      return commit(() => { write.run(key, value); });
    },
    remove(key: unknown): StorageWriteResult {
      if (typeof key !== "string") return { status: "failed", code: "INVALID_ARGUMENT" };
      return commit(() => { remove.run(key); });
    },
    close,
  };
}

export function setupWebStorageIpc(ipc: Pick<IpcMain, "on">, storage: ReturnType<typeof createWebStorage>): void {
  ipc.on("anywhere:storage:get", (event, key: unknown) => {
    try { event.returnValue = { status: "read", value: storage.get(key) }; }
    catch { event.returnValue = { status: "failed", code: "READ_FAILED" }; }
  });
  ipc.on("anywhere:storage:set", (event, key: unknown, value: unknown) => {
    try { event.returnValue = storage.set(key, value); }
    catch { event.returnValue = { status: "failed", code: "WRITE_FAILED" }; }
  });
  ipc.on("anywhere:storage:remove", (event, key: unknown) => {
    try { event.returnValue = storage.remove(key); }
    catch { event.returnValue = { status: "failed", code: "WRITE_FAILED" }; }
  });
}
