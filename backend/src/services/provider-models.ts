/** Provider discovery shares a credential-safe path for saved providers and unsaved drafts. */
import { createHash, randomUUID } from 'node:crypto'
import { getDb } from '../db'
import { modelCatalogSnapshot, createCatalogModelResolver, type CatalogSnapshot } from './model-catalog'
import { MIN_CONTEXT_SIZE, POLICY_DEFAULT_CONTEXT_SIZE, normalizeModelDefinition } from './model-config'
import type { ModelImportItem, ProviderModelsErrorCode, ProviderModelsImportRequest, ProviderModelsImportResult, ProviderModelsResult, ProviderConnectionDraft, ProviderDraftModelsRequest, ProviderCreateWithModelsRequest, ProviderCreateWithModelsResult } from '../../../contracts/model-definition'

export class ProviderModelsError extends Error {
  constructor(readonly code: ProviderModelsErrorCode | 'PROVIDER_NOT_FOUND' | 'API_FORMAT_INVALID' | 'INVALID_REQUEST' | 'REQUEST_ID_INVALID' | 'PROVIDER_FIELDS_REQUIRED' | 'PROVIDER_TYPE_INVALID', readonly status = 502, readonly retryable = false) { super(code) }
}
interface Provider { id: string; provider_type: string; base_url: string | null; api_key: string | null }
const MAX_BYTES = 12_000_000
const MAX_MODELS = 5000
const DEFAULT_BASE: Record<string, string> = { openai: 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com' }

function validateFormat(provider: Pick<Provider, 'provider_type'>, format: unknown): asserts format is 'chat' | 'responses' {
  if (typeof format !== 'string' || !['chat', 'responses'].includes(format) || !['openai', 'anthropic'].includes(provider.provider_type) || (format === 'responses' && provider.provider_type !== 'openai')) throw new ProviderModelsError('API_FORMAT_INVALID', 400)
}
function draftProvider(draft: ProviderConnectionDraft): Provider {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new ProviderModelsError('INVALID_REQUEST', 400)
  if (!['openai', 'anthropic'].includes(draft.provider_type)) throw new ProviderModelsError('PROVIDER_TYPE_INVALID', 400)
  if ((draft.base_url !== undefined && typeof draft.base_url !== 'string') || (draft.api_key !== undefined && typeof draft.api_key !== 'string')) throw new ProviderModelsError('INVALID_REQUEST', 400)
  const provider = { id: '', provider_type: draft.provider_type, base_url: draft.base_url || null, api_key: draft.api_key || null }
  listUrl(provider)
  return provider
}
function providerFor(id: string, owner: string, format: unknown): Provider {
  const provider = getDb().prepare('SELECT id,provider_type,base_url,api_key FROM providers WHERE id=? AND owner_user_id=?').get(id, owner) as Provider | undefined
  if (!provider) throw new ProviderModelsError('PROVIDER_NOT_FOUND', 404)
  validateFormat(provider, format)
  return provider
}
function listUrl(provider: Provider): URL {
  try {
    const url = new URL(provider.base_url || DEFAULT_BASE[provider.provider_type]!)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error()
    let prefix = url.pathname.replace(/\/+$/, '')
    if (provider.provider_type === 'anthropic' && !prefix.endsWith('/v1')) prefix += '/v1'
    url.pathname = prefix + '/models'
    return url
  } catch { throw new ProviderModelsError('PROVIDER_MODELS_URL_INVALID', 400) }
}
async function cancelBody(response: Response) {
  try { await response.body?.cancel() } catch { /* Keep the declared status/size error even if releasing its body fails. */ }
}
async function readPage(response: Response, remaining: number): Promise<{ body: Record<string, unknown>; bytes: number }> {
  if (Number(response.headers.get('content-length')) > remaining) { await cancelBody(response); throw new ProviderModelsError('PROVIDER_MODELS_TOO_LARGE') }
  if (!response.body) throw new ProviderModelsError('PROVIDER_MODELS_RESPONSE_INVALID')
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > remaining) {
        try { await reader.cancel() } catch { /* Size remains the authoritative failure if releasing the stream also fails. */ }
        throw new ProviderModelsError('PROVIDER_MODELS_TOO_LARGE')
      }
      chunks.push(chunk.value)
    }
  } finally { reader.releaseLock() }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray((body as Record<string, unknown>).data)) throw new Error()
    return { body: body as Record<string, unknown>, bytes }
  } catch { throw new ProviderModelsError('PROVIDER_MODELS_RESPONSE_INVALID') }
}
function validModel(value: unknown): value is string {
  return typeof value === 'string' && !!value && value === value.trim() && value.length <= 512 && ![...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
}
async function remoteIds(provider: Provider): Promise<string[]> {
  const url = listUrl(provider)
  const headers: Record<string, string> = { accept: 'application/json' }
  if (provider.provider_type === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01'
    if (provider.api_key) headers['x-api-key'] = provider.api_key
    url.searchParams.set('limit', '100')
  } else if (provider.api_key) headers.authorization = `Bearer ${provider.api_key}`
  const signal = AbortSignal.timeout(15_000), ids = new Set<string>(), cursors = new Set<string>()
  let remaining = MAX_BYTES
  try {
    for (let page = 0; page < 100; page++) {
      const response = await fetch(url, { headers, signal, redirect: 'manual' })
      if (!response.ok) await cancelBody(response)
      if (response.status >= 300 && response.status < 400) throw new ProviderModelsError('PROVIDER_MODELS_REDIRECT')
      if ([401, 403].includes(response.status)) throw new ProviderModelsError('PROVIDER_MODELS_AUTH_FAILED')
      if ([404, 405, 501].includes(response.status)) throw new ProviderModelsError('PROVIDER_MODELS_UNSUPPORTED')
      if (!response.ok) throw new ProviderModelsError('PROVIDER_MODELS_UPSTREAM_FAILED', 502, response.status === 429 || response.status >= 500)
      const { body, bytes } = await readPage(response, remaining)
      remaining -= bytes
      if (body.has_more !== undefined && typeof body.has_more !== 'boolean') throw new ProviderModelsError('PROVIDER_MODELS_RESPONSE_INVALID')
      if (provider.provider_type === 'openai' && body.has_more === true) throw new ProviderModelsError('PROVIDER_MODELS_RESPONSE_INVALID')
      for (const item of body.data as unknown[]) {
        const id = item && typeof item === 'object' ? (item as Record<string, unknown>).id : undefined
        if (!validModel(id)) throw new ProviderModelsError('PROVIDER_MODELS_RESPONSE_INVALID')
        ids.add(id)
        if (ids.size > MAX_MODELS) throw new ProviderModelsError('PROVIDER_MODELS_TOO_LARGE')
      }
      if (provider.provider_type !== 'anthropic' || body.has_more !== true) return [...ids]
      if (!validModel(body.last_id) || cursors.has(body.last_id)) throw new ProviderModelsError('PROVIDER_MODELS_RESPONSE_INVALID')
      cursors.add(body.last_id)
      url.searchParams.set('after_id', body.last_id)
    }
    throw new ProviderModelsError('PROVIDER_MODELS_TOO_LARGE')
  } catch (error) {
    if (error instanceof ProviderModelsError) throw error
    throw new ProviderModelsError(signal.aborted ? 'PROVIDER_MODELS_TIMEOUT' : 'PROVIDER_MODELS_NETWORK', 502, true)
  }
}
export async function discoverProviderModels(id: string, owner: string, format: 'chat' | 'responses'): Promise<ProviderModelsResult> {
  const provider = providerFor(id, owner, format)
  const existing = new Set((getDb().prepare('SELECT model FROM models WHERE provider_id=? AND owner_user_id=? AND api_format=?').all(id, owner, format) as Array<{ model: string }>).map(row => row.model))
  return discoverModels(provider, format, existing)
}
export async function previewProviderModels(request: ProviderDraftModelsRequest): Promise<ProviderModelsResult> {
  const provider = draftProvider(request)
  validateFormat(provider, request.api_format)
  return discoverModels(provider, request.api_format, new Set())
}
async function discoverModels(provider: Provider, format: 'chat' | 'responses', existing: Set<string>): Promise<ProviderModelsResult> {
  const ids = await remoteIds(provider)
  let catalog: CatalogSnapshot = { items: [], source: 'unavailable' }
  if (ids.length) {
    try { catalog = await modelCatalogSnapshot(format, provider.provider_type) } catch { /* Discovery remains usable without public recommendations. */ }
  }
  const resolve = createCatalogModelResolver(catalog.items, provider.base_url || DEFAULT_BASE[provider.provider_type])
  return {
    catalog_source: catalog.source,
    items: ids.map(model => {
      const resolved = resolve(model)
      const match = resolved.entry
      return {
        model, already_added: existing.has(model), catalog_match: resolved.match,
        context_size: match?.context_size ?? POLICY_DEFAULT_CONTEXT_SIZE,
        definition: match ? structuredClone(match.definition) : normalizeModelDefinition({}, undefined, format),
        ...(resolved.match === 'ambiguous' ? { candidates: structuredClone(resolved.candidates) } : {}),
      }
    }),
  }
}
export function createProviderWithModels(owner: string, request: ProviderCreateWithModelsRequest): ProviderCreateWithModelsResult {
  const provider = draftProvider(request)
  if (typeof request.name !== 'string' || !request.name.trim()) throw new ProviderModelsError('PROVIDER_FIELDS_REQUIRED', 400)
  if (typeof request.request_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.request_id)) throw new ProviderModelsError('REQUEST_ID_INVALID', 400)
  validateFormat(provider, request.models?.api_format)
  if (!Array.isArray(request.models?.items)) throw new ProviderModelsError('MODEL_IMPORT_INVALID', 400)
  const id = `prov_${createHash('sha256').update(JSON.stringify([owner, request.request_id.toLowerCase()])).digest('hex')}`
  const db = getDb()
  return db.transaction(() => {
    const existing = db.prepare('SELECT owner_user_id,name,provider_type,base_url,api_key FROM providers WHERE id=?').get(id) as (Omit<Provider, 'id'> & { owner_user_id: string; name: string }) | undefined
    if (existing && (existing.owner_user_id !== owner || existing.name !== request.name || existing.provider_type !== provider.provider_type || existing.base_url !== provider.base_url || existing.api_key !== provider.api_key)) throw new ProviderModelsError('PROVIDER_CREATE_CONFLICT', 409)
    if (!existing) {
      const now = new Date().toISOString()
      db.prepare('INSERT INTO providers(id,owner_user_id,name,provider_type,base_url,api_key,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,1,?,?)').run(id, owner, request.name, provider.provider_type, provider.base_url, provider.api_key, now, now)
    }
    const models = request.models.items.length ? importProviderModels(id, owner, request.models) : { created: [], skipped: [] }
    return { id, created: !existing, models }
  }).immediate()
}
export function importProviderModels(id: string, owner: string, request: ProviderModelsImportRequest): ProviderModelsImportResult {
  // Validate the full snapshot before any writes; the transaction rechecks current provider facts.
  providerFor(id, owner, request?.api_format)
  if (!Array.isArray(request?.items) || !request.items.length || request.items.length > MAX_MODELS) throw new ProviderModelsError('MODEL_IMPORT_INVALID', 400)
  const names = new Set<string>(), items: ModelImportItem[] = []
  for (const item of request.items) {
    if (!item || typeof item !== 'object' || Object.keys(item).some(key => !['model', 'context_size', 'definition'].includes(key)) || !validModel(item.model) || names.has(item.model) || !Number.isSafeInteger(item.context_size) || item.context_size < MIN_CONTEXT_SIZE || !item.definition) throw new ProviderModelsError('MODEL_IMPORT_INVALID', 400)
    names.add(item.model)
    try { items.push({ model: item.model, context_size: item.context_size, definition: normalizeModelDefinition(item.definition, undefined, request.api_format) }) }
    catch { throw new ProviderModelsError('MODEL_IMPORT_INVALID', 400) }
  }
  const db = getDb()
  return db.transaction(() => {
    const provider = providerFor(id, owner, request.api_format)
    const result: ProviderModelsImportResult = { created: [], skipped: [] }
    const find = db.prepare('SELECT id FROM models WHERE owner_user_id=? AND provider_id=? AND model=? AND api_format=? ORDER BY created_at,id LIMIT 1')
    const insert = db.prepare('INSERT INTO models(id,owner_user_id,provider_id,model,api_format,provider,api_key,base_url,context_size,definition,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    const now = new Date().toISOString()
    for (const item of items) {
      const existing = find.get(owner, id, item.model, request.api_format) as { id: string } | undefined
      if (existing) { result.skipped.push({ id: existing.id, model: item.model }); continue }
      const modelId = `model_${randomUUID().slice(0, 12)}`
      insert.run(modelId, owner, id, item.model, request.api_format, provider.provider_type, provider.api_key || null, provider.base_url || null, item.context_size, JSON.stringify(item.definition), now, now)
      result.created.push({ id: modelId, model: item.model })
    }
    return result
  }).immediate()
}
