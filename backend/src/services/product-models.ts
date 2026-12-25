import { getDb } from "../db";
import { modelSelectionMetadata } from "./model-config";

type ModelCatalogRow = Record<string, unknown> & {
  id: string;
  model: string;
  provider_name: string | null;
};

/** The model catalogue relates to providers per user; picking a catalogue entry only offers models of enabled providers.
 *
 * Thinking option values and labels preserve the saved name; display translation belongs to the product selector. */
export function listModels(owner: string, availableOnly: boolean) {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT m.id, m.model, m.provider_id, m.provider, m.api_format, m.context_size,
            m.definition, m.created_at, m.updated_at, p.name AS provider_name, p.provider_type,
            p.enabled AS provider_enabled, p.api_key AS provider_api_key, m.api_key
     FROM models m LEFT JOIN providers p ON m.provider_id = p.id AND p.owner_user_id = m.owner_user_id
     WHERE m.owner_user_id = ? ${availableOnly ? 'AND p.enabled = 1' : ''}
     ORDER BY m.created_at DESC`,
    )
    .all(owner) as ModelCatalogRow[]
  return rows.map((row) => {
    const { api_key, provider_api_key, definition: _definition, ...publicRow } = row
    const provider = String(row.provider_type || row.provider || 'openai')
    return {
      ...publicRow,
      provider_enabled: row.provider_enabled === 1 ? 1 : 0,
      api_key_configured: Boolean(provider_api_key || api_key),
      ...modelSelectionMetadata(row),
      ...(!availableOnly ? { context_size: row.context_size } : {}),
      responses_supported: provider === 'openai',
    }
  })
}
