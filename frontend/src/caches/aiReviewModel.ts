/** One preference across conversations. Only Model settings loads the reviewer catalogue. */
import { ref } from "vue";
import { aiReviewModel as api, type AiReviewModelPreference } from "../api";
import { onUserScopeReset, userScopeVersion, assertUserScope } from "../utils/userScope";

export const aiReviewModel = ref<AiReviewModelPreference>({ model_id: null, available: [] });
export const aiReviewModelLoaded = ref(false);
export const aiReviewModelUnavailable = ref(false);
let revision = 0;

/** A refreshed provider list supersedes any earlier request still in flight. */
export async function refreshAiReviewModel(): Promise<void> {
  const version = userScopeVersion();
  const mine = ++revision;
  try {
    const resp = await api.get();
    assertUserScope(version);
    if (mine !== revision) return;
    aiReviewModel.value = resp;
    aiReviewModelLoaded.value = true;
    aiReviewModelUnavailable.value = false;
  } catch {
    if (mine === revision) aiReviewModelUnavailable.value = true;
  }
}

/** Save the choice. The server's answer is the new local state; an error leaves the old choice in place and is rethrown. */
export async function applyAiReviewModel(modelId: string | null): Promise<void> {
  const version = userScopeVersion();
  const mine = ++revision;
  const resp = await api.save({ model_id: modelId });
  assertUserScope(version);
  if (mine !== revision) return;
  aiReviewModel.value = { model_id: resp.model_id ?? null, available: resp.available ?? [] };
  aiReviewModelLoaded.value = true;
  aiReviewModelUnavailable.value = false;
}

onUserScopeReset(() => {
  revision++;
  aiReviewModel.value = { model_id: null, available: [] };
  aiReviewModelLoaded.value = false;
  aiReviewModelUnavailable.value = false;
});
