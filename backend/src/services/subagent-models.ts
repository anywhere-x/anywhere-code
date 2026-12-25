import { getDb } from "../db";
import { buildModelConfigFromModelId, resolveEffectiveThinkingName } from "./model-config";
import type { SubagentModelScope } from "../../../contracts/subagent-model-scope";
import type { SubagentModelMode, SubagentModelSelection } from "../../../contracts/subagent-model";

export type SubagentModelPreference =
  | { mode: "fixed"; selection: SubagentModelSelection }
  | { mode: Exclude<SubagentModelMode, "fixed">; selection: null };

const SETTING_PREFIX = "subagent_model:";
const SCOPE_SETTING = "subagent_model_scope";

function listAvailableSubagentModelIds(owner: string): string[] {
  const rows = getDb().prepare(
    `SELECT m.id FROM models m
     JOIN providers p ON p.id = m.provider_id AND p.owner_user_id = m.owner_user_id
     WHERE m.owner_user_id = ? AND p.enabled = 1
     ORDER BY m.created_at DESC, m.id`,
  ).all(owner) as Array<{ id: string }>;
  return rows.map(({ id }) => id);
}

export function readSubagentModelScope(owner: string): SubagentModelScope {
  const row = getDb().prepare(
    "SELECT value FROM settings WHERE owner_user_id = ? AND key = ?",
  ).get(owner, SCOPE_SETTING) as { value: string } | undefined;
  return row ? parseModelScope(JSON.parse(row.value)) : { mode: "all" };
}

/** Resolve the saved account scope against the models available for this request. */
export function availableSubagentModelIds(owner: string): string[] {
  const scope = readSubagentModelScope(owner);
  const available = listAvailableSubagentModelIds(owner);
  if (scope.mode === "all") return available;
  const availableIds = new Set(available);
  return scope.model_ids.filter((id) => availableIds.has(id));
}

export function saveSubagentModelScope(owner: string, input: unknown): SubagentModelScope {
  const scope = parseModelScope(input);
  const db = getDb();
  return db.transaction(() => {
    if (scope.mode === "selected") {
      const available = new Set(listAvailableSubagentModelIds(owner));
      if (scope.model_ids.some((id) => !available.has(id))) {
        throw Object.assign(new Error("Model not found"), { status: 400, code: "MODEL_NOT_FOUND" });
      }
    }
    db.prepare(
      "INSERT INTO settings (owner_user_id, key, value, updated_at) VALUES (?, ?, ?, ?) "
        + "ON CONFLICT(owner_user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(owner, SCOPE_SETTING, JSON.stringify(scope), new Date().toISOString());
    return scope;
  }).immediate();
}

function parseModelScope(input: unknown): SubagentModelScope {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const { mode, model_ids } = input as Record<string, unknown>;
    const keys = Object.keys(input);
    if (mode === "all" && keys.length === 1) return { mode };
    if (mode === "selected" && keys.length === 2 && Array.isArray(model_ids)
      && model_ids.every((id): id is string => typeof id === "string" && id.trim().length > 0)
      && new Set(model_ids).size === model_ids.length) {
      return { mode, model_ids };
    }
  }
  throw Object.assign(new Error("Invalid subagent model scope"), { status: 400, code: "INVALID_ARGUMENT" });
}

export function readSubagentModelPreferences(owner: string): Map<string, SubagentModelPreference> {
  const rows = getDb().prepare(
    "SELECT key, value FROM settings WHERE owner_user_id = ? AND key LIKE ?",
  ).all(owner, `${SETTING_PREFIX}%`) as Array<{ key: string; value: string }>;
  return new Map(rows.map(({ key, value }) => {
    const saved = JSON.parse(value) as SubagentModelPreference | SubagentModelSelection | null;
    // Keep the old explicit inheritance distinct from a row that never existed.
    const preference: SubagentModelPreference = saved === null ? { mode: "inheritFixed", selection: null }
      : "mode" in saved ? saved : { mode: "fixed", selection: saved };
    return [key.slice(SETTING_PREFIX.length), preference];
  }));
}

export function resolveSubagentModel(selection: SubagentModelSelection, owner: string): Record<string, unknown> {
  const config = buildModelConfigFromModelId(selection.model_id, selection.thinking, getDb(), owner);
  if (!config) {
    throw Object.assign(new Error("The model configured for this subagent does not exist or its provider is disabled; pick a model again"), {
      status: 409, code: "MODEL_NOT_FOUND", retryable: false,
    });
  }
  return config;
}

export function normalizeSubagentModelPreference(mode: unknown, input: unknown, owner: string): SubagentModelPreference {
  // Older clients send only a selection object or null.
  const requestedMode = mode === undefined ? (input === null ? "inheritFixed" : "fixed") : mode;
  if (requestedMode === "automatic" || requestedMode === "inheritFixed") {
    if (input !== undefined && input !== null) {
      throw Object.assign(new Error(`${requestedMode} cannot specify a model selection`), { status: 400, code: "INVALID_ARGUMENT" });
    }
    return { mode: requestedMode, selection: null };
  }
  if (requestedMode !== "fixed") {
    throw Object.assign(new Error("Invalid subagent model mode"), { status: 400, code: "INVALID_ARGUMENT" });
  }
  const candidate = input as Partial<SubagentModelSelection> | undefined;
  if (!candidate || typeof candidate.model_id !== "string" || !candidate.model_id.trim()
    || typeof candidate.thinking !== "string" || !candidate.thinking.trim()) {
    throw Object.assign(new Error("model_id and thinking must be non-empty strings for a fixed model"), { status: 400, code: "INVALID_ARGUMENT" });
  }
  const selection = { model_id: candidate.model_id, thinking: candidate.thinking };
  resolveSubagentModel(selection, owner);
  selection.thinking = resolveEffectiveThinkingName(selection.thinking, selection.model_id, getDb(), owner)!;
  return { mode: "fixed", selection };
}

/** A null preference removes the account override and restores the Markdown definition. */
export function writeSubagentModelPreference(key: string, preference: SubagentModelPreference | null, owner: string): void {
  const db = getDb();
  if (preference === null) {
    db.prepare("DELETE FROM settings WHERE owner_user_id = ? AND key = ?").run(owner, `${SETTING_PREFIX}${key}`);
    return;
  }
  db.prepare(
    "INSERT INTO settings (owner_user_id, key, value, updated_at) VALUES (?, ?, ?, ?) "
      + "ON CONFLICT(owner_user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(owner, `${SETTING_PREFIX}${key}`, JSON.stringify(preference), new Date().toISOString());
}
