/**
 * Session-level UI state persistence — one UI state saved per session.
 *
 * Semantics: state such as the active tab on the right and the browser thumbnail position is "of
 * this session", and switching sessions must keep it independent: session A sits on the browser
 * while B sits on files; A's thumbnail is top-left while B's is bottom-right, without interference.
 *
 * - Key: `<base>.<sessionId>`; with no session (home page / nothing selected) it degrades to
 *   `<base>`.
 * - Read/write: only the current session's key is touched; other sessions' state and the old global
 *   state are never imported.
 */

/**Session-level key: suffixed with the session id when there is one, base itself otherwise. */
export function sessionScopedKey(base: string, sessionId: string | null | undefined): string {
  const sid = typeof sessionId === "string" ? sessionId.trim() : "";
  return sid ? `${base}.${sid}` : base;
}
