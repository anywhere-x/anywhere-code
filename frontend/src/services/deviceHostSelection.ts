import type { DeviceHostSelectionInput, DeviceHostSelectionFrame } from "../../../contracts/device-host-selection";

export interface DeviceHostSelectionState { state: "idle" | "connecting" | "ready" | "error"; code?: string }
/** User-facing categories are allowlisted. Never show the exception or upstream text. */
export function deviceHostErrorMessageKey(code?: string): string {
  switch (code) {
    case "ENGINE_RESOURCE_SHARING_REQUIRED": return "engines.error.chooseAgain";
    case "ENGINE_DEVICE_HOST_SCOPE_REQUIRED": return "engines.error.deviceHostScope";
    case "PRODUCT_DB_SCHEMA_MISMATCH": return "engines.error.deviceHostDatabase";
    case "CREDENTIAL_INVALID":
    case "AUTHORIZATION_REVOKED":
    case "ENGINE_CREDENTIAL_UNAVAILABLE":
    case "ENGINE_CREDENTIAL_REJECTED":
    case "ENGINE_AUTHENTICATION_FAILED":
    case "PERMISSION_DENIED": return "engines.error.deviceHostRejected";
    case "UNAUTHORIZED":
    case "ENGINE_OWNER_MISMATCH":
    case "ENGINE_DEVICE_AUTHORIZATION_REVOKED": return "engines.error.deviceHostSignIn";
    case "ENGINE_DEVICE_BINDING_CHANGED":
    case "ENGINE_CONTEXT_STALE": return "engines.error.deviceHostChanged";
    case "DEVICE_DISCONNECT_UNCONFIRMED": return "engines.error.deviceDisconnectPending";
    default: return "engines.error.deviceHost";
  }
}

export function canRetryDeviceHostConnection(state: DeviceHostSelectionState): boolean {
  return state.state === "error" && state.code !== "PRODUCT_DB_SCHEMA_MISMATCH"
    && state.code !== "ENGINE_RESOURCE_SHARING_REQUIRED";
}

export interface DeviceHostSelectionTransport {
  open(input: DeviceHostSelectionInput, signal: AbortSignal, frame: (value: DeviceHostSelectionFrame) => void): Promise<void>;
}
/** One controller per window. No stale timer or callback can recreate an old engine selection. */
export function createDeviceHostSelection(transport: DeviceHostSelectionTransport, changed: (state: DeviceHostSelectionState) => void, retryDelayMs = 500) {
  let generation = 0, current: DeviceHostSelectionInput | null = null, controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined, retries = 0;
  let state: DeviceHostSelectionState = { state: "idle" };
  const publish = (next: DeviceHostSelectionState) => { state = next; changed(next); };
  function cancel() { generation++; if (timer) clearTimeout(timer); timer = undefined; controller?.abort(); controller = undefined; }
  function stop() { cancel(); current = null; publish({ state: "idle" }); }
  function select(input: DeviceHostSelectionInput | null) {
    cancel(); current = input ? { ...input } : null; retries = 0;
    if (!current) { publish({ state: "idle" }); return; }
    const ownGeneration = generation, selected = { ...current };
    const isCurrent = () => ownGeneration === generation && current !== null;
    const connect = () => {
      if (!isCurrent()) return;
      const active = new AbortController(); controller = active;
      let terminal = false;
      let retryCode: string | undefined;
      publish({ state: "connecting" });
      void transport.open(selected, active.signal, frame => {
        if (!isCurrent() || controller !== active || active.signal.aborted) return;
        if (frame.state === "error") {
          if (frame.retryable) {
            // The producer can recover and report readiness on this same subscription.
            retryCode = frame.code;
            publish({ state: "error", code: frame.code });
          } else {
            terminal = true;
            active.abort();
            publish({ state: "error", code: frame.code });
          }
          return;
        }
        if (frame.state === "ready") retries = 0;
        publish({ state: frame.state });
      }).then(() => recover(), error => {
        if (!isCurrent() || controller !== active || terminal) return;
        const failure = error as { code?: unknown; retryable?: boolean; status?: number } | null;
        const code = typeof failure?.code === "string" && /^[A-Z][A-Z0-9_]{0,80}$/.test(failure.code) ? failure.code : undefined;
        if (failure?.status === 401 || failure?.status === 403) {
          publish({ state: "error", code: code ?? "ENGINE_DEVICE_AUTHORIZATION_REVOKED" });
          return;
        }
        if (failure?.retryable === false) {
          publish({ state: "error", code: code ?? "DEVICE_UNAVAILABLE" });
          return;
        }
        recover(code);
      });
      function recover(code?: string) {
        if (!isCurrent() || controller !== active || terminal) return;
        active.abort();
        if (retries >= 3) { publish({ state: "error", code: retryCode || code || "DEVICE_UNAVAILABLE" }); return; }
        const delay = retryDelayMs * 2 ** retries++;
        publish({ state: "connecting" }); timer = setTimeout(() => { timer = undefined; connect(); }, delay);
      }
    };
    connect();
  }
  function retry(expected: DeviceHostSelectionInput): boolean {
    if (!canRetryDeviceHostConnection(state) || !current || expected.window_id !== current.window_id
      || expected.connection_id !== current.connection_id || expected.selection_revision !== current.selection_revision) return false;
    select({ ...current });
    return true;
  }
  function readySelection(expected: DeviceHostSelectionInput): Readonly<DeviceHostSelectionInput> | null {
    if (state.state !== "ready" || !controller || controller.signal.aborted || !current
      || current.window_id !== expected.window_id || current.connection_id !== expected.connection_id
      || current.selection_revision !== expected.selection_revision) return null;
    return { ...current };
  }
  return { select, stop, retry, readySelection };
}
