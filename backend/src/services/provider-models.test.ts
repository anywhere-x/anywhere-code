import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SCHEMA_SQL } from '../db/schema'
import { normalizeModelDefinition, buildModelConfigFromModelId, modelSelectionMetadata, POLICY_DEFAULT_CONTEXT_SIZE } from './model-config'
import { catalogEntries } from './model-catalog'
import type { CatalogSnapshot } from './model-catalog'
const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, catalog: { items: [], source: 'unavailable' } as CatalogSnapshot }))
vi.mock('../db', () => ({ getDb: () => state.db }))
vi.mock('./model-catalog', async (importOriginal) => ({ ...(await importOriginal<typeof import('./model-catalog')>()), modelCatalogSnapshot: vi.fn(async () => state.catalog) }))
import { createProviderWithModels, previewProviderModels, discoverProviderModels, importProviderModels } from './provider-models'
const KEY = 'fixture-private-provider-value'
const fetchMock = vi.fn<typeof fetch>()
function provider(type = 'openai', base = 'https://fixture.invalid/v1/', owner = 'local-user') {
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,base_url,api_key,enabled,created_at,updated_at) VALUES('p',?,'Fixture',?,?,?,1,'n','n')").run(owner, type, base, KEY)
}
const item = (model: string) => ({ model, context_size: 64000, definition: normalizeModelDefinition({}) })
beforeEach(() => {
  state.db = new Database(':memory:'); state.db.exec(SCHEMA_SQL)
  state.catalog = { items: [], source: 'unavailable' }
  fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { state.db.close(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

const draft = () => ({ name: 'Draft', provider_type: 'openai' as const, base_url: 'https://fixture.invalid/v1', api_key: KEY, request_id: 'e140c548-27ce-4f36-8c52-8f869dc7dc00', models: { api_format: 'chat' as const, items: [item('one'), item('two')] } })

it('previews an unsaved draft with catalogue defaults and no provider or model writes', async () => {
  provider()
  importProviderModels('p', 'local-user', { api_format: 'chat', items: [item('one')] })
  const before = state.db.prepare('SELECT total_changes() AS n').get()
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'one' }] })))
  const result = await previewProviderModels({ ...draft(), api_format: 'chat' })
  expect(result.items).toMatchObject([{ model: 'one', already_added: false, catalog_match: 'unmatched' }])
  expect(JSON.stringify(result)).not.toContain(KEY)
  expect(state.db.prepare('SELECT total_changes() AS n').get()).toEqual(before)
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM providers').get()).toEqual({ n: 1 })
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 1 })
})
it.each([
  [{ provider_type: 'anthropic', api_format: 'responses' }, 'API_FORMAT_INVALID'],
  [{ api_format: ['chat'] }, 'API_FORMAT_INVALID'],
  [{ base_url: 'file:///private' }, 'PROVIDER_MODELS_URL_INVALID'],
  [{ base_url: 'https://user:secret@fixture.invalid/' }, 'PROVIDER_MODELS_URL_INVALID'],
  [{ base_url: 'https://fixture.invalid/#secret' }, 'PROVIDER_MODELS_URL_INVALID'],
  [{ api_key: 123 }, 'INVALID_REQUEST'],
] as const)('rejects invalid drafts before fetching (%j)', async (change, code) => {
  await expect(previewProviderModels({ ...draft(), api_format: 'chat', ...change } as never)).rejects.toMatchObject({ code, status: 400 })
  expect(fetchMock).not.toHaveBeenCalled()
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM providers').get()).toEqual({ n: 0 })
})
it('creates a provider and selected models once per owner and request UUID', () => {
  const first = createProviderWithModels('alice', draft())
  const retry = createProviderWithModels('alice', { ...draft(), request_id: draft().request_id.toUpperCase() })
  expect(first.created).toBe(true)
  expect(first.models.created).toHaveLength(2)
  expect(retry).toEqual({ id: first.id, created: false, models: { created: [], skipped: first.models.created } })
  const other = createProviderWithModels('bob', draft())
  expect(other.id).not.toBe(first.id)
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM providers').get()).toEqual({ n: 2 })
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 4 })
  expect(JSON.stringify(first)).not.toContain(KEY)
})
it.each([{ name: 'Changed' }, { provider_type: 'anthropic' as const }, { base_url: 'https://elsewhere.invalid' }, { api_key: 'changed' }])('rejects changed provider facts on retry (%j)', change => {
  const first = createProviderWithModels('alice', draft())
  expect(() => createProviderWithModels('alice', { ...draft(), ...change })).toThrow('PROVIDER_CREATE_CONFLICT')
  expect(state.db.prepare('SELECT name,api_key FROM providers WHERE id=?').get(first.id)).toEqual({ name: 'Draft', api_key: KEY })
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 2 })
})
it('checks ownership even when an existing derived ID has a different owner', () => {
  const first = createProviderWithModels('alice', draft())
  state.db.prepare('UPDATE providers SET owner_user_id=? WHERE id=?').run('bob', first.id)
  expect(() => createProviderWithModels('alice', draft())).toThrow('PROVIDER_CREATE_CONFLICT')
})
it('allows provider-only confirmation while rejecting invalid format and request UUID', () => {
  const request = { ...draft(), models: { api_format: 'chat' as const, items: [] } }
  expect(() => createProviderWithModels('alice', { ...request, request_id: 'invalid' })).toThrow('REQUEST_ID_INVALID')
  expect(() => createProviderWithModels('alice', { ...request, models: { ...request.models, api_format: 'invalid' } } as never)).toThrow('API_FORMAT_INVALID')
  const first = createProviderWithModels('alice', request)
  expect(first).toMatchObject({ created: true, models: { created: [], skipped: [] } })
  expect(createProviderWithModels('alice', request)).toEqual({ ...first, created: false })
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 0 })
})
it('rolls back the new provider and all models on invalid batches and SQLite insert failures', () => {
  expect(() => createProviderWithModels('alice', { ...draft(), models: { api_format: 'chat', items: [item('valid'), { ...item('invalid'), context_size: 1 }] } })).toThrow('MODEL_IMPORT_INVALID')
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM providers').get()).toEqual({ n: 0 })
  state.db.exec("CREATE TRIGGER reject_confirmation BEFORE INSERT ON models WHEN NEW.model='two' BEGIN SELECT RAISE(ABORT,'fixture'); END;")
  expect(() => createProviderWithModels('alice', draft())).toThrow('fixture')
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM providers').get()).toEqual({ n: 0 })
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 0 })
})

