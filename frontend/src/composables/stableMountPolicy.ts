export function shouldMountDockPanel(
  panelId: string,
  activeId: string,
  stablePanelIds: readonly string[],
  suspended: boolean,
): boolean {
  return stablePanelIds.includes(panelId) || (!suspended && panelId === activeId);
}

export function shouldMountSplitPane(
  paneId: string,
  collapsed: boolean,
  stablePaneIds: readonly string[],
): boolean {
  return !collapsed || stablePaneIds.includes(paneId);
}
