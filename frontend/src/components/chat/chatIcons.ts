/** Shared Anywhere glyphs for Vue chat icons and non-Vue composer/slash widgets. */
import { chatIcons } from "../../icons/chat";
import { iconSources, iconSvg } from "../../icons/svg";

export function commandIconViewBox(_command: string): string {
  return iconSources[chatIcons.compact].match(/viewBox="([^"]+)"/)?.[1] ?? "0 0 16 16";
}

export function commandIcon(_command: string, size = 14): string {
  return iconSvg(chatIcons.compact, size);
}

export function skillIcon(size = 14): string {
  return iconSvg(chatIcons.skill, size);
}