it('uses only the current provider credential, deduplicates IDs and exposes complete conflicting candidates', async () => {
  provider()
  const definition = normalizeModelDefinition({ thinking: { supports_off: false, levels: [{ name: 'high', extra_body: { reasoning: { effort: 'high' } } }] } })
  const entry = (vendor: string, model: string, context_size = 64000) => ({ id: `${vendor}/${model}`, provider_id: vendor, provider_name: vendor, model, name: model, definition, context_size })
  const candidates = [entry('openai', 'ambiguous'), entry('deepseek', 'ambiguous', 128000)]
  state.catalog = { source: 'cache', items: [entry('openai', 'matched'), ...candidates] }
  importProviderModels('p', 'local-user', { api_format: 'responses', items: [item('matched')] })
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'matched' }, { id: 'ambiguous' }, { id: 'unknown' }, { id: 'matched' }] })))
  const result = await discoverProviderModels('p', 'local-user', 'responses')
  const [url, init] = fetchMock.mock.calls[0]
  expect(String(url)).toBe('https://fixture.invalid/v1/models')
  expect(init?.headers).toMatchObject({ authorization: `Bearer ${KEY}` })
  expect(init?.redirect).toBe('manual')
  expect(result.catalog_source).toBe('cache')
  expect(result.items.map(row => [row.model, row.catalog_match, row.already_added])).toEqual([['matched', 'matched', true], ['ambiguous', 'ambiguous', false], ['unknown', 'unmatched', false]])
  expect(result.items[0].definition).toEqual(definition)
  expect(result.items[1]).toMatchObject({ context_size: POLICY_DEFAULT_CONTEXT_SIZE, definition: normalizeModelDefinition({}, undefined, 'responses'), candidates })
  expect(result.items[1].definition.catalog_ref).toBeUndefined()
  expect(JSON.stringify(result)).not.toContain(KEY)
})
it.each(['chat', 'responses'] as const)('matches equal whole configurations across allowed groups and preserves one complete record (%s)', async format => {
  provider()
  const definition = normalizeModelDefinition({
    catalog_ref: 'openai/shared-id', parameters: { temperature: 0.5 },
    extra_headers: { 'X-Declared': 'same' },
    thinking: { supports_off: false, levels: [{ name: 'high', extra_body: { reasoning_effort: 'high' } }] },
  }, undefined, format)
  const first = { id: 'openai/shared-id', provider_id: 'openai', provider_name: 'OpenAI', model: 'shared-id', name: 'Shared', context_size: 128000, definition }
  const second = { ...first, id: 'deepseek/shared-id', provider_id: 'deepseek', provider_name: 'DeepSeek', definition: { ...definition, catalog_ref: 'deepseek/shared-id' } }
  state.catalog = { source: 'cache', items: [first, second] }
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'shared-id' }] })))
  const discovered = await discoverProviderModels('p', 'local-user', format)
  expect(discovered.items).toHaveLength(1)
  expect(discovered.items[0].catalog_match).toBe('matched')
  expect([first, second].map(({ context_size, definition }) => ({ context_size, definition }))).toContainEqual({ context_size: discovered.items[0].context_size, definition: discovered.items[0].definition })
  expect(discovered.items[0].candidates).toBeUndefined()
})

