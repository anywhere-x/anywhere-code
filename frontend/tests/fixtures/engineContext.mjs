/** Explicit public connection DTO shared by Node browser routes and module fixtures. */
/** @returns {import('../../../contracts/engine-connections').EngineConnectionDTO} */
export function createEngineConnectionFixture(owner = "fixture-owner") {
  return { connection_id: "fixture-engine", owner_user_id: owner, name: "Fixture engine", kind: "builtin_local", endpoint: "http://127.0.0.1", product_id: "fixture-product", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: true, local_device_allowed: true, created_at: "", updated_at: "" };
}
