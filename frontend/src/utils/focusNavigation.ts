// Track navigation keys before menus move focus, including inside tool cards and overlays.
document.addEventListener("keydown", event => {
  if (event.key !== "Tab" && event.target instanceof HTMLElement
    && (event.target.isContentEditable || event.target.matches("input, textarea"))) return;
  if (["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
    document.documentElement.toggleAttribute("data-keyboard-nav", true);
  }
}, true);
document.addEventListener("pointerdown", () => document.documentElement.removeAttribute("data-keyboard-nav"), true);
