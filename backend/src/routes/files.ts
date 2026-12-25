/** Product file routes use the operations of the selected device. */
import { Router, type Request, type Response, type NextFunction } from 'express'
import multer from 'multer'
import type { FileEntry, FileStat } from '@anywhere-x/engine-sdk'
import { safeStreamWrite, waitForDrainOrClose } from '../services/engine/sse-write'
import { requireDeviceForEngine } from '../services/device-resolver'
import { rejectRetiredSshDevice } from '../services/device-definition'
import { engineErrorResponse, invalidArgument, sendEngineError } from '../services/engine-errors'
import { errorMessage, requestLang, sendError } from '../i18n/errors'
import { mapWithConcurrency } from '../services/concurrency'
import { resolveRequestUserId } from '../middleware/auth'
import { readBrowserLocations } from '../services/browser-locations'
import { normalizeDeviceRoot, requireDeviceDataRoot } from '../services/device-data-root'
import { fileSearchRequest, searchDeviceFiles } from '../services/file-search'
import type { DeviceOperations } from '../services/ws-device-files'
import { ProductLocalDevice } from '../services/local-device-runtime'
import { connectDeviceOperations } from './_deviceOperations'
import {
  annotateEntries, isNotRepoCached, isSupportedOs, readGitSnapshot, rememberNotRepoAnswer,
  type GitListingAnnotation,
} from '../services/file-git-annotations'

const DEFAULT_UPLOAD_LIMIT_BYTES = 200 * 1024 * 1024
const MAX_READ_CHUNK_BYTES = 16 * 1024 * 1024
const MAX_BATCH_LOCATIONS = 200
const BATCH_CONCURRENCY = 8

interface ClientFileEntry { name: string; type: 'file' | 'directory'; size: number | null; modified_at: number }
interface ClientFileStat { path: string; size: number; type: 'file' | 'directory'; modified_at: number; content_hash: string }
interface ClientItemError { code: string; message: string; retryable: boolean }

function epochMs(value: unknown): number {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? parsed : 0
}
function toClientEntry(entry: FileEntry): ClientFileEntry {
  return { name: entry.name, type: entry.type === 'dir' ? 'directory' : 'file',
    size: typeof entry.size === 'number' ? entry.size : null, modified_at: epochMs(entry.modified_at) }
}
function toClientStat(path: string, stat: FileStat): ClientFileStat {
  return { path, size: typeof stat.size === 'number' ? stat.size : 0,
    type: stat.type === 'dir' ? 'directory' : 'file', modified_at: epochMs(stat.modified_at),
    content_hash: typeof stat.content_hash === 'string' ? stat.content_hash : '' }
}
function parseLocation(body: Record<string, unknown> | undefined, source: string): { deviceId: string; path: string } {
  const raw = (body?.location ?? body) as { deviceId?: unknown; path?: unknown } | undefined
  const deviceId = typeof raw?.deviceId === 'string' ? raw.deviceId : ''
  const path = typeof raw?.path === 'string' ? raw.path : ''
  if (!deviceId || !path) throw invalidArgument(`${source} is missing deviceId or path`)
  return { deviceId, path }
}
function fileDeviceRoot(detail: ReturnType<typeof requireDeviceForEngine>): string {
  if (detail.type === 'ssh') return rejectRetiredSshDevice()
  return detail.type === 'ws' ? requireDeviceDataRoot(detail)
    : normalizeDeviceRoot(String(detail.endpoints?.root_path || detail.config?.root_path || ''))
}
function resolveTarget(req: Request, deviceId: string, userId: string, timeoutMs?: number): Promise<DeviceOperations> {
  const detail = requireDeviceForEngine(deviceId, userId)
  return connectDeviceOperations(req, userId, detail, fileDeviceRoot(detail), timeoutMs)
}
function parseRangeParam(raw: unknown): { ok: true; value: number | null } | { ok: false } {
  if (typeof raw !== 'string' || raw === '') return { ok: true, value: null }
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 0 ? { ok: true, value: n } : { ok: false }
}
function rootName(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return (index >= 0 ? trimmed.slice(index + 1) : trimmed) || root
}
function itemError(err: unknown): ClientItemError {
  const shaped = engineErrorResponse(err)
  return { code: shaped.body.code || 'DEVICE_FILE_ERROR', message: shaped.body.error, retryable: shaped.body.retryable }
}
async function listEntries(device: DeviceOperations, path: string): Promise<ClientFileEntry[]> {
  const listed = await device.files.list(path) as { entries?: FileEntry[] }
  return (listed.entries || []).map(toClientEntry)
}

