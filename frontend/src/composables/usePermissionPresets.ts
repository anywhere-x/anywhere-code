/** Product-owned permission choice catalogue. Engine presets and product choices are distinct;
 * fetching copy never changes the engine's closed preset protocol. */

import { ref, readonly } from "vue";
import { authedFetch } from "../api";
import {
  injectPresetCatalog,
  toCatalogItem,
  type PresetCatalogItem,
} from "../utils/permissionGroup";

export type PermissionPresetInfo = PresetCatalogItem;

const presets = ref<PermissionPresetInfo[]>([]);
const tagLabels = ref<Record<string, string>>({});
const loaded = ref(false);
const loading = ref(false);

async function fetchPresets(): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  try {
    const resp = await authedFetch("/api/permission/presets", { method: "POST" });
    if (resp.ok) {
      const data = (await resp.json()) as {
        presets: PermissionPresetInfo[];
        tag_labels?: Record<string, string>;
      };
      const items = data.presets.map(toCatalogItem);
      presets.value = items;
      tagLabels.value = data.tag_labels ?? {};
      loaded.value = true;
      injectPresetCatalog(items);
    }
  } catch {
    // Keep it empty on catalogue failure; the picker still offers the same three product choices.
  } finally {
    loading.value = false;
  }
}

export function usePermissionPresets() {
  if (!loaded.value && !loading.value) {
    void fetchPresets();
  }
  return {
    presets: readonly(presets),
    tagLabels: readonly(tagLabels),
    loaded: readonly(loaded),
    refresh: fetchPresets,
  };
}
