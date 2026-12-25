/**Product-side resource management routes — independent CRUD for models/tools/skills.

The product manages these resources itself (they live in the product SQLite) and does not call the engine directly.
When a session is created, sessions/create resolves the references into a format the engine understands.

Models hang off providers — provider_type/api_key/base_url are inherited from the provider.

The former `POST /capabilities` (proxying the old engine's framework built-in ModelCard catalogue
at `POST /v1/models`) is gone: the new engine has no model catalogue endpoint, and the model facts the dropdown needs
(context window, Responses support) already live in the product's own `models` / model policy tables. Asking the engine
again only adds an unreachable dependency. Model key sealing is not here either: it happens where the model config is
assembled for the engine (the `$enc` envelope, see sealSecret in `services/engine/seal.ts`).
*/

import { Router } from 'express'
import { randomUUID } from 'crypto'
import { getDb } from '../db'
import { resolveRequestUserId } from '../middleware/auth'
import { sendError } from '../i18n/errors'
import {
  MIN_CONTEXT_SIZE,
  parseTokenCount,
  POLICY_DEFAULT_CONTEXT_SIZE,
  normalizeModelDefinition,
  storedModelDefinition,
  resolveModelWire,
} from '../services/model-config'
import { listModels } from '../services/product-models'
import { modelCatalog } from '../services/model-catalog'

const router = Router()
const now = () => new Date().toISOString()

/** Default endpoint used when a provider kind has no explicit base_url. */
const PROVIDER_DEFAULT_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
}

// ===== Model management =====

router.get('/', (req, res) => {
  res.json({ items: listModels(resolveRequestUserId(req), false) })
})

router.get('/available', (req, res) => {
  res.json({ items: listModels(resolveRequestUserId(req), true) })
})

/** Context-window input parsing: **may be left empty** (empty = the product backend falls back "policy-table recommendation → built-in default").
 * Accepts a plain number and the "1M" / "200K" forms; only "filled in but invalid" is rejected, with text that can go straight back to the user. */
function parseContextSizeInput(
  value: unknown,
): { ok: true; parsed: number | null } | { ok: false; code: string } {
  if (value === undefined || value === null || value === '') return { ok: true, parsed: null }
  const parsed = parseTokenCount(value)
  if (parsed === null || parsed < MIN_CONTEXT_SIZE) {
    return {
      ok: false,
      code: 'CONTEXT_SIZE_INVALID',
    }
  }
  return { ok: true, parsed }
}

/** The public catalogue is used only by explicit model-page actions. */
router.get('/catalog', async (req, res) => {
  try {
    const providerId = req.query.provider_id
    if (providerId !== undefined && (typeof providerId !== 'string' || !providerId)) { sendError(req, res, 404, {code:'PROVIDER_NOT_FOUND'}); return }
    const provider = providerId ? getDb().prepare('SELECT base_url,provider_type FROM providers WHERE id=? AND owner_user_id=?').get(String(providerId), resolveRequestUserId(req)) as {base_url: string | null; provider_type: string} | undefined : undefined
    if (providerId && !provider) { sendError(req, res, 404, {code:'PROVIDER_NOT_FOUND'}); return }
    res.json(
      await modelCatalog(
        String(req.query.query ?? ''),
        String(req.query.api_format ?? 'chat'),
        provider?.provider_type ?? String(req.query.provider_type ?? 'openai'),
        req.query.refresh === '1',
        provider ? provider.base_url || PROVIDER_DEFAULT_BASE_URLS[provider.provider_type] : undefined,
      ),
    )
  } catch {
    res.json({ items: [], source: 'unavailable', recommendation: null })
  }
})

