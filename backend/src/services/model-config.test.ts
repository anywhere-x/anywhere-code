import Database from 'better-sqlite3'
import { describe, it, expect, afterEach } from 'vitest'
import { SCHEMA_SQL } from '../db/schema'
import {
  normalizeModelDefinition,
  resolveModelWire,
  buildModelConfigFromModelId,
  modelSelectionMetadata,
  publicModelDefinition,
  resolveEffectiveThinkingName,
} from './model-config'
let db: Database.Database
function seed(definition: unknown) {
  db = new Database(':memory:')
  db.exec(SCHEMA_SQL)
  db.prepare(
    "INSERT INTO providers(id,name,provider_type,enabled,api_key,created_at,updated_at) VALUES('p','P','openai',1,'fixture','n','n')",
  ).run()
  db.prepare(
    "INSERT INTO models(id,provider_id,model,api_format,context_size,definition,created_at,updated_at) VALUES('m','p','custom','responses',64000,?,'n','n')",
  ).run(JSON.stringify(normalizeModelDefinition(definition)))
}
afterEach(() => db?.close())
describe('saved model configuration', () => {
  it.each([false, true])('persists Responses custom tools capability %s independently of the thinking tier', (supported) => {
    seed({ capabilities: { custom_tools: supported }, thinking: { levels: [{ name: 'high' }] } })
    const stored = db.prepare("SELECT definition,api_format FROM models WHERE id='m'").get() as Record<string, unknown>
    expect(modelSelectionMetadata(stored).definition.capabilities.custom_tools).toBe(supported)
    for (const level of ['off', 'high']) {
      const config = buildModelConfigFromModelId('m', level, db, 'local-user')!
      expect(config.supports_custom_tools).toBe(supported)
      expect(config.extra_body).not.toHaveProperty('supports_custom_tools')
    }
    db.prepare("UPDATE models SET api_format='chat' WHERE id='m'").run()
    expect(buildModelConfigFromModelId('m', 'off', db, 'local-user')).not.toHaveProperty('supports_custom_tools')
    expect(() => normalizeModelDefinition({ capabilities: { custom_tools: 'false' } })).toThrow()
  })
  it('declares the product user agent by default and preserves case-insensitive overrides', () => {
    const defaults = normalizeModelDefinition({})
    expect(resolveModelWire(defaults, 'off').extra_headers).toEqual({ 'user-agent': 'anywhere-code/0.1.0' })
    for (const name of ['User-Agent', 'user-agent', 'USER-AGENT']) {
      const configured = normalizeModelDefinition({ extra_headers: { [name]: 'Configured-Product/2.0' } })
      expect(resolveModelWire(configured, 'off').extra_headers).toEqual({ 'user-agent': 'Configured-Product/2.0' })
    }
    const tier = normalizeModelDefinition({ thinking: { levels: [{ name: 'high', extra_headers: { 'USER-AGENT': 'Selected-Tier/2.0' } }] } })
    expect(resolveModelWire(tier, 'high').extra_headers).toEqual({ 'user-agent': 'Selected-Tier/2.0' })
  })
  it('keeps explicit forwarding declarations and full fixed-header maps usable', () => {
    const forwarding = normalizeModelDefinition({ response_header_forwarding: { 'X-Client': 'User-Agent' } })
    expect(resolveModelWire(forwarding, 'off').extra_headers).toEqual({})
    const tier = normalizeModelDefinition({ thinking: { levels: [{ name: 'high', response_header_forwarding: { 'X-Client': 'User-Agent' } }] } })
    expect(resolveModelWire(tier, 'high').extra_headers).toEqual({})
    expect(resolveModelWire(tier, 'off').extra_headers).toEqual({ 'user-agent': 'anywhere-code/0.1.0' })
    const headers = Object.fromEntries(Array.from({ length: 64 }, (_, index) => ['X-Fixed-' + index, String(index)]))
    const full = normalizeModelDefinition({ extra_headers: headers })
    const wire = resolveModelWire(full, 'off')
    expect(Object.keys(wire.extra_headers!)).toHaveLength(64)
    expect(wire.extra_headers).not.toHaveProperty('user-agent')
    expect(normalizeModelDefinition(full)).toEqual(full)
  })
  it('defaults missing output limits to 8192 and preserves explicit model and tier limits', () => {
    seed({ thinking: { levels: [{ name: 'high', parameters: { max_tokens: 32768 } }] } })
    expect(buildModelConfigFromModelId('m', 'off', db, 'local-user')!.parameters).toMatchObject({ max_tokens: 8192 })
    expect(buildModelConfigFromModelId('m', 'high', db, 'local-user')!.parameters).toMatchObject({ max_tokens: 32768 })
    expect(normalizeModelDefinition({ parameters: { max_tokens: 16384 } }).parameters.max_tokens).toBe(16384)
    expect(normalizeModelDefinition({ parameters: { max_tokens: null } }).parameters.max_tokens).toBe(8192)
    const row = db.prepare("SELECT definition FROM models WHERE id='m'").get() as { definition: string }
    expect(JSON.parse(row.definition).parameters.max_tokens).toBe(8192)
  })
  it('reads an older definition without rewriting it and resolves a cleared tier limit', () => {
    seed({})
    const original = JSON.stringify({ parameters: {}, thinking: { levels: [{ name: 'high', parameters: { max_tokens: null } }] } })
    db.prepare("UPDATE models SET definition=? WHERE id='m'").run(original)
    const model = buildModelConfigFromModelId('m', 'high', db, 'local-user')!
    expect(model.parameters).toMatchObject({ max_tokens: 8192 })
    const row = db.prepare("SELECT definition FROM models WHERE id='m'").get() as { definition: string }
    expect(row.definition).toBe(original)
    expect(resolveModelWire(normalizeModelDefinition({ parameters: { max_tokens: 16384 } }), 'off').parameters.max_tokens).toBe(16384)
  })
  it('uses exact stored tiers and merges nested body defaults without guessing the model name', () => {
    seed({
      extra_body: { reasoning: { summary: 'auto' } },
      thinking: {
        supports_off: false,
        levels: [{ name: '深', extra_body: { reasoning: { effort: 'high' } } }],
      },
    })
    // A model that cannot turn thinking off does not take "off", and no other tier is put in its place: on 12-29
    // an "off" the model could not take became the model's first — its lowest — tier.
    expect(() => resolveEffectiveThinkingName('off', 'm', db, 'local-user')).toThrow(/cannot turn thinking off; choose one of its tiers: 深/)
    expect(() => buildModelConfigFromModelId('m', 'off', db, 'local-user')).toThrow(/cannot turn thinking off/)
    const cfg = buildModelConfigFromModelId('m', '深', db, 'local-user')!
    expect(cfg.extra_body).toEqual({ reasoning: { summary: 'auto', effort: 'high' } })
    expect(cfg.parameters).toEqual({ max_tokens: 8192 })
    expect(cfg.thinking_level).toBe('深')
    expect(() => buildModelConfigFromModelId('m', 'removed', db, 'local-user')).toThrow()
    const row = db.prepare("SELECT * FROM models WHERE id='m'").get() as Record<string, unknown>
    expect(modelSelectionMetadata(row).thinking_options).toEqual([
      { value: '深', label: '深' },
    ])
  })
  it('hides and preserves explicitly declared secret headers while allowing their deletion', () => {
    const saved = normalizeModelDefinition({
      extra_headers: { 'X-Private': { secret: 'private-value' } },
    })
    const visible = publicModelDefinition(saved)
    expect(JSON.stringify(visible)).not.toContain('private-value')
    expect(normalizeModelDefinition(visible, saved).extra_headers).toEqual(saved.extra_headers)
    expect(
      normalizeModelDefinition({ ...visible, extra_headers: {} }, saved).extra_headers,
    ).toEqual({})
    expect(() => normalizeModelDefinition(visible)).toThrow()
  })
  it('account ownership and disabled providers are respected by runtime selection', () => {
    seed({})
    expect(buildModelConfigFromModelId('m', 'off', db, 'someone-else')).toBeNull()
    db.prepare("UPDATE providers SET enabled=0 WHERE id='p'").run()
    expect(buildModelConfigFromModelId('m', 'off', db, 'local-user')).toBeNull()
  })
})

