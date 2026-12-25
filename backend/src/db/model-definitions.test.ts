import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDb, getDb, resetDbForTesting } from './index'
import { CURRENT_SCHEMA_VERSION } from './schema'

let root: string
let dbPath: string

beforeEach(() => {
  resetDbForTesting()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-definitions-baseline-'))
  dbPath = path.join(root, 'product.db')
})

afterEach(() => {
  closeDb()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('baseline model definition persistence', () => {
  it('persists independent current definitions and explicit context windows per owner across reopening', () => {
    const db = getDb(dbPath)
    const definitions = [
      {
        extra_headers: { 'X-Example': 'one' },
        extra_body: { temperature: 0.2 },
        thinking: {
          supports_off: false,
          levels: [{ name: 'Deep', extra_body: { reasoning: { effort: 'high' } } }],
        },
      },
      {
        extra_headers: { 'X-Example': 'two' },
        extra_body: {},
        thinking: { supports_off: true, levels: [] },
      },
    ]
    for (const [index, owner] of ['one', 'two'].entries()) {
      db.prepare(`INSERT INTO providers(id,owner_user_id,name,provider_type,enabled,created_at,updated_at)
        VALUES(?,?, 'Provider','openai',1,'created','updated')`).run(owner, owner)
      db.prepare(`INSERT INTO models(id,owner_user_id,provider_id,model,api_format,context_size,definition,created_at,updated_at)
        VALUES(?,?,?,'fixture','responses',?,?,'created','updated')`).run(owner, owner, owner, index === 0 ? 32000 : 64000, JSON.stringify(definitions[index], null, 2))
    }
    const rows = db.prepare('SELECT * FROM models ORDER BY id').all()
    const providers = db.prepare('SELECT * FROM providers ORDER BY id').all()
    closeDb()
    const reopened = getDb(dbPath)
    expect(reopened.prepare('SELECT * FROM models ORDER BY id').all()).toEqual(rows)
    expect(reopened.prepare('SELECT * FROM providers ORDER BY id').all()).toEqual(providers)
    for (const [index, owner] of ['one', 'two'].entries()) {
      const row = reopened.prepare('SELECT owner_user_id,context_size,definition FROM models WHERE id=?').get(owner) as {
        owner_user_id: string; context_size: number; definition: string
      }
      expect(row.owner_user_id).toBe(owner)
      expect(row.context_size).toBe(index === 0 ? 32000 : 64000)
      expect(row.definition).toBe(JSON.stringify(definitions[index], null, 2))
      expect(JSON.parse(row.definition)).toEqual(definitions[index])
    }
    expect(reopened.pragma('user_version', { simple: true })).toBe(CURRENT_SCHEMA_VERSION)
  })

  it('does not materialize, normalize or parse stored definitions from model policy at startup', () => {
    const db = getDb(dbPath)
    const policy = JSON.stringify([{
      id: 'unused-policy', provider: 'OPENAI', context_size: 200000, multimodal: true,
      protocols: { responses: { supports_off: false, levels: [{ name: 'Policy level', extra_body: {} }] } },
    }])
    db.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES('owner','model_policy',?,'original')").run(policy)
    // Startup is a schema/version boundary, not a model-definition conversion boundary.
    // Keep opaque content and whitespace byte-for-byte, including fields unknown to the current model API.
    const explicit = '{ "thinking": { "levels": [{ "name": "Custom", "name_en": "Keep field", "extra_body": {} }] }, "extension": true }'
    const insert = db.prepare(`INSERT INTO models(id,owner_user_id,model,provider,api_format,context_size,definition,created_at,updated_at)
      VALUES(?,'owner','fixture','openai','responses',?,?, 'created','updated')`)
    insert.run('explicit', 32000, explicit)
    insert.run('empty', null, '{}')
    insert.run('opaque', 64000, '{invalid-json')
    db.prepare("INSERT INTO models(id,owner_user_id,model,created_at,updated_at) VALUES('default','owner','fixture','created','updated')").run()
    expect(db.prepare("SELECT definition FROM models WHERE id='default'").get()).toEqual({ definition: '{}' })
    const rows = db.prepare('SELECT * FROM models ORDER BY id').all()
    const settings = db.prepare('SELECT * FROM settings').all()
    for (let attempt = 0; attempt < 2; attempt++) {
      closeDb()
      const reopened = getDb(dbPath)
      expect(reopened.prepare('SELECT * FROM models ORDER BY id').all()).toEqual(rows)
      expect(reopened.prepare('SELECT * FROM settings').all()).toEqual(settings)
    }
  })
})
