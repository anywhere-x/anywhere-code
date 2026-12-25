import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import builtin from '../data/model-catalog.json'
const state = vi.hoisted(() => ({ root: '' }))
vi.mock('../config', () => ({ productConfig: { get dataRoot() { return state.root } } }))
const source = 'https://models.opencode.ai/api.json'
const cacheFile = () => path.join(state.root, 'model-catalog-opencode.json')
const groups = ['openai', 'anthropic', 'deepseek', 'moonshotai', 'zhipuai', 'zai', 'alibaba', 'alibaba-cn', 'minimax', 'minimax-cn']
const fixture = {
  name: 'Fixture', tool_call: true, reasoning: true,
  reasoning_options: [{ type: 'effort', values: ['none', 'low', 'high'] }],
  modalities: { input: ['text', 'image'] }, limit: { context: 64000 },
}
const raw = { openai: { name: 'OpenAI', models: { fixture } } }
const offline = () => vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
const download = (value: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(value))))
it('imports the declared output limit and uses 8192 when the catalogue omits it', async () => {
  const { catalogEntries } = await import('./model-catalog')
  const entries = catalogEntries({ openai: { models: {
    declared: { limit: { context: 64000, output: 32768 } },
    unspecified: { limit: { context: 64000 } },
  } } }, 'responses', 'openai')
  expect(entries.find(item => item.model === 'declared')!.definition.parameters.max_tokens).toBe(32768)
  expect(entries.find(item => item.model === 'unspecified')!.definition.parameters.max_tokens).toBe(8192)
})
beforeEach(async () => {
  vi.resetModules()
  state.root = await fs.mkdtemp(path.join(os.tmpdir(), 'model-catalog-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await fs.rm(state.root, { recursive: true, force: true })
})
it('uses only the flat OpenCode endpoint and normalizes complete entries per protocol', async () => {
  download(raw)
  const { modelCatalog } = await import('./model-catalog')
  const first = await modelCatalog('fixture', 'responses', 'openai')
  expect(vi.mocked(fetch).mock.calls[0][0]).toBe(source)
  expect(vi.mocked(fetch).mock.calls[0][1]).toMatchObject({ redirect: 'error' })
  expect(first.source).toBe('online')
  expect(first.recommendation?.context_size).toBe(64000)
  expect(first.recommendation?.definition.input_types).toContain('image/png')
  expect(first.recommendation?.definition.thinking.levels.map(level => level.name)).toEqual(['none', 'low', 'high'])
  expect(first.recommendation?.definition.thinking.supports_off).toBe(false)
  expect(first.recommendation?.definition.thinking.levels[2].extra_body).toEqual({ reasoning: { effort: 'high' } })
  expect((await modelCatalog('fixture')).recommendation?.definition.thinking.levels[2].extra_body).toEqual({ reasoning_effort: 'high' })
  expect(fetch).toHaveBeenCalledTimes(1)
})
it('provides all 262 builtin models in ten fixed groups offline without canonical fields', async () => {
  offline()
  const { modelCatalogSnapshot } = await import('./model-catalog')
  const result = await modelCatalogSnapshot()
  expect(result.source).toBe('cache')
  expect(result.items).toHaveLength(262)
  expect([...new Set(result.items.map(item => item.provider_id))]).toEqual(groups)
  expect(result).not.toHaveProperty('canonicalModels')
  for (const entry of result.items) {
    expect(entry).not.toHaveProperty('canonical_model_id')
    expect(entry).not.toHaveProperty('provider_api')
    expect(entry.definition.catalog_ref).toBe(entry.id)
  }
})
it('keeps builtin values, fills missing fields recursively, and adds only allowed-provider models', async () => {
  const base = builtin.providers[0].models[0]
  download({ openai: { models: { [base.id]: { name: 'Changed', reasoning: false, tool_call: true, limit: { context: 12 }, reasoning_options: [{ type: 'effort', values: ['invented'] }] }, fixture } }, gateway: { models: { stolen: fixture } }, opencode: { models: { stolen: fixture } } })
  const { modelCatalogSnapshot } = await import('./model-catalog')
  const snapshot = await modelCatalogSnapshot()
  const entry = snapshot.items.find(item => item.id === `openai/${base.id}`)!
  expect(entry.name).toBe(base.name)
  expect(entry.context_size).toBe(base.limit.context)
  expect(entry.definition.capabilities.tool_calling).toBe(true)
  expect(entry.definition.capabilities.reasoning).toBe(true)
  expect(entry.definition.thinking.levels.map(level => level.name)).toEqual(base.reasoning_options!.find(option => option.type === 'effort')!.values)
  expect(snapshot.items.some(item => item.id === 'openai/fixture')).toBe(true)
  expect(snapshot.items.every(item => groups.includes(item.provider_id))).toBe(true)
})
it('does not supplement thinking options over an explicit builtin reasoning=false', async () => {
  const base = builtin.providers[0].models.find(model => model.reasoning === false && !Object.hasOwn(model, 'reasoning_options'))!
  expect(base).toBeDefined()
  download({ openai: { models: { [base.id]: {
    reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
  } } } })
  const { modelCatalog } = await import('./model-catalog')
  for (const format of ['chat', 'responses']) {
    const entry = (await modelCatalog(`openai/${base.id}`, format)).recommendation!
    expect(entry.definition.capabilities.reasoning).toBe(false)
    expect(entry.definition.thinking).toMatchObject({ supports_off: true, levels: [] })
  }
})
it('reads only versioned source-validated new cache and supplements builtin offline', async () => {
  await fs.writeFile(cacheFile(), JSON.stringify({ source, schema: 1, raw, time: 1 }))
  offline()
  const { modelCatalog } = await import('./model-catalog')
  expect((await modelCatalog('fixture')).recommendation?.id).toBe('openai/fixture')
  expect((await modelCatalog('fixture')).source).toBe('cache')
})
it.each([
  { source: 'https://models.dev/api.json', schema: 1, raw, time: Date.now() },
  { source, schema: 0, raw, time: Date.now() },
  { source, schema: 1, raw: { providers: raw, models: {} }, time: Date.now() },
  { source, schema: 1, raw, time: 'bad' },
])('rejects wrong cache provenance/schema/shape/time while retaining builtin', async cached => {
  await fs.writeFile(cacheFile(), JSON.stringify(cached))
  await fs.writeFile(path.join(state.root, 'model-catalog.json'), JSON.stringify({ raw, time: Date.now() }))
  offline()
  const { modelCatalog, modelCatalogSnapshot } = await import('./model-catalog')
  expect((await modelCatalog('fixture')).recommendation).toBeNull()
  expect((await modelCatalogSnapshot()).items).toHaveLength(262)
})
it('persists atomically, respects TTL/force, and retains a successful supplement after failures', async () => {
  download(raw)
  const { modelCatalog } = await import('./model-catalog')
  await modelCatalog('fixture')
  const saved = JSON.parse(await fs.readFile(cacheFile(), 'utf8'))
  expect(saved).toMatchObject({ source, schema: 1, raw })
  expect((await fs.readdir(state.root)).filter(file => file.endsWith('.tmp'))).toEqual([])
  await modelCatalog('fixture')
  expect(fetch).toHaveBeenCalledTimes(1)
  vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'))
  expect((await modelCatalog('fixture', 'chat', 'openai', true)).recommendation?.context_size).toBe(64000)
  expect(JSON.parse(await fs.readFile(cacheFile(), 'utf8'))).toEqual(saved)
  vi.resetModules()
  const restarted = await (await import('./model-catalog')).modelCatalog('fixture')
  expect(restarted.source).toBe('cache')
  expect(fetch).toHaveBeenCalledTimes(2)
})
it.each([
  {}, { providers: raw, models: {} }, { openai: { models: [] } }, { openai: { models: { broken: null } } },
  { openai: { models: { broken: { reasoning_options: [{ type: 'effort', values: ['high', 'high'] }] } } } },
  { openai: { models: { broken: { tool_call: 'yes' } } } },
])('rejects invalid online structures and preserves prior data', async invalid => {
  download(raw)
  const { modelCatalog } = await import('./model-catalog')
  await modelCatalog('fixture')
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(invalid)))
  expect((await modelCatalog('fixture', 'chat', 'openai', true)).recommendation?.context_size).toBe(64000)
})
it('refreshes an expired supplement and keeps downloaded data when atomic cache publication fails', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  download(raw)
  const { modelCatalog } = await import('./model-catalog')
  await modelCatalog('fixture')
  now += 3_600_001
  const next = { openai: { models: { fixture: { ...fixture, limit: { context: 128000 } } } } }
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(next)))
  vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk unavailable'))
  const result = await modelCatalog('fixture')
  expect(result.source).toBe('online')
  expect(result.recommendation?.context_size).toBe(128000)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect((await fs.readdir(state.root)).filter(file => file.endsWith('.tmp'))).toEqual([])
  expect(JSON.parse(await fs.readFile(cacheFile(), 'utf8')).raw).toEqual(raw)
  expect((await modelCatalog('fixture')).recommendation?.context_size).toBe(128000)
})
it.each([
  [503, undefined, 'resolve', 'catalogue download failed'],
  [503, undefined, 'reject', 'catalogue download failed'],
  [503, undefined, 'throw', 'catalogue download failed'],
  [200, '12000001', 'resolve', 'catalogue is too large'],
  [200, '12000001', 'reject', 'catalogue is too large'],
  [200, '12000001', 'throw', 'catalogue is too large'],
] as const)('cancels rejected response bodies before reading (status %s, length %s, cancel %s)', async (status, length, cancellation, message) => {
  const response = new Response('{}', { status, ...(length ? { headers: { 'content-length': length } } : {}) })
  const body = response.body!
  const cancelSpy = vi.spyOn(body, 'cancel').mockImplementation(() => {
    if (cancellation === 'throw') throw new Error('cancel failed synchronously')
    return cancellation === 'reject' ? Promise.reject(new Error('cancel failed')) : Promise.resolve()
  })
  const readerSpy = vi.spyOn(body, 'getReader')
  vi.stubGlobal('fetch', vi.fn(async () => response))
  const { modelCatalogSnapshot } = await import('./model-catalog')
  const fallback = await modelCatalogSnapshot()
  expect(fallback.source).toBe('cache')
  expect(fallback.items).toHaveLength(262)
  expect(cancelSpy).toHaveBeenCalledTimes(1)
  expect(cancelSpy.mock.calls[0][0]).toBeInstanceOf(Error)
  expect(cancelSpy.mock.calls[0][0]).toMatchObject({ message })
  expect(readerSpy).not.toHaveBeenCalled()
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(raw)))
  await modelCatalogSnapshot('chat', 'openai', true)
  const retained = await modelCatalogSnapshot('chat', 'openai', true)
  expect(retained.source).toBe('cache')
  expect(retained.items.find(item => item.id === 'openai/fixture')?.context_size).toBe(64000)
  expect(cancelSpy).toHaveBeenCalledTimes(2)
  expect(cancelSpy.mock.calls[1][0]).toMatchObject({ message })
})
it('rejects oversized or unsuccessful downloads and shares concurrent refreshes', async () => {
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve })))
  const { modelCatalogSnapshot } = await import('./model-catalog')
  const first = modelCatalogSnapshot(), second = modelCatalogSnapshot()
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  finish(new Response(JSON.stringify(raw)))
  expect((await first).source).toBe('online')
  expect((await second).items.some(item => item.model === 'fixture')).toBe(true)
  vi.mocked(fetch).mockResolvedValueOnce(new Response(' '.repeat(12_000_001)))
  expect((await modelCatalogSnapshot('chat', 'openai', true)).items.some(item => item.model === 'fixture')).toBe(true)
  vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 503 }))
  expect((await modelCatalogSnapshot('chat', 'openai', true)).source).toBe('cache')
})
it('does not let a forced refresh mutate saved definitions or earlier snapshots', async () => {
  download(raw)
  const { modelCatalog } = await import('./model-catalog')
  const saved = (await modelCatalog('fixture')).recommendation!
  const before = structuredClone(saved)
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ openai: { models: { fixture: { ...fixture, limit: { context: 128000 } } } } })))
  expect((await modelCatalog('fixture', 'chat', 'openai', true)).recommendation?.context_size).toBe(128000)
  expect(saved).toEqual(before)
})
it('preserves capability defaults for missing builtin declarations and explicit online booleans', async () => {
  const { catalogEntries, modelCatalog } = await import('./model-catalog')
  const entries = catalogEntries({ openai: { models: {
    unknown: {}, yes: { tool_call: true, structured_output: true, reasoning: true },
    no: { tool_call: false, structured_output: false, reasoning: false },
  } } }, 'chat', 'openai')
  expect(entries.map(item => item.definition.capabilities)).toEqual([
    { tool_calling: true, structured_output: false, reasoning: false },
    { tool_calling: true, structured_output: true, reasoning: true },
    { tool_calling: false, structured_output: false, reasoning: false },
  ])
  offline()
  const base = builtin.providers[0].models[0]
  expect((await modelCatalog(`openai/${base.id}`)).recommendation?.definition.capabilities.tool_calling).toBe(true)
  download({ openai: { models: { [base.id]: { tool_call: false, structured_output: true } } } })
  expect((await modelCatalog(`openai/${base.id}`, 'chat', 'openai', true)).recommendation?.definition.capabilities).toEqual({ tool_calling: false, structured_output: true, reasoning: base.reasoning })
})
it('retains an untruncated snapshot while search returns at most 100 items', async () => {
  const models = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`fixture-${index}`, fixture]))
  download({ openai: { models } })
  const { modelCatalog, modelCatalogSnapshot } = await import('./model-catalog')
  expect((await modelCatalogSnapshot()).items).toHaveLength(412)
  expect((await modelCatalog('fixture-')).items).toHaveLength(100)
})
it('converts Anthropic declared effort/budget without inventing missing levels', async () => {
  const { catalogEntries } = await import('./model-catalog')
  const entries = catalogEntries({ anthropic: { models: {
    fixture: { reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'high'] }, { type: 'budget_tokens', min: 1024 }] },
    budget: { reasoning: true, reasoning_options: [{ type: 'budget_tokens', min: 1024 }, { type: 'toggle' }] },
  } } }, 'chat', 'anthropic')
  expect(entries[0].definition.thinking.levels[1]).toEqual({ name: 'high', parameters: { temperature: 1, max_tokens: 2048 }, extra_body: { thinking: { type: 'enabled', budget_tokens: 1024 }, output_config: { effort: 'high' } }, extra_headers: {}, response_header_forwarding: {} })
  expect(entries[1].definition.thinking.levels).toEqual([])
})
it('matches only complete calling IDs or explicit catalog IDs and filters disallowed suppliers', async () => {
  const { catalogEntries, createCatalogModelResolver } = await import('./model-catalog')
  const items = catalogEntries({ openai: { models: { 'full/model-id': fixture } }, gateway: { models: { fixture } }, opencode: { models: { fixture } } }, 'chat', 'openai')
  expect(items).toHaveLength(1)
  const resolve = createCatalogModelResolver(items)
  expect(resolve('model-id')).toEqual({ entry: null, match: 'unmatched', candidates: [] })
  expect(resolve('full/model-id').entry).toBe(items[0])
  expect(resolve('openai/full/model-id').entry).toBe(items[0])
})
it.each([
  ['https://api.openai.com/v1', 'openai'], ['https://api.anthropic.com', 'anthropic'],
  ['https://api.deepseek.com/v1', 'deepseek'], ['https://api.moonshot.ai/v1', 'moonshotai'],
  ['https://api.moonshot.cn/v1', 'moonshotai'], ['https://open.bigmodel.cn/api/paas/v4', 'zhipuai'],
  ['https://api.z.ai/api/paas/v4', 'zai'], ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'alibaba-cn'],
  ['https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'alibaba'], ['https://api.minimax.io/v1', 'minimax'],
  ['https://api.minimaxi.com/v1', 'minimax-cn'], ['https://api.minimax.cn/v1', 'minimax-cn'],
])('prefers the predefined official host %s', async (endpoint, provider) => {
  const { catalogEntries, createCatalogModelResolver } = await import('./model-catalog')
  const items = catalogEntries(Object.fromEntries(groups.map((id, index) => [id, { models: { same: { ...fixture, limit: { context: index + 1 } } } }])), 'chat', 'openai')
  expect(createCatalogModelResolver(items, endpoint)('same').entry?.provider_id).toBe(provider)
})
it('selects equivalent complete configurations in fixed order regardless of names or catalog refs', async () => {
  const { catalogEntries, createCatalogModelResolver } = await import('./model-catalog')
  const items = catalogEntries({ deepseek: { models: { same: { ...fixture, name: 'Other' } } }, openai: { models: { same: fixture } } }, 'chat', 'openai')
  items[0].definition.extra_body = { nested: { a: 1, b: 2 }, other: true }
  items[1].definition.extra_body = { other: true, nested: { b: 2, a: 1 } }
  expect(createCatalogModelResolver(items)('same')).toEqual({ entry: items.find(item => item.provider_id === 'openai'), match: 'matched', candidates: [] })
})
it.each(['context', 'thinking', 'wire', 'capabilities', 'inputs'])('returns whole conflicting candidates for %s without selecting or borrowing fields', async difference => {
  const { catalogEntries, createCatalogModelResolver } = await import('./model-catalog')
  const items = catalogEntries({ openai: { models: { same: fixture } }, deepseek: { api: 'https://api.openai.com/v1', models: { same: fixture } } }, 'responses', 'openai')
  const changed = items[1]
  if (difference === 'context') changed.context_size++
  if (difference === 'thinking') changed.definition.thinking.levels = []
  if (difference === 'wire') changed.definition.extra_body = { custom: true }
  if (difference === 'capabilities') changed.definition.capabilities.reasoning = false
  if (difference === 'inputs') changed.definition.input_types = ['text/plain']
  const before = structuredClone(items)
  for (const endpoint of [undefined, 'https://third-party.invalid/v1', 'https://api.openai.com.evil.invalid/v1', 'ftp://api.openai.com', 'https://user@api.openai.com/v1']) {
    expect(createCatalogModelResolver(items, endpoint)('same')).toEqual({ entry: null, match: 'ambiguous', candidates: items })
  }
  expect(createCatalogModelResolver(items, 'https://api.openai.com/v1')('deepseek/same')).toEqual({ entry: changed, match: 'matched', candidates: [] })
  expect(items).toEqual(before)
})
it('never canonicalizes aliases or borrows reasoning from filtered gateway/OpenCode records', async () => {
  const { catalogEntries, createCatalogModelResolver } = await import('./model-catalog')
  const base = { canonical_model_id: 'lab/reasoner', reasoning: true, limit: { context: 1000000 } }
  const items = catalogEntries({ openai: { models: { 'served-alias': base } }, gateway: { models: { 'served-alias': fixture } }, opencode: { models: { 'served-alias': fixture, reasoner: fixture } } }, 'responses', 'openai')
  expect(items).toHaveLength(1)
  const resolve = createCatalogModelResolver(items)
  expect(resolve('served-alias').entry?.definition.thinking.levels).toEqual([])
  expect(resolve('lab/reasoner').match).toBe('unmatched')
  expect(resolve('reasoner').match).toBe('unmatched')
})
