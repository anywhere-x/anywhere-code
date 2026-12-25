/** Builtin provider facts take precedence; the OpenCode directory only supplements them. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import builtin from '../data/model-catalog.json'
import { productConfig } from '../config'
import { normalizeModelDefinition, POLICY_DEFAULT_CONTEXT_SIZE } from './model-config'
import type {
  ModelCatalogEntry,
  ModelCatalogResult,
  ModelCatalogSnapshot,
  ModelThinkingLevel,
} from '../../../contracts/model-definition'

const PROVIDERS = ['openai', 'anthropic', 'deepseek', 'moonshotai', 'zhipuai', 'zai', 'alibaba', 'alibaba-cn', 'minimax', 'minimax-cn'] as const
const SOURCE = 'https://models.opencode.ai/api.json'
const CACHE_SCHEMA = 1
const MAX_BYTES = 12_000_000
const TTL = 3_600_000
type RecordValue = Record<string, unknown>
type RawProvider = RecordValue & { models: Record<string, RecordValue> }
type RawCatalog = Record<string, RawProvider>
function isRecord(value: unknown): value is RecordValue {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Validate selected provider records before accepting an entire supplement. */
function rawCatalog(raw: unknown, requireModels = true): RawCatalog {
  if (!isRecord(raw)) throw new Error('invalid catalogue')
  const result: RawCatalog = {}
  let count = 0
  for (const id of PROVIDERS) {
    const provider = raw[id]
    if (provider === undefined) continue
    if (!isRecord(provider) || !isRecord(provider.models) || (provider.name !== undefined && typeof provider.name !== 'string')) throw new Error('invalid catalogue provider')
    const models: Record<string, RecordValue> = {}
    for (const [model, value] of Object.entries(provider.models)) {
      if (!model || !isRecord(value)) throw new Error('invalid catalogue model')
      for (const key of ['name', 'id']) if (value[key] !== undefined && typeof value[key] !== 'string') throw new Error('invalid model text')
      for (const key of ['tool_call', 'structured_output', 'reasoning']) if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new Error('invalid model capability')
      if (value.limit !== undefined && (!isRecord(value.limit) || Object.values(value.limit).some(limit => typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0))) throw new Error('invalid model limit')
      if (value.modalities !== undefined) {
        if (!isRecord(value.modalities) || Object.values(value.modalities).some(types => !Array.isArray(types) || types.some(type => typeof type !== 'string'))) throw new Error('invalid model modalities')
      }
      if (value.reasoning_options !== undefined && (!Array.isArray(value.reasoning_options) || value.reasoning_options.some(option => !isRecord(option) || typeof option.type !== 'string' || (option.values !== undefined && (!Array.isArray(option.values) || option.values.some(level => typeof level !== 'string'))) || (option.min !== undefined && (typeof option.min !== 'number' || !Number.isFinite(option.min) || option.min < 0))))) throw new Error('invalid reasoning options')
      models[model] = value
      count++
    }
    result[id] = { ...provider, models }
  }
  if (requireModels && !count) throw new Error('empty catalogue')
  return result
}

const builtinRaw: RawCatalog = rawCatalog(Object.fromEntries(builtin.providers.map(provider => [provider.id, {
  ...provider,
  models: Object.fromEntries(provider.models.map(model => [model.id, model])),
}])))

/** Arrays and explicit false/zero values are authoritative, including empty arrays. */
function fillMissing(local: RecordValue, supplement: RecordValue): RecordValue {
  const result: RecordValue = { ...supplement, ...local }
  for (const [key, value] of Object.entries(local)) {
    if (isRecord(value) && isRecord(supplement[key])) result[key] = fillMissing(value, supplement[key])
  }
  return result
}
function mergedCatalog(supplement?: RawCatalog): RawCatalog {
  const result: RawCatalog = {}
  for (const id of PROVIDERS) {
    const local = builtinRaw[id], incoming = supplement?.[id]
    if (!local) {
      if (incoming) result[id] = incoming
      continue
    }
    const models = { ...incoming?.models }
    for (const [model, value] of Object.entries(local.models)) {
      const merged = fillMissing(value, incoming?.models[model] ?? {})
      // An explicit builtin denial cannot acquire reasoning controls from a supplement.
      if (value.reasoning === false && !Object.hasOwn(value, 'reasoning_options')) delete merged.reasoning_options
      models[model] = merged
    }
    result[id] = { ...incoming, ...local, models }
  }
  return result
}

