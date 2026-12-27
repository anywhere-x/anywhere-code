/**Provider routes — manage model providers (name/provider type/base_url/api_key).
  * Models hang off a provider and share provider_type/api_key/base_url.
  * All reads and writes are isolated per signed-in account (owner_user_id) — an id from another account is always 404. */

import { Router } from "express";
import { randomUUID } from "crypto";
import { getDb } from "../db";
import { resolveRequestUserId } from "../middleware/auth";
import { REDACTED_MASK } from "../services/redact";
import { sendError } from "../i18n/errors";

import { createProviderWithModels, previewProviderModels, discoverProviderModels, importProviderModels, ProviderModelsError } from '../services/provider-models';

const router = Router();
const now = () => new Date().toISOString();

/** The provider types the engine's model protocol adapters recognise (one of these names selects the adapter). */
const VALID_PROVIDER_TYPES = ["openai", "anthropic"];

/** Provider list serialization: **fields are built explicitly, not run through the whole-table redactSettings mask**.
 *
  * This endpoint is the settings page's own CRUD — the user is entitled to see and edit the
  * base_url they entered (an endpoint address, not key material), and masking it to ****** would make the edit dialog
  * write the mask back, destroying the real URL.
  * The redact wordlist mirrors the redaction semantics of the engine's public config payload (where base_url is a
  * sensitive key); that applies to "mirroring the engine's public payload", not here.
  * Only api_key is a secret: masked, with an api_key_configured flag. */
function serializeProvider(row: Record<string, unknown>) {
  return {
    id: row.id,
    name: row.name,
    provider_type: row.provider_type,
    base_url: (row.base_url as string | null) ?? null,
    api_key:
      typeof row.api_key === "string" && row.api_key.trim()
        ? REDACTED_MASK
        : (row.api_key as string | null) ?? null,
    enabled: row.enabled,
    created_at: row.created_at,
    updated_at: row.updated_at,
    api_key_configured: Boolean(row.api_key),
  };
}

/**GET /api/providers — provider list (redacted, this account's domain). */
router.get("/", (req, res) => {
  const owner = resolveRequestUserId(req);
  const rows = getDb().prepare(
    "SELECT * FROM providers WHERE owner_user_id = ? ORDER BY created_at DESC",
  ).all(owner) as Array<Record<string, unknown>>;
  res.json({ items: rows.map(serializeProvider) });
});

