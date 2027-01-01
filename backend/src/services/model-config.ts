/** Saved model definitions are the sole runtime authority; catalogues only initialize drafts. */
import type { getDb } from '../db'
import modelDefaults from '../data/model-defaults.json'
import type {
  ModelDefinition,
  ModelWire,
  ModelHeaderValue,
} from '../../../contracts/model-definition'
export type { ModelDefinition, ModelWire } from '../../../contracts/model-definition'

export const POLICY_DEFAULT_CONTEXT_SIZE = 200_000
export const MIN_CONTEXT_SIZE = 4096
const MASK = '******'
const HEAD = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const RESERVED = new Set([
  'authorization',
  'x-api-key',
  'content-type',
  'accept',
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'proxy-authorization',
  'proxy-authenticate',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'anthropic-version',
  'x-session-id',
])
const BODY = new Set([
  'model',
  'input',
  'messages',
  'system',
  'instructions',
  'stream',
  'stream_options',
  'tools',
  'supports_custom_tools',
  'client_metadata',
  'prompt_cache_key',
])
export function parseTokenCount(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    const rounded = Math.round(value)
    return rounded > 0 ? rounded : null
  }
  if (typeof value !== 'string') return null
  const matched = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([kKmM]?)\s*$/.exec(value)
  if (!matched) return null
  const base = Number(matched[1])
  if (!Number.isFinite(base) || base <= 0) return null
  const scale = matched[2] ? (matched[2].toLowerCase() === 'k' ? 1_000 : 1_000_000) : 1
  return Math.round(base * scale)
}
export function modelConfigError(message: string): Error {
  return Object.assign(new Error(message), {
    status: 400,
    code: 'MODEL_CONFIG_INVALID',
    retryable: false,
  })
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function bucket(value: unknown, name: string): Record<string, unknown> {
  if (value === undefined) return {}
  if (!object(value)) throw modelConfigError(`${name} must be an object`)
  return structuredClone(value)
}
function checkJson(value: unknown, depth = 0): void {
  if (depth > 32) throw modelConfigError('model configuration is nested too deeply')
  if (Array.isArray(value)) {
    for (const item of value) checkJson(item, depth + 1)
    return
  }
  if (object(value))
    for (const [key, item] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key))
        throw modelConfigError('invalid JSON key')
      checkJson(item, depth + 1)
    }
}
function normalizeWire(
  raw: unknown,
  previous: ModelWire = {},
  extraFields: string[] = [],
): ModelWire {
  if (!object(raw)) throw modelConfigError('model parameters must be an object')
  const allowed = new Set([
    'parameters',
    'extra_body',
    'extra_headers',
    'response_header_forwarding',
    ...extraFields,
  ])
  if (Object.keys(raw).some((key) => !allowed.has(key)))
    throw modelConfigError('unknown model request field')
  const parameters = bucket(raw.parameters, 'parameters'),
    extra_body = bucket(raw.extra_body, 'extra_body')
  for (const key of [...Object.keys(parameters), ...Object.keys(extra_body)]) {
    if (BODY.has(key)) throw modelConfigError(`model parameter ${key} is owned by the engine`)
  }
  for (const key of ['temperature', 'max_tokens', 'max_output_tokens', 'max_completion_tokens'])
    if (key in extra_body) throw modelConfigError('sampling fields belong in parameters')
  if (
    parameters.temperature !== undefined &&
    parameters.temperature !== null &&
    (typeof parameters.temperature !== 'number' || !Number.isFinite(parameters.temperature))
  )
    throw modelConfigError('parameters.temperature must be a finite number')
  if (
    parameters.max_tokens !== undefined &&
    parameters.max_tokens !== null &&
    (typeof parameters.max_tokens !== 'number' ||
      !Number.isSafeInteger(parameters.max_tokens) ||
      parameters.max_tokens <= 0)
  )
    throw modelConfigError('parameters.max_tokens must be a positive integer')
  if ('max_output_tokens' in parameters || 'max_completion_tokens' in parameters)
    throw modelConfigError('use parameters.max_tokens for the output limit')
  const extra_headers = bucket(raw.extra_headers, 'extra_headers') as Record<
    string,
    ModelHeaderValue
  >
  const names = new Set<string>()
  if (Object.keys(extra_headers).length > 64) throw modelConfigError('too many headers')
  for (const [name, value] of Object.entries(extra_headers)) {
    if (!HEAD.test(name) || RESERVED.has(name.toLowerCase()) || names.has(name.toLowerCase()))
      throw modelConfigError('invalid, duplicate or engine-owned request header')
    names.add(name.toLowerCase())
    let text: unknown = value
    if (object(value) && Object.keys(value).length === 1 && typeof value.secret === 'string') {
      if (value.secret === MASK) {
        const old = Object.entries(previous.extra_headers ?? {}).find(
          ([key]) => key.toLowerCase() === name.toLowerCase(),
        )?.[1]
        if (!object(old) || typeof old.secret !== 'string' || old.secret === MASK)
          throw modelConfigError('masked secret has no saved value')
        value.secret = old.secret
      }
      text = value.secret
    }
    if (
      typeof text !== 'string' ||
      text.length > 8192 ||
      [...text].some(
        (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || c.charCodeAt(0) > 255,
      )
    )
      throw modelConfigError('header value must be a bounded string or a secret object')
  }
  const response_header_forwarding = bucket(
    raw.response_header_forwarding,
    'response_header_forwarding',
  ) as Record<string, string>
  if (Object.keys(response_header_forwarding).length > 64)
    throw modelConfigError('too many response header rules')
  const sources = new Set<string>()
  for (const [source, target] of Object.entries(response_header_forwarding)) {
    if (
      !HEAD.test(source) ||
      typeof target !== 'string' ||
      !HEAD.test(target) ||
      sources.has(source.toLowerCase()) ||
      names.has(target.toLowerCase()) ||
      RESERVED.has(target.toLowerCase())
    )
      throw modelConfigError('invalid or conflicting response header mapping')
    sources.add(source.toLowerCase())
    names.add(target.toLowerCase())
  }
  return {
    parameters,
    extra_body,
    extra_headers,
    response_header_forwarding: Object.fromEntries(
      Object.entries(response_header_forwarding).map(([a, b]) => [
        a.toLowerCase(),
        b.toLowerCase(),
      ]),
    ),
  }
}
export function normalizeModelDefinition(
  raw: unknown = {},
  previous?: ModelDefinition,
  apiFormat = 'chat',
): ModelDefinition {
  if (!object(raw)) throw modelConfigError('model definition must be an object')
  checkJson(raw)
  if (JSON.stringify(raw).length > 65536) throw modelConfigError('model definition is too large')
  const keys = new Set([
    'catalog_ref',
    'usage_notes',
    'input_types',
    'capabilities',
    'parameters',
    'extra_body',
    'extra_headers',
    'response_header_forwarding',
    'thinking',
  ])
  if (Object.keys(raw).some((key) => !keys.has(key)))
    throw modelConfigError('unknown model definition field')
  if (raw.usage_notes !== undefined && typeof raw.usage_notes !== 'string')
    throw modelConfigError('usage_notes must be a string')
  const usageNotes = typeof raw.usage_notes === 'string' ? raw.usage_notes.trim() : ''
  const input_types = raw.input_types === undefined ? ['text/plain'] : raw.input_types
  if (
    !Array.isArray(input_types) ||
    !input_types.length ||
    !input_types.every((x) => typeof x === 'string' && x.length > 0)
  )
    throw modelConfigError('input_types must be a nonempty string array')
  const cap = bucket(raw.capabilities, 'capabilities')
  for (const [key, value] of Object.entries(cap))
    if (
      !['tool_calling', 'custom_tools', 'structured_output', 'reasoning'].includes(key) ||
      typeof value !== 'boolean'
    )
      throw modelConfigError('invalid model capability')
  const thinking = raw.thinking === undefined ? {} : raw.thinking
  if (
    !object(thinking) ||
    (thinking.supports_off !== undefined && typeof thinking.supports_off !== 'boolean')
  )
    throw modelConfigError('invalid thinking configuration')
  if (Object.keys(thinking).some((key) => !['supports_off', 'off', 'levels', 'off_position'].includes(key)))
    throw modelConfigError('unknown thinking field')
  if (raw.catalog_ref !== undefined && typeof raw.catalog_ref !== 'string')
    throw modelConfigError('catalog_ref must be a string')
  const levels = thinking.levels === undefined ? [] : thinking.levels
  if (!Array.isArray(levels)) throw modelConfigError('thinking levels must be an array')
  const ids = new Set<string>()
  const normalized = levels.map((level) => {
    if (
      !object(level) ||
      typeof level.name !== 'string' ||
      !level.name.trim() ||
      level.name === 'off' ||
      ids.has(level.name)
    )
      throw modelConfigError('thinking tier names must be nonempty and unique')
    ids.add(level.name)
    return {
      name: level.name,
      ...normalizeWire(
        level,
        previous?.thinking.levels.find((x) => x.name === level.name),
        ['name'],
      ),
    }
  })
  if (thinking.off_position !== undefined && (
    typeof thinking.off_position !== 'number' || !Number.isInteger(thinking.off_position) ||
    thinking.off_position < 0 || thinking.off_position > normalized.length || thinking.supports_off === false
  )) throw modelConfigError('off_position must identify an available off option position')
  if (thinking.supports_off === false && !normalized.length)
    throw modelConfigError('forced thinking requires a tier')
  const definition = {
    ...(typeof raw.catalog_ref === 'string' ? { catalog_ref: raw.catalog_ref } : {}),
    ...(usageNotes ? { usage_notes: usageNotes } : {}),
    input_types: [...new Set(input_types)] as string[],
    capabilities: {
      tool_calling: cap.tool_calling !== false,
      ...(typeof cap.custom_tools === 'boolean' ? { custom_tools: cap.custom_tools } : {}),
      structured_output: cap.structured_output === true,
      reasoning: typeof cap.reasoning === 'boolean' ? cap.reasoning : normalized.length > 0,
    },
    ...normalizeWire(raw, previous, ['catalog_ref', 'usage_notes', 'input_types', 'capabilities', 'thinking']),
    thinking: {
      supports_off: thinking.supports_off !== false,
      off: normalizeWire(thinking.off ?? {}, previous?.thinking.off),
      levels: normalized,
      ...(typeof thinking.off_position === 'number' ? { off_position: thinking.off_position } : {}),
    },
  } as ModelDefinition
  definition.parameters.max_tokens ??= modelDefaults.max_tokens
  for (const selected of [definition.thinking.off, ...definition.thinking.levels]) {
    const wire = normalizeWire({
      parameters: merge(definition.parameters, selected.parameters ?? {}),
      extra_body: merge(definition.extra_body, selected.extra_body ?? {}),
      extra_headers: mergeHeaders(definition.extra_headers, selected.extra_headers),
      response_header_forwarding: {
        ...definition.response_header_forwarding,
        ...selected.response_header_forwarding,
      },
    })
    const finalBody = {
      ...wire.extra_body,
      ...Object.fromEntries(
        Object.entries(wire.parameters ?? {}).filter(
          ([key, value]) =>
            !['temperature', 'max_tokens'].includes(key) && value !== null && value !== undefined,
        ),
      ),
    }
    if (apiFormat === 'responses') {
      if ('store' in finalBody && finalBody.store !== false)
        throw modelConfigError('Responses store must be false')
      if (
        'include' in finalBody &&
        (!Array.isArray(finalBody.include) ||
          !finalBody.include.every((item) => typeof item === 'string'))
      )
        throw modelConfigError('Responses include must be an array of strings')
    }
  }
  return definition
}
export function storedModelDefinition(row: Record<string, unknown>): ModelDefinition {
  return normalizeModelDefinition(
    typeof row.definition === 'string' ? JSON.parse(row.definition) : (row.definition ?? {}),
    undefined,
    String(row.api_format ?? 'chat'),
  )
}
export function publicModelDefinition(definition: ModelDefinition): ModelDefinition {
  const result = structuredClone(definition)
  for (const wire of [result, result.thinking.off, ...result.thinking.levels]) {
    for (const value of Object.values(wire.extra_headers ?? {}))
      if (object(value)) value.secret = MASK
  }
  return result
}
function merge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out = { ...a }
  for (const [key, value] of Object.entries(b))
    out[key] =
      object(value) && object(out[key])
        ? merge(out[key] as Record<string, unknown>, value)
        : structuredClone(value)
  return out
}
function mergeHeaders(
  a: ModelWire['extra_headers'],
  b: ModelWire['extra_headers'],
): ModelWire['extra_headers'] {
  return Object.fromEntries(
    [...Object.entries(a ?? {}), ...Object.entries(b ?? {})].map(([key, value]) => [
      key.toLowerCase(),
      value,
    ]),
  )
}
export function modelSelectionMetadata(
  row: Record<string, unknown>,
) {
  const def = storedModelDefinition(row)
  const thinkingOptions = def.thinking.levels.map(level => ({ value: level.name, label: level.name }))
  if (def.thinking.supports_off && thinkingOptions.length) {
    thinkingOptions.splice(def.thinking.off_position ?? 0, 0, { value: 'off', label: 'off' })
  }
  return {
    context_size: parseTokenCount(row.context_size) ?? POLICY_DEFAULT_CONTEXT_SIZE,
    multimodal: def.input_types.some((t) => t.startsWith('image/')),
    input_types: def.input_types,
    capabilities: def.capabilities,
    definition: publicModelDefinition(def),
    thinking_options: thinkingOptions,
  }
}
/** The AI reviewer's tier: the first of the model's public tier list (RV-01/RV-04). A model that declares no tier
 *  gives the reviewer none to run on, and that is said plainly. */
