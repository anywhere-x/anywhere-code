/** Git facts on the selected device. The device OS selects the fixed script, and cwd is passed separately. */

import { Router } from 'express'
import type { DeviceExecOutcome } from '@anywhere-x/engine-sdk'

import { invalidArgument, sendEngineError } from '../services/engine-errors'
import { resolveRequestUserId } from '../middleware/auth'
import { requireDeviceForEngine } from '../services/device-resolver'
import { ProductLocalDevice } from '../services/local-device-runtime'
import { connectDeviceOperations } from './_deviceOperations'
import { GIT_REPOSITORY_ENV, NO_REPOSITORY, NO_REPOSITORY_AT_MOUNT, STOPPED_AT_MOUNT, isAbsoluteWindowsPath } from './gitFactsScript'

/** exec timeout: one branch read for the UI must not hold up the input box; a timeout is reported truthfully, never faked as success. */
const EXEC_TIMEOUT_MS = 8000

/** Workspace git facts (the authoritative shape of the frontend's `WorkspaceGitStatus`). */
export interface WorkspaceGitFacts {
    /** `repo` = a repository exists; `not_repo` = the directory is not in a work tree; `unavailable` = the device cannot be read. */
  state: 'repo' | 'not_repo' | 'unavailable'
    /** Repository root (`git rev-parse --show-toplevel`); empty for non-repositories. */
  repo_root: string
    /** Current branch name; empty for a detached HEAD or a not-yet-committed empty repository. */
  branch: string
    /** Short SHA of the current commit; empty for an empty repository. */
  commit: string
    /** Whether HEAD is detached (a failing `git symbolic-ref` means detached). */
  detached: boolean
    /** Full upstream name (e.g. `origin/main`); empty when no upstream is set. */
  upstream: string
    /** Commits ahead of / behind the upstream; both are 0 without an upstream. */
  ahead: number
  behind: number
    /** Number of uncommitted changes (untracked included); **null when unreadable, not 0**. */
  changed: number | null
    /** Human-readable reason when `state != repo`. */
  reason: string
}

/** Public surface (the `/git/status` response): the facts plus which device and directory was asked. */
interface WorkspaceGitStatusResponse extends WorkspaceGitFacts {
  device_id: string
  path: string
}

const EMPTY_FACTS: Omit<WorkspaceGitFacts, 'state' | 'reason'> = {
  repo_root: '',
  branch: '',
  commit: '',
  detached: false,
  upstream: '',
  ahead: 0,
  behind: 0,
  changed: null,
}

// Git must discover the repository from cwd. Command-line config inherited from
// another Git process can also override core.worktree. Keep normal Git config.
// (The shared environment list and C-locale diagnostics live in gitFactsScript.ts.)

// C-locale diagnostics from Git's repository discovery. Other fatal errors
// (unsafe ownership, permissions, invalid gitfiles) leave the result unavailable.


/** The fixed program returns facts and a change count. Device.exec supplies cwd. */
const GIT_FACTS_SCRIPT = `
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
printf 'BRANCH\\t%s\\n' "$(git symbolic-ref --short -q HEAD 2>/dev/null)"
printf 'COMMIT\\t%s\\n' "$(git rev-parse --short HEAD 2>/dev/null)"
printf 'DETACHED\\t%s\\n' "$(git symbolic-ref -q HEAD >/dev/null 2>&1 && echo 0 || echo 1)"
printf 'UPSTREAM\\t%s\\n' "$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)"
printf 'AHEADBEHIND\\t%s\\n' "$(git rev-list --left-right --count '@{u}...HEAD' 2>/dev/null)"
if changes="$(git --no-optional-locks -c core.fsmonitor=false status --porcelain --untracked-files=normal 2>/dev/null)"; then
  if [ -z "$changes" ]; then
    printf 'CHANGED\\t0\\n'
  else
    printf 'CHANGED\\t%s\\n' "$(printf '%s\\n' "$changes" | wc -l | tr -d ' ')"
  fi
fi
`.trim()

// The outer shell (including fish) only has to pass one quoted argument to sh.
const GIT_FACTS_COMMAND = `/bin/sh -c '${GIT_FACTS_SCRIPT.replace(/'/g, "'\"'\"'")}'`

/** Fixed PowerShell program encoded as UTF-16LE. Device.exec supplies cwd. */
const WINDOWS_GIT_FACTS_COMMAND = 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(`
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
function Emit($key, $value) { [Console]::WriteLine($key + [char]9 + ($value -join ' ')) }
$root = & $git rev-parse --show-toplevel 2>$null
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Emit 'ROOT' $root
Emit 'BRANCH' (& $git symbolic-ref --short -q HEAD 2>$null)
Emit 'COMMIT' (& $git rev-parse --short HEAD 2>$null)
$null = & $git symbolic-ref -q HEAD 2>$null
if ($LASTEXITCODE -eq 0) { Emit 'DETACHED' '0' } else { Emit 'DETACHED' '1' }
Emit 'UPSTREAM' (& $git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>$null)
Emit 'AHEADBEHIND' (& $git rev-list --left-right --count '@{u}...HEAD' 2>$null)
$changes = @(& $git --no-optional-locks -c core.fsmonitor=false status --porcelain --untracked-files=normal 2>$null)
if ($LASTEXITCODE -eq 0) { Emit 'CHANGED' $changes.Count }
`, 'utf16le').toString('base64')