/** Client opt-in for git annotations on a listing (the file tree panel passes true). */
function wantsGitAnnotations(body: unknown): boolean {
  return (body as { withGit?: unknown } | undefined)?.withGit === true
}

/**
 * Read the git annotation for one listing. Never throws for git-level failures; the response
 * simply omits the `git` object and the listing stays authoritative on its own.
 */
async function gitAnnotationFor(device: DeviceOperations, deviceId: string, path: string, entries: Array<{ name: string; type: 'file' | 'directory' }>): Promise<GitListingAnnotation | undefined> {
  const answer = await readGitAnnotation(device, deviceId, path)
  return answer.state === 'repo' ? annotateEntries(answer.snapshot, path, entries) : undefined
}

/** Raw snapshot read for a directory, with the OS gate and the not-a-repository memory. Never throws. */
async function readGitAnnotation(device: DeviceOperations, deviceId: string, path: string): Promise<Awaited<ReturnType<typeof readGitSnapshot>>> {
  if (isNotRepoCached(deviceId, path)) return { state: 'not_repo' }
  try {
    const facts = device instanceof ProductLocalDevice ? await device.localCapabilities() : await device.capabilities()
    if (!isSupportedOs(facts.os)) return { state: 'unavailable' }
    const answer = await readGitSnapshot(device, String(facts.os || ''), path)
    if (answer.state === 'not_repo') rememberNotRepoAnswer(deviceId, path)
    return answer
  } catch {
    // Transport-level failure: this listing goes out without annotations.
    return { state: 'unavailable' }
  }
}

/** Read the first bounded chunk before headers, honour downstream backpressure and never claim success on a short read. */
async function proxyFileRead(res: Response, device: DeviceOperations, path: string, offset: number, length: number | null): Promise<void> {
  let clientClosed = false
  const onClose = () => { clientClosed = true }
  res.on('close', onClose)
  try {
    const first = await device.files.read(path, { offset, length: Math.min(length ?? MAX_READ_CHUNK_BYTES, MAX_READ_CHUNK_BYTES) })
    const total = Number.isFinite(first.size) ? first.size : offset + first.bytes.length
    const end = length === null ? total : Math.min(total, offset + length)
    const contentLength = Math.max(0, end - offset)
    if (clientClosed) return
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(contentLength) })
    let position = offset
    let chunk = first.bytes
    while (chunk.length > 0) {
      if (clientClosed || res.destroyed) return
      const wanted = Math.min(chunk.length, offset + contentLength - position)
      if (wanted <= 0) break
      const writable = safeStreamWrite(res, Buffer.from(chunk.subarray(0, wanted)))
      position += wanted
      if (position >= offset + contentLength) break
      if (!writable) await waitForDrainOrClose(res)
      if (clientClosed || res.destroyed) return
      chunk = (await device.files.read(path, { offset: position, length: Math.min(MAX_READ_CHUNK_BYTES, offset + contentLength - position) })).bytes
    }
    if (position < offset + contentLength) { res.destroy(); return }
    if (!res.writableEnded && !res.destroyed) res.end()
  } catch (err) {
    if (!res.headersSent) sendEngineError(res, err)
    else res.destroy()
  } finally { res.off('close', onClose) }
}