function reviewerTier(model: unknown, options: Array<{ value?: string }>): string {
  const first = options[0]?.value
  if (!first) throw modelConfigError(`${String(model)} declares no thinking tier, so the AI reviewer has none to run on`)
  return first
}

/** A run names its thinking tier. An absent, blank or null tier is refused with the tiers the model has, so the
 *  caller is told what to choose instead of being given the first one. */
function requireThinkingTier(
  thinking: string | null | undefined,
  model: unknown,
  options: Array<{ value?: string }>,
): string {
  const tier = typeof thinking === 'string' ? thinking.trim() : ''
  if (tier) return tier
  const tiers = options.map((option) => option.value).filter((value): value is string => Boolean(value))
  throw modelConfigError(`no thinking tier was chosen for ${String(model)}; choose one: ${tiers.join(', ') || 'none'}`)
}

export function resolveEffectiveThinkingName(
  thinking: string,
  modelId: string,
  db: ReturnType<typeof getDb>,
  owner: string,
): string | null {
  const row = db
    .prepare('SELECT definition,api_format FROM models WHERE id=? AND owner_user_id=?')
    .get(modelId, owner) as Record<string, unknown> | undefined
  if (!row) return null
  const def = storedModelDefinition(row)
  // "off" that this model cannot take is not the lowest tier: a session that asked for no thinking does not
  // run on the lowest one in its place.
  if (thinking === 'off' && !def.thinking.supports_off) {
    throw modelConfigError(`this model cannot turn thinking off; choose one of its tiers: ${def.thinking.levels.map((level) => level.name).join(', ')}`)
  }
  return thinking
}
/** A model as it is offered for selection, not as it runs: it declares its tiers and chooses none. Used for the
 *  models a subagent may pick from, where the tier is written by the dispatch that selects one. A model built this
 *  way carries no `thinking_level`, so no default tier is declared for it anywhere downstream. */