it('preserves custom prefixes and follows Anthropic cursors on the same endpoint', async () => {
  provider('anthropic', 'https://fixture.invalid/gateway')
  const urls: string[] = []
  fetchMock.mockImplementation(async (url, init) => {
    urls.push(String(url)); expect(init?.headers).toMatchObject({ 'x-api-key': KEY, 'anthropic-version': '2023-06-01' })
    return new Response(JSON.stringify(urls.length === 1 ? { data: [{ id: 'first' }], has_more: true, last_id: 'first' } : { data: [{ id: 'last' }], has_more: false }))
  })
  expect((await discoverProviderModels('p', 'local-user', 'chat')).items.map(row => row.model)).toEqual(['first', 'last'])
  expect(urls).toEqual(['https://fixture.invalid/gateway/v1/models?limit=100', 'https://fixture.invalid/gateway/v1/models?limit=100&after_id=first'])
})
it('rejects repeated cursors instead of returning a partial list', async () => {
  provider('anthropic')
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: 'same' }], has_more: true, last_id: 'same' })))
  await expect(discoverProviderModels('p', 'local-user', 'chat')).rejects.toMatchObject({ code: 'PROVIDER_MODELS_RESPONSE_INVALID' })
  expect(fetchMock).toHaveBeenCalledTimes(2)
})
it.each([[401, 'PROVIDER_MODELS_AUTH_FAILED'], [403, 'PROVIDER_MODELS_AUTH_FAILED'], [404, 'PROVIDER_MODELS_UNSUPPORTED'], [500, 'PROVIDER_MODELS_UPSTREAM_FAILED']] as const)('does not echo an upstream %s body or turn its auth failure into a product 401', async (status, code) => {
  provider(); fetchMock.mockResolvedValue(new Response(KEY, { status }))
  await expect(discoverProviderModels('p', 'local-user', 'chat')).rejects.toMatchObject({ code, status: 502 })
})
it('blocks redirects and does not send the credential to a new host', async () => {
  provider(); fetchMock.mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://elsewhere.invalid/' } }))
  await expect(discoverProviderModels('p', 'local-user', 'chat')).rejects.toMatchObject({ code: 'PROVIDER_MODELS_REDIRECT' })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})