export function createFilesRouter(uploadLimitBytes = DEFAULT_UPLOAD_LIMIT_BYTES): Router {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: uploadLimitBytes } })
  const router = Router()
  router.post('/search', async (req, res) => {
    const controller = new AbortController()
    const disconnect = () => { if (!res.writableEnded) controller.abort() }
    req.on('aborted', disconnect)
    res.on('close', disconnect)
    try {
      const userId = resolveRequestUserId(req)
      const input = fileSearchRequest(req.body)
      const device = await resolveTarget(req, input.deviceId, userId, 1500)
      if (controller.signal.aborted) return
      const result = await searchDeviceFiles(device, input.workspace, input.query, controller.signal)
      if (!controller.signal.aborted) res.json(result)
    } catch (err) { if (!controller.signal.aborted) sendEngineError(res, err) }
    finally { req.off('aborted', disconnect); res.off('close', disconnect) }
  })
  router.post('/list', async (req, res) => {
    try {
      const userId = resolveRequestUserId(req)
      const { deviceId, path } = parseLocation(req.body, 'list')
      const device = await resolveTarget(req, deviceId, userId)
      const entries = await listEntries(device, path)
      const git = wantsGitAnnotations(req.body) ? await gitAnnotationFor(device, deviceId, path, entries) : undefined
      res.json({ deviceId, path, entries, ...(git ? { git } : {}) })
    } catch (err) { sendEngineError(res, err) }
  })
  router.post('/browser-roots', async (req, res) => {
    try {
      const userId = resolveRequestUserId(req)
      const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId : ''
      if (!deviceId) throw invalidArgument('browser-roots is missing deviceId')
      const detail = requireDeviceForEngine(deviceId, userId)
      const root = fileDeviceRoot(detail)
      const device = await connectDeviceOperations(req, userId, detail, root)
      const locationFacts = device instanceof ProductLocalDevice ? { capabilities: () => device.localCapabilities() } : device
      const locations = req.body?.includeLocations === true
        ? await readBrowserLocations(locationFacts, requestLang(req))
        : { os: 'unknown' }
      res.json({ deviceId, home: root, roots: [{ name: rootName(root), path: root }], ...locations })
    } catch (err) { sendEngineError(res, err) }
  })
  router.post('/stat', async (req, res) => {
    try {
      const userId = resolveRequestUserId(req)
      const { deviceId, path } = parseLocation(req.body, 'stat')
      const stat = await (await resolveTarget(req, deviceId, userId)).files.stat(path, { withHash: true }) as unknown as FileStat
      if (!stat.exists) { sendError(req, res, 404, { code: 'PATH_NOT_FOUND', params: { path } }); return }
      res.json(toClientStat(path, stat))
    } catch (err) { sendEngineError(res, err) }
  })
  router.post('/batch-stat', async (req, res) => {
    try {
      const userId = resolveRequestUserId(req)
      const locations = req.body?.locations as Array<{ deviceId?: unknown; path?: unknown }> | undefined
      if (!Array.isArray(locations) || !locations.length || locations.length > MAX_BATCH_LOCATIONS) throw invalidArgument(`locations must be an array of 1~${MAX_BATCH_LOCATIONS} items`)
      const results = await mapWithConcurrency(locations, BATCH_CONCURRENCY, async location => {
        try {
          const { deviceId, path } = parseLocation(location as Record<string, unknown>, 'batch-stat')
          const stat = await (await resolveTarget(req, deviceId, userId)).files.stat(path, { withHash: true }) as unknown as FileStat
          return stat.exists ? { location, stat: toClientStat(path, stat) }
            : { location, error: { code: 'PATH_NOT_FOUND', message: `path not found: ${path}`, retryable: false } }
        } catch (err) { return { location, error: itemError(err) } }
      })
      res.json({ results })
    } catch (err) { sendEngineError(res, err) }
  })
  router.post('/batch-list', async (req, res) => {
    try {
      const userId = resolveRequestUserId(req)
      const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId : ''
      const paths = req.body?.paths
      if (!deviceId || !Array.isArray(paths) || !paths.length) throw invalidArgument('batch-list requires deviceId and a paths array')
      const requested = paths.map(value => String(value))
      const device = await resolveTarget(req, deviceId, userId)
      const withGit = wantsGitAnnotations(req.body)
      // One snapshot per repository, read once before the batch: the first path is the tree's
      // root, and every other listed directory is its descendant sharing the same truth. A root
      // that is not a repository leaves descendants free to probe themselves (a nested repository
      // below a plain directory still gets annotations); an unreadable root skips the batch.
      const sharedAnswer = withGit ? await readGitAnnotation(device, deviceId, requested[0]) : null
      const sharedRoot = sharedAnswer?.state === 'repo' ? sharedAnswer.snapshot.repo_root.replace(/\/+$/, '') : ''
      const sharesRoot = (path: string) => !!sharedRoot && (path === sharedRoot || path.startsWith(`${sharedRoot}/`))
      const results = await mapWithConcurrency(requested, BATCH_CONCURRENCY, async path => {
        try {
          const entries = await listEntries(device, path)
          if (!withGit) return { path, entries }
          const answer = sharesRoot(path)
            ? sharedAnswer
            : await readGitAnnotation(device, deviceId, path)
          const git = answer?.state === 'repo' ? annotateEntries(answer.snapshot, path, entries) : undefined
          return { path, entries, ...(git ? { git } : {}) }
        } catch (err) { return { path, error: itemError(err) } }
      })
      res.json({ results })
    } catch (err) { sendEngineError(res, err) }
  })
  router.post('/mkdir', async (req, res) => {
    try {
      const userId = resolveRequestUserId(req)
      const { deviceId, path } = parseLocation(req.body, 'mkdir')
      await (await resolveTarget(req, deviceId, userId)).files.mkdir(path)
      res.json({ location: { deviceId, path }, type: 'directory' })
    } catch (err) { sendEngineError(res, err) }
  })
  router.post('/delete', async (req, res) => {
    try {
      const userId = resolveRequestUserId(req)
      const { deviceId, path } = parseLocation(req.body, 'delete')
      const device = await resolveTarget(req, deviceId, userId)
      try { const result = await device.files.delete(path); res.json({ deleted: result.deleted !== false }) }
      catch (err) {
        if ((err as { code?: string })?.code === 'PATH_NOT_FOUND') { res.json({ deleted: false }); return }
        throw err
      }
    } catch (err) { sendEngineError(res, err) }
  })
  router.post('/move', async (req, res) => {
    try {
      const userId = resolveRequestUserId(req)
      const { deviceId, path } = parseLocation(req.body, 'move')
      const dest = req.body?.dest
      if (typeof dest !== 'string' || !dest) throw invalidArgument('move is missing dest')
      await (await resolveTarget(req, deviceId, userId)).files.move(path, dest, { overwrite: false })
      res.json({ location: { deviceId, path: dest } })
    } catch (err) { sendEngineError(res, err) }
  })
  router.post('/read', async (req, res) => {
    try {
      const userId = resolveRequestUserId(req)
      const { deviceId, path } = parseLocation(req.body, 'read')
      await proxyFileRead(res, await resolveTarget(req, deviceId, userId), path, 0, null)
    } catch (err) { if (!res.headersSent) sendEngineError(res, err) }
  })
  router.get('/get', async (req, res) => {
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : ''
    const path = typeof req.query.path === 'string' ? req.query.path : ''
    if (!deviceId || !path) { sendError(req, res, 400, { code: 'LOCATION_FIELDS_REQUIRED' }); return }
    const offset = parseRangeParam(req.query.offset), length = parseRangeParam(req.query.length)
    if (!offset.ok || !length.ok) { sendError(req, res, 400, { code: 'RANGE_PARAMS_INVALID' }); return }
    try {
      const userId = resolveRequestUserId(req)
      await proxyFileRead(res, await resolveTarget(req, deviceId, userId), path, offset.value ?? 0, length.value)
    } catch (err) { if (!res.headersSent) sendEngineError(res, err) }
  })
  router.post('/upload', upload.single('file'), async (req, res) => {
    try {
      if (!req.file) { sendError(req, res, 400, { code: 'MISSING_FIELD', params: { field: 'file' } }); return }
      const userId = resolveRequestUserId(req)
      const { deviceId, path } = parseLocation(req.body, 'upload')
      const options = req.body.overwrite === 'false' ? { createNew: true } : {}
      const written = await (await resolveTarget(req, deviceId, userId)).files.write(path, req.file.buffer, options)
      res.json({ location: { deviceId, path }, size: written.size, content_hash: written.content_hash, modified_at: written.modified_at })
    } catch (err) { sendEngineError(res, err) }
  })
  router.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: errorMessage(req, 'FILE_TOO_LARGE', { limit: Math.floor(uploadLimitBytes / (1024 * 1024)) }), code: 'FILE_TOO_LARGE', retryable: false })
      return
    }
    next(err)
  })
  return router
}
export default createFilesRouter()