export function listModelInCatalogue(
  modelId: string,
  db: ReturnType<typeof getDb>,
  owner: string,
): Record<string, unknown> | null {
  return buildModelConfigWithMode(modelId, db, owner, { tier: "none" })
}

/** The AI reviewer's model (RV-01/RV-04): it runs on the first tier of the model's public tier list, on purpose.
 *  A reviewer's judgement is single and bounded, so it is given the cheapest tier the model offers. */
export function buildReviewerModelConfig(
  modelId: string,
  db: ReturnType<typeof getDb>,
  owner: string,
): Record<string, unknown> | null {
  // The first tier of the public tier list is read through the same lookup every other builder uses, so a model
  // whose provider is disabled is refused here exactly as it is for a run.
  return buildModelConfigWithMode(modelId, db, owner, { tier: "first" })
}

/** A model as it runs: `thinking` is the tier it runs on, and it is required. A null or missing tier is refused at
 *  run time as well as by the type, so a caller that loses the tier cannot quietly get a model without one. */
export function buildModelConfigFromModelId(
  modelId: string,
  thinking: string,
  db: ReturnType<typeof getDb>,
  owner: string,
): Record<string, unknown> | null {
  return buildModelConfigWithMode(modelId, db, owner, { tier: "named", thinking })
}

