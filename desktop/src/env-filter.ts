/**
 * Child-process environment allowlist (pure logic, no Electron dependency — unit tests import it directly).
 *
 * Background: the desktop shell grabs the full env from the login shell (which fixes the missing
 * PATH / proxy variables typical of GUI apps), but injecting all of it into production child
 * processes would drag every custom variable from the shell profile (possibly secrets, nvm/pyenv
 * switch hooks, terminal-only variables) into the engine/backend process. Narrowed to an explicit
 * key set:
 *
 * - One allowlist for every child this shell spawns (the backend; the Rust engine is started by the
 *   backend through the engine runtime, not from here): PATH (toolchain lookup), HOME, TMPDIR,
 *   SSL_CERT_FILE/SSL_CERT_DIR (a private CA), http(s)_proxy/no_proxy (proxied egress),
 *   LANG/LC_* (locale, so logs do not come out garbled). The engine is a native binary and has no
 *   interpreter environment of its own.
 * - The engine deployment config is given via `--config`; the master key and bootstrap token are
 *   injected explicitly by the host through extraEnv. ANYWHERE_DESKTOP_BROWSER_* is the connection
 *   config of the backend's browser MCP and is likewise passed explicitly by the host, never
 *   inherited arbitrarily from the login shell.
 * - Product config the user set explicitly is picked out separately by spawnBackend; all other
 *   custom variables are not forwarded.
 */

/** POSIX names remain case-sensitive; Windows names are canonicalized before matching. */
const ALLOWED_EXACT = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
]);

const WINDOWS_EXACT = new Set([
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TMP", "TEMP",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "USERNAME", "USERDOMAIN",
  "OS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "NUMBER_OF_PROCESSORS",
]);

/** Prefix-matched allowlist (LC_ALL / LC_CTYPE / …). */
const ALLOWED_PREFIXES = ["LC_"];

export function isAllowedEnvKey(key: string, platform = process.platform): boolean {
  if (platform === "win32") key = key.toUpperCase();
  if (ALLOWED_EXACT.has(key) || (platform === "win32" && WINDOWS_EXACT.has(key))) return true;
  return ALLOWED_PREFIXES.some((p) => key.startsWith(p));
}

/**Filter down to allowlisted keys; undefined values (how process.env represents unset) are skipped. */
export function pickAllowedEnv(
  vars: Record<string, string | undefined>,
  platform = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (v !== undefined && isAllowedEnvKey(k, platform)) out[platform === "win32" ? k.toUpperCase() : k] = v;
  }
  return out;
}

export interface ChildEnvResult {
  /**Environment finally injected into the child process (including extra). */
  env: Record<string, string>;
  /**Number of keys dropped by the allowlist (shell extraction + own process, counted separately before dedupe). */
  droppedShellKeys: number;
  droppedProcKeys: number;
}

/**
 * Build the child-process environment (pure function):
 * allowlisted login-shell env (fallback) ⊕ allowlisted own process env (wins) ⊕ PATH union ⊕ extra.
 *
 * PATH is special-cased: the union is kept (own entries first); for every other key the own
 * process value wins on conflict.
 */
export function buildChildEnv(
  shellVars: Record<string, string>,
  procEnv: Record<string, string | undefined>,
  extra: Record<string, string>,
  opts: { pathDelimiter?: string; platform?: NodeJS.Platform } = {},
): ChildEnvResult {
  const delimiter = opts.pathDelimiter ?? ":";
  const platform = opts.platform ?? process.platform;
  const shellPicked = pickAllowedEnv(shellVars, platform);
  const procPicked = pickAllowedEnv(procEnv, platform);
  const env: Record<string, string> = { ...shellPicked, ...procPicked };

  const procPath = (procPicked.PATH || "").split(delimiter);
  const shellPath = (shellPicked.PATH || "").split(delimiter);
  const union = [...new Set([...procPath, ...shellPath])].filter(Boolean).join(delimiter);
  if (union) env.PATH = union;

  const droppedShellKeys = Object.keys(shellVars).filter((k) => !isAllowedEnvKey(k, platform)).length;
  const droppedProcKeys = Object.keys(procEnv).filter(
    (k) => procEnv[k] !== undefined && !isAllowedEnvKey(k, platform),
  ).length;

  return {
    env: { ...env, ...(platform === "win32" ? Object.fromEntries(Object.entries(extra).map(([key, value]) => [key.toUpperCase(), value])) : extra) },
    droppedShellKeys,
    droppedProcKeys,
  };
}