/** Convert a single provider record into a complete, protocol-specific import definition. */
export function catalogEntries(raw: unknown, format: string, protocol: string): ModelCatalogEntry[] {
  const providers = rawCatalog(raw, false)
  const entries: ModelCatalogEntry[] = []
  for (const providerId of PROVIDERS) {
    const p = providers[providerId]
    if (!p) continue
    for (const [model, value] of Object.entries(p.models)) {
      const modalities = value.modalities as { input?: string[] } | undefined
      const input = modalities?.input ?? ['text']
      const input_types = ['text/plain', ...(input.includes('image') ? ['image/jpeg', 'image/png', 'image/webp'] : [])]
      const options = (value.reasoning_options ?? []) as RecordValue[]
      const effort = options.find(item => item.type === 'effort')
      const values = (effort?.values ?? []) as string[]
      const wire = (level: string) => format === 'responses'
        ? { extra_body: { reasoning: { effort: level } } }
        : { extra_body: { reasoning_effort: level } }
      const budget = options.find(item => item.type === 'budget_tokens')
      const budgetValue = typeof budget?.min === 'number' && budget.min > 0 ? budget.min : undefined
      const budgetWire = budgetValue ? {
        parameters: { temperature: 1, max_tokens: budgetValue + 1024 },
        extra_body: { thinking: { type: 'enabled', budget_tokens: budgetValue } },
      } : undefined
      const levels: ModelThinkingLevel[] = protocol === 'openai'
        ? values.map(name => ({ name, ...wire(name) }))
        : values.map(name => ({ name, ...(budgetWire ?? {}), extra_body: { ...budgetWire?.extra_body, output_config: { effort: name } } }))
      const limit = value.limit as { context?: number; output?: number } | undefined
      entries.push({
        id: `${providerId}/${model}`,
        provider_id: providerId,
        provider_name: String(p.name ?? providerId),
        model,
        name: String(value.name ?? model),
        context_size: typeof limit?.context === 'number' && limit.context > 0 ? limit.context : POLICY_DEFAULT_CONTEXT_SIZE,
        definition: normalizeModelDefinition({
          catalog_ref: `${providerId}/${model}`,
          input_types,
          parameters: typeof limit?.output === 'number' && limit.output > 0
            ? { max_tokens: limit.output } : {},
          capabilities: {
            ...(typeof value.tool_call === 'boolean' ? { tool_calling: value.tool_call } : {}),
            ...(typeof value.structured_output === 'boolean' ? { structured_output: value.structured_output } : {}),
            ...(typeof value.reasoning === 'boolean' ? { reasoning: value.reasoning } : {}),
          },
          thinking: { supports_off: !levels.length, off: {}, levels },
        }, undefined, format),
      })
    }
  }
  return entries
}

export type CatalogSnapshot = ModelCatalogSnapshot
interface CachedCatalog { source: typeof SOURCE; schema: typeof CACHE_SCHEMA; raw: RawCatalog; time: number }
let memo: CachedCatalog | undefined
let loaded: Promise<void> | undefined
let pending: Promise<void> | undefined
const cachePath = () => path.join(productConfig.dataRoot, 'model-catalog-opencode.json')
async function loadCache(): Promise<void> {
  try {
    if ((await fs.stat(cachePath())).size > MAX_BYTES) return
    const cached: unknown = JSON.parse(await fs.readFile(cachePath(), 'utf8'))
    if (!isRecord(cached) || cached.source !== SOURCE || cached.schema !== CACHE_SCHEMA || typeof cached.time !== 'number' || !Number.isFinite(cached.time) || cached.time <= 0 || cached.time > Date.now()) return
    const raw = rawCatalog(cached.raw)
    catalogEntries(raw, 'chat', 'openai')
    catalogEntries(raw, 'chat', 'anthropic')
    memo = { source: SOURCE, schema: CACHE_SCHEMA, raw, time: cached.time }
  } catch {
    // A missing, invalid, or retired cache never blocks the bundled directory.
  }
}
async function rejectResponse(response: Response, error: Error): Promise<never> {
  try {
    await response.body?.cancel(error)
  } catch {
    // Cleanup failures must not replace the original download rejection.
  }
  throw error
}
async function download(): Promise<RawCatalog> {
  const response = await fetch(SOURCE, { redirect: 'error', signal: AbortSignal.timeout(8000) })
  if (!response.ok) return rejectResponse(response, new Error('catalogue download failed'))
  const length = Number(response.headers.get('content-length'))
  if (length > MAX_BYTES) return rejectResponse(response, new Error('catalogue is too large'))
  if (!response.body) throw new Error('empty catalogue response')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BYTES) throw new Error('catalogue is too large')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return rawCatalog(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}
