import { createEChartsComponent, createMermaidComponent } from "@anywhere-x/markdown-renderer";
import { t } from "../../composables/useLocale";
import { cacheComponentLoader, createLazyMarkdownComponent } from "./lazyMarkdownComponent";
import { requestModuleReload } from "../../utils/moduleRecovery";
import { withMermaidRenderErrors } from "./mermaidRenderErrors";

// Do not move these imports into MarkdownRenderer's mount: ordinary text and thinking
// must render without waiting for either library. Each completed chart fence owns its load.
const loadECharts = cacheComponentLoader(async () => {
  const { loadEChartsRuntime } = await import("./echartsRuntime");
  const engine = await loadEChartsRuntime();
  return () => createEChartsComponent(engine);
});
const loadMermaid = cacheComponentLoader(async () => {
  const engine = (await import("mermaid")).default;
  return (report: (error: unknown) => void) => createMermaidComponent(withMermaidRenderErrors(engine, report));
});
const recovery = {
  message: () => t("common.moduleLoadFailed"),
  reloadLabel: () => t("common.reloadApp"),
  failedLabel: () => t("common.moduleRecoveryFailed"),
  requestReload: requestModuleReload,
};
export const echartsComponent = createLazyMarkdownComponent(loadECharts, () => t("common.retry"), recovery);
export const mermaidComponent = createLazyMarkdownComponent(loadMermaid, () => t("common.retry"), recovery);
