/**
 * Model selection / thinking intensity / permission mode composable logic.
 *
 * Extracted from ChatView.vue: the session-level model selection (selectedModelId /
 * currentModelName), thinking intensity (thinkingMode plus thinkingOptions derived dynamically from
 * selectedModelId), permission mode (permissionMode) and the "did the user switch actively" flag.
 */

import { ref, computed, watch, type ComputedRef, type Ref } from "vue";
import { clampThinkingToOptions } from "../utils/modelConfig";
import type { useAppStore } from "../stores/app";
import { modelsCache, availableModelsCache } from "../caches/resources";
import type { AgentStatusView } from "../services/timeline/viewTypes";

export interface ModelSelectionContext {
  store: ReturnType<typeof useAppStore>;
  defaults?: {
    modelId?: string;
    thinking?: string;
    permission?: string;
  };
}

export function useModelSelection(ctx: ModelSelectionContext) {
  const d = ctx.defaults || {};
  const currentModelName = ref("");
  const selectedModelId = ref(d.modelId || "");
  let modelSwitchedByUser = false;
  const runtimeBindingInitialized = ref(false);
  const permissionMode = ref(d.permission ?? "");
  const thinkingMode = ref(d.thinking || "off");
  /**Ghost tier label for thinking: when the echo identity cannot be resolved, keep the original tier
   * name so the selector can show "original name · does not exist"; thinkingMode is left empty at the
   * same time (no clamping to the first tier to fake it) and pre-send validation blocks it. Any real
   * user selection clears it. */
  const thinkingGhost = ref("");
  let thinkingChangedByUser = false;
  /**Whether the user has touched the thinking selector (decides whether the echo should overwrite it). */
  const isThinkingTouched = () => thinkingChangedByUser;
  const isModelTouched = () => modelSwitchedByUser;

  const thinkingOptions = computed(() => {
    const model = availableModelsCache.items.value.find((item) => item.id === selectedModelId.value);
    return model?.thinking_options ?? [];
  });

  /**Clamp the thinking tier to a value the currently selected model supports (synchronous, no async race) and report whether it was clamped.
   *
   * This is the single criterion for tier legality: the selectable tiers (thinkingOptions) change with
   * "selected model + mapping table cache readiness", and a tier that is not among them is no longer
   * legal — including the case of a model that does not support off (kimi-k3 / glm-5.3 and other
   * supports_off=false models) receiving the default "off".
   * The value rule itself is the pure function clampThinkingToOptions (directly covered by unit tests). */
  function clampThinking(): boolean {
    const next = clampThinkingToOptions(thinkingOptions.value, thinkingMode.value);
    if (next === thinkingMode.value) return false;
    thinkingMode.value = next;
    runtimeBindingInitialized.value = false;
    return true;
  }

  /**The only legal write entry for the tier: a candidate value only lands after being clamped to the current model's legal tiers.
   *
   * The echo (restoreThinkingFromParams), edit-state copying and inbox intent refill must all go
   * through here, otherwise a "tier the model does not know" is left behind — the backend rejects it
   * with 400 at send time based on the selected model. */
  function applyThinking(mode: string, byUser = false): string {
    if (mode !== thinkingMode.value) {
      thinkingMode.value = mode;
    }
    if (byUser) thinkingChangedByUser = true;
    if (mode) thinkingGhost.value = "";
    clampThinking();
    return thinkingMode.value;
  }

  /**Land the model and the tier together: switch the model first, then clamp the tier to the new model's legal tiers.
   *
   * Guarantees in one place that the (selectedModelId, thinkingMode) pair is self-consistent as send
   * facts. */
  function applyModelBinding(modelId: string, thinking: string): string {
    if (modelId && modelId !== selectedModelId.value) {
      selectedModelId.value = modelId;
      const m = modelsCache.items.value.find((mm) => mm.id === modelId);
      if (m) currentModelName.value = m.model;
    }
    return applyThinking(thinking);
  }

  // Fallback: when the model mapping / model list cache becoming ready asynchronously changes the selectable tiers, clamp once as well.
  watch(thinkingOptions, () => {
    clampThinking();
  });

  // Self-consistent from initialization: the initial value comes from a default or a persisted
  // preference (possibly "off", possibly another model's tier) and, if the cache is already ready, the
  // selectable tiers will not change again and the watch will not fire — without an explicit clamp
  // here it would stay in the illegal "no tier selected" state.
  clampThinking();

  function handleModelSwitch(modelId: string) {
    if (!modelId) return;
    // Synchronous clamp: the tier lands on the new model's legal tier in the same frame as the model switch, so sending cannot pick up the old tier.
    applyModelBinding(modelId, thinkingMode.value);
    modelSwitchedByUser = true;
  }

  function handleThinkingChange(mode: string) {
    applyThinking(mode, true);
  }

  async function resolveModelName(detailModelId?: string | null): Promise<string> {
    // sessions/get returns the id the engine passes through (zero product bookkeeping: list rows no longer carry a model identity).
    const modelId = detailModelId ?? (ctx.store.appliedModelId || undefined);
    const selected = modelId
      ? modelsCache.items.value.find((model) => model.id === modelId)
      : undefined;
    if (selected) {
      // Clamped together: the session model lands in the selector in the same frame, so the tier
      // converges to that model's legal tier and there is no intermediate state of "showing another
      // model's tier first, correcting on the next tick".
      applyModelBinding(selected.id, thinkingMode.value);
      return selected.model;
    }
    // Ghost model: the id is no longer in the catalog — keep the raw value so the selector shows
    // "original id · does not exist"; pre-send validation blocks it and asks for a reselection. While
    // the catalog is not ready (empty list) nothing is misjudged (no detour into the ghost branch),
    // and the caller re-derives once the catalog is ready.
    if (modelId && modelsCache.items.value.length > 0) {
      selectedModelId.value = modelId;
      currentModelName.value = modelId;
      return modelId;
    }
    // Honest empty state: when there is no identity to resolve (not declared / catalog not ready) the
    // selector shows "select a model", and pre-send validation blocks the send and requires an
    // explicit choice.
    selectedModelId.value = "";
    return "";
  }

  function needsModelOverride(): boolean {
    return !runtimeBindingInitialized.value || modelSwitchedByUser || thinkingChangedByUser;
  }

  function needsModelIdOverride(): boolean {
    return !runtimeBindingInitialized.value || modelSwitchedByUser;
  }

  function confirmRuntimeBinding(fields: { model: boolean; thinking: boolean } = { model: true, thinking: true }) {
    runtimeBindingInitialized.value = true;
    if (fields.model) modelSwitchedByUser = false;
    if (fields.thinking) thinkingChangedByUser = false;
  }

  function clearModelSwitchFlag() {
    modelSwitchedByUser = false;
  }

  function clearThinkingChangeFlag() {
    thinkingChangedByUser = false;
  }

  /**Restore the selector from the engine's declaration for the current session; a manual pick the user has not confirmed still belongs to the user. */
  function restoreRuntimeModel(model: AgentStatusView["model"]): void {
    if (modelSwitchedByUser) return;
    selectedModelId.value = model?.id ?? "";
    currentModelName.value = model?.name ?? "";
    // CF-23: the product identity is declared as-is by the engine. A missing one is not reverse-looked-up; a deleted entry keeps its id for the ghost hint.
    if (!thinkingChangedByUser && model?.thinking_level) {
      const level = model.thinking_level;
      if (thinkingOptions.value.length && !thinkingOptions.value.some((option) => option.value === level)) {
        thinkingGhost.value = level;
        thinkingMode.value = "";
      } else {
        applyThinking(level);
      }
    } else {
      clampThinking();
    }
  }

  function resetForSessionSwitch() {
    modelSwitchedByUser = false;
    runtimeBindingInitialized.value = false;
    selectedModelId.value = "";
    currentModelName.value = "";
    thinkingGhost.value = "";
    // Cleared to a neutral value: the new session's model/tier are re-derived by initSession's
    // resolveModelName + restoreThinkingFromParams (which goes through applyThinking, clamping
    // included).
    thinkingMode.value = "off";
    permissionMode.value = "";
    thinkingChangedByUser = false;
  }


  return {
    currentModelName,
    thinkingGhost,
    selectedModelId,
    runtimeBindingInitialized,
    permissionMode,
    thinkingMode,
    thinkingOptions: thinkingOptions as ComputedRef<Array<{ value: string; label: string }>>,
    handleModelSwitch,
    handleThinkingChange,
    applyThinking,
    isThinkingTouched,
    isModelTouched,
    applyModelBinding,
    resolveModelName,
    needsModelOverride,
    needsModelIdOverride,
    confirmRuntimeBinding,
    clearModelSwitchFlag,
    clearThinkingChangeFlag,
    restoreRuntimeModel,
    resetForSessionSwitch,
  };
}

export type { Ref };
