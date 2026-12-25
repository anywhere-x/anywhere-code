/**
 * Read primitives for engine JSON payloads.
 *
 * The engine declares card payloads as `Record<string, unknown>` (the shape is decided by `kind`), so the frontend
 * can only read concrete fields by narrowing field by field. Keeping them here gives "how emptiness is judged" a single rule:
 * - a type mismatch always counts as absent (returns null), **no throwing and no guessing**;
 * - the empty string is not a valid string field (the engine never means "has a value" by sending "");
 * - arrays/objects are returned as read-only views, with no deep copy that pollutes them.
 */

export type JsonObject = Record<string, unknown>;

export function asObject(value: unknown): JsonObject | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as JsonObject;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** The empty string is valid text here (a body card's content may be empty), unlike the key-value rule of `asString`. */
export function asText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** Model body text may be a string or an array of fragments; only the parts declared as text are taken. */
export function contentText(value: unknown): string | null {
  const text = asText(value);
  if (text !== null) return text;
  const parts = asArray(value);
  if (!parts.length) return null;
  const pieces: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") {
      pieces.push(part);
      continue;
    }
    const object = asObject(part);
    const partText = object ? asText(object.text) ?? asText(object.content) : null;
    if (partText !== null) pieces.push(partText);
  }
  return pieces.length ? pieces.join("") : null;
}
