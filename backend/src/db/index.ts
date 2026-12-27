import { secureWindowsStorage } from "@anywhere-code/local-engine-identity";
/** SQLite connection and atomic baseline initialization. */
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { CURRENT_SCHEMA_VERSION, SCHEMA_SQL, assertCurrentProductSchema } from "./schema";
import { upgradeProductSchema } from "./migrations";

let db: Database.Database | null = null;

/** Best-effort owner-only permissions; Windows has no POSIX permission bits. */
function restrictFilePermission(filePath: string): void {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Files can be absent or unchangeable; do not fail startup over permissions.
  }
}

/** Repair permissions on the data directory, live database, WAL/SHM and backups.
 * Only matching regular files are touched; directories need their execute bit.
 */
function hardenDbFilePermissions(dbFile: string): void {
  const dir = path.dirname(dbFile);
  const base = path.basename(dbFile);
  if (process.platform === "win32") {
    const files = fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.name.startsWith(base) && entry.isFile() && !entry.isSymbolicLink())
      .map(entry => path.join(dir, entry.name));
    secureWindowsStorage(dir, ...files);
    return;
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort.
  }
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(base)) continue;
      const full = path.join(dir, name);
      try {
        if (!fs.statSync(full).isFile()) continue;
      } catch {
        continue;
      }
      restrictFilePermission(full);
    }
  } catch {
    // Fall back to the explicit live-file paths below.
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    restrictFilePermission(`${dbFile}${suffix}`);
  }
}

/**
 * Initialize empty databases, or apply registered steps from a verified source.
 * Publish the singleton only after initialization succeeds.
 *
 * The one initialiser passes the database path (startup resolves it under the product data root, never
 * from the working directory). Every later caller omits it and receives that published connection; a
 * caller that arrives before initialization fails loudly instead of silently creating a database under
 * the current working directory, which is not a location the product ever selects on purpose.
 */
export function getDb(dbPath?: string): Database.Database {
  if (db) return db;
  if (!dbPath) {
    throw new Error("database not initialised: the product database is opened at startup with its path under the product data root");
  }

  const resolvedPath = dbPath;
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
  const connection = new Database(resolvedPath);
  try {
    connection.pragma("foreign_keys = ON");
    // Inspect before WAL or DDL so rejected databases remain untouched.
    // IMMEDIATE serializes concurrent first-start initialization.
    connection.transaction(() => {
      const version = Number(connection.pragma("user_version", { simple: true }));
      if (version > 0 && version <= CURRENT_SCHEMA_VERSION) {
        if (version < CURRENT_SCHEMA_VERSION) upgradeProductSchema(connection, version, CURRENT_SCHEMA_VERSION);
        assertCurrentProductSchema(connection);
        return;
      }
      const existing = connection.prepare(
        "SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1",
      ).get();
      if (version !== 0 || existing) {
        throw new Error(
          `Unsupported product database schema version ${version}. ` +
          "This build has no upgrade path for it; move the file away and let Anywhere create a fresh database.",
        );
      }
      connection.exec(SCHEMA_SQL);
      assertCurrentProductSchema(connection);
    }).immediate();
    connection.pragma("journal_mode = WAL");
    hardenDbFilePermissions(resolvedPath);
    db = connection;
    return connection;
  } catch (error) {
    connection.close();
    throw error;
    }
}

/** Close the database connection. */
export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/** Reset the database singleton for isolated tests. */
export function resetDbForTesting(): void {
  closeDb();
}
