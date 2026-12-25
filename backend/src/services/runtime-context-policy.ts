import defaults from "./runtime-context-defaults.json";

/** Product policy only. The generic engine's defaults and fixed-token semantics are independent. */
export const TOOL_RESULT_PERCENT_MIN = defaults.tool_result_percent.min;
export const TOOL_RESULT_PERCENT_MAX = defaults.tool_result_percent.max;
export const TOOL_RESULT_PERCENT_DEFAULT = defaults.tool_result_percent.default;
export const TOOL_RESULT_LIMIT_DEFAULT = `${TOOL_RESULT_PERCENT_DEFAULT}%`;
/** The one product default for the compaction trigger; the settings page and the engine wire both read it here. */
export const TRIGGER_RATIO_DEFAULT = defaults.trigger_ratio_default;

function contextObject(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

/** Effective legacy reads/wire: absent defaults to 2%; old percentages are capped at 5%.
 * Valid fixed token counts remain numbers, without applying percentage bounds to them.
 */
export function effectiveToolResultLimit(value: unknown): number | string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+%$/.test(value)) {
    const percent = Number(value.slice(0, -1));
    if (Number.isSafeInteger(percent) && percent >= TOOL_RESULT_PERCENT_MIN) return `${Math.min(percent, TOOL_RESULT_PERCENT_MAX)}%`;
  }
  return TOOL_RESULT_LIMIT_DEFAULT;
}

export function toolResultLimitAdjusted(input: unknown): boolean {
  const source = contextObject(input);
  return source.tool_result_limit != null && source.tool_result_limit !== effectiveToolResultLimit(source.tool_result_limit);
}

/** Full product context, preserving all unrelated fields and never mutating the source.
 * An absent trigger_ratio resolves to the product default so that the settings page and the delivered
 * engine context stay the same value (the engine reports no context usage without an explicit ratio).
 */
export function effectiveRuntimeContext(input: unknown = {}): Record<string, unknown> {
  const source = contextObject(input);
  const { trigger_ratio, ...rest } = source;
  return {
    ...rest,
    trigger_ratio: trigger_ratio === undefined || trigger_ratio === null ? TRIGGER_RATIO_DEFAULT : trigger_ratio,
    tool_result_limit: effectiveToolResultLimit(source.tool_result_limit),
  };
}

/** A child fragment must not acquire a default that overrides its parent's explicit value. */
export function effectiveRuntimeContextFragment(input: Record<string, unknown>): Record<string, unknown> {
  const { tool_result_limit, ...other } = input;
  return tool_result_limit === undefined || tool_result_limit === null
    ? other
    : { ...other, tool_result_limit: effectiveToolResultLimit(tool_result_limit) };
}

/** Validate only new explicit writes, before normalization or any database mutation. */
export function validateRuntimeContextInput(input: Record<string, unknown>): void {
  const value = input.tool_result_limit;
  if (value === undefined || value === null) return;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return;
  if (typeof value === "string" && /^\d+%$/.test(value)) {
    const percent = Number(value.slice(0, -1));
    if (Number.isSafeInteger(percent) && percent >= TOOL_RESULT_PERCENT_MIN && percent <= TOOL_RESULT_PERCENT_MAX) return;
  }
  throw Object.assign(new Error(`context_config.tool_result_limit must be positive integer tokens or an integer percentage from ${TOOL_RESULT_PERCENT_MIN}% to ${TOOL_RESULT_PERCENT_MAX}%`), { status: 400, code: "INVALID_ARGUMENT", retryable: false });
}
