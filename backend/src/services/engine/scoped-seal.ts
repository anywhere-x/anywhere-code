import { sealValue } from "@anywhere-x/engine-sdk";
import { engineContextKey, engineFailure, type EngineContext } from "./context";
import { identityFetch, type EngineIdentitySDK } from "./identity";
interface Entry { value?: string; expiresAt: number; pending?: Promise<string> }
/** Each slot belongs to a captured connection/credential generation; invalidated promises cannot publish or clear newer slots. */
export class ScopedTransportKeyCache {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly sdk: EngineIdentitySDK, private readonly assertCurrent: (context: EngineContext) => void, private readonly fetchFn: typeof fetch = identityFetch(), private readonly ttlMs = 300_000) {}
  invalidate(context?: EngineContext): void {
    if (context) this.entries.delete(engineContextKey(context)); else this.entries.clear();
  }
  async publicKey(context: EngineContext): Promise<string> {
    this.assertCurrent(context);
    const key = engineContextKey(context), existing = this.entries.get(key);
    if (existing?.value && existing.expiresAt > Date.now()) return existing.value;
    if (existing?.pending) return existing.pending;
    const slot: Entry = { expiresAt: 0 }; this.entries.set(key, slot);
    const pending = (async () => {
      const discovery = await this.sdk.discover({ baseUrl: context.connection.endpoint, fetch: this.fetchFn });
      this.assertCurrent(context);
      if (this.entries.get(key) !== slot) engineFailure("ENGINE_TRANSPORT_KEY_STALE", "Transport key fetch was invalidated");
      if (!discovery.public_key_pem || discovery.algorithm !== "rsa-oaep-sha256+aes-256-gcm" || !discovery.transport_key_revision || discovery.transport_key_revision !== context.connection.transport_key_revision) engineFailure("ENGINE_TRANSPORT_KEY_UNSUPPORTED", "Engine transport key is incomplete or unsupported", 502);
      slot.value = discovery.public_key_pem; slot.expiresAt = Date.now() + this.ttlMs;
      return slot.value;
    })();
    slot.pending = pending;
    try { return await pending; }
    finally { if (this.entries.get(key) === slot) { slot.pending = undefined; if (!slot.value) this.entries.delete(key); } }
  }
  async seal(context: EngineContext, plaintext: string): Promise<{ $enc: string }> {
    const pem = await this.publicKey(context);
    this.assertCurrent(context);
    return sealValue(plaintext, pem);
  }
}
