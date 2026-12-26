/**
 * Per-file git status annotations folded into the directory listing responses.
 *
 * One `git status --porcelain` run per repository (not per directory) decides, for the listed
 * entries, which files are modified / staged / untracked and which directories contain changes.
 * The producer declares every field explicitly; consumers only read declared fields (PM-25/PM-26)
 * and never infer status from names, order or timing.
 *
 * Annotation failures are strictly secondary: a repository that cannot be read, a device without
 * exec or a timeout only omits the annotations and never fails the file listing itself.
 */

import type { DeviceExecOutcome } from '@anywhere-x/engine-sdk'

import { GIT_REPOSITORY_ENV, NO_REPOSITORY, NO_REPOSITORY_AT_MOUNT, STOPPED_AT_MOUNT } from '../routes/gitFactsScript'

/** One exec timeout: the listing must not be held up by a slow repository. */
const EXEC_TIMEOUT_MS = 8000

/** Porcelain output cap: the annotation read of one repository stays far below the device default. */
const MAX_OUTPUT_BYTES = 2_097_152

/** How long a not-a-repository answer is remembered before the next listing probes again. */
const NOT_REPO_TTL_MS = 30_000

export type GitAnnotationState = 'repo' | 'not_repo' | 'unavailable'

export interface GitEntryAnnotation {
  /** Entry name as listed (the annotation is attached to the entry, not to an absolute path). */
  name: string
  /** Tracked and changed in the worktree or the index (modified/staged/added/deleted/type-changed). */
  modified: boolean
  /** Untracked (porcelain `??`). */
  untracked: boolean
}

/** The `git` object folded into a listing response when the caller asked for annotations. */
export interface GitListingAnnotation {
  state: GitAnnotationState
  /** Repository root (`git rev-parse --show-toplevel`); empty outside a repository. */
  repo_root: string
  /** Per-entry annotations for this directory; absent entries are clean/ignored. */
  entries: GitEntryAnnotation[]
}

/** Internal snapshot cached per (device, repo root) between listings. */
interface GitSnapshot {
  repo_root: string
  /** Repo-relative POSIX path → changed flags. Directories are collapsed prefixes. */
  changed: Map<string, { modified: boolean; untracked: boolean }>
}

/** Negative answers (not a repository) remembered per (device, path) for a short window. */
const notRepoCache = new Map<string, number>()

export function isNotRepoCached(deviceId: string, path: string): boolean {
  const key = `${deviceId}\u0000${path}`
  const until = notRepoCache.get(key) ?? 0
  if (Date.now() < until) return true
  notRepoCache.delete(key)
  return false
}

function rememberNotRepo(deviceId: string, path: string): void {
  const key = `${deviceId}\u0000${path}`
  notRepoCache.set(key, Date.now() + NOT_REPO_TTL_MS)
  if (notRepoCache.size > 512) {
    const now = Date.now()
    for (const [k, until] of notRepoCache) if (now >= until) notRepoCache.delete(k)
  }
}

/** Decode one git C-quoted path (`core.quotepath` escaping for control characters). */
function decodeGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw
  let out = ''
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]
    if (ch !== '\\' || i + 1 >= raw.length - 1) { out += ch; continue }
    const next = raw[++i]
    switch (next) {
      case 'n': out += '\n'; break
      case 't': out += '\t'; break
      case 'r': out += '\r'; break
      case 'f': out += '\f'; break
      case 'b': out += '\b'; break
      case 'v': out += '\v'; break
      case 'a': out += '\x07'; break
      case '\\': out += '\\'; break
      case '"': out += '"'; break
      default:
        // Octal escapes are up to three digits (\NNN); anything else keeps the literal character.
        if (next >= '0' && next <= '7') {
          let octal = ''
          while (octal.length < 3 && raw[i] >= '0' && raw[i] <= '7') octal += raw[i++]
          i--
          out += String.fromCharCode(parseInt(octal, 8))
        } else out += next
    }
  }
  return out
}

/** The fixed program prints porcelain entries, one per line. Device.exec supplies cwd. */
const GIT_ANNOTATIONS_SCRIPT = `
unset ${GIT_REPOSITORY_ENV.join(' ')}
export LC_ALL=C
command -v git >/dev/null 2>&1 || { echo "__GIT_MISSING__"; exit 0; }
if inside="$(git rev-parse --is-inside-work-tree 2>&1)"; then
  case "$inside" in
    true) ;;
    false) echo "__GIT_NOT_REPO__"; exit 0 ;;
    *) exit 1 ;;
  esac
else
  status=$?
  case "$inside" in
    '${NO_REPOSITORY}'|'${NO_REPOSITORY_AT_MOUNT}'*')
${STOPPED_AT_MOUNT}') echo "__GIT_NOT_REPO__"; exit 0 ;;
    *) exit "$status" ;;
  esac
fi
root="$(git rev-parse --show-toplevel 2>/dev/null)" || exit $?
printf 'ROOT\\t%s\\n' "$root"
git --no-optional-locks -c core.quotepath=false -c core.fsmonitor=false \\
  status --porcelain=v1 --no-renames --untracked-files=normal 2>/dev/null || exit $?
`.trim()

