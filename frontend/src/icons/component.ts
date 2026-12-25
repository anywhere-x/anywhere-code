import { defineComponent, h } from "vue";
import { iconSources, type IconName } from "./svg";

export function createIcon(name: IconName) {
  const raw = iconSources[name];
  const [, opening, innerHTML] = raw.match(/<svg\b([^>]*)>([\s\S]*)<\/svg>/)!;
  const attributes = Object.fromEntries(Array.from(opening.matchAll(/([\w:-]+)="([^"]*)"/g), match => [match[1], match[2]]));
  return defineComponent({
    name: `CodexIcon_${name}`,
    inheritAttrs: false,
    setup(_, { attrs }) {
      return () => h("svg", {
        fill: "currentColor",
        ...attributes,
        width: "1em",
        height: "1em",
        "aria-hidden": "true",
        focusable: "false",
        ...attrs,
        "data-icon": name,
        innerHTML,
      });
    },
  });
}
