import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb, closeDb } from './index'
import { CURRENT_SCHEMA_VERSION } from './schema'
import { EngineConnectionStore } from './engine-connections'
import { createProjectsRouter } from '../routes/projects'
import { authMiddleware } from '../middleware/auth'
import { authService, AuthUnauthorizedError } from '../services/auth-service'
import { EngineCredentialVault } from '../services/engine/credential-vault'

vi.mock('../config', async (original) => {
  const actual = await original<typeof import('../config')>()
  return { ...actual, productConfig: { ...actual.productConfig, auth: { ...actual.productConfig.auth, authEnabled: true } } }
})

let root: string
let dbPath: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-workspace-baseline-'))
  dbPath = path.join(root, 'product.db')
  getDb(dbPath)
  vi.spyOn(authService, 'requireUser').mockImplementation(async ({ authorization }) => {
    const userId = authorization?.split(' ')[1]
    if (!userId || !['alice', 'bob'].includes(userId)) throw new AuthUnauthorizedError()
    return { userId } as Awaited<ReturnType<typeof authService.requireUser>>
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  closeDb()
  fs.rmSync(root, { recursive: true, force: true })
})

function store() {
  const db = getDb()
  return new EngineConnectionStore(db, new EngineCredentialVault(db, root))
}

function engine(owner: string, id: string, builtin = false) {
  return store().create({
    owner_user_id: owner, name: id, kind: builtin ? 'builtin_local' : 'manual_remote',
    endpoint: builtin ? 'http://127.0.0.1:1' : `https://${id}.invalid`,
    product_id: 'product', product_auth_version: '1', product_key_version: '1',
    engine_api_version: '1', client_sdk_version: '1', principal_scope: 'user', engine_subject: owner,
    transport_key_revision: '1', endpoint_policy: builtin ? 'trusted_host_loopback' : 'verified_https',
    private_key_pem: 'isolated-project-test-fixture',
  }, id)
}

function app() {
  return express().use(express.json()).use(authMiddleware()).use('/api/projects', createProjectsRouter())
}

const workspaces = [
  { device_id: 'local', path: '/project', name: 'Source' },
  { device_id: 'remote', path: '/remote', name: 'Remote files' },
]

const settings = () => getDb().prepare('SELECT owner_user_id, key, value FROM settings ORDER BY owner_user_id, key').all()

