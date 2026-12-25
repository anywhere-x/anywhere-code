import { createHash } from "node:crypto";

/**
 * Short-lived SSH passwords for Runtime management, held in this process's memory only.
 *
 * WHAT THIS IS FOR. Installing, starting, stopping and upgrading an installed HTTPS Runtime each open a
 * fresh SSH session, and each would otherwise ask for the same password again. A password the user has
 * already proved is kept here for thirty minutes and supplied on their behalf.
 *
 * WHAT IT REFUSES. A root password is never kept: root may only create a dedicated account, that one
 * login is the whole use of the password, and nothing after it signs in as root. An entry is bound to
 * one owner, host, port and username; a different account, or the same account on another host, never
 * matches it.
 *
 * WHAT NEVER HAPPENS. Nothing is written to disk. The process forgets every entry when it exits, a
 * restart asks for the password again, and there is no key file and no ciphertext to protect.
 */

/** How long a remembered password keeps being supplied. */
export const rememberTtlMs = 30 * 60_000;
/** Upper bound on entries, so a long session cannot grow without limit. Expired entries leave first. */
const maxEntries = 64;

export interface SshAccount { host: string; port: number; username: string }

interface Entry { owner: string; key: string; password: string; expiresAt: number }

const entries = new Map<string, Entry>();

/** One account for one owner. */
function entryKey(owner: string, account: SshAccount): string {
  return createHash("sha256").update(JSON.stringify(["ssh-password/v1", owner, account.host, account.port, account.username])).digest("base64url");
}

function live(entry: Entry): boolean {
  if (entry.expiresAt > Date.now()) return true;
  entries.delete(entry.key);
  return false;
}

/** True when this account may be remembered. Root is refused: it only creates a dedicated account, once. */
export function sshPasswordRememberable(username: string): boolean {
  return username !== "root";
}

/** Keep a password for an account the user has just proved they can sign in as. */
export function rememberSshPassword(owner: string, account: SshAccount, password: string): { expires_at: string } {
  if (!sshPasswordRememberable(account.username)) {
    throw Object.assign(new Error("A root password is not remembered"), { code: "SSH_PASSWORD_REMEMBER_REFUSED", status: 400 });
  }
  const key = entryKey(owner, account);
  entries.delete(key);
  for (const [otherKey, entry] of entries) {
    if (entries.size < maxEntries) break;
    if (!live(entry)) entries.delete(otherKey);
  }
  // Still full after dropping the expired: the oldest live entry makes room.
  if (entries.size >= maxEntries) {
    const oldest = [...entries.values()].sort((a, b) => a.expiresAt - b.expiresAt)[0];
    if (oldest) entries.delete(oldest.key);
  }
  const expiresAt = Date.now() + rememberTtlMs;
  entries.set(key, { owner, key, password, expiresAt });
  return { expires_at: new Date(expiresAt).toISOString() };
}

/** The remembered password for this owner's account, or undefined when none is live. */
export function recalledSshPassword(owner: string, account: SshAccount): string | undefined {
  const entry = entries.get(entryKey(owner, account));
  return entry && live(entry) ? entry.password : undefined;
}

/** True when a live remembered password covers this owner's account. */
export function hasSshPassword(owner: string, account: SshAccount): boolean {
  return recalledSshPassword(owner, account) !== undefined;
}

/** Stop supplying the password before it expires. */
export function forgetSshPassword(owner: string, account: SshAccount): void {
  entries.delete(entryKey(owner, account));
}

/** For tests: forget everything. */
export function clearSshPasswords(): void {
  entries.clear();
}
