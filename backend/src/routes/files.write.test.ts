import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ calls: [] as Array<{ operation: string; path: string; options?: unknown }>, fail: '' }))
vi.mock('../services/device-resolver', () => ({ requireDeviceForEngine: () => ({ type: 'local', config: { root_path: '/root' } }) }))
vi.mock('../services/device-runtime-client', () => ({ connectProductDevice: () => ({ files: {
  write: async (path: string, bytes: Uint8Array, options: unknown) => { state.calls.push({ operation: 'write', path, options }); if (state.fail) throw Object.assign(new Error('device failure'), { code: state.fail, status: 409 }); return { size: bytes.length, content_hash: 'hash', modified_at: '2024-01-01' } },
  move: async (path: string, dest: string, options: unknown) => { state.calls.push({ operation: 'move', path, options: { dest, ...options as object } }); if (state.fail) throw Object.assign(new Error('device failure'), { code: state.fail, status: 409 }); return {} },
  delete: async (path: string) => { state.calls.push({ operation: 'delete', path }); if (state.fail) throw Object.assign(new Error('device failure'), { code: state.fail, status: 400 }); return { deleted: true } },
  mkdir: async (path: string) => { state.calls.push({ operation: 'mkdir', path }); return {} },
} }) }))
vi.mock('../services/engine/connection', () => ({ getClient: () => { throw new Error('no engine fallback') }, EngineNotRegisteredError: class extends Error {} }))
import { createFilesRouter } from './files'
function app() { const value = express(); value.use(express.json()); value.use('/files', createFilesRouter(1024)); return value }
beforeEach(() => { state.calls = []; state.fail = '' })
describe('Device write semantics', () => {
  it.each([
    ['false', { createNew: true }], ['true', {}], [undefined, {}],
  ] as const)('upload overwrite=%s only requests exclusive creation when explicit', async (overwrite, options) => {
    const upload = request(app()).post('/files/upload').field('deviceId', 'd').field('path', '/target')
    if (overwrite !== undefined) upload.field('overwrite', overwrite)
    const response = await upload.attach('file', Buffer.from('data'), 'sample.zip')
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ size: 4, content_hash: 'hash' })
    expect(state.calls).toEqual([{ operation: 'write', path: '/target', options }])
  })
  it('upload does not unzip content or disguise write conflicts', async () => {
    state.fail = 'FILE_CONFLICT'
    const response = await request(app()).post('/files/upload').field('deviceId', 'd').field('path', '/target.zip').attach('file', Buffer.from('data'), 'sample.zip')
    expect(response.status).toBe(409); expect(response.body.code).toBe('FILE_CONFLICT')
    expect(state.calls).toHaveLength(1)
  })
  it('move never overwrites by default', async () => {
    const response = await request(app()).post('/files/move').send({ location: { deviceId: 'd', path: '/a' }, dest: '/b', overwrite: true })
    expect(response.status).toBe(200)
    expect(state.calls[0]).toEqual({ operation: 'move', path: '/a', options: { dest: '/b', overwrite: false } })
  })
  it('missing move destination is rejected before device access', async () => {
    expect((await request(app()).post('/files/move').send({ deviceId: 'd', path: '/a' })).status).toBe(400)
    expect(state.calls).toEqual([])
  })
  it('delete is idempotent only for PATH_NOT_FOUND', async () => {
    state.fail = 'PATH_NOT_FOUND'
    expect((await request(app()).post('/files/delete').send({ deviceId: 'd', path: '/gone' })).body).toEqual({ deleted: false })
    state.fail = 'DEVICE_UNAVAILABLE'
    const failed = await request(app()).post('/files/delete').send({ deviceId: 'd', path: '/gone' })
    expect(failed.status).not.toBe(200)
    expect(failed.body.code).toBe('DEVICE_UNAVAILABLE')
  })
  it('mkdir returns the product directory location', async () => {
    expect((await request(app()).post('/files/mkdir').send({ deviceId: 'd', path: '/new' })).body).toEqual({ location: { deviceId: 'd', path: '/new' }, type: 'directory' })
  })
})