/** Title generation prefers off, including for models without a thinking picker. */
export function buildTitleModelConfig(modelId: string, db: ReturnType<typeof getDb>, owner: string) {
  return buildModelConfigWithMode(modelId, db, owner, { tier: "title" })
}

/** How a model's tier is settled: none (the model is listed, not run), a tier the caller named, or the first tier
 *  of the public list — the AI reviewer's choice alone (RV-01/RV-04). */
type BuildMode = { tier: "title" } | { tier: "none" } | { tier: "named"; thinking: string } | { tier: "first" }

function buildModelConfigWithMode(
  modelId: string,
  db: ReturnType<typeof getDb>,
  owner: string,
  mode: BuildMode,
): Record<string, unknown> | null {
  const row = db
    .prepare(
      `SELECT m.*,p.api_key AS p_api_key,p.base_url AS p_base_url,p.provider_type,p.enabled
    FROM models m LEFT JOIN providers p ON m.provider_id=p.id AND m.owner_user_id=p.owner_user_id
    WHERE m.id=? AND m.owner_user_id=?`,
    )
    .get(modelId, owner) as Record<string, unknown> | undefined
  if (!row || row.enabled === 0) return null
  const def = storedModelDefinition(row)
  // No tier is chosen for the caller: the first tier of a model's list is its lowest one, and it is not taken
  // in place of a missing choice. A run names its tier or does not start.
  const options = modelSelectionMetadata(row).thinking_options
  const tier = mode.tier === "none" ? null
    : mode.tier === "title" ? (def.thinking.supports_off ? "off" : def.thinking.levels[0].name)
    : mode.tier === "first" ? reviewerTier(row.model, options)
    : requireThinkingTier(mode.thinking, row.model, options)
  // A listed model is not run, so it has no wire of its own: every field it carries is one every tier shares.
  const wire = tier === null ? null : resolveModelWire(def, tier)
  const provider = String(row.provider_type || row.provider || 'openai')
  const format = row.api_format === 'responses' ? 'responses' : 'chat'
  if (format === 'responses' && provider !== 'openai')
    throw modelConfigError('Responses requires an OpenAI-compatible provider')
  const config = {
    id: modelId,
    provider,
    model: row.model,
    api_format: format,
    ...(format === 'responses' ? { supports_custom_tools: def.capabilities.custom_tools ?? modelDefaults.supports_custom_tools } : {}),
    api_key: row.p_api_key || row.api_key || 'placeholder',
    ...(row.p_base_url || row.base_url ? { base_url: row.p_base_url || row.base_url } : {}),
    context_size: parseTokenCount(row.context_size) ?? POLICY_DEFAULT_CONTEXT_SIZE,
    input_types: def.input_types,
    capabilities: def.capabilities,
    ...(def.usage_notes ? { usage_notes: def.usage_notes } : {}),
    ...(wire ?? {}),
  }
  const modelBody = vendorBody(def)
  const modelTemperature = def.parameters.temperature
  const thinkingLevels = [
    ...(def.thinking.supports_off ? ['off'] : []),
    ...def.thinking.levels.map((level) => level.name),
  ].map((id) => {
    const effective = resolveModelWire(def, id)
    const extra_body = Object.fromEntries(
      Object.entries(vendorBody(effective)).filter(([key, value]) =>
        JSON.stringify(value) !== JSON.stringify(modelBody[key]),
      ),
    )
    const temperature = effective.parameters?.temperature
    return { id, extra_body, ...(temperature !== modelTemperature ? { temperature } : {}) }
  })
  nextLevelsOf.set(config, { model_body: modelBody, temperature: modelTemperature, levels: thinkingLevels })
  return config
}

