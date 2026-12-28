/** Product-issued browser authority. The Engine's per-call metadata may confirm this binding, never select it. */
export interface BrowserBindingScope {
  readonly owner_user_id: string;
  readonly connection_id: string;
  readonly product_id: string;
  readonly product_session_id: string;
  readonly engine_session_id: string;
}
export interface BrowserServicePrincipal {
  readonly userId: string;
  /** Absent on account-only catalogue credentials; tools/call requires a binding. */
  readonly binding?: BrowserBindingScope;
}
