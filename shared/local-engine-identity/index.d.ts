export interface LocalEngineIdentity {
  readonly format_version: 1;
  readonly transport_private_key_pem: string;
  readonly master_key: { readonly kid: "product"; readonly key: string };
}
export interface ProfileInitialization {
  initializeNewProfile: boolean;
  hasHistoricalData: boolean;
}
export class LocalEngineIdentityError extends Error {
  readonly code: "ENGINE_LOCAL_IDENTITY_UNRESOLVED" | "ENGINE_LOCAL_IDENTITY_UNAVAILABLE";
  readonly status: number;
}
export const IDENTITY_FILE: "local-identity.json";
export function ensureLocalEngineIdentity(dataRoot: string, options: ProfileInitialization): LocalEngineIdentity;
export function secureWindowsStorage(directory: string, ...files: string[]): void;
