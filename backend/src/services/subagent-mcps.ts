/**
  * Per-definition MCP service selection (engine TL-38), stored per account.
  *
  * Same storage shape as the model preference (`subagent-models.ts`): the Markdown front matter does not declare
  * `mcps` (that stays an `unsupported_field` diagnostic), so the selection lives in the `settings` table under
  * `subagent_mcps:<state_key>`, isolated by owner. Chat assembly merges it into the engine payload in
  * `buildGlobalSubagents`, exactly where the model preference is merged.
  */

import { getDb } from "../db";

/** The services a definition may use. `null` removes the account selection and restores inheritance. */
export type SubagentMcpSelection = { services: string[] };

export interface SubagentMcpFields {
  mcp_mode: "inherit" | "selected";
  mcp_services: string[];
}

const SETTING_PREFIX = "subagent_mcps:";

/** The wire shape of one selection; every name must be a distinct nonblank service name. */
export function normalizeSubagentMcpSelection(input: unknown): SubagentMcpSelection {
  if (!Array.isArray(input) || !input.every((name): name is string => typeof name === "string" && name.trim().length > 0)) {
    throw Object.assign(new Error("mcps must be an array of MCP service names; pass null to inherit"), { status: 400 });
  }
  const services = input.map((name) => name.trim());
  if (new Set(services).size !== services.length) {
    throw Object.assign(new Error("mcps must not repeat a service name"), { status: 400 });
  }
  return { services };
}

export function readSubagentMcpSelections(owner: string): Map<string, SubagentMcpSelection> {
  const rows = getDb().prepare(
    "SELECT key, value FROM settings WHERE owner_user_id = ? AND key LIKE ?",
  ).all(owner, `${SETTING_PREFIX}%`) as Array<{ key: string; value: string }>;
  return new Map(rows.flatMap(({ key, value }) => {
    // A row that no longer parses is not a selection; it must never widen into inheritance silently being called "selected".
    try {
      const saved = JSON.parse(value) as unknown;
      return saved && typeof saved === "object" && Array.isArray((saved as { services?: unknown }).services)
        ? [[key.slice(SETTING_PREFIX.length), { services: ((saved as { services: unknown[] }).services).map(String) }] as const]
        : [];
    } catch { return []; }
  }));
}

/** A null selection removes the account override and restores inheritance of the parent's services. */
export function writeSubagentMcpSelection(key: string, selection: SubagentMcpSelection | null, owner: string): void {
  const db = getDb();
  if (selection === null) {
    db.prepare("DELETE FROM settings WHERE owner_user_id = ? AND key = ?").run(owner, `${SETTING_PREFIX}${key}`);
    return;
  }
  db.prepare(
    "INSERT INTO settings (owner_user_id, key, value, updated_at) VALUES (?, ?, ?, ?) "
      + "ON CONFLICT(owner_user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(owner, `${SETTING_PREFIX}${key}`, JSON.stringify(selection), new Date().toISOString());
}
