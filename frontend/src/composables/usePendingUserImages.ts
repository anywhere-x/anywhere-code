import { computed, onBeforeUnmount, ref, watch } from "vue";
import type { PendingUserImage, StoredUserImage, UserImageRequest } from "../types/userImages";
import type { BrowserAnnotationInput } from "../types/browserAnnotations";
import { annotationFromInput } from "../utils/browserAnnotations";
import { isSupportedUserImage, storedUserImageSrc } from "../types/userImages";
import { onUserScopeReset, userScopeVersion } from "../utils/userScope";
import { t } from "./useLocale";

const MAX_IMAGE_COUNT = 10;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

/**
 * Over-limit hint (resolved on every call, so it follows the active language). Format filtering
 * already happens at the paste split (only allowlisted bitmaps get here), so a rejection can only
 * come from count or size.
 */
export function imageLimitHint(): string {
  return t("composables.pendingImages.limitHint", {
    count: MAX_IMAGE_COUNT,
    single: MAX_IMAGE_BYTES / (1024 * 1024),
    total: MAX_TOTAL_BYTES / (1024 * 1024),
  });
}

/**
 * Value form of {@link imageLimitHint} kept for call sites that import it directly.
 *
 * It is resolved once at module load, so it does **not** follow a language switch made later in
 * the session; new code should call `imageLimitHint()` instead.
 */
export const IMAGE_LIMIT_HINT = imageLimitHint();

function readAsDataUrl(file: File, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error(t("common.imageReadFailed")));
    };
    const abort = () => {
      finish(new DOMException("Image import cancelled", "AbortError"));
      reader.abort();
    };
    reader.onload = () => finish();
    reader.onerror = () => finish(reader.error || new Error(t("common.imageReadFailed")));
    reader.onabort = () => finish(new DOMException("Image import cancelled", "AbortError"));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    try { reader.readAsDataURL(file); } catch (error) { finish(error); }
  });
}

function revokePreview(url: string | undefined) {
  if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
}

function imageBytes(image: StoredUserImage): number {
  if (!image.data) return 0;
  const base64 = image.data.replace(/^data:[^,]*,/, "");
  return Math.max(0, Math.floor(base64.length * 3 / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0));
}

/** owner is explicitly declared by the page as the session/draft identity; it must never be inferred from image content or file names. */
export function usePendingUserImages(owner?: () => string) {
  const images = ref<PendingUserImage[]>([]);
  const hasImages = computed(() => images.value.length > 0);
  const imports = new Map<symbol, { count: number; bytes: number; controller: AbortController }>();
  let generation = 0;
  let alive = true;

  function cancelImports(): void {
    generation++;
    for (const batch of imports.values()) batch.controller.abort();
    imports.clear();
  }
  // Cancel in-flight reads synchronously; the existing images are still handed to the page to save/restore the original draft.
  const stopOwner = owner ? watch(owner, cancelImports, { flush: "sync" }) : undefined;
  const stopScope = onUserScopeReset(clear);

  async function addFiles(files: readonly File[]): Promise<{ added: number; rejected: number; cancelled: boolean }> {
    const originalGeneration = generation, scope = userScopeVersion(), originalOwner = owner?.();
    const isCurrent = () => alive && originalGeneration === generation && scope === userScopeVersion() && originalOwner === owner?.();
    const cancelled = { added: 0, rejected: 0, cancelled: true };
    if (!isCurrent()) return cancelled;
    const reserved = [...imports.values()];
    const available = Math.max(0, MAX_IMAGE_COUNT - images.value.length - reserved.reduce((sum, batch) => sum + batch.count, 0));
    const currentBytes = images.value.reduce((sum, image) => sum + imageBytes(image), 0)
      + reserved.reduce((sum, batch) => sum + batch.bytes, 0);
    let acceptedBytes = 0;
    let acceptedCount = 0;
    const accepted = files.filter((file) => {
      if (acceptedCount >= available) return false;
      if (!isSupportedUserImage(file) || file.size > MAX_IMAGE_BYTES) return false;
      if (currentBytes + acceptedBytes + file.size > MAX_TOTAL_BYTES) return false;
      acceptedBytes += file.size;
      acceptedCount++;
      return true;
    });
    const rejected = files.length - accepted.length;
    const key = Symbol(), controller = new AbortController();
    imports.set(key, { count: accepted.length, bytes: acceptedBytes, controller });
    const additions: PendingUserImage[] = [];
    try {
      const contents = await Promise.all(accepted.map((file) => readAsDataUrl(file, controller.signal)));
      if (!isCurrent()) return cancelled;
      for (const [index, file] of accepted.entries()) additions.push({
        id: crypto.randomUUID(), name: file.name || "clipboard-image",
        media_type: file.type as PendingUserImage["media_type"], data: contents[index],
        previewUrl: URL.createObjectURL(file),
      });
      if (additions.length) images.value = [...images.value, ...additions];
      return { added: additions.length, rejected, cancelled: false };
    } catch (error) {
      controller.abort();
      for (const image of additions) revokePreview(image.previewUrl);
      if (!isCurrent()) return cancelled;
      throw error;
    } finally { imports.delete(key); }
  }

  function remove(id: string): void {
    const target = images.value.find((image) => image.id === id);
    if (target) revokePreview(target.previewUrl);
    images.value = images.value.filter((image) => image.id !== id);
  }

  function snapshot(): StoredUserImage[] {
    return images.value.map(({ previewUrl: _previewUrl, ...image }) => ({
      ...image,
      location: image.location ? { ...image.location } : undefined,
    }));
  }

  function replace(next: StoredUserImage[]): void {
    cancelImports();
    for (const image of images.value) revokePreview(image.previewUrl);
    images.value = next.map((image, index) => {
      const id = image.id || `${image.location?.deviceId || "image"}:${image.location?.path || index}`;
      const src = storedUserImageSrc(image);
      return {
        ...image,
        id,
        name: image.name || t("composables.pendingImages.untitledName", { n: index + 1 }),
        previewUrl: image.data ? src : (src || ""),
      };
    }).filter((image) => image.previewUrl || image.restoreError);
  }

  function clear(): void {
    cancelImports();
    for (const image of images.value) revokePreview(image.previewUrl);
    images.value = [];
  }

  function requestImages(): UserImageRequest[] {
    return images.value.flatMap((image) => {
      if (!image.data) return [];
      return [{
        id: image.id || crypto.randomUUID(),
        name: image.name || "image",
        media_type: (image.media_type || "image/png") as UserImageRequest["media_type"],
        data: image.data,
      }];
    });
  }

  onBeforeUnmount(() => {
    alive = false;
    clear();
    stopOwner?.();
    stopScope();
  });

  function addAnnotation(input: BrowserAnnotationInput): void {
    const image = annotationFromInput(input);
    if (images.value.some(image => image.id === input.imageId || image.annotation?.id === input.id)) throw new Error("Duplicate annotation identity");
    const reserved = [...imports.values()];
    if (images.value.length + reserved.reduce((sum, batch) => sum + batch.count, 0) >= MAX_IMAGE_COUNT
      || imageBytes(image) > MAX_IMAGE_BYTES
      || images.value.reduce((sum, image) => sum + imageBytes(image), 0) + reserved.reduce((sum, batch) => sum + batch.bytes, 0) + imageBytes(image) > MAX_TOTAL_BYTES) throw new Error(imageLimitHint());
    images.value = [...images.value, { ...image, id: input.imageId, name: input.image.name, previewUrl: storedUserImageSrc(image) }];
  }

  return { images, hasImages, addFiles, addAnnotation, remove, clear, replace, snapshot, requestImages };
}
