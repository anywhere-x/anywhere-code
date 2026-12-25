import type { ResourceLocation, SkillCandidateItem } from "../../api";
import { t } from "../../composables/useLocale";

export interface ResourcePreviewTarget {
  name: string;
  description?: string;
  sourceLabel?: string;
  location: ResourceLocation;
  readonly: boolean;
  initialFile?: string;
  splitStorageKey?: string;
}

/** Every skill preview is read-only; location always comes from the service, never the display name. */
export function skillPreviewTarget(
  skill: Pick<SkillCandidateItem, "name" | "location" | "editable"> & Partial<Pick<SkillCandidateItem, "description" | "scope">>,
): ResourcePreviewTarget {
  if (!skill.location?.deviceId?.trim() || !skill.location.path?.trim()) {
    throw new Error(t("chat.skill.noDirectory"));
  }
  return {
    name: skill.name,
    description: skill.description,
    sourceLabel: t(skill.scope === "project" ? "chat.reference.projectSkill" : "chat.reference.globalSkill"),
    location: { ...skill.location },
    readonly: true,
    initialFile: "SKILL.md",
    splitStorageKey: "anywhere.skill-preview.tree-split",
  };
}