it('bounds bodies and rejects malformed data without exposing it', async () => {
  provider()
  fetchMock.mockResolvedValueOnce(new Response('{}', { headers: { 'content-length': '13000000' } }))
  await expect(discoverProviderModels('p', 'local-user', 'chat')).rejects.toMatchObject({ code: 'PROVIDER_MODELS_TOO_LARGE' })
  fetchMock.mockResolvedValueOnce(new Response(KEY))
  await expect(discoverProviderModels('p', 'local-user', 'chat')).rejects.toMatchObject({ code: 'PROVIDER_MODELS_RESPONSE_INVALID' })
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: '' }] })))
  await expect(discoverProviderModels('p', 'local-user', 'chat')).rejects.toMatchObject({ code: 'PROVIDER_MODELS_RESPONSE_INVALID' })
})
it('classifies an aborted deadline and hides raw network exceptions', async () => {
  provider(); fetchMock.mockRejectedValue(new Error(KEY))
  await expect(discoverProviderModels('p', 'local-user', 'chat')).rejects.toMatchObject({ message: 'PROVIDER_MODELS_NETWORK', retryable: true })
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
  await expect(discoverProviderModels('p', 'local-user', 'chat')).rejects.toMatchObject({ code: 'PROVIDER_MODELS_TIMEOUT' })
})
it('enforces account ownership and rejects invalid addresses before any network request', async () => {
  provider('openai', 'file:///private', 'other-user')
  await expect(discoverProviderModels('p', 'local-user', 'chat')).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' })
  await expect(discoverProviderModels('p', 'other-user', 'chat')).rejects.toMatchObject({ code: 'PROVIDER_MODELS_URL_INVALID' })
  expect(fetchMock).not.toHaveBeenCalled()
})
it('imports complete snapshots atomically, skips repeats and never overwrites existing models', () => {
  provider()
  const request = { api_format: 'chat' as const, items: [item('one'), item('two')] }
  const first = importProviderModels('p', 'local-user', request)
  expect(first.created).toHaveLength(2)
  expect(first.skipped).toEqual([])
  const retry = importProviderModels('p', 'local-user', { ...request, items: request.items.map(row => ({ ...row, context_size: 128000 })) })
  expect(retry.created).toEqual([])
  expect(retry.skipped).toEqual(first.created)
  expect(state.db.prepare('SELECT context_size FROM models').all()).toEqual([{ context_size: 64000 }, { context_size: 64000 }])
  expect(JSON.stringify(first)).not.toContain(KEY)
})
it('validates the whole batch before writing and rolls back actual SQLite insert failures', () => {
  provider()
  const invalid = { ...item('invalid'), definition: { ...item('x').definition, extra_body: { model: 'owned' } } }
  expect(() => importProviderModels('p', 'local-user', { api_format: 'chat', items: [item('valid'), invalid] })).toThrow()
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 0 })
  state.db.exec("CREATE TRIGGER reject_model BEFORE INSERT ON models WHEN NEW.model='fail' BEGIN SELECT RAISE(ABORT,'fixture'); END;")
  expect(() => importProviderModels('p', 'local-user', { api_format: 'chat', items: [item('first'), item('fail')] })).toThrow()
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 0 })
})

it('cancels an oversized streamed body even without a length header', async () => {
  provider(); let cancelled=false;
  const stream=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new Uint8Array(12_000_001))},cancel(){cancelled=true}});
  fetchMock.mockResolvedValue(new Response(stream));
  await expect(discoverProviderModels('p','local-user','chat')).rejects.toMatchObject({code:'PROVIDER_MODELS_TOO_LARGE'});
  expect(cancelled).toBe(true);
});

it('does not present a declared incomplete OpenAI-compatible list as complete', async () => {
  provider();fetchMock.mockResolvedValue(new Response(JSON.stringify({data:[{id:'partial'}],has_more:true})));
  await expect(discoverProviderModels('p','local-user','chat')).rejects.toMatchObject({code:'PROVIDER_MODELS_RESPONSE_INVALID'});
});

