import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ calls: [] as Array<{ id: string; owner: string; root: string; path?: string }>, fail: new Set<string>(), dial: vi.fn(),
  ssh: { type: 'ssh', device_id: 'ssh', name: 'SSH', description: '', sshOwner: 'alice', sshRowId: 'row-ssh', config: { root_path: '~/.anywhere' },
    ssh: { host: 'ssh.example.test', port: 22, username: 'remote-user' } } }))
vi.mock('../services/device-resolver', () => ({ requireDeviceForEngine: (id: string, owner: string) => {
  if (owner !== 'alice' || !['local', 'remote', 'ssh'].includes(id)) throw Object.assign(new Error('device forbidden'), { status: 400, code: 'VALIDATION_FAILED' })
  if (id === 'ssh') return state.ssh
  return { device_id: id, type: id === 'local' ? 'local' : 'http', config: { root_path: '/trusted-root' } }
} }))
vi.mock('../services/device-runtime-client', () => ({ connectProductDevice: (id: string, owner: string, root: string) => {
  state.dial(id, owner, root)
  const call = (path?: string) => { state.calls.push({ id, owner, root, path }); if (path && state.fail.has(path)) throw Object.assign(new Error('device denied'), { code: 'PATH_NOT_FOUND', status: 404 }) }
  return { capabilities: async () => {
    if (state.fail.has('capabilities')) throw Object.assign(new Error('device offline'), { code: 'DEVICE_UNREACHABLE', status: 503 })
    if (state.fail.has('permission')) throw Object.assign(new Error('device denied'), { code: 'PERMISSION_DENIED', status: 403 })
    return { os: 'linux', kind: 'run', directories: { home: '/home/alice', downloads: '/mnt/downloads' } }
  }, files: {
    list: async (path: string) => { call(path); return { entries: [{ name: 'entry', type: 'dir', modified_at: '2024-01-01T00:00:00Z' }] } },
    stat: async (path: string) => { call(path); return { exists: path !== '/missing', type: 'file', size: 5, modified_at: '2024-01-01T00:00:00Z', content_hash: 'hash' } },
    read: async (path: string) => { call(path); return { bytes: new Uint8Array([120]), size: 1 } },
    write: async (path: string) => { call(path); return { size: 1 } },
    mkdir: async (path: string) => { call(path); return {} },
    delete: async (path: string) => { call(path); return { deleted: true } },
    move: async (path: string) => { call(path); return {} },
  } }
} }))
vi.mock('../services/engine/connection', () => ({ getClient: () => { throw new Error('engine unavailable; device calls must remain independent') }, EngineNotRegisteredError: class extends Error {} }))
import { createFilesRouter } from './files'
function app() { const value = express(); value.use(express.json()); value.use('/files', createFilesRouter()); return value }
const post = (route: string, body: unknown, owner = 'alice') => request(app()).post(`/files/${route}`).set('X-User-Id', owner).send(body)
beforeEach(() => { state.calls = []; state.fail.clear(); state.dial.mockClear() })
describe('trusted Device identity and routing', () => {
  it.each(['local', 'remote'])('all %s file operations share the same Device interface with no engine fallback', async id => {
    const forged = { deviceId: id, path: '/a', device: { endpoint: 'https://attacker', root: '/untrusted' } }
    for (const operation of ['list', 'stat', 'read', 'mkdir', 'delete']) expect((await post(operation, forged)).status).toBe(200)
    expect((await post('move', { ...forged, dest: '/b' })).status).toBe(200)
    const upload = await request(app()).post('/files/upload').set('X-User-Id', 'alice').field('deviceId', id).field('path', '/upload').attach('file', Buffer.from('x'), 'x')
    expect(upload.status).toBe(200)
    expect(state.calls).toHaveLength(7)
    expect(state.calls.every(call => call.id === id && call.owner === 'alice' && call.root === '/trusted-root')).toBe(true)
  })
  it('unknown and unowned devices are rejected before connecting', async () => {
    expect((await post('list', { deviceId: 'unknown', path: '/a' })).status).toBe(400)
    expect((await post('list', { deviceId: 'remote', path: '/a' }, 'bob')).status).toBe(400)
    expect(state.calls).toEqual([])
  })
  it('stat distinguishes missing files from device failures', async () => {
    expect((await post('stat', { deviceId: 'local', path: '/missing' })).status).toBe(404)
  })
  it('batch-stat preserves order and isolates both per-file and per-device failures', async () => {
    state.fail.add('/denied')
    const response = await post('batch-stat', { locations: [
      { deviceId: 'local', path: '/ok' }, { deviceId: 'remote', path: '/denied' }, { deviceId: 'unknown', path: '/a' }, { deviceId: 'remote', path: '/last' },
    ] })
    expect(response.status).toBe(200)
    expect(response.body.results.map((row: { stat?: unknown }) => Boolean(row.stat))).toEqual([true, false, false, true])
    expect(response.body.results.map((row: { location: { path: string } }) => row.location.path)).toEqual(['/ok', '/denied', '/a', '/last'])
  })
  it('batch-list preserves successful entries when a sibling path fails', async () => {
    state.fail.add('/denied')
    const response = await post('batch-list', { deviceId: 'remote', paths: ['/a', '/denied', '/b'] })
    expect(response.body.results.map((row: { entries?: unknown }) => Boolean(row.entries))).toEqual([true, false, true])
    expect(response.body.results[0].entries[0]).toMatchObject({ name: 'entry', type: 'directory', modified_at: Date.parse('2024-01-01T00:00:00Z') })
  })
  it('browser roots retain data-root meaning, device facts supply home and shortcuts', async () => {
    const response = await post('browser-roots', { deviceId: 'remote', includeLocations: true })
    expect(response.body).toMatchObject({ home: '/trusted-root', user_home: '/home/alice', locations: [{ id: 'home', path: '/home/alice' }, { id: 'downloads', path: '/mnt/downloads' }] })
  })
  it('rejects retired SSH browser roots and file operations after owner validation', async () => {
    const deviceId = state.ssh.device_id
    const input = { deviceId, path: '/remote/mount/data' }
    expect((await post('browser-roots', { deviceId }, 'bob')).status).toBe(400)
    expect((await post('list', input, 'bob')).status).toBe(400)
    for (const route of ['browser-roots', 'list', 'mkdir']) {
      const response = await post(route, input)
      expect(response.status).toBe(409)
      expect(response.body).toMatchObject({ code: 'DEVICE_UNSUPPORTED', retryable: false })
    }
    expect(state.dial).not.toHaveBeenCalled()
    expect(state.calls).toEqual([])
  })
  it('browser root remains available when optional directory discovery is offline', async () => {
    state.fail.add('capabilities')
    const response = await post('browser-roots', { deviceId: 'remote', includeLocations: true })
    expect(response.status).toBe(200)
    expect(response.body.home).toBe('/trusted-root')
    expect(response.body).toMatchObject({ user_home: '', locations: [], locations_error: expect.any(String) })
  })
  it('preserves device permission failures instead of returning optional offline shortcuts', async () => {
    state.fail.add('permission')
    const response = await post('browser-roots', { deviceId: 'remote', includeLocations: true })
    expect(response.status).toBe(403)
    expect(response.body).toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(response.body).not.toHaveProperty('roots')
  })
  it('batch request limits reject unbounded workloads', async () => {
    expect((await post('batch-stat', { locations: Array.from({ length: 201 }, () => ({ deviceId: 'local', path: '/a' })) })).status).toBe(400)
    expect(state.calls).toEqual([])
  })
})
