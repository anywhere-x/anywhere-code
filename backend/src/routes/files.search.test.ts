import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({
  calls: [] as string[], connections: [] as unknown[], tree: {} as Record<string, Array<{ name: string; type: string }>>,
  fail: new Set<string>(), resolved: {} as Record<string, string>,
}))
vi.mock('../services/device-resolver', () => ({ requireDeviceForEngine: (id: string, owner: string) => {
  if (owner !== 'alice' || id !== 'remote') throw Object.assign(new Error('device forbidden'), { status: 403, code: 'PERMISSION_DENIED' })
  return { device_id: id, type: 'http', config: { root_path: '/device-data' } }
} }))
vi.mock('../services/device-runtime-client', () => ({ connectProductDevice: (...args: unknown[]) => {
  state.connections.push(args)
  return { files: {
    list: async (path: string) => {
      state.calls.push(path)
      if (state.fail.has(path)) throw Object.assign(new Error('device denied'), { code: 'PERMISSION_DENIED', status: 403 })
      return { entries: state.tree[path] || [] }
    },
    stat: async (path: string) => ({ exists: true, type: 'dir', resolved_path: state.resolved[path] || path }),
    read: () => { throw new Error('search must not read contents') },
  } }
} }))
import { createFilesRouter } from './files'
const post = (body: unknown, owner = 'alice') => {
  const app = express(); app.use(express.json()); app.use('/files', createFilesRouter())
  return request(app).post('/files/search').set('X-User-Id', owner).send(body)
}
beforeEach(() => {
  state.calls = []; state.connections = []; state.fail.clear(); state.resolved = {}
  state.tree = {
    '/work': [{ name: 'src', type: 'dir' }, { name: 'README.md', type: 'file' }, { name: 'alias', type: 'symlink' }, { name: 'node_modules', type: 'dir' }, { name: '../escape', type: 'dir' }],
    '/work/src': [{ name: 'nested.ts', type: 'file' }, { name: 'deep', type: 'dir' }],
    '/work/src/deep': [{ name: 'other.ts', type: 'file' }],
  }
})
describe('workspace file search Route → authorized Device', () => {
  it('empty query lists only the explicit workspace and retains device identity', async () => {
    const response = await post({ deviceId: 'remote', workspace: '/work', query: '' })
    expect(response.status).toBe(200)
    expect(response.body.items.map((item: { path: string }) => item.path)).toEqual(['/work/src', '/work/README.md'])
    expect(response.body.incomplete).toBe(false)
    expect(state.calls).toEqual(['/work'])
    expect(state.connections[0]).toEqual(['remote', 'alice', '/device-data', expect.any(Object)])
  })
  it('query discovers unexpanded descendants without following symlinks or noise directories', async () => {
    const response = await post({ deviceId: 'remote', workspace: '/work', query: '.ts' })
    expect(response.status).toBe(200)
    expect(response.body.items.map((item: { relativePath: string }) => item.relativePath)).toEqual(['src/nested.ts', 'src/deep/other.ts'])
    expect(state.calls).toEqual(['/work', '/work/src', '/work/src/deep'])
  })
  it('rejects missing, relative or device-root scopes and unauthorized devices before traversal', async () => {
    for (const workspace of ['', '/', 'C:\\', 'relative', '/work/../']) {
      expect((await post({ deviceId: 'remote', workspace, query: '' })).status).toBe(400)
    }
    expect((await post({ deviceId: 'remote', workspace: '/work', query: '' }, 'bob')).status).toBe(403)
    expect(state.calls).toEqual([])
  })
  it('supports Windows paths while rejecting malicious child names and escaped resolved directories', async () => {
    state.tree = { 'C:\\work': [{ name: 'src', type: 'dir' }, { name: 'a.ts', type: 'file' }, { name: '..\\escape', type: 'dir' }], 'C:\\work\\src': [{ name: 'hidden.ts', type: 'file' }] }
    state.resolved['C:\\work\\src'] = 'C:\\outside'
    const response = await post({ deviceId: 'remote', workspace: 'C:\\work', query: '.ts' })
    expect(response.body.items.map((item: { path: string }) => item.path)).toEqual(['C:\\work\\a.ts'])
    expect(response.body.incomplete).toBe(true)
    expect(state.calls).toEqual(['C:\\work'])
  })
  it('keeps UNC scope, treats query as literal text and caps candidate paths without truncation', async () => {
    state.tree = { '\\\\server\\share\\work': [{ name: '中文 (draft).md', type: 'file' }, { name: 'sub', type: 'dir' }] }
    const unc = await post({ deviceId: 'remote', workspace: '\\\\server\\share\\work', query: '中文' })
    expect(unc.status).toBe(200)
    expect(unc.body.items[0]).toMatchObject({ path: '\\\\server\\share\\work\\中文 (draft).md', relativePath: '中文 (draft).md' })
    expect((await post({ deviceId: 'remote', workspace: '\\\\server\\share', query: '' })).status).toBe(400)
    state.calls = []
    const literal = await post({ deviceId: 'remote', workspace: '/work', query: '../outside*' })
    expect(literal.body.items).toEqual([])
    expect(state.calls.every(value => value === '/work' || value.startsWith('/work/'))).toBe(true)
    const workspace = '/' + 'a'.repeat(4090)
    state.tree = { [workspace]: [{ name: 'long-name.ts', type: 'file' }, { name: 'a', type: 'file' }] }
    const bounded = await post({ deviceId: 'remote', workspace, query: '' })
    expect(bounded.body.items.map((item: { name: string }) => item.name)).toEqual(['a'])
    expect(bounded.body.errors[0].code).toBe('FILE_SEARCH_PATH_TOO_LONG')
  })
  it('root failure preserves the real permission error; descendant failure returns partial results and error', async () => {
    state.fail.add('/work')
    expect((await post({ deviceId: 'remote', workspace: '/work', query: '.ts' })).status).toBe(403)
    state.fail.clear(); state.fail.add('/work/src/deep')
    const response = await post({ deviceId: 'remote', workspace: '/work', query: '.ts' })
    expect(response.body.incomplete).toBe(true)
    expect(response.body.errors[0]).toMatchObject({ path: '/work/src/deep', code: 'PERMISSION_DENIED', message: 'device denied' })
    expect(response.body.items).toHaveLength(1)
  })
  it('accepts canonical workspace aliases and skips diagnosed overlong entries', async () => {
    state.resolved['/alias'] = '/work'
    const alias = await post({ deviceId: 'remote', workspace: '/alias', query: '' })
    expect(alias.status).toBe(200)
    expect(alias.body.items[0].path).toBe('/work/src')
    state.tree['/work'].push({ name: 'a'.repeat(4097), type: 'file' })
    const long = await post({ deviceId: 'remote', workspace: '/work', query: '' })
    expect(long.body.incomplete).toBe(true)
    expect(long.body.errors).toContainEqual(expect.objectContaining({ code: 'FILE_SEARCH_PATH_TOO_LONG' }))
  })
  it('validates query and control characters without connecting', async () => {
    for (const query of [undefined, 1, 'x'.repeat(257), 'a\u0000b', 'a\nb']) expect((await post({ deviceId: 'remote', workspace: '/work', query })).status).toBe(400)
    expect((await post({ deviceId: 'remote', workspace: '/work\n', query: '' })).status).toBe(400)
    expect(state.connections).toEqual([])
  })
  it('caps results and traversal independently of client input', async () => {
    state.tree['/work'] = Array.from({ length: 1000 }, (_, i) => ({ name: `file-${i}.ts`, type: 'file' }))
    const response = await post({ deviceId: 'remote', workspace: '/work', query: '.ts', limit: 99999 })
    expect(response.body.items.length).toBeLessThanOrEqual(80)
    expect(response.body.incomplete).toBe(true)
    state.tree['/work'] = Array.from({ length: 500 }, (_, i) => ({ name: `dir-${i}`, type: 'dir' }))
    const bounded = await post({ deviceId: 'remote', workspace: '/work', query: 'missing' })
    expect(bounded.body.incomplete).toBe(true)
    expect(state.calls.length).toBeLessThanOrEqual(122)
  })
})