/** A non-negative integer; otherwise null (a failed `wc`, a missing line, truncation — all count as unreadable). */
function countOrNull(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const value = raw.trim()
  return /^\d+$/.test(value) ? Number(value) : null
}

/** The two numbers of `AHEADBEHIND`: left = upstream-only (behind), right = HEAD-only (ahead). */
function trackingCounts(raw: string | undefined): { ahead: number; behind: number } {
  const parts = (raw || '').trim().split(/\s+/).filter(Boolean)
  if (parts.length !== 2) return { ahead: 0, behind: 0 }
  const behind = countOrNull(parts[0])
  const ahead = countOrNull(parts[1])
  if (ahead === null || behind === null) return { ahead: 0, behind: 0 }
  return { ahead, behind }
}

/** Project the device's command result into repository facts for the badge. */
export function parseGitFacts(result: DeviceExecOutcome): WorkspaceGitFacts {
  const output = typeof result.output === 'string' ? result.output : ''
  const marker = result.exit_code === 0 && !result.timed_out && !result.truncated ? output.trim() : ''
  if (marker === '__GIT_MISSING__') {
    return { ...EMPTY_FACTS, state: 'unavailable', reason: 'git is not available on this device' }
  }
  if (marker === '__GIT_NOT_REPO__') {
    return { ...EMPTY_FACTS, state: 'not_repo', reason: 'the current directory is not a git repository' }
  }

  const fields = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    fields.set(line.slice(0, tab), line.slice(tab + 1))
  }

  const repoRoot = (fields.get('ROOT') || '').trim()
  if (!repoRoot) {
    // Not one line came out: a failed spawn, permissions, a timeout are all possible — say it is unreadable, do not guess "not a repository".
    const reason = result.timed_out
      ? 'reading git status timed out'
      : `failed to read git status (exit ${result.exit_code ?? 'unknown'})`
    return { ...EMPTY_FACTS, state: 'unavailable', reason }
  }

  const { ahead, behind } = trackingCounts(fields.get('AHEADBEHIND'))
  return {
    state: 'repo',
    repo_root: repoRoot,
    branch: (fields.get('BRANCH') || '').trim(),
    commit: (fields.get('COMMIT') || '').trim(),
    detached: fields.get('DETACHED') === '1',
    upstream: (fields.get('UPSTREAM') || '').trim(),
    ahead,
    behind,
    changed: countOrNull(fields.get('CHANGED')),
    reason: '',
  }
}

const router = Router()

/**
 * GET /api/git/status?device_id=&path=
 *
  * Read-only; device state is not modified. When the directory does not exist the device cannot spawn a process, which is
  * reported as `unavailable` rather than a 500 — that only means "this directory cannot be read right now", not a product fault.
 */
router.get('/status', async (req, res) => {
  try {
    const userId = resolveRequestUserId(req)
    const deviceId = typeof req.query.device_id === 'string' ? req.query.device_id : ''
    const path = typeof req.query.path === 'string' ? req.query.path : ''
    if (!deviceId) throw invalidArgument('missing device_id')
    if (!path) throw invalidArgument('missing path')
    const posixPath = path.startsWith('/')
    const windowsPath = isAbsoluteWindowsPath(path)
    if (path.includes('\0') || (!posixPath && !windowsPath)) throw invalidArgument('path must be an absolute path on the device')

    const detail = requireDeviceForEngine(deviceId, userId)
    let result: DeviceExecOutcome
    try {
      const device = await connectDeviceOperations(req, userId, detail, path, EXEC_TIMEOUT_MS)
      const facts = device instanceof ProductLocalDevice ? await device.localCapabilities() : await device.capabilities()
      const os = facts.os?.toLowerCase() ?? ''
      const windows = os === 'win32' || os === 'windows'
      if (!windows && !['darwin', 'linux', 'macos', 'posix', 'freebsd', 'openbsd'].includes(os)) {
        const body: WorkspaceGitStatusResponse = {
          device_id: deviceId,
          path,
          ...EMPTY_FACTS,
          state: 'unavailable',
          reason: 'Git status is unavailable on this device platform',
        }
        res.json(body)
        return
      }
      if (!(windows ? windowsPath : posixPath)) throw invalidArgument('path must be an absolute path on the device')
      result = await device.exec(windows ? WINDOWS_GIT_FACTS_COMMAND : GIT_FACTS_COMMAND, {
        cwd: path, timeoutMs: EXEC_TIMEOUT_MS, apply_sandbox: false,
      })
    } catch (err) {
      // The selected host cannot provide the requested execution environment.
      if ((err as { code?: string })?.code === 'DEVICE_UNSUPPORTED') {
        const body: WorkspaceGitStatusResponse = {
          device_id: deviceId,
          path,
          ...EMPTY_FACTS,
          state: 'unavailable',
          reason: 'this device does not support command execution',
        }
        res.json(body)
        return
      }
      throw err
    }

    const body: WorkspaceGitStatusResponse = { device_id: deviceId, path, ...parseGitFacts(result) }
    res.json(body)
  } catch (err) {
    sendEngineError(res, err)
  }
})

export default router