/**`/files/list` and `/files/batch-list` git annotations — the opt-in folding contract.
 *
 * Locks four things:
 *   1. `withGit: true` attaches per-entry annotations from one shared repository snapshot;
 *   2. annotations never fail the listing itself (git unreadable / exec unsupported → `git` omitted);
 *   3. without the flag the request performs no git exec at all (zero overhead for other callers);
 *   4. a not-a-repository answer is remembered: subsequent listings in the window skip the exec.
 */

import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  gitExecs: 0,
  listCalls: [] as string[],
  gitOutput: '',
  gitFails: false,
  unsupported: false,
  os: 'linux',
}))

vi.mock('../services/device-resolver', () => ({
  requireDeviceForEngine: (id: string) => {
    if (id !== 'local') throw Object.assign(new Error('unknown device'), { status: 400, code: 'VALIDATION_FAILED' })
    return { device_id: 'local', type: 'local', config: { root_path: '/root' } }
  },
}))
vi.mock('../services/device-runtime-client', () => ({
  connectProductDevice: () => ({
    capabilities: async () => ({ os: state.os, kind: 'run' }),
    exec: async () => {
      state.gitExecs++
      if (state.unsupported) throw Object.assign(new Error('device file-only'), { code: 'DEVICE_UNSUPPORTED' })
      if (state.gitFails) throw Object.assign(new Error('device offline'), { code: 'DEVICE_UNREACHABLE', status: 503 })
      return { exit_code: 0, output: state.gitOutput, truncated: false, timed_out: false }
    },
    files: {
      list: async (path: string) => {
        state.listCalls.push(path)
        const dirName = path.split('/').filter(Boolean).pop() || ''
        return { entries: [
          { name: 'modified.txt', type: 'file', modified_at: '2024-01-01T00:00:00Z' },
          { name: 'untracked.txt', type: 'file', modified_at: '2024-01-01T00:00:00Z' },
          { name: 'clean.txt', type: 'file', modified_at: '2024-01-01T00:00:00Z' },
          ...(dirName === 'repo' ? [{ name: 'sub', type: 'dir', modified_at: '2024-01-01T00:00:00Z' }] : []),
          ...(dirName === 'sub' ? [{ name: 'new.txt', type: 'file', modified_at: '2024-01-01T00:00:00Z' }] : []),
        ] }
      },
    },
  }),
}))
vi.mock('../services/engine/connection', () => ({ getClient: () => { throw new Error('no engine fallback') }, EngineNotRegisteredError: class extends Error {} }))

import { createFilesRouter } from './files'

function app() { const value = express(); value.use(express.json()); value.use('/files', createFilesRouter()); return value }

const REPO_OUTPUT = [
  'ROOT\t/work/repo',
  ' M modified.txt',
  '?? untracked.txt',
  '?? sub/new.txt',
].join('\n')

beforeEach(() => {
  state.gitExecs = 0
  state.listCalls = []
  state.gitOutput = REPO_OUTPUT
  state.gitFails = false
  state.unsupported = false
  state.os = 'linux'
})

describe('GET-like POST /files/list with withGit', () => {
  it('attaches per-entry annotations and directory collapse', async () => {
    const res = await request(app()).post('/files/list').send({ deviceId: 'local', path: '/work/repo', withGit: true })
    expect(res.status).toBe(200)
    expect(res.body.git).toEqual({
      state: 'repo', repo_root: '/work/repo',
      entries: [
        { name: 'modified.txt', modified: true, untracked: false },
        { name: 'untracked.txt', modified: false, untracked: true },
        { name: 'sub', modified: false, untracked: true },
      ],
    })
    expect(state.gitExecs).toBe(1)
  })

  it('without the flag there is no git exec and no git object', async () => {
    const res = await request(app()).post('/files/list').send({ deviceId: 'local', path: '/work/repo' })
    expect(res.status).toBe(200)
    expect(res.body.git).toBeUndefined()
    expect(state.gitExecs).toBe(0)
  })

  it('annotations never fail the listing: exec failure omits the git object', async () => {
    state.gitFails = true
    const res = await request(app()).post('/files/list').send({ deviceId: 'local', path: '/work/repo', withGit: true })
    expect(res.status).toBe(200)
    expect(res.body.entries.length).toBe(4)
    expect(res.body.git).toBeUndefined()
  })

  it('an unavailable command environment (DEVICE_UNSUPPORTED) omits the git object too', async () => {
    state.unsupported = true
    const res = await request(app()).post('/files/list').send({ deviceId: 'local', path: '/work/repo', withGit: true })
    expect(res.status).toBe(200)
    expect(res.body.git).toBeUndefined()
  })

  it('a not-a-repository answer is remembered: the same root skips the exec until the window ends', async () => {
    state.gitOutput = '__GIT_NOT_REPO__\n'
    const client = app()
    for (let i = 0; i < 3; i++) {
      const res = await request(client).post('/files/list').send({ deviceId: 'local', path: '/plain/root', withGit: true })
      expect(res.status).toBe(200)
      expect(res.body.git).toBeUndefined()
    }
    expect(state.gitExecs).toBe(1)
  })
})

describe('POST /files/batch-list with withGit', () => {
  it('shares one repository snapshot across directories of the same repo', async () => {
    const res = await request(app()).post('/files/batch-list').send({
      deviceId: 'local', withGit: true,
      paths: ['/work/repo', '/work/repo/sub', '/work/repo/sub/deep'],
    })
    expect(res.status).toBe(200)
    expect(state.gitExecs).toBe(1)
    expect(res.body.results[0].git.state).toBe('repo')
    expect(res.body.results[0].git.repo_root).toBe('/work/repo')
    expect(res.body.results[1].git.entries).toEqual([{ name: 'new.txt', modified: false, untracked: true }])
    expect(res.body.results[2].git.entries).toEqual([])
  })

  it('without the flag no git exec happens at all', async () => {
    const res = await request(app()).post('/files/batch-list').send({ deviceId: 'local', paths: ['/work/repo', '/work/repo/sub'] })
    expect(res.status).toBe(200)
    expect(state.gitExecs).toBe(0)
    expect(res.body.results.every((row: { git?: unknown }) => row.git === undefined)).toBe(true)
  })
})
