import { computed, ref } from "vue";
import type { StoredUserImage } from "../types/userImages";
import { stripFileLinks } from "../utils/markdownLinks";
import { t } from "./useLocale";

export interface PendingInboxIntent {
  permission?: string;
  model_id?: string;
  model?: string;
  thinking?: string;
  model_config?: {
    provider?: string;
    model?: string;
    api_format?: "chat" | "responses";
    base_url?: string;
    parameters?: Record<string, unknown>;
    extra_body?: Record<string, unknown>;
  };
}

export interface ComposerDraft {
  id: string;
  text: string;
  images: StoredUserImage[];
  metadata?: Record<string, unknown>;
  intent?: PendingInboxIntent;
  /** Whether the model in the local draft came from a manual user choice and is not sent with the request. */
  modelTouched?: boolean;
  thinkingTouched?: boolean;
  origin?: "withdrawn";
  sourceRequestId?: string;
}

export interface ComposerDraftState { drafts: ComposerDraft[]; activeId: string }

export function mergeComposerDraftState(stored: ComposerDraftState, local: ComposerDraftState): ComposerDraftState {
  const retained = local.drafts.filter(draft => draft.text.trim() || draft.images.length || draft.sourceRequestId);
  const identities = new Set(retained.map(draft => draft.sourceRequestId ?? draft.id));
  const drafts = [...stored.drafts.filter(draft => !identities.has(draft.sourceRequestId ?? draft.id)), ...retained];
  if (!drafts.some(draft => draft.id === local.activeId)) {
    const active = local.drafts.find(draft => draft.id === local.activeId);
    if (active) drafts.push(active);
  }
  return { drafts, activeId: drafts.some(draft => draft.id === local.activeId) ? local.activeId : drafts[0].id };
}

export type ComposerIntentSnapshot = PendingInboxIntent;

export interface ActiveComposerSnapshot {
  text: string;
  images: StoredUserImage[];
  intent?: ComposerIntentSnapshot;
  modelTouched?: boolean;
  thinkingTouched?: boolean;
}

function newDraftId(): string {
  return crypto.randomUUID();
}

export function composerDraftLabel(draft: ComposerDraft): string {
  // Strip both file links (current) and @ markers (legacy) from the label, keeping only user-readable text.
  const compact = stripFileLinks(draft.text)
    .replace(/@\w+\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (compact) return compact.slice(0, 18);
  if (draft.images.length === 1) return t("composables.composerDrafts.singleImage");
  if (draft.images.length > 1) return t("composables.composerDrafts.imageCount", { n: draft.images.length });
  return t("composables.composerDrafts.draft");
}

function cloneImages(images: StoredUserImage[]): StoredUserImage[] {
  return images.map((image) => ({
    ...image,
    location: image.location ? { ...image.location } : undefined,
  }));
}

export function useComposerDrafts() {
  const drafts = ref<ComposerDraft[]>([{ id: newDraftId(), text: "", images: [] }]);
  const activeId = ref(drafts.value[0].id);

  const activeDraft = computed(() => {
    return drafts.value.find((draft) => draft.id === activeId.value) || drafts.value[0];
  });
  const showTabs = computed(() => drafts.value.length > 1);
  const tabs = computed(() =>
    drafts.value.map((draft) => ({ id: draft.id, label: composerDraftLabel(draft), origin: draft.origin, imageCount: draft.images.length })),
  );

  function reset(text = "") {
    drafts.value = [{ id: newDraftId(), text, images: [] }];
    activeId.value = drafts.value[0].id;
  }

  function commitActive(snapshot: ActiveComposerSnapshot) {
    const draft = drafts.value.find((item) => item.id === activeId.value);
    if (!draft) return;
    draft.text = snapshot.text;
    draft.images = cloneImages(snapshot.images);
    draft.intent = snapshot.intent;
    draft.modelTouched = snapshot.modelTouched;
    draft.thinkingTouched = snapshot.thinkingTouched;
  }

  function select(id: string, current: ActiveComposerSnapshot) {
    if (id === activeId.value) return;
    commitActive(current);
    if (!drafts.value.some((draft) => draft.id === id)) return;
    activeId.value = id;
  }

  function close(id: string, current: ActiveComposerSnapshot) {
    if (drafts.value.length <= 1) return;
    commitActive(current);
    const index = drafts.value.findIndex((draft) => draft.id === id);
    if (index < 0) return;
    drafts.value.splice(index, 1);
    if (activeId.value === id) {
      activeId.value = drafts.value[Math.min(index, drafts.value.length - 1)].id;
    }
  }

  function closeActiveAfterSend() {
    if (drafts.value.length <= 1) {
      const draft = drafts.value[0];
      draft.text = "";
      draft.images = [];
      draft.intent = undefined;
      draft.metadata = undefined;
      draft.modelTouched = false;
      draft.thinkingTouched = false;
      draft.origin = undefined;
      draft.sourceRequestId = undefined;
      return;
    }
    const index = drafts.value.findIndex((draft) => draft.id === activeId.value);
    drafts.value.splice(index < 0 ? 0 : index, 1);
    activeId.value = drafts.value[Math.min(Math.max(index, 0), drafts.value.length - 1)].id;
  }

  function add(current: ActiveComposerSnapshot, recovered?: Pick<ComposerDraft, "text" | "images" | "origin" | "sourceRequestId" | "metadata">) {
    commitActive(current);
    if (recovered?.sourceRequestId) {
      const existing = drafts.value.find(draft => draft.sourceRequestId === recovered.sourceRequestId);
      if (existing) { activeId.value = existing.id; return; }
    }
    const active = activeDraft.value;
    const reuse = !active.text.trim() && active.images.length === 0 && !active.sourceRequestId;
    const draft: ComposerDraft = { id: reuse && !recovered ? active.id : newDraftId(), text: "",
      ...recovered, images: cloneImages(recovered?.images ?? []) };
    if (reuse) drafts.value.splice(drafts.value.indexOf(active), 1, draft);
    else drafts.value.push(draft);
    activeId.value = draft.id;
  }

  function snapshotState(): ComposerDraftState {
    return { drafts: drafts.value.map((draft) => ({ ...draft, images: cloneImages(draft.images), intent: draft.intent ? { ...draft.intent } : undefined })), activeId: activeId.value };
  }

  function restoreState(state: ReturnType<typeof snapshotState>) {
    drafts.value = state.drafts.map((draft) => ({ ...draft, images: cloneImages(draft.images), intent: draft.intent ? { ...draft.intent } : undefined }));
    activeId.value = state.activeId;
  }

  return {
    drafts,
    activeId,
    activeDraft,
    showTabs,
    tabs,
    reset,
    snapshotState,
    add,
    restoreState,
    commitActive,
    select,
    close,
    closeActiveAfterSend,
  };
}
