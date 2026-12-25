import { visibleProductMessage } from "../../../backend/src/services/app-message";
import type { ComposerDraft } from "./useComposerDrafts";
import { fileBlocksOf, imageAttachmentsOf } from "../view/contentAdapter";
import { userMessageToEditorText } from "../components/chat/messageView";

/** Capture before awaiting withdrawal: SSE may remove the Inbox row before HTTP returns. */
export function withdrawnComposerDraft(row: {
  requestId: string | null; content: string; attachments?: readonly unknown[]; compactionIntent?: boolean; metadata?: Record<string, unknown>;
}): ComposerDraft {
  const files = fileBlocksOf(row.attachments ?? []);
  const fileText = userMessageToEditorText({ blocks: files } as never);
  const content = visibleProductMessage(row.content, row.metadata)?.text ?? row.content;
  const metadata = row.metadata && { ...row.metadata };
  if (metadata) delete metadata.anywhere_html;
  const text = `${row.compactionIntent ? "/compact " : ""}${content}${fileText ? `\n${fileText}` : ""}`;
  return { id: crypto.randomUUID(), text, origin: "withdrawn", sourceRequestId: row.requestId ?? undefined,
    ...(metadata !== undefined ? { metadata: JSON.parse(JSON.stringify(metadata)) } : {}),
    images: imageAttachmentsOf(row.attachments ?? []).map((image) => ({
      id: crypto.randomUUID(), name: image.name, location: { deviceId: image.deviceId, path: image.path },
    })),
  };
}
