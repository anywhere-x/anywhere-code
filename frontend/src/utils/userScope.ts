/** Request and in-memory data boundary of the signed-in identity; after the identity changes, old requests may only fail and never write back. */
let owner: string | null = null;
let generation = 0;
let known = false;
const resetters = new Set<() => void>();
const listeners = new Set<() => void>();
export function userScopeOwner(): string | null { return owner; }
export function userScopeKnown(): boolean { return known; }
export function onUserScopeChange(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }

export function userScopeVersion(): number { return generation; }
export function assertUserScope(version: number): void {
  if (version !== generation) throw new DOMException("Signed-in identity changed, request aborted", "AbortError");
}
export function onUserScopeReset(reset: () => void): () => void {
  resetters.add(reset);
  return () => { resetters.delete(reset); };
}
function changeUserScope(userId: string | null): void {
  owner = userId;
  known = true;
  generation++;
  for (const reset of resetters) reset();
  for (const listener of listeners) listener();
}
export function clearUserScope(): void { changeUserScope(null); }
export function adoptUserScope(userId: string): void {
  if (known && owner === userId) return;
  changeUserScope(userId);
}
