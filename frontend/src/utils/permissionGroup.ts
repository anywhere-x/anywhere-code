/** Product choices and historical engine preset identities.
 * The picker exposes three choices; the eight engine presets remain valid for historical
 * snapshots, API input and subagent references. Product ai_review layers explicit overrides on workspace_default.
 * This module has no fetch side effects; display copy follows the locale-aware catalogue.
 */
import { t } from "../composables/useLocale";

export interface PresetCatalogItem {
  name: string;
  label: string;
  description: string;
  tags: string[];
}

/**Runtime preset catalog cache (injected after usePermissionPresets fetches it). */
let presetCatalog: PresetCatalogItem[] = [];

/**Normalize a catalog entry (the single source of preset catalog normalization): name/label/
 * description are copied and tags is duplicated into a separate array — consumers may mutate it
 * (push/sort) without touching the source object; a missing or non-array tags falls back to an
 * empty array (an odd shape from the catalog API does not throw). */
export function toCatalogItem(
  preset: Pick<PresetCatalogItem, "name" | "label" | "description"> & {
    tags?: readonly string[];
  },
): PresetCatalogItem {
  return {
    name: preset.name,
    label: preset.label,
    description: preset.description,
    tags: Array.isArray(preset.tags) ? [...preset.tags] : [],
  };
}

/**Inject the engine catalog. Both the selector and the echo read this cache. */
export function injectPresetCatalog(presets: PresetCatalogItem[]): void {
  presetCatalog = presets.map(toCatalogItem);
}

/**A copy of the catalog used when the engine is unreachable. Labels and display names follow the engine tier table.
 *
 * Every label/description is a getter, not a plain value: the table is built once at import time,
 * while the copy must follow the active language, so the text is resolved on each read. Property
 * access (`FALLBACK_PRESETS[0].label`) is unchanged for consumers. */
export const FALLBACK_TAG_LABELS: Record<string, string> = {
  get readonly() { return t("utils.permissionGroup.tag.readonly"); },
  get workspace() { return t("utils.permissionGroup.tag.workspace"); },
  get full_disk() { return t("utils.permissionGroup.tag.fullDisk"); },
  get can_ask_user() { return t("utils.permissionGroup.tag.canAskUser"); },
  get unattended() { return t("utils.permissionGroup.tag.unattended"); },
  get skips_safety_check() { return t("utils.permissionGroup.tag.skipsSafetyCheck"); },
  get sandboxed() { return t("utils.permissionGroup.tag.sandboxed"); },
};

export const FALLBACK_PRESETS: PresetCatalogItem[] = [
  {
    name: "readonly",
    get label() { return t("utils.permissionGroup.preset.readonly.label"); },
    get description() { return t("utils.permissionGroup.preset.readonly.description"); },
    tags: ["readonly", "can_ask_user", "sandboxed"],
  },
  {
    name: "readonly_deny",
    get label() { return t("utils.permissionGroup.preset.readonlyDeny.label"); },
    get description() { return t("utils.permissionGroup.preset.readonlyDeny.description"); },
    tags: ["readonly", "unattended", "sandboxed"],
  },
  {
    name: "workspace_default",
    get label() { return t("utils.permissionGroup.preset.workspaceDefault.label"); },
    get description() { return t("utils.permissionGroup.preset.workspaceDefault.description"); },
    tags: ["workspace", "can_ask_user", "sandboxed"],
  },
  {
    name: "workspace_auto",
    get label() { return t("utils.permissionGroup.preset.workspaceAuto.label"); },
    get description() { return t("utils.permissionGroup.preset.workspaceAuto.description"); },
    tags: ["workspace", "unattended", "sandboxed"],
  },
  {
    name: "full_ask",
    get label() { return t("utils.permissionGroup.preset.fullAsk.label"); },
    get description() { return t("utils.permissionGroup.preset.fullAsk.description"); },
    tags: ["full_disk", "can_ask_user"],
  },
  {
    name: "full_auto",
    get label() { return t("utils.permissionGroup.preset.fullAuto.label"); },
    get description() { return t("utils.permissionGroup.preset.fullAuto.description"); },
    tags: ["full_disk", "unattended"],
  },
  {
    name: "full_access",
    get label() { return t("utils.permissionGroup.preset.fullAccess.label"); },
    get description() { return t("utils.permissionGroup.preset.fullAccess.description"); },
    tags: ["full_disk", "can_ask_user", "skips_safety_check"],
  },
  {
    name: "full_access_auto",
    get label() { return t("utils.permissionGroup.preset.fullAccessAuto.label"); },
    get description() { return t("utils.permissionGroup.preset.fullAccessAuto.description"); },
    tags: ["full_disk", "unattended", "skips_safety_check"],
  },
  {
    name: "ai_review",
    get label() { return t("utils.permissionGroup.preset.aiReview.label"); },
    get description() { return t("utils.permissionGroup.preset.aiReview.description"); },
    tags: ["workspace", "can_ask_user", "sandboxed"],
  },
];

const PRIMARY_PRESET_IDS = ["workspace_default", "ai_review", "full_access"];

/** Exactly three product choices in display order; historical engine presets are echo-only. */
export function orderPermissionPresets<T extends { name: string }>(
  presets: readonly T[],
): { primary: T[]; more: T[] } {
  const byName = new Map(presets.map((preset) => [preset.name, preset]));
  const primary = PRIMARY_PRESET_IDS
    .map((name) => byName.get(name))
    .filter((preset): preset is T => preset != null);
  return { primary, more: [] };
}

export function presetIsFullDisk(tags: readonly string[]): boolean {
  return tags.includes("full_disk");
}

export type PresetIconKind = "warning" | "view" | "folder" | "lock";

export function presetIconKind(tags: readonly string[]): PresetIconKind {
  if (tags.includes("full_disk")) return "warning";
  if (tags.includes("readonly")) return "view";
  if (tags.includes("workspace") && tags.includes("unattended")) return "folder";
  return "lock";
}

export function normalizePermissionGroupId(raw: unknown): string {
  if (typeof raw !== "string") return "workspace_default";
  const key = raw.trim();
  if (!key) return "workspace_default";
  return key;
}

/** Display-only projection: system copy belongs to the locale, catalogue metadata stays intact.
 * Unknown/custom entries retain their literal text. Never use this projection to build API payloads. */
export function permissionPresetDisplay<T extends { name: string; label: string; description?: string }>(preset: T): T {
  const system = FALLBACK_PRESETS.find((item) => item.name === preset.name);
  return system ? { ...preset, label: system.label, description: system.description } : preset;
}

export function permissionPresetByName(name: string): PresetCatalogItem | undefined {
  const preset = presetCatalog.find((item) => item.name === name)
    || FALLBACK_PRESETS.find((item) => item.name === name);
  return preset ? permissionPresetDisplay(preset) : undefined;
}

export const PERMISSION_GROUP_IDS = FALLBACK_PRESETS.filter(preset => preset.name !== "ai_review").map((preset) => preset.name);

export { permissionForGroup } from "../../../backend/src/services/permission-selection";

export function permissionSelectionId(permission: { preset?: string | null; name?: string | null; attitude?: string | null } | null | undefined): string {
  if (permission?.name === "ai_review" && permission.attitude === "ai_review"
    && permission.preset === "workspace_default") return "ai_review";
  return permission?.preset ?? "";
}

export function isKnownPermissionGroupId(raw: unknown): boolean {
  const id = normalizePermissionGroupId(raw);
  return id === "ai_review" || PERMISSION_GROUP_IDS.includes(id) || presetCatalog.some((preset) => preset.name === id);
}
