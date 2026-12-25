import { ensureLocalEngineIdentity, LocalEngineIdentityError, type LocalEngineIdentity, type ProfileInitialization } from "@anywhere-code/local-engine-identity";
import { engineFailure } from "./context";

export interface LocalTransportMaterials { readonly format_version: 1; readonly transport_private_key_pem: string }

/** Shared host identity owns both transport and sealing keys, independent of the launch mode. */
export function localEngineIdentity(dataRoot: string, options: ProfileInitialization): LocalEngineIdentity {
  try { return ensureLocalEngineIdentity(dataRoot, options); }
  catch (error) {
    if (error instanceof LocalEngineIdentityError) return engineFailure(error.code, error.message, error.status);
    return engineFailure("ENGINE_LOCAL_IDENTITY_UNAVAILABLE", "Local engine identity is unavailable", 503);
  }
}

/** Preserve the public transport boundary and its stable safety diagnostics without exposing raw errors. */
export function localTransportMaterials(dataRoot: string, options: ProfileInitialization): LocalTransportMaterials {
  try {
    const identity = ensureLocalEngineIdentity(dataRoot, options);
    return Object.freeze({ format_version: 1, transport_private_key_pem: identity.transport_private_key_pem });
  } catch (error) {
    if (error instanceof LocalEngineIdentityError && error.code === "ENGINE_LOCAL_IDENTITY_UNRESOLVED") {
      return engineFailure("ENGINE_LOCAL_TRANSPORT_UNRESOLVED", "Local transport key requires offline profile confirmation");
    }
    return engineFailure("ENGINE_LOCAL_TRANSPORT_UNAVAILABLE", "Local transport key is unavailable", 503);
  }
}
