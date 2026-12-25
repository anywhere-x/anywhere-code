import { secureWindowsStorage } from "@anywhere-code/local-engine-identity";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { productSchemaShape } from "./schema";

interface Step {
  from: number;
  /** Source schema identity. A version number alone never authorizes writes. */
  digest: string;
  sql: string;
}

// The first supported source is v1. Register one entry per subsequent release.
const steps: readonly Step[] = [];

export function schemaDigest(db: Database.Database): string {
  return createHash("sha256").update(productSchemaShape(db)).digest("hex");
}

/** The caller holds BEGIN IMMEDIATE through final baseline validation and commit. */
export function upgradeProductSchema(
  db: Database.Database, current: number, target: number, chain: readonly Step[] = steps,
): void {
  if (!db.inTransaction || current < 1 || current >= target || chain.length !== target - 1
      || db.pragma("user_version", { simple: true }) !== current
      || chain.some((step, index) => step.from !== index + 1 || !step.sql.trim())) {
    throw new Error("Unsupported product database schema upgrade path");
  }
  for (const step of chain.slice(current - 1)) {
    if (schemaDigest(db) !== step.digest) throw new Error("Unexpected product database source schema");
    if (step.from === current) {
      // serialize reads the transaction snapshot, including committed WAL pages.
      const backup = `${db.name}.v${current}-backup-${randomUUID()}`;
      const fd = fs.openSync(backup, "wx", 0o600);
      try {
        if (process.platform === "win32") secureWindowsStorage(path.dirname(backup), backup);
        fs.writeFileSync(fd, db.serialize());
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    }
    db.exec(step.sql);
    db.pragma(`user_version = ${step.from + 1}`);
  }
  if (db.pragma("quick_check", { simple: true }) !== "ok" || db.pragma("foreign_key_check", { simple: true }) !== undefined) {
    throw new Error("Product database failed post-upgrade integrity checks");
  }
}
