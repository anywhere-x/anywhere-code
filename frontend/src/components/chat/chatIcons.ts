/** Shared Anywhere glyphs for Vue chat icons and non-Vue composer/slash widgets. */
import { chatIcons } from "../../icons/chat";
import { iconSources, iconSvg } from "../../icons/svg";

function svgBody(raw: string): string {
  return raw.match(/<svg\b[^>]*>([\s\S]*)<\/svg>/)?.[1] ?? "";
}

/** Legacy body-only API; pair it with commandIconViewBox for the source viewport. */
export function commandIconPath(_command: string): string {
  return svgBody(iconSources[chatIcons.compact]);
}

export function commandIconViewBox(_command: string): string {
  return iconSources[chatIcons.compact].match(/viewBox="([^"]+)"/)?.[1] ?? "0 0 16 16";
}

export function commandIcon(_command: string, size = 14): string {
  return iconSvg(chatIcons.compact, size);
}

/** Compatibility export for body-only consumers; skillIcon carries the source viewport. */
export const SKILL_ICON_PATH = svgBody(iconSources[chatIcons.skill]);

export function skillIcon(size = 14): string {
  return iconSvg(chatIcons.skill, size);
}
