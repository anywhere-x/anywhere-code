import { computed, type InjectionKey, type Ref } from "vue";

/** Resource lookup scope owned by the component's agent, including standalone render roots. */
export interface ReferenceContext {
  deviceId: string;
  workspace: string;
}

export type ReferenceContextRef = Readonly<Ref<ReferenceContext | undefined>>;

/** Pass the reactive scope explicitly; missing context must not resolve through the active session. */
export const REFERENCE_CONTEXT_KEY: InjectionKey<ReferenceContextRef> = Symbol("reference-context");

/** Keep the scope stable while session updates publish fresh records for the same device and directory. */
export function useReferenceContext(
  getDeviceId: () => string | undefined,
  getWorkspace: () => string | undefined,
): ReferenceContextRef {
  return computed<ReferenceContext | undefined>(previous => {
    const deviceId = getDeviceId();
    const workspace = getWorkspace();
    if (!deviceId || !workspace) return undefined;
    if (previous?.deviceId === deviceId && previous.workspace === workspace) return previous;
    return { deviceId, workspace };
  });
}
