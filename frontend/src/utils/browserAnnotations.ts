import type { BrowserAnnotation, BrowserAnnotationInput } from "../types/browserAnnotations";
import type { StoredUserImage } from "../types/userImages";
import type { MessageItem, SessionImageInput } from "../api";
import { annotationTokenRefs, encodeAnnotationToken } from "./annotationToken";
import { appendElementDescriptorSource } from "./elementDescriptor";
import type { AnnotationTokenPayload } from "../types/browserAnnotations";

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
/** Build a pending browser-pick token from the picker payload (still UUID-bound pre-send). */
export const annotationToken = (input: { id: string; descriptor: string; comment: string }): string => {
  if (!UUID.test(input.id)) throw new Error("Invalid annotation identity");
  return encodeAnnotationToken({ kind: "browserPending", uuid: input.id, descriptor: input.descriptor, comment: input.comment });
};
/** UUIDs of pending browser picks still referenced in the text (screenshot retention). */
export function pendingBrowserIds(text: string): Set<string> {
  return new Set(annotationTokenRefs(text)
    .filter((ref): ref is typeof ref & { payload: { kind: "browserPending"; uuid: string } } => ref.payload.kind === "browserPending")
    .map(ref => ref.payload.uuid));
}
const bounded = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;
/** Untrusted product metadata is parsed into a fresh whitelist object; it grants no authority. */
export function parseAnnotation(value: unknown): BrowserAnnotation | undefined {
  if (!value || typeof value !== "object") return;
  const v = value as Record<string, unknown>, s = v.source as Record<string, unknown> | undefined;
  if (typeof v.id !== "string" || !UUID.test(v.id) || typeof v.imageId !== "string" || !UUID.test(v.imageId)
    || !s || !bounded(s.tabId, 512) || !s.tabId || !bounded(s.url, 16384)
    || !Number.isSafeInteger(s.generation) || (s.generation as number) < 0
    || !bounded(v.descriptor, 4096) || !bounded(v.comment, 16384)) return;
  return { id: v.id, imageId: v.imageId, source: { tabId: s.tabId, url: s.url, generation: s.generation as number },
    descriptor: v.descriptor, comment: v.comment };
}
export function annotationFromInput(input: BrowserAnnotationInput): StoredUserImage {
  const annotation = parseAnnotation(input);
  if (!annotation || input.image.id !== annotation.imageId || !["image/png", "image/jpeg"].includes(input.image.media_type)) throw new Error("Invalid browser annotation");
  decodeImageBytes(input.image);
  return { ...input.image, annotation };
}
export function retainAnnotationImages(text: string, images: StoredUserImage[]): StoredUserImage[] {
  const ids = pendingBrowserIds(text);
  // Sent messages replay as #imgN tokens; ordinary attachments always stay. A synthetic annotation
  // image (id "token:<n>:<basename>") is retained while its ordinal token survives.
  const ordinals = new Set(annotationTokenRefs(text)
    .filter((ref): ref is typeof ref & { payload: { kind: "browserImage"; ordinal: number } } => ref.payload.kind === "browserImage")
    .map(ref => ref.payload.ordinal));
  return images.filter(image => !image.annotation
    || ids.has(image.annotation.id)
    || (image.annotation.id.startsWith("token:") && ordinals.has(Number(image.annotation.id.split(":")[1]) + 1)));
}
/** Strict decoding before posting prevents backend filtering from silently shifting image ordinals. */
export function decodeImageBytes(image: Pick<SessionImageInput, "data" | "media_type">): Uint8Array {
  let raw = image.data;
  if (raw.startsWith("data:")) {
    const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([\s\S]*)$/.exec(raw);
    if (!m || m[1] !== image.media_type) throw new Error("Invalid image data URL");
    raw = m[2];
  }
  if (!raw || raw.length > 28_000_000 || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) throw new Error("Invalid image attachment");
  let decoded: string;
  try { decoded = atob(raw); } catch { throw new Error("Invalid image attachment"); }
  const bytes = Uint8Array.from(decoded, c => c.charCodeAt(0));
  const valid = image.media_type === "image/png" ? bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((b,i) => bytes[i] === b)
    : image.media_type === "image/jpeg" ? bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      : image.media_type === "image/gif" ? /^GIF8[79]a/.test(decoded)
        : image.media_type === "image/webp" && decoded.startsWith("RIFF") && decoded.slice(8,12) === "WEBP";
  if (!valid || bytes.length > 20 * 1024 * 1024) throw new Error("Invalid image attachment");
  return bytes;
}
// JSON escapes keep arbitrary user comments/source from creating our token or role delimiters.
const userJson = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/@/g, "\\u0040").replace(/\[/g, "\\u005b").replace(/\]/g, "\\u005d");
/** Model-readable association line for one annotation (element targets inline the full @element token). */
export async function prepareAnnotationRequest(snapshot: { sourceText: string; content: string; metadata?: Record<string, unknown>; images: StoredUserImage[] }, images: SessionImageInput[]): Promise<{ content: string; metadata?: Record<string, unknown>; images: SessionImageInput[] }> {
  const metadata = snapshot.metadata;
  const refs = annotationTokenRefs(snapshot.sourceText);
  if (!refs.length) return { content: snapshot.content, ...(metadata && Object.keys(metadata).length ? { metadata } : {}), images };

  // Pending browser picks rewrite into self-describing #imgN tokens bound to the final array.
  const pendingRefs = refs.filter(ref => ref.payload.kind === "browserPending");
  if (pendingRefs.length) {
    if (images.length !== snapshot.images.length || images.length > 10) throw new Error("Image attachment preparation changed attachment order or exceeded limits");
    let total = 0;
    const imageIds = new Set<string>();
    for (const [index, image] of images.entries()) {
      if (snapshot.images[index].id && image.id !== snapshot.images[index].id) throw new Error("Image attachment preparation changed attachment identity");
      if (image.id && imageIds.has(image.id)) throw new Error("Duplicate image attachment identity");
      if (image.id) imageIds.add(image.id);
      total += decodeImageBytes(image).length;
    }
    if (total > 50 * 1024 * 1024) throw new Error("Image attachments exceed the total size limit");
    // Rewrite sourceText and content in lockstep: every pending token becomes #imgN.
    let rewrittenSource = snapshot.sourceText, rewrittenContent = snapshot.content;
    const seen = new Set<string>();
    for (const ref of pendingRefs) {
      const payload = ref.payload as { kind: "browserPending"; uuid: string };
      if (seen.has(payload.uuid)) continue;
      seen.add(payload.uuid);
      const matches = snapshot.images.map((image, index) => ({ image, index })).filter(({ image }) => image.annotation?.id === payload.uuid);
      if (matches.length !== 1) throw new Error("Annotation screenshot is missing. Remove the tag or capture it again.");
      const { image, index } = matches[0], a = parseAnnotation(image.annotation);
      if (!a || image.id !== a.imageId || images[index].id !== image.id || !["image/png", "image/jpeg"].includes(images[index].media_type)) throw new Error("Annotation screenshot binding is invalid");
      const sent = encodeAnnotationToken({ kind: "browserImage", ordinal: index + 1, descriptor: appendElementDescriptorSource(a.descriptor, a.source), comment: a.comment });
      rewrittenSource = rewrittenSource.split(ref.raw).join(sent);
      rewrittenContent = rewrittenContent.split(ref.raw).join(sent);
    }
    const description = annotationTokenRefs(rewrittenSource)
      .filter(ref => ref.payload.kind === "browserImage" || ref.payload.kind === "conversation")
      .map(ref => tokenDescription(ref.payload, ref.raw)).join("\n");
    return { content: description ? `${rewrittenContent}\n\n${description}` : rewrittenContent,
      ...(metadata && Object.keys(metadata).length ? { metadata } : {}), images };
  }

  const description = refs
    .filter(ref => ref.payload.kind === "browserImage" || ref.payload.kind === "conversation")
    .map(ref => tokenDescription(ref.payload, ref.raw)).join("\n");
  return { content: description ? `${snapshot.content}\n\n${description}` : snapshot.content,
    ...(metadata && Object.keys(metadata).length ? { metadata } : {}), images };
}

