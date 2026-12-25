import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '@anywhere-x/engine-sdk'
import { searchDeviceFiles } from './file-search'
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes }); return { promise, resolve } }
const dir = (path: string) => ({ exists: true, type: 'dir', resolved_path: path })
function device(list: (path: string) => Promise<unknown>, stat = async (path: string) => dir(path)) {
  return { files: { list: vi.fn(list), stat: vi.fn(stat), read: vi.fn(() => { throw new Error('No content reads') }) } } as unknown as Device
}
afterEach(() => vi.useRealTimers())
describe('bounded metadata scan lifecycle', () => {
  it('root timeout is retryable and late Device completion has no continuation', async () => {
    vi.useFakeTimers(); const task = deferred<unknown>(); const d = device(() => task.promise)
    const search = searchDeviceFiles(d, '/work', 'x'); const rejection = expect(search).rejects.toMatchObject({ code: 'FILE_SEARCH_TIMEOUT', status: 504, retryable: true })
    await vi.advanceTimersByTimeAsync(1501); await rejection
    task.resolve({ entries: [{ name: 'later', type: 'dir' }] }); await Promise.resolve()
    expect(d.files.list).toHaveBeenCalledTimes(1)
  })
  it('after initial list succeeds, a validation timeout returns incomplete without unconfirmed candidates', async () => {
    vi.useFakeTimers(); const task = deferred<ReturnType<typeof dir>>(); let stats = 0
    const d = device(async () => ({ entries: [{ name: 'match', type: 'file' }] }), async path => ++stats === 1 ? dir(path) : task.promise)
    const pending = searchDeviceFiles(d, '/work', 'match')
    await vi.advanceTimersByTimeAsync(1501)
    const result = await pending
    expect(result.items).toEqual([]); expect(result.incomplete).toBe(true)
    expect(result.errors[0].code).toBe('FILE_SEARCH_TIMEOUT')
    task.resolve(dir('/work'))
  })
  it('descendant timeout returns immutable partial results and at most four in-flight directory tasks', async () => {
    vi.useFakeTimers(); const tasks = Array.from({ length: 4 }, () => deferred<unknown>())
    let active = 0, maximum = 0
    const d = device(async path => {
      if (path === '/work') return { entries: Array.from({ length: 8 }, (_, i) => ({ name: `dir${i}`, type: 'dir' })) }
      active++; maximum = Math.max(maximum, active)
      return tasks[Number(path.at(-1))].promise.finally(() => active--)
    })
    const pending = searchDeviceFiles(d, '/work', 'missing')
    await vi.advanceTimersByTimeAsync(1501)
    const result = await pending, snapshot = JSON.stringify(result)
    expect(result.incomplete).toBe(true); expect(maximum).toBe(4); expect(d.files.list).toHaveBeenCalledTimes(5)
    tasks.forEach(task => task.resolve({ entries: [{ name: 'missing', type: 'file' }] }))
    await vi.advanceTimersByTimeAsync(1)
    expect(JSON.stringify(result)).toBe(snapshot); expect(d.files.list).toHaveBeenCalledTimes(5)
  })
  it('abort stops scheduling without waiting for physical Device IO', async () => {
    const task = deferred<unknown>(), started = deferred<void>(); const d = device(() => { started.resolve(); return task.promise }), controller = new AbortController()
    const pending = searchDeviceFiles(d, '/work', 'x', controller.signal)
    const rejected = expect(pending).rejects.toMatchObject({ code: 'FILE_SEARCH_CANCELLED' })
    await started.promise; controller.abort(); await rejected
    task.resolve({ entries: [{ name: 'x', type: 'dir' }] }); await Promise.resolve()
    expect(d.files.list).toHaveBeenCalledTimes(1)
  })
  it('drops a directory whose canonical resolution changes after list', async () => {
    let changed = false
    const d = device(async path => {
      if (path === '/work') return { entries: [{ name: 'src', type: 'dir' }] }
      changed = true; return { entries: [{ name: 'match.ts', type: 'file' }] }
    }, async path => dir(changed && path === '/work/src' ? '/outside' : path))
    const result = await searchDeviceFiles(d, '/work', 'match')
    expect(result.items).toEqual([]); expect(result.incomplete).toBe(true)
    expect(result.errors[0].code).toBe('FILE_SEARCH_DIRECTORY_CHANGED')
  })
  it('bounds processed entries and sorts/merges by scheduled order', async () => {
    const d = device(async path => path === '/work'
      ? { entries: Array.from({ length: 20001 }, () => ({ name: 'alias', type: 'symlink' })) }
      : { entries: [] })
    const result = await searchDeviceFiles(d, '/work', 'x')
    expect(result.incomplete).toBe(true); expect(d.files.list).toHaveBeenCalledTimes(1)
    const ordered = device(async path => path === '/work'
      ? { entries: [{ name: 'z', type: 'dir' }, { name: 'a', type: 'dir' }] }
      : { entries: [{ name: 'match', type: 'file' }] })
    expect((await searchDeviceFiles(ordered, '/work', 'match')).items.map(row => row.relativePath)).toEqual(['a/match', 'z/match'])
  })
})
