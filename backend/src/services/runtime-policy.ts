/** Product-owned initial values. Null budgets mean explicitly disabled; absence initializes a product value. */
import defaults from "./runtime-defaults.json";
export const PRODUCT_RUNTIME_INITIAL = Object.freeze(defaults);
export interface RuntimeLimits extends Record<string, unknown> {
  max_iters: number | null;
  max_wall_s: number | null;
  max_retries: number;
  model_timeout_s: number;
  model_output_idle_timeout_s: number;
  max_running_subagents: number | null;
}
export function effectiveRuntimeLimits(input: Record<string, unknown> = {}): RuntimeLimits {
  return {
    ...input,
    max_iters: input.max_iters === null ? null : typeof input.max_iters === "number" && Number.isInteger(input.max_iters) && input.max_iters > 0 ? input.max_iters : defaults.max_iters,
    max_wall_s: input.max_wall_s === null ? null : typeof input.max_wall_s === "number" && Number.isFinite(input.max_wall_s) && input.max_wall_s > 0 ? input.max_wall_s : defaults.max_wall_s,
    max_retries: runtimeMaxRetries(input.max_retries),
    model_timeout_s: runtimeModelTimeout(input.model_timeout_s),
    model_output_idle_timeout_s: runtimeModelOutputIdleTimeout(input.model_output_idle_timeout_s),
    max_running_subagents: runtimeMaxRunningSubagents(input.max_running_subagents),
  };
}
export function runtimeMaxRunningSubagents(value: unknown): number | null {
  if (value === undefined || value === null) return defaults.max_running_subagents;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw Object.assign(new Error("limit_config.max_running_subagents must be a positive safe integer or null to disable the limit"), { status: 400, code: "INVALID_ARGUMENT", retryable: false });
  return value;
}
export function runtimeMaxRetries(value: unknown): number {
  if (value === undefined) return defaults.max_retries;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw Object.assign(new Error("limit_config.max_retries must be a nonnegative integer"), { status: 400, code: "INVALID_ARGUMENT", retryable: false });
  return value;
}
export function runtimeModelTimeout(value: unknown): number {
  if (value === undefined) return defaults.model_timeout_s;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw Object.assign(new Error("limit_config.model_timeout_s must be a positive finite number"), { status: 400, code: "INVALID_ARGUMENT", retryable: false });
  return value;
}
export function runtimeModelOutputIdleTimeout(value: unknown): number {
  if (value === undefined) return defaults.model_output_idle_timeout_s;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw Object.assign(new Error("limit_config.model_output_idle_timeout_s must be a positive finite number"), { status: 400, code: "INVALID_ARGUMENT", retryable: false });
  return value;
}
export function validateRuntimeBudgets(input: Record<string, unknown>): void {
  for (const field of ["max_iters", "max_wall_s"]) {
    const value = input[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || (field === "max_iters" && !Number.isSafeInteger(value))) {
      throw Object.assign(new Error(`limit_config.${field} must be positive or null to disable the limit`), { status: 400, code: "INVALID_ARGUMENT", retryable: false });
    }
  }
}
