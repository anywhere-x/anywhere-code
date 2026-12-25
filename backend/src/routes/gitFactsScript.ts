/**
 * Shared pieces of the fixed device-side git programs (used by /git/status and /git/annotations).
 *
 * Git must discover the repository from cwd. Command-line config inherited from another Git
 * process can override core.worktree, so the fixed programs reset the repository-locating
 * environment first and keep normal Git config. The C-locale diagnostics below are Git's
 * repository-discovery messages; other fatal errors (unsafe ownership, permissions, invalid
 * gitfiles) leave the result unavailable.
 */

/** Repository-locating environment the fixed programs reset before probing. */
export const GIT_REPOSITORY_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS',
] as const

// C-locale diagnostics from Git's repository discovery.
export const NO_REPOSITORY = 'fatal: not a git repository (or any of the parent directories): .git'
export const NO_REPOSITORY_AT_MOUNT = 'fatal: not a git repository (or any parent up to mount point '
export const STOPPED_AT_MOUNT = 'Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).'

/** A Windows cwd needs a drive or a UNC share, not just a leading slash. */
export function isAbsoluteWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/.test(value)
}
