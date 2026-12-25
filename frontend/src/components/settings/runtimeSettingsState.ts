/** Account-scoped runtime draft and write queue survive settings-page navigation. */
import { computed, effectScope, ref, watch, type EffectScope } from "vue";
import { agents as agentApi } from "../../api";
import { agentsCache } from "../../caches/resources";
import { translate as t } from "../../composables/useLocale";
import { assertUserScope, onUserScopeReset, userScopeVersion } from "../../utils/userScope";
import { createRuntimeAutosave, type RuntimeConfigPayload, type RuntimeSaveState } from "./runtimeAutosave";
import {
  MAX_ITERS_DEFAULT, MAX_ITERS_MIN, MAX_ITERS_MAX, WALL_HOURS_DEFAULT,
  MODEL_RETRIES_INITIAL, MODEL_TIMEOUT_INITIAL, MODEL_OUTPUT_IDLE_TIMEOUT_INITIAL, MAX_RUNNING_SUBAGENTS_INITIAL, PRODUCT_RUNTIME_INITIAL,
  runtimeContextDraft, effectiveRuntimeContext, toolResultLimitAdjusted, toolResultLimit, validateContextRatios, validateToolResultLimit,
  validateWallHours, wallHoursToSeconds, wallSecondsToHours, type RuntimeContextDraft,
} from "./runtimeSettings";
interface RuntimeFormState {
  context_config: RuntimeContextDraft;
  limit_config: { max_iters: number | null; wall_hours: number | null; max_retries: number; model_timeout_s: number; model_output_idle_timeout_s: number; max_running_subagents: number | null };
}
type RuntimeField = "trigger_ratio" | "reserve_ratio" | "tool_result_limit" | "max_iters" | "wall_hours" | "max_retries" | "model_timeout_s" | "model_output_idle_timeout_s" | "max_running_subagents";
function effectiveLimits(config: Record<string, unknown>): Record<string, unknown> {
  return { ...PRODUCT_RUNTIME_INITIAL, ...Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined)) };
}
function createRuntimeSettingsState() {
  const scopeVersion = userScopeVersion();
  const defaultAgent = computed(() => agentsCache.items.value.find((row) => row.is_default) || agentsCache.items.value[0] || null);
  const saveState = ref<RuntimeSaveState>("idle");
  const savingAgent = computed(() => saveState.value === "saving");
  const saveError = ref("");
  const adjustedLegacyValues = ref(false);
  const toolLimitAdjusted = ref(false);
  let confirmedToolLimitAdjusted = false;
  const initialForm = (): RuntimeFormState => ({ context_config: runtimeContextDraft().draft, limit_config: { max_iters: PRODUCT_RUNTIME_INITIAL.max_iters, wall_hours: WALL_HOURS_DEFAULT, max_retries: MODEL_RETRIES_INITIAL, model_timeout_s: MODEL_TIMEOUT_INITIAL, model_output_idle_timeout_s: MODEL_OUTPUT_IDLE_TIMEOUT_INITIAL, max_running_subagents: PRODUCT_RUNTIME_INITIAL.max_running_subagents } });
  const agentForm = ref<RuntimeFormState>(initialForm());
  // Display-only last values never replace the persisted null that disables a budget.
  const initialBudgetDisplay = () => ({ max_iters: MAX_ITERS_DEFAULT, wall_hours: WALL_HOURS_DEFAULT, max_running_subagents: MAX_RUNNING_SUBAGENTS_INITIAL });
  const budgetDisplay = ref(initialBudgetDisplay());
  const triggerPercent = computed({ get: () => Math.round(agentForm.value.context_config.trigger_ratio * 100), set: (value: number) => { agentForm.value.context_config.trigger_ratio = value / 100; } });
  const reservePercent = computed({ get: () => Math.round(agentForm.value.context_config.reserve_ratio * 100), set: (value: number) => { agentForm.value.context_config.reserve_ratio = value / 100; } });
  let confirmedConfig: RuntimeConfigPayload = { context_config: {}, limit_config: effectiveLimits({}) };
  let agentId = "";
  function syncForm(config: RuntimeConfigPayload) {
    const { draft, adjusted } = runtimeContextDraft(config.context_config);
    const limits = effectiveLimits(config.limit_config);
    toolLimitAdjusted.value = confirmedToolLimitAdjusted || toolResultLimitAdjusted(config.context_config);
    adjustedLegacyValues.value = adjusted || toolLimitAdjusted.value;
    agentForm.value = { context_config: draft, limit_config: {
      max_iters: limits.max_iters === null ? null : Number(limits.max_iters),
      wall_hours: limits.max_wall_s === null ? null : wallSecondsToHours(limits.max_wall_s),
      max_retries: Number(limits.max_retries), model_timeout_s: Number(limits.model_timeout_s),
      model_output_idle_timeout_s: Number(limits.model_output_idle_timeout_s),
      max_running_subagents: limits.max_running_subagents === null ? null : Number(limits.max_running_subagents),
    } };
    for (const field of ["max_iters", "wall_hours", "max_running_subagents"] as const) {
      const value = agentForm.value.limit_config[field];
      if (value !== null) budgetDisplay.value[field] = value;
    }
  }
  watch(defaultAgent, (row) => {
    if (!row || savingAgent.value) return;
    agentId = row.agent_id;
    confirmedToolLimitAdjusted = row.tool_result_limit_adjusted === true || toolResultLimitAdjusted(row.context_config);
    confirmedConfig = { context_config: effectiveRuntimeContext(row.context_config), limit_config: effectiveLimits(row.limit_config) };
    syncForm(confirmedConfig);
  }, { immediate: true, flush: "sync" });
  const autosave = createRuntimeAutosave({
    read: () => confirmedConfig,
    write: async (payload) => { assertUserScope(scopeVersion); await agentApi.update({ ...payload }); assertUserScope(scopeVersion); },
    confirmed: (payload) => {
      assertUserScope(scopeVersion); confirmedConfig = payload;
      confirmedToolLimitAdjusted = false;
      toolLimitAdjusted.value = false;
      agentsCache.set(agentsCache.items.value.map((row) => row.agent_id === agentId ? { ...row, ...payload, tool_result_limit_adjusted: false } : row));
      adjustedLegacyValues.value = runtimeContextDraft(payload.context_config).adjusted;
    },
    status: (state, error) => {
      saveState.value = state;
      saveError.value = state === "error" ? (error instanceof Error ? error.message : t("settings.runtime.saveFailed")) : "";
      if (state === "error") syncForm(confirmedConfig);
    },
  });
  function saveField(field: RuntimeField) {
    if (!defaultAgent.value) return;
    const form = agentForm.value;
    let error: string | null = null;
    if (field === "trigger_ratio" || field === "reserve_ratio") error = validateContextRatios(form.context_config.trigger_ratio, form.context_config.reserve_ratio);
    else if (field === "tool_result_limit") error = validateToolResultLimit(form.context_config);
    else if (field === "max_running_subagents" && form.limit_config.max_running_subagents !== null) {
      const value = form.limit_config.max_running_subagents;
      if (!Number.isSafeInteger(value) || value < 1) error = t("settings.runtime.errMaxRunningSubagents");
    } else if (field === "max_retries") {
      if (form.limit_config.max_retries == null) form.limit_config.max_retries = MODEL_RETRIES_INITIAL;
      const value = form.limit_config.max_retries;
      if (!Number.isSafeInteger(value) || value < 0) error = t("settings.runtime.errRetries");
    } else if (field === "model_timeout_s") {
      if (form.limit_config.model_timeout_s == null) form.limit_config.model_timeout_s = MODEL_TIMEOUT_INITIAL;
      const value = form.limit_config.model_timeout_s;
      if (!Number.isFinite(value) || value <= 0) error = t("settings.runtime.errModelTimeout");
    } else if (field === "model_output_idle_timeout_s") {
      if (form.limit_config.model_output_idle_timeout_s == null) form.limit_config.model_output_idle_timeout_s = MODEL_OUTPUT_IDLE_TIMEOUT_INITIAL;
      const value = form.limit_config.model_output_idle_timeout_s;
      if (!Number.isFinite(value) || value <= 0) error = t("settings.runtime.errModelOutputIdleTimeout");
    } else if (field === "wall_hours" && form.limit_config.wall_hours !== null) error = validateWallHours(form.limit_config.wall_hours);
    else if (field === "max_iters" && form.limit_config.max_iters !== null && (!Number.isInteger(form.limit_config.max_iters) || form.limit_config.max_iters < MAX_ITERS_MIN || form.limit_config.max_iters > MAX_ITERS_MAX)) error = t("settings.runtime.errItersRange", { min: MAX_ITERS_MIN, max: MAX_ITERS_MAX });
    if (error) { saveState.value = "error"; saveError.value = error; syncForm(confirmedConfig); return; }
    if ((field === "max_iters" || field === "wall_hours" || field === "max_running_subagents") && form.limit_config[field] !== null) budgetDisplay.value[field] = form.limit_config[field];
    if (field === "model_timeout_s" || field === "model_output_idle_timeout_s" || field === "max_retries" || field === "max_iters" || field === "max_running_subagents") return autosave.save({ limit_config: { [field]: form.limit_config[field] } });
    if (field === "wall_hours") return autosave.save({ limit_config: { max_wall_s: form.limit_config.wall_hours === null ? null : wallHoursToSeconds(form.limit_config.wall_hours) } });
    return autosave.save({ context_config: { [field]: field === "tool_result_limit" ? toolResultLimit(form.context_config) : form.context_config[field] } });
  }
  function toggleLimit(field: "max_iters" | "wall_hours" | "max_running_subagents", enabled: boolean) {
    const current = agentForm.value.limit_config[field];
    if (current !== null) budgetDisplay.value[field] = current;
    agentForm.value.limit_config[field] = enabled ? budgetDisplay.value[field] : null;
    return saveField(field);
  }
  async function restoreDefaults() {
    if (!defaultAgent.value || savingAgent.value) return;
    agentForm.value = initialForm();
    budgetDisplay.value = initialBudgetDisplay();
    const context = agentForm.value.context_config;
    await autosave.save({ context_config: { trigger_ratio: context.trigger_ratio, reserve_ratio: context.reserve_ratio, tool_result_limit: toolResultLimit(context) }, limit_config: { ...PRODUCT_RUNTIME_INITIAL } });
  }
  return { defaultAgent, saveState, savingAgent, saveError, adjustedLegacyValues, toolLimitAdjusted, agentForm, budgetDisplay, triggerPercent, reservePercent, saveField, toggleLimit, restoreDefaults };
}
let instance: ReturnType<typeof createRuntimeSettingsState> | undefined;
let scope: EffectScope | undefined;
export function useRuntimeSettingsState() {
  if (!instance) { scope = effectScope(true); instance = scope.run(createRuntimeSettingsState)!; }
  return instance;
}
onUserScopeReset(() => { scope?.stop(); scope = undefined; instance = undefined; });
