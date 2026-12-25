/** Product editing bounds; ratios are stored as fractions and displayed as percentages.
 * The engine requires both context ratios to be strictly below 0.9.
 */
import { translate } from "../../composables/useLocale";
import runtimeInitial from "../../../../backend/src/services/runtime-defaults.json";
import { TOOL_RESULT_PERCENT_MIN, TOOL_RESULT_PERCENT_MAX, TOOL_RESULT_PERCENT_DEFAULT, TOOL_RESULT_LIMIT_DEFAULT, TRIGGER_RATIO_DEFAULT } from "../../../../backend/src/services/runtime-context-policy";
export { TOOL_RESULT_PERCENT_MIN, TOOL_RESULT_PERCENT_MAX, TOOL_RESULT_PERCENT_DEFAULT, TOOL_RESULT_LIMIT_DEFAULT, TRIGGER_RATIO_DEFAULT, effectiveRuntimeContext, toolResultLimitAdjusted } from "../../../../backend/src/services/runtime-context-policy";
export const PRODUCT_RUNTIME_INITIAL = Object.freeze(runtimeInitial);
export const MODEL_RETRIES_INITIAL = runtimeInitial.max_retries;
export const MODEL_TIMEOUT_INITIAL = runtimeInitial.model_timeout_s;
export const MODEL_OUTPUT_IDLE_TIMEOUT_INITIAL = runtimeInitial.model_output_idle_timeout_s;
/** Initial numeric value when enabling the otherwise disabled concurrency limit. */
export const MAX_RUNNING_SUBAGENTS_INITIAL = 10;

export const TRIGGER_RATIO_MIN = 0.5;
export const TRIGGER_RATIO_MAX = 0.89;
export const RESERVE_RATIO_MIN = 0.05;
export const RESERVE_RATIO_MAX = 0.4;
export const RESERVE_RATIO_DEFAULT = 0.1;

/** Fixed limits are tokens, not characters. Percent defaults/bounds belong to the shared product policy. */
export const TOOL_RESULT_LIMIT_MIN = 500;
export const TOOL_RESULT_LIMIT_MAX = 100000;
export const TOOL_RESULT_LIMIT_STEP = 500;
export const TOOL_RESULT_TOKENS_DEFAULT = 3000;
export type ToolResultMode = "tokens" | "percent";

export interface RuntimeContextDraft {
  trigger_ratio: number;
  reserve_ratio: number;
  tool_result_mode: ToolResultMode;
  tool_result_tokens: number;
  tool_result_percent: number;
}

function bounded(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

/** Make legacy out-of-range values editable, with an explicit notice before the user saves. */
export function runtimeContextDraft(config: Record<string, unknown> = {}): { draft: RuntimeContextDraft; adjusted: boolean } {
  const rawLimit = config.tool_result_limit ?? TOOL_RESULT_LIMIT_DEFAULT;
  const percent = typeof rawLimit === "string" && /^\d+%$/.test(rawLimit)
    ? Number(rawLimit.slice(0, -1)) : null;
  const draft: RuntimeContextDraft = {
    trigger_ratio: Math.round(bounded(config.trigger_ratio, TRIGGER_RATIO_DEFAULT, TRIGGER_RATIO_MIN, TRIGGER_RATIO_MAX) * 100) / 100,
    reserve_ratio: Math.round(bounded(config.reserve_ratio, RESERVE_RATIO_DEFAULT, RESERVE_RATIO_MIN, RESERVE_RATIO_MAX) * 100) / 100,
    tool_result_mode: typeof rawLimit === "number" ? "tokens" : "percent",
    tool_result_tokens: Math.round(bounded(rawLimit, TOOL_RESULT_TOKENS_DEFAULT, TOOL_RESULT_LIMIT_MIN, TOOL_RESULT_LIMIT_MAX)),
    tool_result_percent: Math.round(bounded(percent, TOOL_RESULT_PERCENT_DEFAULT, TOOL_RESULT_PERCENT_MIN, TOOL_RESULT_PERCENT_MAX)),
  };
  const adjusted = (config.trigger_ratio != null && config.trigger_ratio !== draft.trigger_ratio)
    || (config.reserve_ratio != null && config.reserve_ratio !== draft.reserve_ratio)
    || rawLimit !== toolResultLimit(draft);
  return { draft, adjusted };
}

export function toolResultLimit(draft: RuntimeContextDraft): number | string {
  return draft.tool_result_mode === "percent" ? `${draft.tool_result_percent}%` : draft.tool_result_tokens;
}

export function validateToolResultLimit(draft: RuntimeContextDraft): string | null {
  const percent = draft.tool_result_mode === "percent";
  const value = percent ? draft.tool_result_percent : draft.tool_result_tokens;
  const min = percent ? TOOL_RESULT_PERCENT_MIN : TOOL_RESULT_LIMIT_MIN;
  const max = percent ? TOOL_RESULT_PERCENT_MAX : TOOL_RESULT_LIMIT_MAX;
  if (!Number.isInteger(value) || value < min || value > max) {
    return translate(percent ? "settings.runtime.errToolPercentRange" : "settings.runtime.errToolTokensRange", { min, max });
  }
  return null;
}

export const MAX_ITERS_MIN = 1;
export const MAX_ITERS_MAX = 2000;
/** Initial numeric value when enabling the otherwise disabled step budget. */
export const MAX_ITERS_DEFAULT = 2000;
export const SECONDS_PER_HOUR = 3600;
export const WALL_HOURS_MIN = 0.5;
export const WALL_HOURS_MAX = 720;
export const WALL_HOURS_DEFAULT = runtimeInitial.max_wall_s / SECONDS_PER_HOUR;
export const DEFAULT_MAX_WALL_S = WALL_HOURS_DEFAULT * SECONDS_PER_HOUR;

export function wallHoursToSeconds(hours: unknown): number {
  const value = Number(hours);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_MAX_WALL_S;
  return Math.round(value * SECONDS_PER_HOUR);
}

export function wallSecondsToHours(seconds: unknown): number {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return WALL_HOURS_DEFAULT;
  return value / SECONDS_PER_HOUR;
}

export function validateWallHours(hours: number): string | null {
  if (!Number.isFinite(hours) || hours < WALL_HOURS_MIN || hours > WALL_HOURS_MAX) {
    return translate("settings.runtime.errWallRange", { min: WALL_HOURS_MIN, max: WALL_HOURS_MAX });
  }
  return null;
}

export function validateContextRatios(triggerRatio: number, reserveRatio: number): string | null {
  if (!Number.isFinite(triggerRatio) || triggerRatio < TRIGGER_RATIO_MIN || triggerRatio > TRIGGER_RATIO_MAX) {
    return translate("settings.runtime.errTriggerRange", { min: TRIGGER_RATIO_MIN * 100, max: TRIGGER_RATIO_MAX * 100 });
  }
  if (!Number.isFinite(reserveRatio) || reserveRatio < RESERVE_RATIO_MIN || reserveRatio > RESERVE_RATIO_MAX) {
    return translate("settings.runtime.errReserveRange", { min: RESERVE_RATIO_MIN * 100, max: RESERVE_RATIO_MAX * 100 });
  }
  if (reserveRatio >= triggerRatio) return translate("settings.runtime.errReserveLessThanTrigger");
  return null;
}
