/** Real product connection/context/vault/SDK services for isolated Route fixtures, not a production fallback. */
import type Database from "better-sqlite3";
import { EngineConnectionStore } from "../src/db/engine-connections";
import { EngineCredentialVault } from "../src/services/engine/credential-vault";
import { EngineContextResolver, type EngineContext } from "../src/services/engine/context";
import { EngineConnectionDirectory } from "../src/services/engine/connection-directory";
import { EngineIdentityVerifier } from "../src/services/engine/identity";
import { ScopedEngineClients } from "../src/services/engine/scoped-clients";
import { ScopedTransportKeyCache } from "../src/services/engine/scoped-seal";
import { installedEngineIdentitySDK } from "../src/services/engine/sdk-identity-adapter";
import type { EngineRequestScope } from "../src/services/engine/request-context";
export function fixtureEngineServices(db: Database.Database, root: string) {
  const sdk = installedEngineIdentitySDK(), vault = new EngineCredentialVault(db, root), store = new EngineConnectionStore(db, vault), resolver = new EngineContextResolver(store);
  const verifier = new EngineIdentityVerifier(sdk), directory = new EngineConnectionDirectory(store, vault, verifier);
  const clients = new ScopedEngineClients(sdk, vault, context => resolver.assertCurrent(context));
  const keys = new ScopedTransportKeyCache(sdk, context => resolver.assertCurrent(context));
  return { sdk, vault, store, resolver, verifier, directory, clients, keys };
}
export function fixtureEngineScope(services: ReturnType<typeof fixtureEngineServices>, context: EngineContext): EngineRequestScope {
  return { ...services, principal: context.principal, context, sessions: new Map(context.target.scope === "agent_session" ? [[context.target.product_session_id, context]] : []), pendingBindings: new Map() };
}
