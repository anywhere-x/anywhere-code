import type { ReferenceContext } from "../composables/referenceContext";
import { storedImagesToRequest, storedUserImageSrc, type StoredUserImage } from "../types/userImages";
import { parseAnnotation } from "./browserAnnotations";
import { t } from "../composables/useLocale";
import { skillCandidatesCache } from "../caches/resources";
import { currentEngineNamespaceKey, onEngineSelectionChange } from "../services/engineSelection";
import { userScopeVersion, onUserScopeReset } from "./userScope";
import { type AtomicToken } from "./editorParser";
import { elementChipLabel, splitElementDescriptorSource } from "./elementDescriptor";
import { hideElementPopover, showAsyncChipPopover, showChipPopover, type ChipPopoverDetail } from "./elementPopover";

onEngineSelectionChange(() => hideElementPopover());
onUserScopeReset(() => hideElementPopover());

/** Resolve semantic reference attributes, shared by CodeMirror and every Markdown surface. */
export function referenceDetail(token: AtomicToken, images: readonly StoredUserImage[] = []): ChipPopoverDetail {
  const block = token.block;
  if (block.type === "annotation") {
    const payload = block.payload;
    if (payload.kind === "conversation") {
      return {
        title: t("chat.annotation.messageTextLabel"),
        body: payload.text,
        meta: `${t("chat.annotation.messageTextSource", { agent: payload.agentId })}\n${payload.comment ? `${t("chat.annotation.messageTextComment")}\n${payload.comment}` : t("chat.annotation.messageTextNoComment")}`,
      };
    }
    const uuid = payload.kind === "browserPending" ? payload.uuid : null;
    const image = uuid ? images.find(image => image.annotation?.id === uuid) : undefined;
    // Sent (#imgN) tokens carry descriptor/comment themselves; the image only supplies bytes/source.
    if (payload.kind === "browserImage") {
      const a2 = parseAnnotation(image?.annotation);
      const parsedDescriptor = splitElementDescriptorSource(payload.descriptor);
      const source = parsedDescriptor.source ?? image?.annotation?.source ?? { tabId: "", url: "", generation: 0 };
      const detail = a2 ?? { comment: payload.comment, descriptor: parsedDescriptor.base, source, digest: "", attachmentIndex: payload.ordinal - 1, mediaType: undefined as never };
      return {
        title: t("chat.annotation.label"),
        body: `${detail.comment}\n\n${detail.descriptor}`,
        meta: detail.source.url || detail.source.tabId || detail.source.generation
          ? `tabId=${detail.source.tabId}\ngeneration=${detail.source.generation}\n${detail.source.url}${image?.restoreError ? `\n${image.restoreError}` : ""}`
          : image?.restoreError ?? "",
        imageSrc: image?.data ? storedUserImageSrc(image) : undefined,
      };
    }
    const a = parseAnnotation(image?.annotation);
    return a ? {
      title: t("chat.annotation.label"),
      body: `${a.comment}\n\n${a.descriptor}`,
      meta: `tabId=${a.source.tabId}\ngeneration=${a.source.generation}\n${a.source.url}${image?.restoreError ? `\n${image.restoreError}` : ""}`,
      imageSrc: image?.data ? storedUserImageSrc(image) : undefined,
    } : { title: t("chat.annotation.label"), body: t("chat.annotation.missing") };
  }
  if (block.type === "skill") return { title: t("chat.editor.chipSkill") };
  if (block.type === "command") return {
    title: t("chat.message.compactLabel"), body: t("chat.editor.compactCommandDescription"), meta: t("chat.editor.chipCommand"),
  };
  if (block.type === "element") {
    const parsed = splitElementDescriptorSource(block.descriptor);
    const body = parsed.source
      ? `${parsed.base}\nsource: tabId=${parsed.source.tabId} generation=${parsed.source.generation} url=${parsed.source.url}`
      : block.descriptor;
    return { title: elementChipLabel(block.descriptor), body, meta: t("chat.editor.chipBrowserElement") };
  }
  const location = block.location;
  const meta = t("chat.reference.location", { device: location.deviceId, path: location.path });
  if (block.type === "file") return { title: location.filename, body: meta, meta: t("chat.editor.chipFile") };
  const range = block.range;
  return {
    title: location.filename,
    body: block.text ?? (range ? t("chat.editor.contentRefRange", {
      path: location.path, startLine: range.startLine, startCol: range.startCol,
      endLine: range.endLine ?? range.startLine, endCol: range.endCol ?? 0,
    }) : undefined),
    meta,
  };
}

export function showReferenceDetails(
  anchor: HTMLElement,
  token: AtomicToken,
  getContext: () => ReferenceContext | undefined,
  owner?: object,
  images: readonly StoredUserImage[] = [],
): void {
  if (token.block.type === "annotation") {
    const payload = token.block.payload;
    if (payload.kind === "conversation") {
      const initial = referenceDetail(token, images);
      showChipPopover(anchor, initial.title, initial.body, owner, initial.meta);
      return;
    }
    const uuid = payload.kind === "browserPending" ? payload.uuid : "";
    const image = payload.kind === "browserImage"
      ? images[payload.ordinal - 1]
      : uuid ? images.find(image => image.annotation?.id === uuid) : undefined;
    const initial = referenceDetail(token, images);
    if (!image || image.data || image.restoreError || !image.location) {
      showChipPopover(anchor, initial.title, initial.body, owner, initial.meta, initial.imageSrc);
      return;
    }
    const scope = userScopeVersion(), namespace = currentEngineNamespaceKey();
    showAsyncChipPopover(anchor, initial, async () => {
      try {
        const [loaded] = await storedImagesToRequest([image]);
        if (scope !== userScopeVersion() || namespace !== currentEngineNamespaceKey()) return;
        return { ...initial, imageSrc: storedUserImageSrc(loaded) };
      } catch {
        return { ...initial, meta: `${initial.meta ?? ""}\n${t("chat.annotation.missing")}` };
      }
    }, owner);
    return;
  }
  const initial = referenceDetail(token);
  if (token.block.type !== "skill") {
    showChipPopover(anchor, initial.title, initial.body, owner, initial.meta);
    return;
  }
  const context = getContext();
  if (!context?.deviceId) {
    showChipPopover(anchor, initial.title, undefined, owner);
    return;
  }
  const namespace = currentEngineNamespaceKey(), scope = userScopeVersion();
  const contextKey = JSON.stringify(context);
  const isCurrent = () => namespace === currentEngineNamespaceKey() && scope === userScopeVersion()
    && contextKey === JSON.stringify(getContext());
  const cache = skillCandidatesCache(context.workspace, context.deviceId);
  const name = token.block.name;
  const fromItems = (items: typeof cache.items.value): ChipPopoverDetail => {
    const skill = items.find(item => item.name === name);
    if (!skill) return initial;
    return { title: t(skill.scope === "project" ? "chat.reference.projectSkill" : "chat.reference.globalSkill") };
  };
  const cached = cache.items.value.some(item => item.name === name);
  showAsyncChipPopover(anchor, cached ? fromItems(cache.items.value) : initial, async () => {
    try {
      const items = await cache.get();
      return isCurrent() ? fromItems(items) : undefined;
    } catch {
      return isCurrent() ? initial : undefined;
    }
  }, owner);
}
