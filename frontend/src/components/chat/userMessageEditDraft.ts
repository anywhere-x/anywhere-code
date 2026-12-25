import type { MessageItem } from "../../api";
import type { StoredUserImage } from "../../types/userImages";
import { annotationDisplayMessage, messageAnnotationImages } from "../../utils/browserAnnotations";
import { userMessageToEditorText } from "./messageView";

/** Refill inline references and private image attachments, preserving annotation UUIDs and occurrences.
 * Locations are read with the existing authenticated image preparation before resend. */
export function userMessageEditDraft(msg: MessageItem): { text: string; images: StoredUserImage[] } {
  const images = messageAnnotationImages(msg);
  // The edit surface mirrors the bubble: the model-facing association block never refills.
  const display = annotationDisplayMessage(msg);
  const blocks = display.blocks.filter(block => block.type !== "file" || !block.mime_type?.startsWith("image/") || !(block.path || block.location?.path));
  return { text: userMessageToEditorText({ ...display, blocks }), images };
}
