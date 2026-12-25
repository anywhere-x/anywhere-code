/**
  * Normalization of a person's account number.
 *
  * trim → reject empty and sentinel values → uppercase. Accounts must be normalized before
  * comparing across credentials; never compare raw strings.
 */

/** Sentinel values that may never count as a trusted account; case-insensitive so uppercasing cannot bypass them */
const FORBIDDEN_SENTINELS = new Set(["_default_", "__anonymous__"]);

export function normalizeAccountNo(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (FORBIDDEN_SENTINELS.has(trimmed.toLowerCase())) return null;
  return trimmed.toUpperCase();
}