// The outer shell (including fish) only has to pass one quoted argument to sh.
const GIT_ANNOTATIONS_COMMAND = `/bin/sh -c '${GIT_ANNOTATIONS_SCRIPT.replace(/'/g, "'\"'\"'")}'`

/** The fixed POSIX program, exported for tests that run it against real repositories. */
export const GIT_ANNOTATIONS_COMMAND_FOR_TEST = GIT_ANNOTATIONS_COMMAND

/** Fixed PowerShell program encoded as UTF-16LE. Device.exec supplies cwd. */
const WINDOWS_GIT_ANNOTATIONS_COMMAND = 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(`
$ErrorActionPreference='Continue'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
Set-Location -LiteralPath ([Environment]::CurrentDirectory) -ErrorAction Stop
foreach ($name in ${GIT_REPOSITORY_ENV.map(name => `'${name}'`).join(', ')}) {
  Remove-Item -LiteralPath ('Env:' + $name) -ErrorAction SilentlyContinue
}
$env:LC_ALL = 'C'
$git = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
if (-not $git) {
  foreach ($folder in @('ProgramFiles', 'ProgramFilesX86')) {
    $programs = [Environment]::GetFolderPath($folder)
    if (-not $programs) { continue }
    $candidate = Join-Path $programs 'Git/cmd/git.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { $git = $candidate; break }
  }
}
if (-not $git) { Write-Output '__GIT_MISSING__'; exit 0 }
$probe = @(& $git rev-parse --is-inside-work-tree 2>&1)
$status = $LASTEXITCODE
# Windows PowerShell may represent native stderr lines as ErrorRecords.
$inside = ($probe -join [char]10).Replace([string][char]13, '').TrimEnd([char]10)
if ($status -ne 0) {
  if ($inside -ceq '${NO_REPOSITORY}' -or
      ($inside.StartsWith('${NO_REPOSITORY_AT_MOUNT}', [StringComparison]::Ordinal) -and
       $inside.EndsWith(')' + [char]10 + '${STOPPED_AT_MOUNT}', [StringComparison]::Ordinal))) {
    Write-Output '__GIT_NOT_REPO__'; exit 0
  }
  exit $status
}
if ($inside -ceq 'false') { Write-Output '__GIT_NOT_REPO__'; exit 0 }
if ($inside -cne 'true') { exit 1 }
$root = & $git rev-parse --show-toplevel 2>$null
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
[Console]::WriteLine('ROOT' + [char]9 + $root)
& $git --no-optional-locks -c core.quotepath=false -c core.fsmonitor=false status --porcelain=v1 --no-renames --untracked-files=normal 2>$null
exit $LASTEXITCODE
`, 'utf16le').toString('base64')

/**
 * Parse the porcelain output into a snapshot keyed by repo-relative path.
 * A truncated or timed-out run is unreadable, never clean (null).
 */
export function parseGitSnapshot(result: DeviceExecOutcome): { state: 'repo'; snapshot: GitSnapshot } | { state: 'not_repo' } | { state: 'unavailable' } {
  const output = typeof result.output === 'string' ? result.output : ''
  const marker = result.exit_code === 0 && !result.timed_out && !result.truncated ? output.trim() : ''
  if (marker === '__GIT_MISSING__' || marker === '__GIT_NOT_REPO__') return { state: 'not_repo' }
  // Partial output (timeout, truncation) must not be consumed: a missing entry would repaint a
  // changed file as clean. The whole snapshot is unreadable and simply omits annotations.
  if (result.timed_out || result.truncated) return { state: 'unavailable' }

  const fields = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    fields.set(line.slice(0, tab), line.slice(tab + 1))
  }
  const repoRoot = (fields.get('ROOT') || '').trim()
  if (!repoRoot) return { state: 'unavailable' }

  const changed = new Map<string, { modified: boolean; untracked: boolean }>()
  for (const line of output.split(/\r?\n/)) {
    if (line.length < 4 || line.startsWith('ROOT\t')) continue
    const xy = line.slice(0, 2)
    const rawPath = line.slice(3)
    if (!rawPath || xy === '!!') continue
    changed.set(decodeGitPath(rawPath), {
      modified: xy !== '??' && !(xy[0] === ' ' && xy[1] === ' '),
      untracked: xy === '??',
    })
  }
  return { state: 'repo', snapshot: { repo_root: repoRoot, changed } }
}

