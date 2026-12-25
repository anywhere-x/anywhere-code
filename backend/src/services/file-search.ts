import path from 'node:path'
import type { DeviceFiles, FileEntry } from '@anywhere-x/engine-sdk'
import type { FileSearchRequest, FileSearchResult } from '../../../contracts/file-search'
import { engineErrorResponse, invalidArgument } from './engine-errors'

const MAX_RESULTS = 80
const MAX_DIRECTORIES = 120
const MAX_ENTRIES = 20000
const SEARCH_MS = 1500
const CONCURRENCY = 4
const NOISE = new Set(['.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'coverage', '.next', '.cache', '__pycache__', '.venv', 'venv', 'target'])
const hasControls = (value: string) => Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
const failure = (code: string, message: string, status = 400, retryable = false) => Object.assign(new Error(message), { code, status, retryable })
const timedOut = () => failure('FILE_SEARCH_TIMEOUT', 'File search time budget reached', 504, true)

/** Path operations use the target's syntax, never the product server's OS. */
export function searchWorkspace(raw: unknown): { workspace: string; paths: typeof path.posix } {
  if (typeof raw !== 'string' || !raw.trim() || hasControls(raw) || raw.length > 4096) throw invalidArgument('search requires an explicit absolute workspace of at most 4096 characters')
  const paths = /^[A-Za-z]:[\\/]/.test(raw) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(raw) ? path.win32 : path.posix
  const workspace = paths.normalize(raw)
  if (!paths.isAbsolute(workspace) || workspace.replace(/[\\/]+$/, '') === paths.parse(workspace).root.replace(/[\\/]+$/, '') || raw.split(paths === path.win32 ? /[\\/]/ : /\//).includes('..')) throw invalidArgument('search requires an explicit working directory, not a filesystem root')
  return { workspace: workspace.replace(paths === path.win32 ? /[\\/]+$/ : /\/+$/, ''), paths }
}
export function fileSearchRequest(body: Partial<FileSearchRequest> | undefined): FileSearchRequest {
  if (typeof body?.deviceId !== 'string' || !body.deviceId.trim() || hasControls(body.deviceId)) throw invalidArgument('search requires deviceId')
  searchWorkspace(body.workspace)
  if (typeof body.query !== 'string' || body.query.length > 256 || hasControls(body.query)) throw invalidArgument('search query must be a string of at most 256 characters without controls')
  return { deviceId: body.deviceId, workspace: body.workspace!, query: body.query }
}

/** Metadata discovery only. Independent stat/list checks detect observed changes, not atomic isolation. */
export async function searchDeviceFiles(device: { files: Pick<DeviceFiles, 'stat' | 'list'> }, rawWorkspace: string, query: string, signal?: AbortSignal): Promise<FileSearchResult> {
  const deadline = Date.now() + SEARCH_MS
  const { workspace, paths } = searchWorkspace(rawWorkspace)
  const result: FileSearchResult = { items: [], incomplete: false, errors: [] }
  const cancelled = () => failure('FILE_SEARCH_CANCELLED', 'File search request closed', 499)
  const wait = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (signal?.aborted) throw cancelled()
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw timedOut()
    let timer: ReturnType<typeof setTimeout> | undefined
    let abort: (() => void) | undefined
    try {
      return await Promise.race([operation(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timedOut()), remaining)
        abort = () => reject(cancelled())
        signal?.addEventListener('abort', abort, { once: true })
      })])
    } finally {
      if (timer) clearTimeout(timer)
      if (abort) signal?.removeEventListener('abort', abort)
    }
  }
  const samePath = (a: string, b: string) => paths === path.win32
    ? paths.normalize(a).toLowerCase() === paths.normalize(b).toLowerCase()
    : paths.normalize(a) === paths.normalize(b)
  const validStat = (stat: Record<string, unknown>): string => {
    if (!stat.exists) throw failure('PATH_NOT_FOUND', 'Working directory not found', 404)
    if (stat.type !== 'dir') throw failure('NOT_A_DIRECTORY', 'Search scope is not a directory')
    const real = searchWorkspace(stat.resolved_path)
    if (real.paths !== paths) throw failure('PERMISSION_DENIED', 'Device returned a different path syntax', 403)
    return real.workspace
  }
  const recordError = (directory: string, cause: unknown) => {
    const shaped = engineErrorResponse(cause)
    result.incomplete = true
    result.errors.push({ path: directory, code: shaped.body.code || 'DEVICE_FILE_ERROR', message: shaped.body.error, retryable: shaped.body.retryable })
  }
  const canonical = validStat(await wait(() => device.files.stat(workspace)))
  let initialListSucceeded = false
  const listChecked = async (directory: string, before?: string) => {
    const real = before ?? validStat(await wait(() => device.files.stat(directory)))
    const relative = paths.relative(canonical, real)
    if (!samePath(real, directory) || relative === '..' || relative.startsWith('..' + paths.sep) || paths.isAbsolute(relative)) throw failure('PERMISSION_DENIED', 'Directory resolved outside the observed workspace path', 403)
    const listed = await wait(() => device.files.list(directory))
    if (before) initialListSucceeded = true
    const after = validStat(await wait(() => device.files.stat(directory)))
    if (!samePath(after, real)) throw failure('FILE_SEARCH_DIRECTORY_CHANGED', 'Directory changed while searching', 409, true)
    if (!Array.isArray(listed.entries)) throw failure('DEVICE_PROTOCOL_VIOLATION', 'Device directory response is missing entries', 502)
    return listed.entries as FileEntry[]
  }
  let rootEntries: FileEntry[]
  // The alias is fixed to canonical once; no subsequent call re-resolves the input alias.
  try { rootEntries = await listChecked(canonical, canonical) }
  catch (cause) {
    if (initialListSucceeded && (cause as { code?: string }).code === 'FILE_SEARCH_TIMEOUT') {
      recordError(canonical, cause)
      return result
    }
    throw cause
  }
  const queue: string[] = []
  let directories = 1
  let entries = 0
  const needle = query.replace(/\\/g, '/').toLowerCase()
  const consume = (directory: string, listed: FileEntry[]) => {
    const remaining = MAX_ENTRIES - entries
    if (listed.length > remaining) result.incomplete = true
    const bounded = listed.slice(0, remaining)
    // Stable scheduling and merge order do not depend on transport completion order.
    bounded.sort((a, b) => Number(b?.type === 'dir') - Number(a?.type === 'dir') || (String(a?.name) < String(b?.name) ? -1 : String(a?.name) > String(b?.name) ? 1 : 0))
    for (const entry of bounded) {
      if (signal?.aborted || Date.now() >= deadline || result.items.length >= MAX_RESULTS) { result.incomplete = true; return }
      entries++
      if (!entry || (entry.type !== 'file' && entry.type !== 'dir')) continue
      if (typeof entry.name !== 'string' || !entry.name || entry.name === '.' || entry.name === '..' || /[\\/]/.test(entry.name) || hasControls(entry.name)) continue
      if (paths === path.win32 && /[<>:"|?*]/.test(entry.name)) continue
      if (entry.type === 'dir' && NOISE.has(entry.name.toLowerCase())) continue
      const candidate = paths.join(directory, entry.name)
      if (entry.name.length > 4096 || candidate.length > 4096) {
        recordError(directory, failure('FILE_SEARCH_PATH_TOO_LONG', 'A file name or path exceeds the 4096 character limit'))
        continue
      }
      const relativePath = paths.relative(canonical, candidate).split(paths.sep).join('/')
      if (!needle || relativePath.toLowerCase().includes(needle)) result.items.push({ name: entry.name, path: candidate, relativePath, type: entry.type === 'dir' ? 'directory' : 'file' })
      if (needle && entry.type === 'dir') {
        if (directories + queue.length < MAX_DIRECTORIES) queue.push(candidate)
        else result.incomplete = true
      }
    }
  }
  consume(canonical, rootEntries)
  while (queue.length && result.items.length < MAX_RESULTS && entries < MAX_ENTRIES && Date.now() < deadline && !signal?.aborted) {
    const batch = queue.splice(0, CONCURRENCY)
    directories += batch.length
    // Tasks return values only: callbacks from expired/aborted Device operations never mutate results.
    const rows = await Promise.all(batch.map(async directory => {
      try { return { directory, entries: await listChecked(directory) } }
      catch (error) { return { directory, error } }
    }))
    if (signal?.aborted) throw cancelled()
    for (const row of rows) {
      if ('error' in row) recordError(row.directory, row.error)
      else consume(row.directory, row.entries)
    }
  }
  if (queue.length || entries >= MAX_ENTRIES || result.items.length >= MAX_RESULTS || Date.now() >= deadline) result.incomplete = true
  if (signal?.aborted) throw cancelled()
  return result
}
