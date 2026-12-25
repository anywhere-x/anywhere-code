import { AnywhereClient } from "@anywhere-x/engine-sdk";
import { engineContextKey, engineFailure, type EngineContext } from "./context";
import type { EngineIdentitySDK } from "./identity";
import { identityFetch } from "./identity";
import type { EngineCredentialVault } from "./credential-vault";
import { ENGINE_SDK_TIMEOUT_MS } from "./http-timeout";

/** No process-wide mutable destination; cache entries are versioned immutable connection snapshots. */
export class ScopedEngineClients {
  private readonly clients = new Map<string, AnywhereClient>();
  constructor(private readonly sdk: EngineIdentitySDK, private readonly vault: EngineCredentialVault, private readonly assertCurrent: (context: EngineContext) => void) {}
  get(context: EngineContext): AnywhereClient {
    this.assertCurrent(context);
    const key = JSON.stringify([engineContextKey(context), context.target]), cached = this.clients.get(key);
    if (cached) return cached;
    const client = this.createClient(context);
    // The key contains no secrets. Limit retained generations without invalidating already captured clients.
    if (this.clients.size >= 256) this.clients.delete(this.clients.keys().next().value!);
    this.clients.set(key, client);
    return client;
  }
  /** A direct Device selection has its own authorization context and no session facade. */
  forDirectDevice(context: EngineContext, authorizationContextId: string, options?: {
    timeoutMs?: number;
    assertDeviceCurrent?: () => void;
  }): Pick<AnywhereClient, "wsDevice" | "probeDevice" | "filesList" | "filesStat" | "filesRead" | "filesWrite" | "filesMkdir" | "filesDelete" | "filesMove"> {
    if (typeof authorizationContextId !== "string" || !/^[ -~]{1,128}$/.test(authorizationContextId) || !authorizationContextId.trim()) {
      engineFailure("INVALID_ARGUMENT", "A direct Device authorization selection is required", 400);
    }
    if (context.target.scope === "direct_device" && context.target.authorization_context_id !== authorizationContextId) {
      engineFailure("ENGINE_DEVICE_AUTHORIZATION_MISMATCH", "The direct Device selection changed after context capture", 403);
    }
    this.assertCurrent(context);
    return this.createClient(context, { ...options, authorizationContextId });
  }
  private createClient(context: EngineContext, options: {
    authorizationContextId?: string;
    timeoutMs?: number;
    assertDeviceCurrent?: () => void;
  } = {}): AnywhereClient {
    const { authorizationContextId, timeoutMs, assertDeviceCurrent } = options;
    const fetchVerified = identityFetch();
    return new AnywhereClient({
      baseUrl: context.connection.endpoint,
      ...(authorizationContextId === undefined ? {} : { authorizationContextId }),
      timeoutMs: timeoutMs ?? ENGINE_SDK_TIMEOUT_MS,
      fetch: timeoutMs === undefined ? fetchVerified : (input, init) => fetchVerified(input, {
        ...init, signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
      }),
      auth: () => {
        this.assertCurrent(context);
        assertDeviceCurrent?.();
        return { Authorization: `Bearer ${this.sdk.signProductJwt({ privateKeyPem: this.vault.read(context.connection), productId: context.connection.product_id, productKeyVersion: context.connection.product_key_version, productAuthVersion: context.connection.product_auth_version })}` };
      },
    });
  }
  assert(context: EngineContext): void { this.assertCurrent(context); }
  clear(): void { this.clients.clear(); }
}
