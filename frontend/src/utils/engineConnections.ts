import type { CreateProductEngineSessionSelection, EngineConnectionCandidateInput, EngineConnectionDTO, EngineSessionBindingDTO, StoredEngineConnectionTestInput } from "../../../contracts/engine-connections";

/** Public routing identity only. Backend EngineContext and credential handles never enter UI state. */
export interface EngineNamespace {
  readonly owner_user_id: string;
  readonly connection_id: string;
  readonly product_id: string;
  readonly product_session_id?: string;
  readonly engine_session_id?: string;
  readonly main_agent_id?: string;
  readonly binding_revision?: string;
}
export type EngineSessionIdentity = Omit<EngineSessionBindingDTO, "binding_revision"> & { readonly binding_revision?: string };
export function engineSessionNamespace(binding: EngineSessionIdentity): Readonly<EngineNamespace> {
  return Object.freeze({ ...binding });
}
export function engineNamespaceKey(namespace: EngineNamespace, ...resource: readonly string[]): string {
  return JSON.stringify([namespace.owner_user_id, namespace.connection_id, namespace.product_id,
    namespace.product_session_id ?? null, namespace.engine_session_id ?? null, namespace.main_agent_id ?? null, namespace.binding_revision ?? null, ...resource]);
}
interface SelectionStorage { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }
export interface EngineViewCapture extends EngineNamespace {
  readonly connection_revision: string;
  readonly product_auth_version: string;
  readonly product_key_version: string;
  readonly selection_revision: string;
  readonly window_id: string;
}
/** One instance per window. Only the home composer's last choice is saved per account. */
export function createEngineWindowState(ownerUserId: string, windowId: string, storage?: SelectionStorage, legacyStorage?: SelectionStorage) {
  const storageKey = `anywhere:home-engine:${JSON.stringify(ownerUserId)}`;
  const legacyKey = `anywhere:engine-selection:${JSON.stringify([ownerUserId, windowId])}`;
  let selected = "";
  let needsMigration = false;
  try {
    const stored = storage?.getItem(storageKey);
    selected = stored ?? legacyStorage?.getItem(legacyKey) ?? "";
    needsMigration = stored == null && !!selected;
  } catch { /* Optional preference storage. */ }
  let revision = 1n;
  let connections: EngineConnectionDTO[] = [];
  const available = (c: EngineConnectionDTO) => c.owner_user_id === ownerUserId && c.state === "active" && c.credential_configured;
  const selection = () => connections.find(c => c.connection_id === selected && available(c)) ?? null;
  const save = () => { try { if (selected) storage?.setItem(storageKey, selected); else storage?.removeItem(storageKey); } catch { /* In-memory selection still works. */ } };
  function select(id: string) {
    if (!connections.some(c => c.connection_id === id && available(c))) throw new Error("ENGINE_CONNECTION_UNAVAILABLE");
    if (selected !== id) { selected = id; revision++; save(); }
  }
  function verifiedBinding(binding: EngineSessionIdentity) {
    const c = connections.find(item => item.connection_id === binding.connection_id && available(item));
    if (!c || binding.owner_user_id !== ownerUserId || binding.product_id !== c.product_id) throw new Error("ENGINE_BINDING_MISMATCH");
    return c;
  }
  function capture(binding?: EngineSessionIdentity): Readonly<EngineViewCapture> {
    const c = binding ? verifiedBinding(binding) : selection();
    if (!c) throw new Error("ENGINE_CONNECTION_UNAVAILABLE");
    return Object.freeze({ owner_user_id: ownerUserId, connection_id: c.connection_id, product_id: c.product_id,
      ...(binding ? engineSessionNamespace(binding) : {}), connection_revision: c.connection_revision,
      product_auth_version: c.product_auth_version, product_key_version: c.product_key_version,
      selection_revision: binding ? "0" : String(revision), window_id: windowId });
  }
  function captureCreationTarget(binding?: EngineSessionIdentity): Readonly<Omit<CreateProductEngineSessionSelection, "request_id">> {
    const origin = capture(binding);
    return Object.freeze({ connection_id: origin.connection_id, window_id: origin.window_id, selection_revision: String(revision) });
  }
  return {
    selection,
    select,
    setConnections(items: readonly EngineConnectionDTO[]) {
      const previous = selection();
      // Own copies: a response object mutated by a caller cannot change a captured request.
      connections = items.map(c => Object.freeze({ ...c }));
      const current = selection();
      if (previous && (!current || current.connection_revision !== previous.connection_revision || current.product_auth_version !== previous.product_auth_version || current.product_key_version !== previous.product_key_version || current.product_id !== previous.product_id)) revision++;
      if (!current && !selected) {
        const builtins = connections.filter(c => c.kind === "builtin_local" && c.owner_user_id === ownerUserId);
        const builtin = builtins.length === 1 && available(builtins[0]) ? builtins[0] : undefined;
        selected = builtin?.connection_id ?? "";
        revision++;
      }
      if (needsMigration && selection()) {
        // Another window may have saved a newer explicit choice during this directory load.
        needsMigration = false;
        try { if (storage?.getItem(storageKey) == null) save(); } catch { /* Preference stays in memory. */ }
      }
    },
    capture,
    captureCreationTarget,
    newSessionSelection(requestId: string): Readonly<CreateProductEngineSessionSelection> {
      if (!/^[ -~]{1,128}$/.test(requestId)) throw new Error("INVALID_REQUEST_ID");
      return Object.freeze({ ...captureCreationTarget(), request_id: requestId });
    },
    isCurrent(origin: EngineViewCapture) {
      const c = selection();
      return !!c && !origin.product_session_id
        && origin.owner_user_id === ownerUserId && origin.window_id === windowId && origin.selection_revision === String(revision)
        && origin.connection_id === c.connection_id && origin.product_id === c.product_id
        && origin.connection_revision === c.connection_revision && origin.product_auth_version === c.product_auth_version && origin.product_key_version === c.product_key_version;
    },
    reset() { connections = []; selected = ""; revision++; },
  };
}

