/** A new-session choice to allocate a product-managed directory on this authorized device.
 * Mutually exclusive with a project or explicit working-directory bindings. */
export interface StandaloneWorkspaceSelectionDTO {
  standalone_device_id?: string;
}

/** Product-owned working-directory facts; endpoint credentials never belong in this snapshot. */
export interface SessionWorkspaceDTO {
  id: string;
  device_id: string;
  path: string;
  name?: string;
  type?: string;
}

/** Creation returns the same concrete binding that metadata restores and chat reuses. */
export interface SessionWorkspaceBindingDTO {
  workspaces: SessionWorkspaceDTO[];
  active_workspace_id: string;
}
