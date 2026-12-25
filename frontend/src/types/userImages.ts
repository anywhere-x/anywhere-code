import { authedFetch } from "../api";
import { t } from "../composables/useLocale";

export const SUPPORTED_USER_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type SupportedUserImageType = (typeof SUPPORTED_USER_IMAGE_TYPES)[number];

export interface UserImageRequest {
  id: string;
  name: string;
  media_type: SupportedUserImageType;
  data: string;
}

export interface StoredUserImage {
  annotation?: import("./browserAnnotations").BrowserAnnotation;
  /** A retained attachment whose private bytes are unavailable; keep it visible until replaced or removed. */
  restoreError?: string;
  draftRef?: import("../../../contracts/draft-media").DraftImageRef;
  id?: string;
  name?: string;
  media_type?: string;
  data?: string;
  location?: { deviceId: string; path: string };
}

export interface ImageGalleryItem {
  id: string;
  name: string;
  src: string;
  error?: string;
}

export interface PendingUserImage extends StoredUserImage {
  id: string;
  name: string;
  previewUrl: string;
}

export function isSupportedUserImage(file: Pick<File, "type">): file is File & { type: SupportedUserImageType } {
  return SUPPORTED_USER_IMAGE_TYPES.includes(file.type as SupportedUserImageType);
}

const DATA_URL_RE = /^data:([^;,]+);base64,([\s\S]*)$/;

function supportedMediaType(value: string | undefined): SupportedUserImageType | undefined {
  const normalized = value === "image/jpg" ? "image/jpeg" : value;
  return SUPPORTED_USER_IMAGE_TYPES.includes(normalized as SupportedUserImageType)
    ? normalized as SupportedUserImageType
    : undefined;
}

/**让 media_type 与 data URL 前缀一致，避免撤回后再发被引擎拒收。 */
export function alignStoredImageForRequest(
  image: StoredUserImage,
  index = 0,
): UserImageRequest {
  const id = image.id || crypto.randomUUID();
  const name = image.name || `image-${index + 1}`;
  const fallback = supportedMediaType(image.media_type) || "image/png";
  const encoded = image.data || "";
  const match = DATA_URL_RE.exec(encoded);
  if (!match) {
    return { id, name, media_type: fallback, data: encoded };
  }
  const media_type = supportedMediaType(match[1]) || fallback;
  return {
    id,
    name,
    media_type,
    data: `data:${media_type};base64,${match[2]}`,
  };
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string"
      ? resolve(reader.result)
      : reject(new Error(t("userImage.readFailed")));
    reader.onerror = () => reject(reader.error || new Error(t("userImage.readFailed")));
    reader.readAsDataURL(blob);
  });
}

export function storedUserImageSrc(image: StoredUserImage): string {
  if (image.data) return image.data.startsWith("data:")
    ? image.data
    : `data:${image.media_type || "image/png"};base64,${image.data}`;
  if (!image.location?.path) return "";
  const params = new URLSearchParams({
    deviceId: image.location.deviceId || "local",
    path: image.location.path,
  });
  return `/api/files/get?${params.toString()}`;
}

export function toGalleryItems(images: StoredUserImage[]): ImageGalleryItem[] {
  return images.flatMap((image, index) => {
    if (image.annotation) return [];
    const src = storedUserImageSrc(image);
    if (!src && !image.restoreError) return [];
    return [{
      id: image.id || `${image.location?.deviceId || "image"}:${image.location?.path || index}`,
      name: image.name || t("userImage.fallbackName", { n: index + 1 }),
      src,
      ...(image.restoreError ? { error: image.restoreError } : {}),
    }];
  });
}

export async function storedImagesToRequest(
  images: StoredUserImage[],
): Promise<UserImageRequest[]> {
  return Promise.all(images.map(async (image, index) => {
    if (image.data) {
      return alignStoredImageForRequest(image, index);
    }
    const src = storedUserImageSrc(image);
    if (!src) throw new Error(t("userImage.readIndexed", { n: index + 1 }));
    // src 可能是 data: URI（免鉴权）或 /api/files/get URL（需鉴权头）——
    // 统一经 authedFetch，data: 场景多余的头无副作用。
    const response = await authedFetch(src);
    if (!response.ok) throw new Error(t("userImage.readNamed", { name: image.name || index + 1 }));
    const blob = await response.blob();
    const media_type = supportedMediaType(image.media_type)
      || supportedMediaType(blob.type)
      || "image/png";
    const typed = blob.type === media_type
      ? blob
      : new Blob([await blob.arrayBuffer()], { type: media_type });
    return alignStoredImageForRequest(
      { ...image, media_type, data: await readBlobAsDataUrl(typed) },
      index,
    );
  }));
}