export interface EngineConnectionDraft {
  name: string;
  endpoint: string;
  productId: string;
  privateKeyPEM: string;
  replaceKey: boolean;
  readonly original?: Readonly<EngineConnectionDTO>;
  clear(): void;
}
/** Drafts remain in component memory and must be cleared on close/unmount and user-scope reset. */
export function createEngineConnectionDraft(connection?: EngineConnectionDTO): EngineConnectionDraft {
  return { name: connection?.name ?? "", endpoint: connection?.endpoint ?? "", productId: connection?.product_id ?? "",
    privateKeyPEM: "", replaceKey: !connection?.credential_configured,
    original: connection ? Object.freeze({ ...connection }) : undefined,
    clear() { this.name = ""; this.endpoint = ""; this.productId = ""; this.privateKeyPEM = ""; this.replaceKey = false; },
  };
}
export type EngineConnectionField = "name" | "endpoint" | "productId" | "privateKeyPEM";

export class EngineConnectionDraftError extends Error {
  constructor(
    readonly code: "ENGINE_CONNECTION_FIELDS_REQUIRED" | "ENGINE_PRIVATE_KEY_REQUIRED" | "ENGINE_PRODUCT_IMMUTABLE",
    readonly field?: EngineConnectionField,
  ) {
    super(code);
  }
}

export function engineConnectionTargetChanged(draft: EngineConnectionDraft): boolean {
  if (!draft.original) return false;
  try {
    return new URL(draft.endpoint.trim()).href.replace(/\/+$/, "") !== draft.original.endpoint;
  } catch {
    return draft.endpoint.trim() !== draft.original.endpoint;
  }
}

export function engineConnectionUsesPlainHttp(endpoint: string): boolean {
  try {
    return new URL(endpoint.trim()).protocol === "http:";
  } catch {
    return false;
  }
}

export function engineConnectionPayload(draft: EngineConnectionDraft): EngineConnectionCandidateInput | StoredEngineConnectionTestInput {
  const name = draft.name.trim();
  const endpoint = draft.endpoint.trim();
  const productId = draft.productId.trim();
  if (!name) throw new EngineConnectionDraftError("ENGINE_CONNECTION_FIELDS_REQUIRED", "name");
  if (!endpoint) throw new EngineConnectionDraftError("ENGINE_CONNECTION_FIELDS_REQUIRED", "endpoint");
  if (!productId) throw new EngineConnectionDraftError("ENGINE_CONNECTION_FIELDS_REQUIRED", "productId");
  if ((!draft.original || draft.replaceKey) && !draft.privateKeyPEM.trim()) {
    throw new EngineConnectionDraftError("ENGINE_PRIVATE_KEY_REQUIRED", "privateKeyPEM");
  }
  if (draft.original) {
    if (productId !== draft.original.product_id) throw new EngineConnectionDraftError("ENGINE_PRODUCT_IMMUTABLE");
    return { expected_revision: draft.original.connection_revision, name, endpoint, ...(draft.replaceKey ? { private_key_pem: draft.privateKeyPEM } : {}) };
  }
  return { name, endpoint, product_id: productId, private_key_pem: draft.privateKeyPEM };
}
