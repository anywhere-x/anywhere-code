import { onBeforeUnmount, reactive } from "vue";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { t } from "./useLocale";

const FEEDBACK_DURATION_MS = 2_000;

export function useCopyFeedback() {
  const copied = reactive(new Set<string>());
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  function clearFeedback(key: string) {
    const timer = timers.get(key);
    if (timer) clearTimeout(timer);
    timers.delete(key);
    copied.delete(key);
  }

  async function copy(text: string, key: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      clearFeedback(key);
      copied.add(key);
      timers.set(key, setTimeout(() => clearFeedback(key), FEEDBACK_DURATION_MS));
      return true;
    } catch {
      ElMessage.error(t("composables.copyFeedback.failed"));
      return false;
    }
  }

  onBeforeUnmount(() => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    copied.clear();
  });

  return {
    copy,
    isCopied: (key: string) => copied.has(key),
  };
}