/**
 * Keep model and thinking-level bodies available to the catalogue composer.
 * The engine applies overrides by top-level key, so a level that changes part of a nested object
 * carries that whole object's effective value from the saved model definition.
 */
export type NextLevels = {
  model_body: Record<string, unknown>
  temperature: unknown
  levels: Array<{ id: string; extra_body: Record<string, unknown>; temperature?: unknown }>
}
const nextLevelsOf = new WeakMap<object, NextLevels>()

function vendorBody(wire: ModelWire): Record<string, unknown> {
  return {
    ...wire.extra_body,
    ...Object.fromEntries(Object.entries(wire.parameters ?? {}).filter(([key, value]) =>
      key !== 'temperature' && key !== 'max_tokens' && value != null,
    )),
  }
}

/** The authoritative level declaration registered for a product model config, if it came from `buildModelConfigFromModelId`. */
export function registeredNextLevels(modelConfig: unknown): NextLevels | undefined {
  return modelConfig && typeof modelConfig === 'object' ? nextLevelsOf.get(modelConfig) : undefined
}

/**
 * Carry the registration from a product model config onto the legacy engine model built from it (the legacy model is
 * assembled from an explicit key set, so the side channel does not travel by itself). Returns whether anything was
 * carried. The legacy model object itself gains no property — its wire is unchanged.
 */
