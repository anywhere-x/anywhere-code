# Frontend sizing and appearance

`common.css` imports `tokens.css` for both the app and isolated component mounts. Import the
tokens explicitly when mounting a component without `common.css`, including browser fixtures.

- Use `--font-size-*` for text. These values use `rem`, respect the browser's default font size,
  and follow the text-size preference through the root font scale in `appearance.css`.
- Use `--space-*` for spacing and `--size-*` for shared geometry. Both scales use a four-CSS-pixel
  step: `--space-2` is 8px and `--size-7` is 28px. Fractional steps preserve existing layouts;
  for example, `--space-1-5` is 6px. Use the existing semantic aliases, such as `--spacing-md`,
  `--control-size-sm` and `--sidebar-width`, when they describe the role more clearly.
- Use `--radius-*` for corners and existing theme color variables for surfaces and interactions.
- Keep component-specific geometry in named local custom properties. Avoid copying literal
  values into multiple declarations or introducing another local copy of a shared token.
- Keep CSS pixels for hairline borders, shadows, breakpoints and measured coordinates. CSS
  pixels are density independent; do not multiply them by `devicePixelRatio`. Media/container
  query conditions require literal breakpoints because custom properties are not resolved there.
- Keep actual file/image/browser viewport dimensions in their native coordinate system. Those
  values represent content or platform geometry rather than application typography.

`useAppearance` owns accent/text-size preferences and mirrors them to root data attributes.
Theme resolution stays in the app store; `useLocale` distinguishes the stored language preference
from the actual supported language used by translations and API requests.

The desktop-only `DesktopTitlebar` covers the shared top strip using `--titlebar-height`.
Interactive controls, accessible actions, menus and dialogs explicitly use `no-drag`; custom
controls can opt out with `data-window-no-drag`. Do not place another mouse-catching drag overlay
above page controls. `v-drag-region` remains available for extra blank header areas, and shares
the same guarded double-click behavior. Native caption-button areas are reserved separately.