function invalidDefinition(res: import('express').Response, error: unknown) {
  res.status(400).json({
    code: 'MODEL_CONFIG_INVALID',
    error: error instanceof Error ? error.message : 'Invalid model configuration',
    retryable: false,
  })
}
router.post('/create', (req, res) => {
  const { provider_id, model, api_format = 'chat', context_size, definition = {} } = req.body
  if (
    typeof model !== 'string' ||
    !model.trim() ||
    typeof provider_id !== 'string' ||
    !provider_id
  ) {
    sendError(req, res, 400, { code: 'MISSING_FIELD', params: { field: 'model/provider_id' } })
    return
  }
  const db = getDb(),
    owner = resolveRequestUserId(req)
  const provider = db
    .prepare('SELECT * FROM providers WHERE id=? AND owner_user_id=?')
    .get(provider_id, owner) as Record<string, unknown> | undefined
  if (!provider) {
    sendError(req, res, 404, { code: 'PROVIDER_NOT_FOUND' })
    return
  }
  if (
    !['chat', 'responses'].includes(api_format) ||
    (api_format === 'responses' && provider.provider_type !== 'openai')
  ) {
    sendError(req, res, 400, { code: 'API_FORMAT_INVALID' })
    return
  }
  const size = parseContextSizeInput(context_size)
  if (!size.ok) {
    sendError(req, res, 400, { code: size.code, params: { min: MIN_CONTEXT_SIZE } })
    return
  }
  try {
    const parsed = normalizeModelDefinition(definition, undefined, api_format),
      id = `model_${randomUUID().slice(0, 12)}`,
      ts = now()
    db.prepare(
      `INSERT INTO models(id,owner_user_id,provider_id,model,api_format,provider,api_key,base_url,context_size,definition,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      owner,
      provider_id,
      model.trim(),
      api_format,
      provider.provider_type,
      provider.api_key || null,
      provider.base_url || null,
      size.parsed ?? POLICY_DEFAULT_CONTEXT_SIZE,
      JSON.stringify(parsed),
      ts,
      ts,
    )
    res.json({ id, created: true })
  } catch (error) {
    invalidDefinition(res, error)
  }
})
router.post('/update', (req, res) => {
  const { id } = req.body
  if (typeof id !== 'string' || !id) {
    sendError(req, res, 400, { code: 'ID_REQUIRED' })
    return
  }
  const db = getDb(),
    owner = resolveRequestUserId(req)
  const row = db.prepare('SELECT * FROM models WHERE id=? AND owner_user_id=?').get(id, owner) as
    Record<string, unknown> | undefined
  if (!row) {
    sendError(req, res, 404, { code: 'MODEL_NOT_FOUND' })
    return
  }
  for (const field of ['provider_id', 'model']) {
    if (
      req.body[field] !== undefined &&
      (typeof req.body[field] !== 'string' || !req.body[field].trim())
    ) {
      sendError(req, res, 400, { code: 'NON_EMPTY_STRING_FIELD_REQUIRED', params: { field } })
      return
    }
  }
  if (req.body.api_format !== undefined && !['chat', 'responses'].includes(req.body.api_format)) {
    sendError(req, res, 400, { code: 'API_FORMAT_INVALID' })
    return
  }
  const providerId = req.body.provider_id ?? row.provider_id
  const provider = db
    .prepare('SELECT * FROM providers WHERE id=? AND owner_user_id=?')
    .get(providerId, owner) as Record<string, unknown> | undefined
  if (!provider) {
    sendError(req, res, 404, { code: 'PROVIDER_NOT_FOUND' })
    return
  }
  const name = req.body.model ?? row.model,
    format = req.body.api_format ?? row.api_format
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    !['chat', 'responses'].includes(format) ||
    (format === 'responses' && provider.provider_type !== 'openai')
  ) {
    sendError(req, res, 400, { code: 'API_FORMAT_INVALID' })
    return
  }
  const size = parseContextSizeInput(
    req.body.context_size === undefined ? row.context_size : req.body.context_size,
  )
  if (!size.ok) {
    sendError(req, res, 400, { code: size.code, params: { min: MIN_CONTEXT_SIZE } })
    return
  }
  try {
    const old = storedModelDefinition(row),
      definition = normalizeModelDefinition(
        req.body.definition === undefined ? old : req.body.definition,
        old,
        String(format),
      )
    db.prepare(
      `UPDATE models SET provider_id=?,model=?,api_format=?,provider=?,api_key=?,base_url=?,context_size=?,definition=?,updated_at=? WHERE id=? AND owner_user_id=?`,
    ).run(
      providerId,
      name.trim(),
      format,
      provider.provider_type,
      provider.api_key || null,
      provider.base_url || null,
      size.parsed ?? POLICY_DEFAULT_CONTEXT_SIZE,
      JSON.stringify(definition),
      now(),
      id,
      owner,
    )
    res.json({ id, updated: true })
  } catch (error) {
    invalidDefinition(res, error)
  }
})
router.post('/duplicate', (req, res) => {
  const db = getDb(),
    owner = resolveRequestUserId(req),
    { id } = req.body
  if (typeof id !== 'string' || !id) {
    sendError(req, res, 400, { code: 'ID_REQUIRED' })
    return
  }
  const row = db.prepare('SELECT * FROM models WHERE id=? AND owner_user_id=?').get(id, owner) as
    Record<string, unknown> | undefined
  if (!row) {
    sendError(req, res, 404, { code: 'MODEL_NOT_FOUND' })
    return
  }
  const copy = `model_${randomUUID().slice(0, 12)}`,
    ts = now()
  db.prepare(
    `INSERT INTO models(id,owner_user_id,provider_id,model,api_format,provider,api_key,base_url,context_size,definition,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    copy,
    owner,
    row.provider_id,
    row.model,
    row.api_format,
    row.provider,
    row.api_key,
    row.base_url,
    row.context_size,
    row.definition,
    ts,
    ts,
  )
  res.json({ id: copy, created: true })
})

/**Delete a product model catalogue entry; configs already live in engine sessions stay independent. */
router.post('/delete', (req, res) => {
  const { id } = req.body as { id?: string }
  if (!id) {
    sendError(req, res, 400, { code: 'ID_REQUIRED' })
    return
  }
  const db = getDb()
  const owner = resolveRequestUserId(req)
  db.prepare('DELETE FROM models WHERE id = ? AND owner_user_id = ?').run(id, owner)
  // The config identity ledger stays zero: sessions hold no model reference —
  // when an engine-passed-through ID points at a deleted catalogue entry, the existence check on GET naturally falls back to null.
  res.json({ id, deleted: true })
})

/**
 * Probe one model's connectivity: send one minimal request to the provider using the base_url + api_key
 * from the model snapshot to verify reachability, auth and model availability, using the same effective output
 * limit as chat.
 *
 * openai responses models go to /responses; openai Chat models go to /chat/completions; anthropic goes to /v1/messages.
 * Returns ``{ ok, latency_ms, http_status?, error? }`` — a successful request (auth failures included) returns
 * 200 and ``ok`` distinguishes the outcome, so the frontend can show a friendly hint.
 */
async function probeModelConnectivity(row: {
  provider: string
  model: string
  base_url: string | null
  api_key: string | null
  api_format: 'chat' | 'responses'
  definition?: string
}): Promise<{
  ok: boolean
  latency_ms: number
  http_status?: number
  error?: string
}> {
  const provider = row.provider || 'openai'
  const baseUrl = (row.base_url || PROVIDER_DEFAULT_BASE_URLS[provider] || '').replace(/\/+$/, '')
  const apiKey = row.api_key
  if (!apiKey) {
    return { ok: false, latency_ms: 0, error: 'API key is not configured' }
  }
  if (!baseUrl) {
    return { ok: false, latency_ms: 0, error: 'Base URL is not configured' }
  }
  const started = Date.now()
  const wire = resolveModelWire(
    storedModelDefinition({ definition: row.definition, api_format: row.api_format }),
    'off',
  )
  const params = {
    ...wire.extra_body,
    ...Object.fromEntries(
      Object.entries(wire.parameters ?? {}).filter(
        ([, value]) => value !== null && value !== undefined,
      ),
    ),
  }
  const secrets = [apiKey]
  const extraHeaders: Record<string, string> = {}
  for (const [name, value] of Object.entries(wire.extra_headers ?? {})) {
    if (typeof value === 'string') extraHeaders[name] = value
    else {
      extraHeaders[name] = value.secret
      secrets.push(value.secret)
    }
  }
  const safe = (text: string) =>
    secrets.reduce((out, value) => (value ? out.split(value).join('[redacted]') : out), text)
  try {
    let url: string
    let headers: Record<string, string>
    let body: string
    if (provider === 'openai' && row.api_format === 'responses') {
      url = `${baseUrl}/responses`
      headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }
      body = JSON.stringify({
        ...params,
        max_tokens: undefined,
        model: row.model,
        store: false,
        include: [
          ...new Set([
            ...(Array.isArray(params.include) ? params.include : []),
            'reasoning.encrypted_content',
          ]),
        ],
        max_output_tokens: params.max_tokens,
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'ping' }] }],
      })
    } else if (provider === 'anthropic') {
      // base_url may or may not carry /v1 (the default is https://api.anthropic.com).
      const base = /\/v1\/?$/.test(baseUrl) ? baseUrl : `${baseUrl}/v1`
      url = `${base}/messages`
      headers = {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      }
      body = JSON.stringify({
        ...params,
        model: row.model,
        max_tokens: params.max_tokens,
        messages: [{ role: 'user', content: 'ping' }],
      })
    } else {
      // openai (including third-party OpenAI-compatible endpoints)
      url = `${baseUrl}/chat/completions`
      headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }
      body = JSON.stringify({
        ...params,
        model: row.model,
        max_tokens: params.max_tokens,
        messages: [{ role: 'user', content: 'ping' }],
      })
    }
    const resp = await fetch(url, {
      method: 'POST',
      headers: { ...headers, ...extraHeaders },
      body,
      signal: AbortSignal.timeout(15_000),
    })
    const latency_ms = Date.now() - started
    if (resp.ok) return { ok: true, latency_ms, http_status: resp.status }
    // On failure, extract as readable an error as possible from the body (vendors structure errors differently).
    let message = `HTTP ${resp.status}`
    try {
      const data = await resp.json()
      const err = (data as { error?: unknown }).error
      const candidate =
        typeof err === 'string'
          ? err
          : err && typeof err === 'object'
            ? (err as { message?: unknown }).message
            : undefined
      if (typeof candidate === 'string') message = safe(candidate)
    } catch {
      /* Non-JSON response body; keep the HTTP status as the hint. */
    }
    return { ok: false, latency_ms, http_status: resp.status, error: message }
  } catch (err) {
    return {
      ok: false,
      latency_ms: Date.now() - started,
      error: safe(err instanceof Error ? err.message : String(err)),
    }
  }
}

