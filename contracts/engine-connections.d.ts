/** Product API DTOs. Backend handles, private keys and ciphertext are never response fields. */
export type EngineRevision = string;
export type EngineConnectionKind = "builtin_local" | "manual_remote";
export interface EngineConnectionDTO {
  connection_id: string;
  owner_user_id: string;
  name: string;
  kind: EngineConnectionKind;
  endpoint: string;
  product_id: string;
  connection_revision: EngineRevision;
  product_auth_version: EngineRevision;
  product_key_version: EngineRevision;
  state: "active" | "removed";
  credential_configured: boolean;
  /** Internal gate for delivering product configuration to this remote connection. */
  configuration_sharing_allowed: boolean;
  /**
   * Whether this computer may act as a device for this Engine. On by default for every remote connection; the
   * built-in Engine reaches this computer directly and reports `true`. The user can turn it off per connection.
   */
  local_device_allowed: boolean;
  created_at: string;
  updated_at: string;
}
export interface EngineConnectionCandidateInput {
  name: string;
  endpoint: string;
  product_id: string;
  product_key_version?: EngineRevision;
  private_key_pem: string;
}
export interface CreateEngineConnectionInput extends EngineConnectionCandidateInput {
  /** Adding a verified connection makes it usable by default. Internal callers may opt out. */
  allow_configuration_snapshot?: boolean;
}
export interface StoredEngineConnectionTestInput {
  expected_revision: EngineRevision;
  name?: string;
  endpoint?: string;
  product_key_version?: EngineRevision;
  private_key_pem?: string;
}
export interface EditEngineConnectionInput extends StoredEngineConnectionTestInput {
  /** Requires an explicit, verified endpoint. Omission clears authorization on a canonical address change. */
  allow_configuration_snapshot?: boolean;
}
export interface EngineConnectionRevalidateInput { expected_revision: EngineRevision }
/** Sent only for explicit selection of a rendered connection. No target or credentials come from the request. */
export interface EngineConnectionSelectionInput { expected_revision: EngineRevision }
/** Authorization is scoped to this owned connection and does not copy historical data. */
export interface EngineConfigurationSharingInput {
  expected_revision: EngineRevision;
  allow_configuration_snapshot: boolean;
}
/** Turns this computer's device access for one owned remote connection on or off. */
export interface EngineLocalDeviceInput {
  expected_revision: EngineRevision;
  allow: boolean;
}
export interface ProductEngineSessionDTO {
  id: string;
  binding_state: "bound" | "legacy_unresolved";
  connection_id: string | null;
  product_id: string | null;
  engine_session_id: string | null;
}
export interface CreateProductEngineSessionSelection {
  connection_id: string;
  window_id: string;
  selection_revision: EngineRevision;
  request_id: string;
}
export interface EngineSessionBindingDTO {
  product_session_id: string;
  owner_user_id: string;
  connection_id: string;
  product_id: string;
  engine_session_id: string;
  main_agent_id: string;
  binding_revision: EngineRevision;
}
export interface EngineConnectionTestDTO {
  product_id: string;
  product_auth_version: EngineRevision;
  product_key_version: EngineRevision;
  engine_api_version: string;
}
