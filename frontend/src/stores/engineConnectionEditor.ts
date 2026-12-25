import { reactive, shallowRef, watch } from "vue";
import type { CreateEngineConnectionInput, EditEngineConnectionInput, EngineConnectionCandidateInput, EngineConnectionDTO, EngineConnectionTestDTO, StoredEngineConnectionTestInput } from "../../../contracts/engine-connections";
import {
  createEngineConnectionDraft, engineConnectionPayload, EngineConnectionDraftError,
  type EngineConnectionDraft, type EngineConnectionField,
} from "../utils/engineConnections";
import { engineDirectoryError, type EngineDirectoryError } from "./engineDirectory";

type EngineConnectionEditorError = EngineDirectoryError & { field?: EngineConnectionField };

function editorError(error: unknown): EngineConnectionEditorError {
  if (error instanceof EngineConnectionDraftError) return { code: error.code, field: error.field, retryable: false };
  const result = engineDirectoryError(error);
  switch (result.code) {
    case "ENGINE_ENDPOINT_INVALID": return { ...result, field: "endpoint" };
    case "ENGINE_PRIVATE_KEY_REQUIRED": return { ...result, field: "privateKeyPEM" };
    default: return result;
  }
}

export interface EngineConnectionEditorAPI {
  create(input: CreateEngineConnectionInput): Promise<EngineConnectionDTO>;
  edit(connectionId: string, input: EditEngineConnectionInput): Promise<EngineConnectionDTO>;
  test(input: EngineConnectionCandidateInput): Promise<EngineConnectionTestDTO>;
  testStored(connectionId: string, input: StoredEngineConnectionTestInput): Promise<EngineConnectionTestDTO>;
}
/** Asynchronous form state. Secret drafts are memory-only and every editor lifetime has its own response fence. */
export function createEngineConnectionEditor(api: EngineConnectionEditorAPI) {
  const draft = shallowRef<EngineConnectionDraft | null>(null);
  const busy = shallowRef<"test" | "save" | null>(null);
  const error = shallowRef<EngineConnectionEditorError | null>(null);
  const testResult = shallowRef<Readonly<EngineConnectionTestDTO> | null>(null);
  let generation = 0;
  let fieldsRevision = 0;
  let stopWatch: (() => void) | undefined;
  function close() {
    generation++; stopWatch?.(); stopWatch = undefined;
    draft.value?.clear(); draft.value = null; busy.value = null; error.value = null; testResult.value = null;
  }
  function open(connection?: EngineConnectionDTO) {
    close();
    const value = reactive(createEngineConnectionDraft(connection)); draft.value = value;
    stopWatch = watch(() => ({
      name: value.name, endpoint: value.endpoint, productId: value.productId,
      privateKeyPEM: value.privateKeyPEM, replaceKey: value.replaceKey,
    }), (next, previous) => {
      fieldsRevision++;
      testResult.value = null;
      const field = error.value?.field;
      if (!field || next[field] !== previous[field]
        || (field === "privateKeyPEM" && next.replaceKey !== previous.replaceKey)) error.value = null;
    }, { flush: "sync" });
    return value;
  }
  async function run(operation: "test" | "save"): Promise<EngineConnectionDTO | null> {
    const candidate = draft.value;
    if (!candidate || busy.value) return null;
    const epoch = generation; const revision = fieldsRevision;
    const matches = () => generation === epoch && candidate === draft.value;
    busy.value = operation; error.value = null; testResult.value = null;
    try {
      const input = engineConnectionPayload(candidate);
      if (operation === "test") {
        const result = candidate.original
          ? await api.testStored(candidate.original.connection_id, input as StoredEngineConnectionTestInput)
          : await api.test(input as EngineConnectionCandidateInput);
        if (matches() && fieldsRevision === revision) testResult.value = Object.freeze({ ...result });
        return null;
      }
      const saved = candidate.original
        ? await api.edit(candidate.original.connection_id, input as StoredEngineConnectionTestInput)
        : await api.create(input as EngineConnectionCandidateInput);
      if (!matches() || fieldsRevision !== revision) return null;
      close();
      return saved;
    } catch (e) {
      if (matches() && fieldsRevision === revision) error.value = editorError(e);
      return null;
    } finally {
      if (matches()) busy.value = null;
    }
  }
  return {
    draft, busy, error, testResult, open, close,
    test: () => run("test"),
    save: () => run("save"),
  };
}