it('validates the final Responses body after parameter flattening', () => {
  for (const raw of [
    { parameters: { temperature: 'hot' } },
    { parameters: { max_output_tokens: 512 } },
    { parameters: { store: true } },
    { parameters: { include: 'bad' } },
    { extra_body: { store: true } },
  ]) {
    expect(() => normalizeModelDefinition(raw, undefined, 'responses')).toThrow()
  }
})

it('rejects a second thinking name and projects language-neutral tier names', () => {
 expect(()=>normalizeModelDefinition({thinking:{levels:[{name:'high',name_en:'High'}]}})).toThrow()
 seed({thinking:{supports_off:true,levels:[{name:'none',extra_body:{reasoning:{effort:'none'}}},{name:'high'}]}})
 const row=db.prepare("SELECT * FROM models WHERE id='m'").get() as Record<string,unknown>
 expect(modelSelectionMetadata(row).thinking_options).toEqual([{value:'off',label:'off'},{value:'none',label:'none'},{value:'high',label:'high'}])
})

it('persists the independent off position and exposes the exact saved selection order', () => {
 seed({ thinking: { supports_off:true, off_position:2, off:{extra_body:{reasoning:{effort:'none'}}}, levels:[{name:'low',extra_body:{reasoning:{effort:'low'}}},{name:'high',extra_body:{reasoning:{effort:'high'}}}] } })
 const row=db.prepare("SELECT * FROM models WHERE id='m'").get() as Record<string,unknown>
 const metadata=modelSelectionMetadata(row)
 expect(metadata.thinking_options.map(option=>option.value)).toEqual(['low','high','off'])
 expect(metadata.definition.thinking.off_position).toBe(2)
 expect(normalizeModelDefinition(metadata.definition).thinking.off_position).toBe(2)
 expect(buildModelConfigFromModelId('m','off',db,'local-user')!.extra_body).toEqual({reasoning:{effort:'none'}})
 // No tier is chosen for the caller: null is refused, where it used to take the first — the lowest — tier.
 expect(() => buildModelConfigFromModelId('m', null as unknown as string, db, 'local-user')).toThrow(/no thinking tier was chosen for .*; choose one: low, high, off/)
 expect(buildModelConfigFromModelId('m','off',db,'local-user')).not.toHaveProperty('off_position')
})

it('rejects malformed off positions instead of losing saved ordering', () => {
 for(const off_position of [-1,2,0.5,'1',null]) expect(()=>normalizeModelDefinition({thinking:{supports_off:true,off_position,levels:[{name:'high'}]}})).toThrow()
 expect(()=>normalizeModelDefinition({thinking:{supports_off:false,off_position:0,levels:[{name:'high'}]}})).toThrow()
})