/** Minimal device surface the annotation read needs (both Device and EngineWsDevice satisfy it). */
export interface GitAnnotationDevice {
  exec(command: string, options?: { cwd?: string; timeoutMs?: number; maxOutputBytes?: number; apply_sandbox?: boolean }): Promise<DeviceExecOutcome>
}

/** OS facts needed to select the fixed program. */
export function isWindowsOs(os: string | undefined): boolean {
  const normalized = (os || '').toLowerCase()
  return normalized === 'win32' || normalized === 'windows'
}

/** POSIX-family check matching routes/git.ts. */
export function isSupportedOs(os: string | undefined): boolean {
  const normalized = (os || '').toLowerCase()
  return ['darwin', 'linux', 'macos', 'posix', 'freebsd', 'openbsd'].includes(normalized) || isWindowsOs(normalized)
}

/**
 * Read one repository snapshot on the device. Never throws for git-level failures (those become
 * unavailable); transport errors propagate to the caller, which omits annotations for the listing.
 */
export async function readGitSnapshot(device: GitAnnotationDevice, os: string, cwd: string): Promise<{ state: 'repo'; snapshot: GitSnapshot } | { state: 'not_repo' } | { state: 'unavailable' }> {
  try {
    const result = await device.exec(isWindowsOs(os) ? WINDOWS_GIT_ANNOTATIONS_COMMAND : GIT_ANNOTATIONS_COMMAND, {
      cwd, timeoutMs: EXEC_TIMEOUT_MS, maxOutputBytes: MAX_OUTPUT_BYTES, apply_sandbox: false,
    })
    return parseGitSnapshot(result)
  } catch (err) {
    if ((err as { code?: string })?.code === 'DEVICE_UNSUPPORTED') return { state: 'unavailable' }
    throw err
  }
}

/** Repo-relative path of one listed entry (null when the entry is outside the repository). */
function relativeToRoot(repoRoot: string, dirPath: string, name: string): string | null {
  const root = repoRoot.endsWith('/') ? repoRoot.slice(0, -1) : repoRoot
  if (dirPath !== root && !dirPath.startsWith(`${root}/`)) return null
  const relativeDir = dirPath === root ? '' : dirPath.slice(root.length + 1)
  return relativeDir ? `${relativeDir}/${name}` : name
}

/** Whether any changed path collapses into the given directory prefix (repo-relative). */
function directoryHasChanges(changed: Map<string, { modified: boolean; untracked: boolean }>, dirRelative: string): { modified: boolean; untracked: boolean } {
  let modified = false, untracked = false
  const prefix = dirRelative.endsWith('/') ? dirRelative : `${dirRelative}/`
  for (const [path, flags] of changed) {
    if (path === dirRelative || path.startsWith(prefix) || path.startsWith(`${dirRelative}/`)) {
      modified ||= flags.modified
      untracked ||= flags.untracked
      if (modified && untracked) return { modified, untracked }
    }
  }
  return { modified, untracked }
}

/**
 * Fold one snapshot into per-entry annotations for a listed directory.
 *
 * Untracked output collapses wholly-untracked directories into a trailing-slash entry
 * (`dir/`); its children then match through the directory prefix and the directory itself is
 * looked up with its trailing slash.
 */
export function annotateEntries(snapshot: GitSnapshot, dirPath: string, entries: Array<{ name: string; type: 'file' | 'directory' }>): GitListingAnnotation {
  const annotations: GitEntryAnnotation[] = []
  for (const entry of entries) {
    const relative = relativeToRoot(snapshot.repo_root, dirPath, entry.name)
    if (relative === null) continue
    const flags = entry.type === 'directory'
      ? directoryHasChanges(snapshot.changed, `${relative}/`)
      : snapshot.changed.get(relative)
    if (!flags || (!flags.modified && !flags.untracked)) continue
    annotations.push({ name: entry.name, modified: flags.modified, untracked: flags.untracked })
  }
  return { state: 'repo', repo_root: snapshot.repo_root, entries: annotations }
}

/** Remember a not-a-repository answer so the next listings in the window skip the exec entirely. */
export function rememberNotRepoAnswer(deviceId: string, path: string): void {
  rememberNotRepo(deviceId, path)
}
