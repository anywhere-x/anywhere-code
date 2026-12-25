/** Never render upstream text, endpoint credentials or arbitrary machine codes in the form. */
export function engineErrorMessageKey(code: string): string {
  switch (code) {
    case "ENGINE_RESOURCE_SHARING_REQUIRED": return "engines.error.chooseAgain";
    case "ENGINE_REMOTE_LOCAL_DEVICE_FORBIDDEN": return "engines.error.remoteLocal";
    case "ENGINE_LEGACY_UNRESOLVED": return "engines.error.legacy";
    case "ENGINE_CONNECTION_FIELDS_REQUIRED": return "engines.error.fields";
    case "ENGINE_CONNECTION_INVALID": return "engines.error.invalid";
    case "ENGINE_CONNECTION_REFERENCED": return "engines.error.referenced";
    case "ENGINE_CONNECTION_NOT_FOUND": case "ENGINE_CONNECTION_REMOVED": case "ENGINE_CONNECTION_UNAVAILABLE": return "engines.unavailable";
    case "ENGINE_CREDENTIAL_UNAVAILABLE": case "ENGINE_CREDENTIAL_KEY_UNAVAILABLE": return "engines.error.credential";
    case "ENGINE_REVALIDATION_REQUIRED": return "engines.error.revalidate";
    case "ENGINE_ENDPOINT_INVALID": return "engines.error.endpoint";
    case "ENGINE_PRIVATE_KEY_REQUIRED": return "engines.error.key";
    case "ENGINE_AUTHENTICATION_FAILED": case "ENGINE_CREDENTIAL_REJECTED": case "UNAUTHORIZED": return "engines.error.auth";
    case "ENGINE_IDENTITY_UNSUPPORTED": case "ENGINE_TRANSPORT_KEY_UNSUPPORTED": return "engines.error.protocol";
    case "ENGINE_CONTEXT_STALE": case "ENGINE_DEPLOYMENT_MISMATCH": case "ENGINE_IDENTITY_MISMATCH": case "ENGINE_PRODUCT_IMMUTABLE": return "engines.error.changed";
    case "ENGINE_UNAVAILABLE": case "ENGINE_UNREACHABLE": case "ENGINE_TIMEOUT": case "ENGINE_OFFLINE": return "engines.error.offline";
    default: return "engines.error.generic";
  }
}
