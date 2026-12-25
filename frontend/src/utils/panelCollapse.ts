/**
 * Height collapse transition hook for panel/group bodies.
 *
 * CSS cannot transition auto height — entering measures from 0 to the content's measured height,
 * leaving goes from the measured height back to 0, and once the transition settles the height is
 * handed back to auto so the content grows freely. Works together with the always-on transition
 * declarations in the two body component styles (height+opacity 320ms; transition is a shorthand
 * property, so declaring it in the transition class would override the body's own declaration and
 * make the animation jump) and with the `.panel-collapse-*` opacity end states in common.css; the
 * execution block and ExplorationGroup (the work-process group) share this, so "tuck away slowly /
 * expand smoothly" feels the same in both places.
 */

/**Set the height and force a reflow so the starting value takes effect before transitioning to the target. */
function setHeight(node: HTMLElement, height: string): void {
  node.style.height = height;
  void node.offsetHeight;
}

/**Expand on enter: 0 → the content's measured height. */
export function onPanelCollapseEnter(el: Element): void {
  const node = el as HTMLElement;
  const target = node.scrollHeight;
  if (target <= 0) return;
  setHeight(node, "0px");
  node.style.height = `${target}px`;
}

/**Transition settled: hand the height back to auto so streaming content grows freely again. */
export function onPanelCollapseSettled(el: Element): void {
  (el as HTMLElement).style.height = "";
}

/**Collapse on leave: measured content height → 0; once settled the node unmounts with the Transition. */
export function onPanelCollapseLeave(el: Element): void {
  const node = el as HTMLElement;
  const from = node.scrollHeight;
  if (from <= 0) return;
  // The floor is gone in the collapsing direction (a 180px min-height while running, say): an
  // element that is disappearing should not be stuck at half height by a floor — a defense against
  // timing changes; on the normal path the floor has already been withdrawn by now.
  node.style.minHeight = "0px";
  node.style.overflow = "hidden";
  setHeight(node, `${from}px`);
  node.style.height = "0px";
}
