/** The retired policy route stays absent; saved model CRUD is the sole authority. */
import Database from 'better-sqlite3'
import express from 'express'
import request from 'supertest'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { SCHEMA_SQL } from '../db/schema'
const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, catalog: vi.fn<(...args: unknown[]) => Promise<unknown>>() }))

vi.mock('../db', () => ({ getDb: () => state.db }))
vi.mock('../middleware/auth', () => ({ resolveRequestUserId: () => 'test-user' }))
vi.mock('../services/model-catalog', () => ({ modelCatalog: state.catalog }))

import router from './resources_local'
function app() {
  const a = express()
  a.use(express.json(), router)
  return a
}
beforeEach(() => {
  state.catalog.mockReset().mockRejectedValue(new Error('fixture catalogue failure'))
  state.db = new Database(':memory:')
  state.db.exec(SCHEMA_SQL)
  state.db
    .prepare(
      "INSERT INTO providers(id,owner_user_id,name,provider_type,enabled,api_key,created_at,updated_at) VALUES('p','test-user','P','openai',1,'fixture','n','n')",
    )
    .run()
})
afterEach(() => state.db.close())
it('does not expose the old rule table and copies all saved model fields', async () => {
  expect((await request(app()).get('/model-policy')).status).toBe(404)
  expect((await request(app()).post('/model-policy').send([])).status).toBe(404)
  const definition = {
    usage_notes: '  Review long documents  ',
    capabilities: { custom_tools: false },
    input_types: ['text/plain', 'image/png'],
    extra_headers: { 'X-Private': { secret: 'private-value' } },
    response_header_forwarding: { 'X-Route': 'X-Route' },
    thinking: { levels: [{ name: 'high', extra_body: { reasoning: { effort: 'high' } } }] },
  }
  const created = await request(app())
    .post('/create')
    .send({
      provider_id: 'p',
      model: 'custom',
      api_format: 'responses',
      context_size: '64K',
      definition,
    })
  expect(created.status).toBe(200)
  const list = await request(app()).get('/')
  expect(JSON.stringify(list.body)).not.toContain('private-value')
  expect(list.body.items[0].context_size).toBe(64000)
  expect(list.body.items[0].definition.capabilities.custom_tools).toBe(false)
  expect(list.body.items[0].definition.usage_notes).toBe('Review long documents')
  expect((await request(app()).get('/available')).body.items[0].definition.usage_notes).toBe('Review long documents')
  const copy = await request(app()).post('/duplicate').send({ id: created.body.id })
  expect(copy.status).toBe(200)
  const rows = state.db.prepare('SELECT definition FROM models ORDER BY id').all() as {
    definition: string
  }[]
  expect(rows[0].definition).toBe(rows[1].definition)
  const edited = await request(app())
    .post('/update')
    .send({
      id: created.body.id,
      definition: { ...list.body.items[0].definition, extra_headers: {}, usage_notes: ' ' },
    })
  expect(edited.status).toBe(200)
  expect(
    (await request(app()).get('/')).body.items.find((m: { id: string }) => m.id === created.body.id)
      .definition.extra_headers,
  ).toEqual({})
  expect((await request(app()).get('/')).body.items.find((m: { id: string }) => m.id === created.body.id)
    .definition).not.toHaveProperty('usage_notes')
})
it('invalid edits never partially change the model or credentials', async () => {
  const created = await request(app()).post('/create').send({ provider_id: 'p', model: 'custom' })
  const before = state.db.prepare('SELECT * FROM models WHERE id=?').get(created.body.id)
  for (const patch of [
    { context_size: 'bad' },
    { definition: { extra_headers: { Authorization: 'private' } } },
    { definition: [] },
    { definition: { usage_notes: 123 } },
    { model: '' },
    { provider_id: {} },
    { provider_id: [] },
    { provider_id: 42 },
    { provider_id: null },
  ]) {
    expect(
      (
        await request(app())
          .post('/update')
          .send({ id: created.body.id, ...patch })
      ).status,
    ).toBe(400)
    expect(state.db.prepare('SELECT * FROM models WHERE id=?').get(created.body.id)).toEqual(before)
  }
})

it('validates the saved definition against a changed API format atomically', async () => {
  const created = await request(app())
    .post('/create')
    .send({
      provider_id: 'p',
      model: 'custom',
      api_format: 'chat',
      definition: { extra_body: { store: true } },
    })
  expect(created.status).toBe(200)
  expect(
    (await request(app()).post('/update').send({ id: created.body.id, api_format: 'responses' }))
      .status,
  ).toBe(400)
  const listed = await request(app()).get('/')
  expect(listed.status).toBe(200)
  expect(listed.body.items[0].api_format).toBe('chat')
})

it('catalogue failure still returns the complete recommendation response contract', async () => {
 const response=await request(app()).get('/catalog?query=fixture');
 expect(response.status).toBe(200);
 expect(response.body).toEqual({items:[],source:'unavailable',recommendation:null});
});

it('scopes catalogue endpoint preferences to the current account without reading a key', async () => {
 state.db.prepare("UPDATE providers SET base_url='https://owned.invalid/v1' WHERE id='p'").run();
 state.catalog.mockResolvedValueOnce({items:[],source:'cache',recommendation:null});
 const owned=await request(app()).get('/catalog?query=fixture&provider_id=p&provider_type=anthropic');
 expect(owned.status).toBe(200);
 expect(state.catalog).toHaveBeenCalledWith('fixture','chat','openai',false,'https://owned.invalid/v1');
 state.catalog.mockClear();
 state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,base_url,api_key,created_at,updated_at) VALUES('other','other-user','Other','openai','https://other.invalid','private-value','n','n')").run();
 const foreign=await request(app()).get('/catalog?query=fixture&provider_id=other');
 expect(foreign.status).toBe(404);expect(state.catalog).not.toHaveBeenCalled();
 expect(JSON.stringify(foreign.body)).not.toContain('private-value');
});
