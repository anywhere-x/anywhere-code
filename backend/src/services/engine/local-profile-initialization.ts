import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { ensureLocalEngineIdentity, LocalEngineIdentityError } from "@anywhere-code/local-engine-identity";

/** Preserve legacy history guards and include current local registration evidence.
 * Local reservations are written only after the host identity has been resolved.
 * Vault rows inherit locality from their connection; remote credentials alone do not
 * establish local identity history. Count all local owners and states in this profile.
 */
export function hasLocalEngineProfileHistory(db: Database.Database): boolean {
  const row = db.prepare(`SELECT
    EXISTS(SELECT 1 FROM sessions)
    OR EXISTS(SELECT 1 FROM product_credentials)
    OR EXISTS(SELECT 1 FROM product_credentials_history)
    OR EXISTS(SELECT 1 FROM engine_local_registrations)
    OR EXISTS(SELECT 1 FROM engine_connections WHERE kind='builtin_local') AS present`).get() as { present: number };
  return row.present !== 0;
}

/** Capture filesystem installation facts before bootstrap creates runtime files.
 * Product history is checked separately in the product DB; the shared identity owner
 * rechecks the engine directory atomically before publishing any key material.
 */
export function canInitializeLocalEngineProfile(dataRoot: string): boolean {
  try {
    const root = fs.lstatSync(dataRoot);
    if (!root.isDirectory() || root.isSymbolicLink()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  const engineRoot = path.join(dataRoot, "engine");
  try {
    const engine = fs.lstatSync(engineRoot);
    if (!engine.isDirectory() || engine.isSymbolicLink()) return false;
    if (fs.readdirSync(engineRoot).length === 0) return true;
    // Desktop may already own the identity and have started its engine before
    // the backend registers the product. Validate that record without creating it.
    try {
      ensureLocalEngineIdentity(dataRoot, { initializeNewProfile: false, hasHistoricalData: true });
      return true;
    } catch (error) {
      if (error instanceof LocalEngineIdentityError && error.code === "ENGINE_LOCAL_IDENTITY_UNRESOLVED") return false;
      throw error;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}