/**POST /api/models/test-connectivity — test one model's connectivity and report the latency. */
router.post('/test-connectivity', async (req, res) => {
  const { id } = req.body as { id?: string }
  if (!id) {
    sendError(req, res, 400, { code: 'ID_REQUIRED' })
    return
  }
  const db = getDb()
  const owner = resolveRequestUserId(req)
  // JOIN providers for the provider's current values, with the same priority as chat's buildModelConfigFromModelId:
  // the provider's current type/api_key/base_url win and the models snapshot is only a fallback — otherwise a provider
  // that rotated its key / changed base_url would still be tested with the old credentials and fail spuriously.
  const row = db
    .prepare(
      `SELECT m.provider, m.model, m.api_format, m.base_url, m.api_key, m.definition,
           p.provider_type AS p_provider_type, p.base_url AS p_base_url, p.api_key AS p_api_key
     FROM models m LEFT JOIN providers p ON m.provider_id = p.id AND p.owner_user_id = m.owner_user_id
     WHERE m.id = ? AND m.owner_user_id = ?`,
    )
    .get(id, owner) as
    | {
        provider?: string
        model?: string
        api_format?: string
        definition?: string
        base_url?: string | null
        api_key?: string | null
        p_provider_type?: string | null
        p_base_url?: string | null
        p_api_key?: string | null
      }
    | undefined
  if (!row) {
    sendError(req, res, 404, { code: 'MODEL_NOT_FOUND' })
    return
  }
  const result = await probeModelConnectivity({
    provider: row.p_provider_type || row.provider || 'openai',
    model: row.model || '',
    base_url: (row.p_base_url || row.base_url) ?? null,
    api_key: (row.p_api_key || row.api_key) ?? null,
    api_format: row.api_format === 'responses' ? 'responses' : 'chat',
    definition: row.definition,
  })
  res.json({ id, model: row.model, ...result })
})

export default router
