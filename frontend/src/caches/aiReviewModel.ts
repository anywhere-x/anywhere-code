/**
 * The account's AI approval model (settings KV `ai_review_model`, chosen in the permission picker).
 *
 * A module-level ref singleton, like the browser master switch: the permission picker in every composer (home,
 * session, side chat) reads one account choice. `model_id: null` is the default — the session's selected model
 * reviews. Fetched when App starts and whenever a picker opens before the fetch has landed; after a change the
 * local state is replaced by the server's answer so the options and the choice never disagree.
 */
import { ref } from "vue";
import { aiReviewModel as api, type AiReviewModelPreference } from "../api";
import { onUserScopeReset, userScopeVersion, assertUserScope } from "../utils/userScope";

export const aiReviewModel = ref<AiReviewModelPreference>({ model_id: null, available: [] });
export const aiReviewModelLoaded = ref(false);
export const aiReviewModelUnavailable = ref(false);
let pending: Promise<void> | null = null;
let revision = 0;

/** One in-flight fetch at a time; a failed fetch is shown as "unavailable" rather than as "no model chosen". */
export function refreshAiReviewModel(): Promise<void> {
  if (pending) return pending;
  const version = userScopeVersion();
  const mine = ++revision;
  pending = (async () => {
    try {
      const resp = await api.get();
      assertUserScope(version);
      if (mine !== revision) return;
      aiReviewModel.value = { model_id: resp.model_id ?? null, available: resp.available ?? [] };
      aiReviewModelLoaded.value = true;
      aiReviewModelUnavailable.value = false;
    } catch {
      if (mine !== revision) return;
      aiReviewModelUnavailable.value = true;
    } finally {
      pending = null;
    }
  })();
  return pending;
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
  pending = null;
  aiReviewModel.value = { model_id: null, available: [] };
  aiReviewModelLoaded.value = false;
  aiReviewModelUnavailable.value = false;
});