/**POST /api/providers/create — create a provider (owned by this account). */
router.post("/create", (req, res) => {
  const owner = resolveRequestUserId(req);
  const { name, provider_type, base_url, api_key } = req.body as {
    name?: string; provider_type?: string; base_url?: string; api_key?: string;
  };
  if (!name || !provider_type) {
    sendError(req, res, 400, { code: "PROVIDER_FIELDS_REQUIRED" });
    return;
  }
  if (!VALID_PROVIDER_TYPES.includes(provider_type)) {
    sendError(req, res, 400, { code: "PROVIDER_TYPE_INVALID", params: { allowed: VALID_PROVIDER_TYPES.join(", ") } });
    return;
  }
  const id = `prov_${randomUUID().slice(0, 12)}`;
  const ts = now();
  getDb().prepare(
    "INSERT INTO providers (id, owner_user_id, name, provider_type, base_url, api_key, enabled, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(id, owner, name, provider_type, base_url || null, api_key || null, 1, ts, ts);
  res.json({ id, created: true });
});

/**POST /api/providers/update — update a provider (this account's domain only).
  * An empty api_key means unchanged (so editing cannot blank it out); submitting the redaction
  * mask for api_key/base_url also means unchanged (so a client cannot echo the GET mask over the real value). */
router.post("/update", (req, res) => {
  const owner = resolveRequestUserId(req);
  const { id, name, provider_type, base_url, api_key } = req.body as {
    id?: string; name?: string; provider_type?: string; base_url?: string; api_key?: string;
  };
  if (!id) { sendError(req, res, 400, { code: "ID_REQUIRED" }); return; }
  if (provider_type && !VALID_PROVIDER_TYPES.includes(provider_type)) {
    sendError(req, res, 400, { code: "PROVIDER_TYPE_INVALID", params: { allowed: VALID_PROVIDER_TYPES.join(", ") } });
    return;
  }
  const db = getDb();
  const exists = db.prepare("SELECT 1 FROM providers WHERE id = ? AND owner_user_id = ?").get(id, owner);
  if (!exists) { sendError(req, res, 404, { code: "PROVIDER_NOT_FOUND" }); return; }
  // Before switching to a non-openai type, check whether Responses models remain: the Responses API only supports
  // openai providers, and changing the type with responses models present breaks the chat path immediately.
  if (provider_type && provider_type !== "openai") {
    const conflict = db.prepare(
      "SELECT model FROM models WHERE provider_id = ? AND owner_user_id = ? AND api_format = 'responses' LIMIT 1",
    ).get(id, owner) as { model?: string } | undefined;
    if (conflict) {
      sendError(req, res, 409, { code: "PROVIDER_HAS_RESPONSES_MODELS", params: { model: conflict.model ?? "" } });
      return;
    }
  }
  const updates: string[] = [];
  const params: unknown[] = [];
  if (name !== undefined) { updates.push("name = ?"); params.push(name); }
  if (provider_type !== undefined) { updates.push("provider_type = ?"); params.push(provider_type); }
  // base_url: an echoed mask means unchanged (the same guard as api_key) — GET once returned a mask, and a client
  // echoing the form back must not overwrite the real URL with it.
  if (base_url !== undefined && base_url !== REDACTED_MASK) {
    updates.push("base_url = ?"); params.push(base_url || null);
  }
  // An empty api_key means unchanged (protects the existing key); the redaction mask returned by GET also means
  // unchanged (so a client cannot echo the mask over the real key).
  if (typeof api_key === "string" && api_key.trim() && api_key !== REDACTED_MASK) {
    updates.push("api_key = ?"); params.push(api_key);
  }
  updates.push("updated_at = ?"); params.push(now(), id, owner);
  db.prepare(`UPDATE providers SET ${updates.join(", ")} WHERE id = ? AND owner_user_id = ?`).run(...params);
  res.json({ id, updated: true });
});

/**POST /api/providers/delete — delete a provider and all its models (this account's domain only).
  * Sessions already created on the engine keep their own model config. */
router.post("/delete", (req, res) => {
  const owner = resolveRequestUserId(req);
  const { id } = req.body as { id?: string };
  if (!id) { sendError(req, res, 400, { code: "ID_REQUIRED" }); return; }
  const db = getDb();
  const deleteProvider = db.transaction((providerId: string) => {
    if (!db.prepare("SELECT 1 FROM providers WHERE id = ? AND owner_user_id = ?").get(providerId, owner)) {
      return -1;
    }
    const result = db.prepare(
      "DELETE FROM models WHERE provider_id = ? AND owner_user_id = ?",
    ).run(providerId, owner);

    db.prepare("DELETE FROM providers WHERE id = ? AND owner_user_id = ?").run(providerId, owner);
    return result.changes;
  });
  const deletedModels = deleteProvider(id);
  if (deletedModels < 0) { sendError(req, res, 404, { code: "PROVIDER_NOT_FOUND" }); return; }
  res.json({ id, deleted: true, deleted_models: deletedModels });
});

/**POST /api/providers/enable — enable/disable a provider (this account's domain only; touches the enabled column alone). */
router.post("/enable", (req, res) => {
  const owner = resolveRequestUserId(req);
  const { id, enabled } = req.body as { id?: string; enabled?: boolean };
  if (!id) { sendError(req, res, 400, { code: "ID_REQUIRED" }); return; }
  if (typeof enabled !== "boolean") { sendError(req, res, 400, { code: "BOOLEAN_FIELD_REQUIRED", params: { field: "enabled" } }); return; }
  const db = getDb();
  const exists = db.prepare("SELECT 1 FROM providers WHERE id = ? AND owner_user_id = ?").get(id, owner);
  if (!exists) { sendError(req, res, 404, { code: "PROVIDER_NOT_FOUND" }); return; }
  db.prepare("UPDATE providers SET enabled = ?, updated_at = ? WHERE id = ? AND owner_user_id = ?")
    .run(enabled ? 1 : 0, now(), id, owner);
  res.json({ id, enabled, updated: true });
});

function discoveryError(req: import('express').Request, res: import('express').Response, error: unknown) {
  if (error instanceof ProviderModelsError) sendError(req, res, error.status, { code: error.code, retryable: error.retryable });
  else sendError(req, res, 502, { code: 'PROVIDER_MODELS_NETWORK', retryable: true });
}
router.post('/models/preview', async (req, res) => {
  try { res.json(await previewProviderModels(req.body)); }
  catch (error) { discoveryError(req, res, error); }
});
router.post('/create-with-models', (req, res) => {
  try { res.json(createProviderWithModels(resolveRequestUserId(req), req.body)); }
  catch (error) {
    if (error instanceof ProviderModelsError) discoveryError(req, res, error);
    else sendError(req, res, 500, { code: 'INTERNAL_ERROR', retryable: true });
  }
});
router.get('/:id/models', async (req, res) => {
  try { res.json(await discoverProviderModels(req.params.id, resolveRequestUserId(req), String(req.query.api_format ?? 'chat') as 'chat' | 'responses')); }
  catch (error) { discoveryError(req, res, error); }
});
router.post('/:id/models/import', (req, res) => {
  try { res.json(importProviderModels(req.params.id, resolveRequestUserId(req), req.body)); }
  catch (error) {
    if (error instanceof ProviderModelsError) discoveryError(req, res, error);
    else sendError(req, res, 500, { code: 'INTERNAL_ERROR', retryable: true });
  }
});

export default router;