it('uses the complete profile from the official host group without borrowing conflicting settings', async () => {
  provider('openai', 'https://api.openai.com/v1'); fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'gpt-6.1-sol' }] })))
  const definition = normalizeModelDefinition({ input_types: ['text/plain', 'image/jpeg', 'image/png', 'image/webp'], thinking: { supports_off: false, levels: ['low', 'medium', 'high', 'xhigh', 'max'].map(name => ({ name, extra_body: { reasoning: { effort: name } } })) } })
  const root = { id: 'openai/gpt-6.1-sol', provider_id: 'openai', provider_name: 'OpenAI', model: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', context_size: 1050000, definition }
  state.catalog = { source: 'cache', items: [{ ...root, id: 'deepseek/gpt-6.1-sol', provider_id: 'deepseek', context_size: 200000, definition: normalizeModelDefinition({}) }, root] }
  const result = await discoverProviderModels('p', 'local-user', 'responses')
  expect(result.items[0]).toEqual({ model: root.model, context_size: root.context_size, definition, catalog_match: 'matched', already_added: false })
})

it('rejects non-string API formats before writing a batch', () => {
 provider();
 expect(()=>importProviderModels('p','local-user',{api_format:['chat'],items:[item('one')]} as never)).toThrow('API_FORMAT_INVALID');
 expect(state.db.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({n:0});
});

// Cross-source thinking fallback is retired: a matched row now supplies its entire configuration.
it.each(['chat', 'responses'] as const)('discovers and imports one complete catalogue record without changing the real provider (%s)', async (format) => {
  provider()
  const model = 'deepseek-v4.1-flash'
  const items = catalogEntries({
    deepseek: { models: { [model]: { reasoning: true, limit: { context: 1000000 }, modalities: { input: ['text', 'image'] }, reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }] } } },
  }, format, 'openai')
  expect(items).toHaveLength(1)
  state.catalog = { source: 'cache', items }
  const before = structuredClone(state.catalog)
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: model }] })))
  const found = await discoverProviderModels('p', 'local-user', format)
  expect(found.items[0]).toEqual({ model, context_size: items[0].context_size, definition: items[0].definition, catalog_match: 'matched', already_added: false })
  expect(found.items[0].definition.thinking.levels.map(level => level.name)).toEqual(['low', 'high', 'max'])
  const imported = importProviderModels('p', 'local-user', { api_format: format, items: found.items.map(({ model, context_size, definition }) => ({ model, context_size, definition })) })
  const id = imported.created[0].id
  const row = state.db.prepare('SELECT * FROM models WHERE id=?').get(id) as Record<string, unknown>
  expect(JSON.parse(String(row.definition))).toEqual(items[0].definition)
  expect(modelSelectionMetadata(row).thinking_options.map(option => option.value)).toEqual(['low', 'high', 'max'])
  for (const thinking of ['low', 'high', 'max']) {
    const config = buildModelConfigFromModelId(id, thinking, state.db, 'local-user')!
    expect(config).toMatchObject({ id, model, context_size: 1000000, base_url: 'https://fixture.invalid/v1/', api_key: KEY, thinking_level: thinking })
    expect(config.extra_body).toEqual(format === 'responses' ? { reasoning: { effort: thinking } } : { reasoning_effort: thinking })
  }
  expect(state.catalog).toEqual(before)
})

