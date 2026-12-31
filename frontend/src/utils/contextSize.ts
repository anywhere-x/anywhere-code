/**Parsing and formatting of the context window (in tokens).
 *
 * Parsing follows the same criteria as the backend's parseTokenCount in
 * backend/src/services/model-config.ts (plain digits or a K/M suffix, null when invalid); the
 * product accepts `1M` / `200K` / plain digits in the model form, the actual normalization happens
 * only in the backend, and the frontend uses this module for input hints, save validation and list
 * display.
 */

/**The legal lower bound of the context window (matching the backend's MIN_CONTEXT_SIZE). */
export const MIN_CONTEXT_SIZE = 4_096;

/**The product built-in default when neither the policy nor the model row supplies a window (matching the backend's POLICY_DEFAULT_CONTEXT_SIZE). */
export const DEFAULT_CONTEXT_SIZE = 200_000;

/**Parse the window notation: plain digits or a K/M suffix (`1M` / `200K` / `1.5M`); null on failure.
 *
 * Branch-for-branch identical to the backend's parseTokenCount: a number must be positive after
 * truncation; a string allows surrounding whitespace, one decimal place and upper/lowercase
 * suffixes, while negatives / zero / non-numeric / non-strings are always null. */
export function parseTokenCount(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const rounded = Math.round(value);
    return rounded > 0 ? rounded : null;
  }
  if (typeof value !== "string") return null;
  const matched = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([kKmM]?)\s*$/.exec(value);
  if (!matched) return null;
  const base = Number(matched[1]);
  if (!Number.isFinite(base) || base <= 0) return null;
  const scale = matched[2] ? (matched[2].toLowerCase() === "k" ? 1_000 : 1_000_000) : 1;
  return Math.round(base * scale);
}

/**Scale by K / M and drop a meaningless decimal tail (1000000 → "1M", not "1.0M"). */
function formatScaled(count: number, divisor: number, suffix: string): string {
  const scaled = Math.round(count / (divisor / 100)) / 100;
  return `${scaled}${suffix}`;
}

/**Format the window compactly: `1M` / `200K` / `4.1K` / `''` (unparseable or empty). */
export function formatTokenCount(value: number | string | null | undefined): string {
  const count = parseTokenCount(value);
  if (count === null) return "";
  // If rounding to hundredths of K would yield 1000K, promote to M.
  if (count >= 999_995) return formatScaled(count, 1_000_000, "M");
  if (count >= 1_000) return formatScaled(count, 1_000, "K");
  return String(count);
}

/** Keep fractional speeds below 1K, then use the same K/M scale as token counts. */
export function formatTokenRate(value: number): string {
  return value >= 999.95 ? formatTokenCount(value) : value.toFixed(1);
}

/** The compact strip rounds to whole units. Detail views retain the measured precision. */
export function formatStripRate(value: number): string {
  if (value >= 999_500) return Math.round(value / 1_000_000) + "M";
  if (value >= 999.5) return Math.round(value / 1_000) + "K";
  return String(Math.round(value));
}

/** Editing must preserve the exact count; compact labels are only for readouts. */
export function formatTokenCountInput(value: number | string | null | undefined): string {
  const count = parseTokenCount(value);
  if (count === null) return '';
  const label = formatTokenCount(count);
  return parseTokenCount(label) === count ? label : String(count);
}