export function registerNextLevels(target: object, source: unknown): boolean {
  const levels = registeredNextLevels(source)
  if (!levels) return false
  nextLevelsOf.set(target, levels)
  return true
}

export function resolveModelWire(
  def: ModelDefinition,
  thinking: string,
): ModelWire & { thinking_level: string } {
  const effective = thinking
  // "off" is a tier only where the model declares it. The normalised definition always carries an `off` entry, so
  // without this check a model that cannot turn thinking off would be sent as though it could, and the provider
  // would decide what that means.
  if (effective === 'off' && !def.thinking.supports_off) {
    throw modelConfigError(`this model cannot turn thinking off; choose one of its tiers: ${def.thinking.levels.map((level) => level.name).join(', ')}`)
  }
  const selected =
    effective === 'off'
      ? def.thinking.off
      : def.thinking.levels.find((level) => level.name === effective)
  if (!selected) throw modelConfigError('selected thinking tier is not available; choose it again')
  const parameters = merge(def.parameters, selected.parameters ?? {})
  parameters.max_tokens ??= modelDefaults.max_tokens
  const extra_headers = mergeHeaders(def.extra_headers, selected.extra_headers)!
  const response_header_forwarding = {
    ...def.response_header_forwarding,
    ...selected.response_header_forwarding,
  }
  if (!Object.hasOwn(extra_headers, 'user-agent') && Object.keys(extra_headers).length < 64
    && !Object.values(response_header_forwarding).some(name => name.toLowerCase() === 'user-agent'))
    extra_headers['user-agent'] = modelDefaults.user_agent
  return {
    thinking_level: effective,
    parameters,
    extra_body: merge(def.extra_body, selected.extra_body ?? {}),
    extra_headers,
    response_header_forwarding,
  }
}
