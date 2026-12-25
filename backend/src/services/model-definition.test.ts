import Database from 'better-sqlite3'
import { describe, it, expect } from 'vitest'
import { SCHEMA_SQL } from '../db/schema'
import { buildModelConfigFromModelId, normalizeModelDefinition } from './model-config'

describe('independent model definitions', () => {
  it('saved model fields survive changes to obsolete global policy and reach each run', () => {
    const db = new Database(':memory:')
    db.exec(SCHEMA_SQL)
    try {
      const definition = normalizeModelDefinition({
        input_types: ['text/plain', 'image/png'],
        extra_headers: { 'x-codex-beta-features': 'remote_compaction_v2' },
        response_header_forwarding: { 'x-codex-turn-state': 'x-codex-turn-state' },
        thinking: {
          supports_off: true,
          off: {},
          levels: [{ name: 'high', extra_body: { reasoning: { effort: 'high' } } }],
        },
      })
      db.prepare(
        "INSERT INTO providers(id,name,provider_type,api_key,enabled,created_at,updated_at) VALUES('p','P','openai','fixture',1,'n','n')",
      ).run()
      db.prepare(
        "INSERT INTO models(id,provider_id,model,api_format,context_size,definition,created_at,updated_at) VALUES('m','p','custom','responses',64000,?,'n','n')",
      ).run(JSON.stringify(definition))
      const first = buildModelConfigFromModelId('m', 'high', db, 'local-user')!
      db.prepare(
        "INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES('local-user','model_policy','[]','n')",
      ).run()
      expect(buildModelConfigFromModelId('m', 'high', db, 'local-user')).toEqual(first)
      expect(first.extra_headers).toEqual({ ...definition.extra_headers, 'user-agent': 'anywhere-code/0.1.0' })
      expect(first.response_header_forwarding).toEqual(definition.response_header_forwarding)
      expect(first.input_types).toEqual(definition.input_types)
      expect(first.extra_body).toEqual({ reasoning: { effort: 'high' } })
    } finally {
      db.close()
    }
  })
  it('rejects retry control in model definitions and thinking tiers', () => {
    for (const raw of [{ max_retries: 0 }, { thinking: { off: { max_retries: 0 } } }, { thinking: { levels: [{ name: 'high', max_retries: 0 }] } }]) {
      expect(() => normalizeModelDefinition(raw)).toThrow()
    }
  })
  it('rejects reserved headers, invalid JSON shapes and duplicate tier identities', () => {
    for (const raw of [
      { extra_headers: { Authorization: 'fixture' } },
      { extra_body: { input: [] } },
      { response_header_forwarding: { A: 'X', B: 'x' } },
      { thinking: { levels: [{ name: 'x' }, { name: 'x' }] } },
    ]) {
      expect(() => normalizeModelDefinition(raw)).toThrow()
    }
  })
})