describe('account project workspaces through projects routes', () => {
  it('creates an atomic project without a connection, with stable workspace IDs, aliases and ordering', async () => {
    const api = app()
    const created = await request(api).post('/api/projects').set('Authorization', 'Bearer alice').send({ title: 'Multiple workspaces', workspaces }).expect(200)
    expect(created.body).toMatchObject({ title: 'Multiple workspaces', owner_user_id: 'alice' })
    expect(created.body.workspaces).toHaveLength(2)
    expect(created.body.workspaces).toMatchObject(workspaces.map((workspace, index) => ({
      ...workspace, project_id: created.body.id, sort_order: index + 1,
    })))
    const ids = created.body.workspaces.map((workspace: { id: string }) => workspace.id)
    expect(ids.every((id: string) => typeof id === 'string' && id.length > 0)).toBe(true)
    expect(new Set(ids).size).toBe(2)
    const fetched = await request(api).get(`/api/projects/${created.body.id}`).query({ connection_id: 'unknown' }).set('Authorization', 'Bearer alice').expect(200)
    expect(fetched.body).toEqual(created.body)
    const db = getDb()
    expect(db.prepare('SELECT * FROM project_workspaces WHERE project_id=? ORDER BY sort_order').all(created.body.id)).toEqual(created.body.workspaces)
    expect(db.prepare('SELECT * FROM projects WHERE id=?').get(created.body.id)).toEqual({
      id: created.body.id, owner_user_id: 'alice', title: created.body.title,
      sort_order: created.body.sort_order, created_at: created.body.created_at, updated_at: created.body.updated_at,
    })
    expect(settings()).toEqual([])
    await request(api).post('/api/projects').set('Authorization', 'Bearer alice').send({
      workspaces: [{ device_id: 'local', path: '/rollback' }, { device_id: 'local', path: '/rollback/' }],
    }).expect(500)
    expect(db.prepare('SELECT id FROM projects').all()).toEqual([{ id: created.body.id }])
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_workspaces').get()).toEqual({ n: 2 })
    expect(settings()).toEqual([])
  })

  it('ignores legacy connection query parameters and isolates every project and workspace route by account', async () => {
    const api = app()
    const samePath = async (owner: string, connection_id: string, title: string) =>
      (await request(api).post('/api/projects').query({ connection_id }).set('Authorization', `Bearer ${owner}`).send({ title, workspaces }).expect(200)).body
    const first = await samePath('alice', 'remote-a', 'Alice first')
    const reused = await samePath('alice', 'remote-b', 'Alice renamed')
    const second = await samePath('bob', 'remote-b', 'Bob project')
    expect(reused.id).toBe(first.id)
    expect(second.id).not.toBe(first.id)
    for (const [owner, project] of [['alice', reused], ['bob', second]] as const) {
      for (const query of [{}, { connection_id: 'remote-a' }, { connection_id: ['', 'remote-b'] }]) {
        await request(api).get('/api/projects').query(query).set('Authorization', `Bearer ${owner}`).expect(200)
          .expect(result => expect(result.body.items).toEqual([project]))
      }
    }
    const projectUrl = `/api/projects/${first.id}`
    const workspaceUrl = `${projectUrl}/workspaces/${first.workspaces[0].id}`
    const asBob = (call: request.Test) => call.query({ connection_id: 'remote-a' }).set('Authorization', 'Bearer bob').set('X-User-Id', 'alice')
    await asBob(request(api).get(projectUrl)).expect(404)
    await asBob(request(api).patch(projectUrl)).send({ title: 'Changed' }).expect(404)
    await asBob(request(api).delete(projectUrl)).expect(404)
    await asBob(request(api).post(`${projectUrl}/workspaces`)).send({ device_id: 'local', path: '/intrusion' }).expect(404)
    await asBob(request(api).patch(workspaceUrl)).send({ name: 'Changed' }).expect(404)
    await asBob(request(api).delete(workspaceUrl)).expect(404)
    await request(api).get('/api/projects').query({ connection_id: 'remote-a' }).expect(401)
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM project_workspaces').get()).toEqual({ n: 4 })
    const added = await request(api).post(`${projectUrl}/workspaces`).set('Authorization', 'Bearer alice')
      .send({ device_id: 'local', path: '/another' }).expect(200)
    const workspace = added.body.workspaces.at(-1)
    await request(api).patch(`${projectUrl}/workspaces/${workspace.id}`).set('Authorization', 'Bearer alice').send({ name: 'Renamed' }).expect(200)
      .expect(result => expect(result.body.workspaces.at(-1)).toMatchObject({ name: 'Renamed' }))
    await request(api).delete(`${projectUrl}/workspaces/${workspace.id}`).set('Authorization', 'Bearer alice').expect(200)
      .expect(result => expect(result.body.workspaces).toHaveLength(2))
  })

  it('reads every old project independently on reopen and detaches only owned sessions across engines', async () => {
    engine('alice', 'remote-a')
    engine('alice', 'builtin', true)
    engine('bob', 'remote-b')
    const db = getDb(), api = app()
    db.exec(`INSERT INTO projects VALUES ('historical','alice','Local project',0,'created','updated'),('remote','alice','Remote project',1,'created','updated');
      INSERT INTO project_workspaces VALUES ('historical-ws','historical','local','/project','Local workspace',1,'created','updated'),
        ('remote-ws','remote','local','/project','Remote workspace',1,'created','updated');
      INSERT INTO settings VALUES ('alice','internal.project_engine_owner.v1:remote','remote-a','updated')`)
    const read = () => request(api).get('/api/projects').set('Authorization', 'Bearer alice').expect(200)
    const oldProjects = (await read()).body.items
    expect(oldProjects).toMatchObject([
      { id: 'historical', title: 'Local project', workspaces: [{ id: 'historical-ws', path: '/project' }] },
      { id: 'remote', title: 'Remote project', workspaces: [{ id: 'remote-ws', path: '/project' }] },
    ])
    const snapshot = JSON.stringify(oldProjects[1].workspaces)
    const insert = db.prepare(`INSERT INTO sessions(id,agent_id,owner_user_id,project_id,project_path,title,workspaces,active_workspace_id,created_at,updated_at)
      VALUES (?,'agent',?,?,'/project','Keep session',?,'remote-ws','created','updated')`)
    for (const [id, owner, projectId] of [['in-scope', 'alice', 'remote'], ['cross-engine', 'alice', 'remote'],
      ['cross-owner', 'bob', 'remote'], ['unresolved', 'alice', 'remote'], ['keep-legacy', 'alice', 'historical']]) {
      insert.run(id, owner, projectId, snapshot)
    }
    for (const [id, owner, connection_id] of [['in-scope', 'alice', 'remote-a'], ['cross-engine', 'alice', 'builtin'], ['cross-owner', 'bob', 'remote-b']]) {
      store().bindSession({ product_session_id: id, owner_user_id: owner, connection_id, product_id: 'product', engine_session_id: `engine-${id}`, main_agent_id: 'agent', binding_revision: '1' })
    }
    const all = (table: string) => getDb().prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
    const snapshots = ['projects', 'project_workspaces', 'sessions', 'session_catalog_revisions', 'settings', 'engine_session_bindings', 'sqlite_schema']
      .map(table => [table, all(table)] as const)
    closeDb()
    const reopened = getDb(dbPath)
    expect(reopened.pragma('user_version', { simple: true })).toBe(CURRENT_SCHEMA_VERSION)
    for (const [table, rows] of snapshots) expect(all(table)).toEqual(rows)
    expect((await read()).body.items).toEqual(oldProjects)
    await request(api).delete('/api/projects/remote').set('Authorization', 'Bearer alice').expect(204)
    const before = snapshots.find(([table]) => table === 'sessions')![1] as Array<{ id: string }>
    expect(all('sessions')).toEqual(before.map(row =>
      ['in-scope', 'cross-engine', 'unresolved'].includes(row.id) ? { ...row, project_id: null } : row))
    expect(all('engine_session_bindings')).toEqual(snapshots.find(([table]) => table === 'engine_session_bindings')![1])
    expect((await read()).body.items).toEqual(oldProjects.slice(0, 1))
    expect(settings()).toEqual([{ owner_user_id: 'alice', key: 'internal.project_engine_owner.v1:remote', value: 'remote-a' }])
    expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok')
  })
})