async function refresh(): Promise<void> {
  const raw = await download()
  catalogEntries(raw, 'chat', 'openai')
  catalogEntries(raw, 'chat', 'anthropic')
  const next: CachedCatalog = { source: SOURCE, schema: CACHE_SCHEMA, raw, time: Date.now() }
  // A disk failure must not discard a successfully downloaded supplement.
  memo = next
  const target = cachePath(), temporary = `${target}.${randomUUID()}.tmp`
  try {
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
    await fs.rename(temporary, target)
  } catch {
    await fs.rm(temporary, { force: true }).catch(() => {})
  }
}
export async function modelCatalogSnapshot(format = 'chat', protocol = 'openai', force = false): Promise<CatalogSnapshot> {
  await (loaded ??= loadCache())
  let source: ModelCatalogResult['source'] = 'cache'
  if (force || !memo || Date.now() - memo.time > TTL) {
    try {
      pending ??= refresh().finally(() => { pending = undefined })
      await pending
      source = 'online'
    } catch {
      // Keep both the builtin directory and the last successful supplement.
    }
  }
  return { items: catalogEntries(mergedCatalog(memo?.raw), format, protocol), source }
}
export async function modelCatalog(query: string, format = 'chat', protocol = 'openai', force = false, providerApi?: string): Promise<ModelCatalogResult> {
  const snapshot = await modelCatalogSnapshot(format, protocol, force)
  const needle = query.trim().toLowerCase()
  const resolved = createCatalogModelResolver(snapshot.items, providerApi)(query)
  const candidates = snapshot.items.filter(item => !needle || `${item.id} ${item.name} ${item.provider_name}`.toLowerCase().includes(needle))
  const ordered = resolved.entry ? [resolved.entry, ...candidates.filter(item => item.id !== resolved.entry!.id)] : candidates
  return { source: snapshot.source, recommendation: resolved.entry, items: ordered.slice(0, 100) }
}

const OFFICIAL_HOSTS: Record<string, string> = {
  'api.openai.com': 'openai', 'api.anthropic.com': 'anthropic', 'api.deepseek.com': 'deepseek',
  'api.moonshot.ai': 'moonshotai', 'api.moonshot.cn': 'moonshotai', 'open.bigmodel.cn': 'zhipuai',
  'api.z.ai': 'zai', 'dashscope.aliyuncs.com': 'alibaba-cn', 'dashscope-intl.aliyuncs.com': 'alibaba',
  'api.minimax.io': 'minimax', 'api.minimaxi.com': 'minimax-cn', 'api.minimax.cn': 'minimax-cn',
}
function officialProvider(endpoint?: string): string | undefined {
  if (!endpoint) return undefined
  try {
    const url = new URL(endpoint)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || (url.port && url.port !== (url.protocol === 'https:' ? '443' : '80'))) return undefined
    return OFFICIAL_HOSTS[url.hostname]
  } catch { return undefined }
}
/** Compare every calling field without depending on object key insertion order. */
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]))
  return value
}
function signature(entry: ModelCatalogEntry): string {
  const { catalog_ref: _ref, ...definition } = entry.definition
  return JSON.stringify(stableValue({ context_size: entry.context_size, definition }))
}
export interface CatalogModelResolution {
  entry: ModelCatalogEntry | null
  match: 'matched' | 'ambiguous' | 'unmatched'
  candidates: ModelCatalogEntry[]
}
/** Resolve only complete calling IDs. An explicit supplier reference keeps its entire entry. */
export function createCatalogModelResolver(items: ModelCatalogEntry[], providerApi?: string): (model: string) => CatalogModelResolution {
  const allowed = items.filter(item => (PROVIDERS as readonly string[]).includes(item.provider_id))
    .sort((a, b) => PROVIDERS.indexOf(a.provider_id as typeof PROVIDERS[number]) - PROVIDERS.indexOf(b.provider_id as typeof PROVIDERS[number]))
  const byId = new Map(allowed.map(item => [item.id, item]))
  const byModel = new Map<string, ModelCatalogEntry[]>()
  for (const item of allowed) byModel.set(item.model, [...(byModel.get(item.model) ?? []), item])
  const official = officialProvider(providerApi)
  return model => {
    const exact = byId.get(model)
    if (exact) return { entry: exact, match: 'matched', candidates: [] }
    const candidates = byModel.get(model) ?? []
    const preferred = candidates.find(item => item.provider_id === official)
    if (preferred) return { entry: preferred, match: 'matched', candidates: [] }
    if (!candidates.length) return { entry: null, match: 'unmatched', candidates: [] }
    if (candidates.every(item => signature(item) === signature(candidates[0]))) return { entry: candidates[0], match: 'matched', candidates: [] }
    return { entry: null, match: 'ambiguous', candidates }
  }
}
