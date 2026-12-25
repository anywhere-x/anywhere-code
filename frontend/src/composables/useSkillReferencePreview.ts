import { onScopeDispose, ref, shallowRef, watch } from "vue";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { skillsApi } from "../api";
import { skillPreviewTarget, type ResourcePreviewTarget } from "../components/common/resourcePreview";
import { currentEngineNamespaceKey, onEngineSelectionChange } from "../services/engineSelection";
import { onUserScopeReset, userScopeVersion } from "../utils/userScope";
import { t } from "./useLocale";
import type { ReferenceContext } from "./referenceContext";

/** A preview belongs to its caller's explicit agent/workspace, never the globally active session. */
export function useSkillReferencePreview(getContext: () => ReferenceContext | undefined) {
  const visible = ref(false);
  const loading = ref(false);
  const error = ref("");
  const target = shallowRef<ResourcePreviewTarget>();
  let name = "";
  let generation = 0;
  let request: AbortController | undefined;
  const contextKey = () => {
    const context = getContext();
    return JSON.stringify([context?.deviceId, context?.workspace, currentEngineNamespaceKey()]);
  };

  function close() {
    generation++;
    request?.abort();
    request = undefined;
    visible.value = false;
    loading.value = false;
    error.value = "";
    target.value = undefined;
  }

  async function open(skillName: string): Promise<void> {
    close();
    name = skillName;
    const context = getContext();
    if (!context?.deviceId?.trim() || !context.workspace?.trim()) {
      error.value = t("chat.reference.contextUnavailable");
      ElMessage.warning(error.value);
      return;
    }
    const version = userScopeVersion();
    const identity = contextKey();
    const current = generation;
    const controller = new AbortController();
    request = controller;
    loading.value = true;
    const isCurrent = () => current === generation && !controller.signal.aborted
      && version === userScopeVersion() && identity === contextKey();
    try {
      // A fresh owner/device/workspace read supplies the actual directory; all skill previews are read-only.
      const result = await skillsApi.listForProject(context.workspace, context.deviceId, controller.signal);
      if (!isCurrent()) return;
      const skill = result.items.find(item => item.name === skillName);
      if (!skill) {
        error.value = t("chat.reference.skillUnavailable");
        ElMessage.warning(error.value);
        return;
      }
      target.value = skillPreviewTarget(skill);
      visible.value = true;
    } catch (cause) {
      if (!isCurrent()) return;
      error.value = t("chat.reference.previewFailed", {
        message: cause instanceof Error ? cause.message : String(cause),
      });
      ElMessage.error(error.value);
    } finally {
      if (isCurrent()) {
        loading.value = false;
        request = undefined;
      }
    }
  }
  const retry = () => open(name);
  const stopContext = watch(contextKey, close, { flush: "sync" });
  const stopUser = onUserScopeReset(close);
  const stopEngine = onEngineSelectionChange(close);
  onScopeDispose(() => {
    close();
    stopContext();
    stopUser();
    stopEngine();
  });
  return { visible, loading, error, target, open, retry, close };
}