// Synthetic profiles exercise configuration propagation, not live catalogue claims.
function richProfiles(format: 'chat' | 'responses') {
  const specs = [
    { model: 'deepseek-v4.1-flash', context: 1_000_000, images: [], tools: true, structured: false, temperature: 0.3, tokens: 8192, topP: 0.85, tier: 'high', supportsOff: true, tierTemperature: 0.4 },
    { model: 'gpt-6.1-sol', context: 1_050_000, images: ['image/png', 'image/jpeg'], tools: true, structured: true, temperature: 0.6, tokens: 16384, topP: 0.9, tier: 'xhigh', supportsOff: false, tierTemperature: 0.7 },
    { model: 'kimi-k3', context: 262144, images: ['image/webp'], tools: false, structured: true, temperature: 0.8, tokens: 4096, topP: 0.95, tier: 'max', supportsOff: true, tierTemperature: 0.9 },
  ]
  return specs.map((spec, index) => {
    const group = ['deepseek', 'openai', 'moonshotai'][index]
    const reasoning = (effort: string) => format === 'responses' ? { reasoning: { effort } } : { reasoning_effort: effort }
    const input_types = ['text/plain', ...spec.images]
    const capabilities = { tool_calling: spec.tools, structured_output: spec.structured, reasoning: true }
    const definition = normalizeModelDefinition({
      catalog_ref: `${group}/${spec.model}`,
      input_types,
      capabilities,
      parameters: { temperature: spec.temperature, max_tokens: spec.tokens, top_p: spec.topP },
      extra_body: { fixture: { profile: spec.model, keep: true }, ...(format === 'responses' ? { store: false } : {}) },
      extra_headers: { 'X-Fixture-Model': spec.model, 'X-Fixture-Mode': 'base' },
      response_header_forwarding: { 'X-Fixture-Reply': 'X-Fixture-Next' },
      thinking: {
        supports_off: spec.supportsOff,
        ...(spec.supportsOff ? { off_position: 1 } : {}),
        off: { extra_body: reasoning('none'), extra_headers: { 'X-Fixture-Mode': 'off' } },
        levels: [{
          name: spec.tier,
          parameters: { temperature: spec.tierTemperature },
          extra_body: { ...reasoning(spec.tier), fixture: { selected: spec.tier } },
          extra_headers: { 'X-Fixture-Mode': spec.tier },
          response_header_forwarding: { 'X-Fixture-Tier-Reply': 'X-Fixture-Tier-Next' },
        }],
      },
    }, undefined, format)
    return {
      model: spec.model,
      context_size: spec.context,
      definition,
      // A run names its tier. `null` and an `off` the model cannot take are refused outright: neither may be
      // settled by another tier, which is how a run that named none came to run on the lowest one.
      selections: [spec.tier, 'off'] as Array<string | null>,
      refused: (selection: string | null) => selection === null || (selection === 'off' && !spec.supportsOff),
      tier: spec.tier,
      supportsOff: spec.supportsOff,
      // Independent wire expectations include nested body merges and header overrides.
      expectedWire(selection: string) {
        const selected = selection
        return {
          provider: 'openai', model: spec.model, api_format: format, api_key: KEY,
          base_url: draft().base_url, context_size: spec.context, input_types, capabilities,
          ...(format === 'responses' ? { supports_custom_tools: true } : {}),
          thinking_level: selected,
          parameters: { temperature: selected === 'off' ? spec.temperature : spec.tierTemperature, max_tokens: spec.tokens, top_p: spec.topP },
          extra_body: {
            fixture: { profile: spec.model, keep: true, ...(selected === 'off' ? {} : { selected }) },
            ...(format === 'responses' ? { store: false } : {}),
            ...reasoning(selected === 'off' ? 'none' : selected),
          },
          extra_headers: { 'x-fixture-model': spec.model, 'x-fixture-mode': selected, 'user-agent': 'anywhere-code/0.1.0' },
          response_header_forwarding: {
            'x-fixture-reply': 'x-fixture-next',
            ...(selected === 'off' ? {} : { 'x-fixture-tier-reply': 'x-fixture-tier-next' }),
          },
        }
      },
    }
  })
}
function richCatalog(profiles: ReturnType<typeof richProfiles>): CatalogSnapshot {
  const groups = ['deepseek', 'openai', 'moonshotai']
  return {
    source: 'cache',
    items: profiles.map(({ model, context_size, definition }, index) => ({
      id: `${groups[index]}/${model}`, provider_id: groups[index], provider_name: groups[index],
      model, name: model, context_size, definition,
    })),
  }
}
function importSnapshot(result: Awaited<ReturnType<typeof previewProviderModels>>) {
  return result.items.map(({ model, context_size, definition }) => ({ model, context_size, definition }))
}
function storedConfiguration(providerId: string) {
  return state.db.prepare('SELECT owner_user_id,model,api_format,provider,api_key,base_url,context_size,definition FROM models WHERE provider_id=? ORDER BY model').all(providerId)
}
function stubRemoteProfiles(profiles: ReturnType<typeof richProfiles>) {
  // A fresh Response per call avoids consumed-body failures and guarantees no real network.
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: profiles.map(({ model }) => ({ id: model })) })))
}