/** Model-readable association line for one self-describing token. */
function tokenDescription(payload: import("../types/browserAnnotations").AnnotationTokenPayload, raw: string): string {
  if (payload.kind === "conversation") {
    return `Comment (user-provided): target=assistant reply by agent ${payload.agentId}. User selected text JSON: ${userJson({ text: payload.text })}. User comment JSON: ${userJson({ comment: payload.comment })}`;
  }
  if (payload.kind === "browserImage") {
    return `Browser comment (user-provided): element reference ${raw} (resolve by the @element rules); screenshot is image attachment #${payload.ordinal} in this message. User comment JSON: ${userJson({ comment: payload.comment })}`;
  }
  return "";
}

/** Screenshots bound by #imgN tokens; descriptor/comment ride the token itself. */
export function messageAnnotationImages(msg: MessageItem): StoredUserImage[] {
  const tokenByOrdinal = new Map<number, Extract<AnnotationTokenPayload, { kind: "browserImage" }>>();
  for (const ref of annotationTokenRefs(msg.blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n"))) {
    if (ref.payload.kind === "browserImage") tokenByOrdinal.set(ref.payload.ordinal, ref.payload);
  }
  let index = 0;
  return msg.blocks.flatMap(block => {
    if (block.type !== "file" || !block.mime_type?.startsWith("image/")) return [];
    const ordinal = index++, path = block.path || block.location?.path;
    if (!path) return [];
    const token = tokenByOrdinal.get(ordinal + 1);
    const deviceId = block.location?.deviceId || "local";
    const basename = path.split(/[\\/]/).pop()!;
    const id = `token:${ordinal}:${basename}`;
    const annotation: BrowserAnnotation | undefined = token
      ? { kind: "browserElement", id, imageId: id, source: { tabId: "", url: "", generation: 0 }, descriptor: token.descriptor, comment: token.comment }
      : undefined;
    return [{ id, name: block.filename || block.location?.filename || basename, media_type: block.mime_type, location: { deviceId, path }, ...(annotation ? { annotation } : {}) }];
  });
}

/**
 * The blocks a user message shows as text: image attachments are left out. They are displayed
 * by the gallery (ordinary images) or by their annotation tag's hover (a `#imgN` screenshot), so
 * rendering them in the body as well would repeat them as a file link. A file the user `@`-referenced
 * is Markdown inside a text block, not a file block, and is unaffected. The same rule already
 * governs the edit refill (`userMessageEditDraft`) and the withdrawn draft (`fileBlocksOf`).
 */
export function messageBodyBlocks(msg: MessageItem): MessageItem["blocks"] {
  return msg.blocks.filter(block => !(block.type === "file" && block.mime_type?.startsWith("image/")));
}
/** User-facing source is separate from the model's attachment association explanation. */
export function annotationDisplayMessage(msg: MessageItem): MessageItem {
  // Self-describing tokens: strip the trailing association block the send chain appended.
  const text = msg.blocks.find(block => block.type === "text")?.text;
  if (text?.includes("\n\nBrowser comment (user-provided):") || text?.includes("\n\nComment (user-provided):")) {
    const source = text.slice(0, Math.max(text.indexOf("\n\nBrowser comment (user-provided):"), text.indexOf("\n\nComment (user-provided):")));
    return { ...msg, blocks: msg.blocks.map(block => block.type === "text" && block.text === text ? { type: "text", text: source } : block) };
  }
  return msg;
}
