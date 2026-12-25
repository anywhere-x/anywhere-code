/** Read the active theme owner, never duplicate theme palette values in the bridge. */
export function titlebarOverlayColors(style: Pick<CSSStyleDeclaration, 'getPropertyValue'>) {
  return { color: style.getPropertyValue('--color-bg-secondary').trim(),
    symbolColor: style.getPropertyValue('--color-text-primary').trim() };
}