it.each(['chat', 'responses'] as const)('keeps all three rich model configurations equivalent through preview/create and saved discover/import (%s)', async format => {
  const profiles = richProfiles(format)
  state.catalog = richCatalog(profiles)
  const catalogBefore = structuredClone(state.catalog)
  stubRemoteProfiles(profiles)
  provider('openai', draft().base_url)

  const preview = await previewProviderModels({ ...draft(), api_format: format })
  const saved = await discoverProviderModels('p', 'local-user', format)
  const expectedItems = profiles.map(({ model, context_size, definition }) => ({ model, context_size, definition, catalog_match: 'matched', already_added: false }))
  expect(preview).toEqual({ catalog_source: 'cache', items: expectedItems })
  expect(saved).toEqual(preview)
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 0 })
  expect(state.db.prepare('SELECT COUNT(*) AS n FROM providers').get()).toEqual({ n: 1 })

  const created = createProviderWithModels('local-user', { ...draft(), models: { api_format: format, items: importSnapshot(preview) } })
  const imported = importProviderModels('p', 'local-user', { api_format: format, items: importSnapshot(saved) })
  expect(created.models.created).toHaveLength(3)
  expect(imported.created).toHaveLength(3)
  expect(created.models.skipped).toEqual([])
  expect(imported.skipped).toEqual([])
  expect(storedConfiguration(created.id)).toEqual(storedConfiguration('p'))
  const rows = state.db.prepare('SELECT * FROM models WHERE provider_id=? ORDER BY model').all(created.id) as Record<string, unknown>[]
  for (const profile of profiles) {
    const row = rows.find(row => row.model === profile.model)!
    expect(row).toMatchObject({ context_size: profile.context_size, api_format: format, provider: 'openai', base_url: draft().base_url, api_key: KEY })
    expect(JSON.parse(String(row.definition))).toEqual(profile.definition)
    const newId = created.models.created.find(row => row.model === profile.model)!.id
    const savedId = imported.created.find(row => row.model === profile.model)!.id
    for (const selection of profile.selections) {
      if (profile.refused(selection)) {
        // @ts-expect-error a null tier is refused at run time; the type forbids it, the behaviour must too
        expect(() => buildModelConfigFromModelId(newId, selection, state.db, 'local-user'), `${profile.model} ${selection}`)
          .toThrow(/no thinking tier was chosen|this model cannot turn thinking off/)
        continue
      }
      const newWire = buildModelConfigFromModelId(newId, selection, state.db, 'local-user')!
      const savedWire = buildModelConfigFromModelId(savedId, selection, state.db, 'local-user')!
      expect(newWire).toEqual({ id: newId, ...profile.expectedWire(selection) })
      expect(savedWire).toEqual({ ...newWire, id: savedId })
    }
  }
  expect(fetchMock).toHaveBeenCalledTimes(2)
  for (const [url, init] of fetchMock.mock.calls) {
    expect(String(url)).toBe('https://fixture.invalid/v1/models')
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${KEY}` })
  }
  expect(state.catalog).toEqual(catalogBefore)
})

it.each(['chat', 'responses'] as const)('uses shared defaults while the catalogue is unavailable, then rich profiles after recovery without rewriting saved drafts (%s)', async format => {
  const profiles = richProfiles(format)
  stubRemoteProfiles(profiles)
  provider('openai', draft().base_url)
  // This is a shared fallback/time-of-discovery boundary, not a proven cause of the user report.
  const preview = await previewProviderModels({ ...draft(), api_format: format })
  const unavailableSaved = await discoverProviderModels('p', 'local-user', format)
  const defaults = normalizeModelDefinition({}, undefined, format)
  expect(preview).toEqual({
    catalog_source: 'unavailable',
    items: profiles.map(({ model }) => ({ model, context_size: POLICY_DEFAULT_CONTEXT_SIZE, definition: defaults, catalog_match: 'unmatched', already_added: false })),
  })
  expect(unavailableSaved).toEqual(preview)

  state.catalog = richCatalog(profiles)
  // Confirmation persists the preview snapshot even if the public catalogue has since recovered.
  const created = createProviderWithModels('local-user', { ...draft(), models: { api_format: format, items: importSnapshot(preview) } })
  const recovered = await discoverProviderModels('p', 'local-user', format)
  expect(recovered).toEqual({
    catalog_source: 'cache',
    items: profiles.map(({ model, context_size, definition }) => ({ model, context_size, definition, catalog_match: 'matched', already_added: false })),
  })
  const imported = importProviderModels('p', 'local-user', { api_format: format, items: importSnapshot(recovered) })
  expect(created.models.created).toHaveLength(3)
  expect(imported.created).toHaveLength(3)
  expect(storedConfiguration(created.id)).not.toEqual(storedConfiguration('p'))
  for (const profile of profiles) {
    const newId = created.models.created.find(row => row.model === profile.model)!.id
    const savedId = imported.created.find(row => row.model === profile.model)!.id
    const row = state.db.prepare('SELECT context_size,definition FROM models WHERE id=?').get(newId) as { context_size: number; definition: string }
    expect(row.context_size).toBe(POLICY_DEFAULT_CONTEXT_SIZE)
    expect(JSON.parse(row.definition)).toEqual(defaults)
    // Until the catalogue arrives the model has the shared default definition, whose only tier is `off`; a run names it.
    expect(buildModelConfigFromModelId(newId, 'off', state.db, 'local-user')).toEqual({
      id: newId, provider: 'openai', model: profile.model, api_format: format, api_key: KEY, base_url: draft().base_url,
      context_size: POLICY_DEFAULT_CONTEXT_SIZE, input_types: ['text/plain'],
      ...(format === 'responses' ? { supports_custom_tools: true } : {}),
      capabilities: { tool_calling: true, structured_output: false, reasoning: false },
      thinking_level: 'off', parameters: { max_tokens: 8192 }, extra_body: {}, extra_headers: { 'user-agent': 'anywhere-code/0.1.0' }, response_header_forwarding: {},
    })
    const richRow = state.db.prepare('SELECT context_size,definition FROM models WHERE id=?').get(savedId) as { context_size: number; definition: string }
    expect(richRow.context_size).toBe(profile.context_size)
    expect(JSON.parse(richRow.definition)).toEqual(profile.definition)
    // The recovered model has its real tiers, so the default `off` is no longer one it can take.
    if (profile.supportsOff) expect(buildModelConfigFromModelId(savedId, 'off', state.db, 'local-user')).toEqual({ id: savedId, ...profile.expectedWire('off') })
    else expect(() => buildModelConfigFromModelId(savedId, 'off', state.db, 'local-user')).toThrow(/this model cannot turn thinking off/)
    expect(buildModelConfigFromModelId(savedId, profile.tier, state.db, 'local-user')).toEqual({ id: savedId, ...profile.expectedWire(profile.tier) })
  }
  const rediscovered = await discoverProviderModels(created.id, 'local-user', format)
  expect(rediscovered.items).toEqual(recovered.items.map(row => ({ ...row, already_added: true })))
  const beforeRetry = storedConfiguration(created.id)
  expect(importProviderModels(created.id, 'local-user', { api_format: format, items: importSnapshot(rediscovered) })).toEqual({ created: [], skipped: created.models.created })
  expect(storedConfiguration(created.id)).toEqual(beforeRetry)
  expect(fetchMock).toHaveBeenCalledTimes(4)
})
