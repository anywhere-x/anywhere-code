import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ reads: [] as Array<{ path: string; offset: number; length: number }>, size: 0, available: 0, owners: [] as string[] }))
vi.mock('../services/device-resolver', () => ({ requireDeviceForEngine: () => ({ type: 'local', config: { root_path: '/root' } }) }))
vi.mock('../services/device-runtime-client', () => ({ connectProductDevice: (_id: string, owner: string) => {
  state.owners.push(owner)
  return { files: { read: async (path: string, options: { offset: number; length: number }) => {
    state.reads.push({ path, ...options })
    const length = Math.max(0, Math.min(options.length, state.available - options.offset))
    return { size: state.size, bytes: new Uint8Array(length).fill(120) }
  } } }
} }))
vi.mock('../services/engine/connection', () => ({ getClient: () => { throw new Error('no engine fallback') }, EngineNotRegisteredError: class extends Error {} }))
import { createFilesRouter } from './files'
function app() { const value = express(); value.use(express.json()); value.use('/files', createFilesRouter()); return value }
const MAX_CHUNK = 16 * 1024 * 1024
beforeEach(() => { state.reads = []; state.owners = []; state.size = 10; state.available = 10 })
describe('Device ranged reads', () => {
  it.each(['abc', '-1', '1.5', 'Infinity', '9007199254740992'])('rejects malformed offset %s before accessing device', async offset => {
    const response = await request(app()).get('/files/get').query({ deviceId: 'd', path: '/file', offset })
    expect(response.status).toBe(400); expect(state.reads).toEqual([])
  })
  it('passes exact offset/length and preserves user identity', async () => {
    const response = await request(app()).get('/files/get').set('X-User-Id', 'alice').query({ deviceId: 'd', path: '/file', offset: '2', length: '3' })
    expect(response.status).toBe(200)
    expect(response.headers['content-length']).toBe('3')
    expect(state.reads).toEqual([{ path: '/file', offset: 2, length: 3 }])
    expect(state.owners).toEqual(['alice'])
  })
  it('reads whole files in bounded chunks and stops exactly at declared size', async () => {
    state.size = state.available = MAX_CHUNK + 4
    const response = await request(app()).post('/files/read').send({ location: { deviceId: 'd', path: '/large' } })
    expect(response.status).toBe(200)
    expect(response.headers['content-length']).toBe(String(state.size))
    expect(state.reads).toEqual([{ path: '/large', offset: 0, length: MAX_CHUNK }, { path: '/large', offset: MAX_CHUNK, length: 4 }])
  })
  it('zero-length request returns zero bytes and does not widen into full-file read', async () => {
    const response = await request(app()).get('/files/get').query({ deviceId: 'd', path: '/file', length: '0' })
    expect(response.status).toBe(200)
    expect(response.headers['content-length']).toBe('0')
    expect(state.reads[0].length).toBe(0)
  })
  it('offset beyond EOF has a truthful empty body', async () => {
    const response = await request(app()).get('/files/get').query({ deviceId: 'd', path: '/file', offset: '30' })
    expect(response.status).toBe(200); expect(response.headers['content-length']).toBe('0')
  })
  it('a short read destroys the connection instead of reporting a complete file', async () => {
    state.available = 4
    await expect(request(app()).get('/files/get').query({ deviceId: 'd', path: '/file' })).rejects.toThrow()
  })
  it('requires explicit file identity', async () => {
    expect((await request(app()).get('/files/get').query({ path: '/file' })).status).toBe(400)
    expect(state.reads).toEqual([])
  })
})
