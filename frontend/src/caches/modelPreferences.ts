import { ref } from "vue";
import { aiReviewModel, sessionTitleModel, type ModelPreference } from "../api";
import { onUserScopeReset, userScopeVersion, assertUserScope } from "../utils/userScope";

function createModelPreference(api: typeof aiReviewModel) {
  const preference = ref<ModelPreference>({ model_id: null, available: [] });
  const loaded = ref(false);
  const unavailable = ref(false);
  let revision = 0;

  /** A refreshed provider list supersedes any earlier request still in flight. */
  async function refresh(): Promise<void> {
    const version = userScopeVersion();
    const mine = ++revision;
    try {
      const resp = await api.get();
      assertUserScope(version);
      if (mine !== revision) return;
      preference.value = resp;
      loaded.value = true;
      unavailable.value = false;
    } catch {
      if (mine === revision) unavailable.value = true;
    }
  }

  /** Save the choice. The server's answer is the new local state; an error leaves the old choice in place and is rethrown. */
  async function apply(modelId: string | null): Promise<void> {
    const version = userScopeVersion();
    const mine = ++revision;
    const resp = await api.save({ model_id: modelId });
    assertUserScope(version);
    if (mine !== revision) return;
    preference.value = { model_id: resp.model_id ?? null, available: resp.available ?? [] };
    loaded.value = true;
    unavailable.value = false;
  }

  onUserScopeReset(() => {
    revision++;
    preference.value = { model_id: null, available: [] };
    loaded.value = false;
    unavailable.value = false;
  });
  return { preference, loaded, unavailable, refresh, apply };
}

export const modelPreferences = {
  review: createModelPreference(aiReviewModel),
  title: createModelPreference(sessionTitleModel),
};
