import type { MarkedExtensionConfig } from "@anywhere-x/markdown-renderer";
import { userReferenceAtStart, type UserRenderBlock } from "./messageView";
import { commandIcon, skillIcon } from "./chatIcons";
import { iconSvg } from "../../icons/svg";
import { escapeHtml } from "../../utils/safeLink";
import { encodeFileLink, renderMarkdownLink } from "../../utils/markdownLinks";
import { t } from "../../composables/useLocale";
import type { StoredUserImage } from "../../types/userImages";

export type ContentReference = Extract<UserRenderBlock, { kind: "content" }>;

export function contentChipLabel(block: ContentReference): string {
  if (!block.range) return t("chat.editor.contentSelected", { name: block.filename });
  const range = block.range;
  const start = `L${range.startLine}${range.startCol > 0 ? `:C${range.startCol}` : ""}`;
  if (range.endLine == null) return `${block.filename} ${start}`;
  const end = `L${range.endLine}${(range.endCol ?? 0) > 0 ? `:C${range.endCol}` : ""}`;
  return `${block.filename} ${start}-${end}`;
}

type ReferenceBlock = UserRenderBlock | { kind: "command"; label: string };

/** Shared reference syntax for all Markdown surfaces. Code spans/fences stay literal. */
export function createUserMessageExtensions(options: { interactive?: boolean; annotationImages?: () => readonly StoredUserImage[] } = {}): MarkedExtensionConfig[] {
  const interactive = options.interactive !== false;
  return [{
    name: "userReference",
    level: "inline",
    start: (source) => source.search(/@(?:cmd|skill|element|content|file|annotation)\[/),
    tokenizer(source) {
      if (source.startsWith("@cmd[compact]")) {
        return { type: "userReference", raw: "@cmd[compact]", block: { kind: "command", label: t("chat.message.compactLabel") } };
      }
      const reference = userReferenceAtStart(source);
      return reference ? { type: "userReference", ...reference } : undefined;
    },
    renderer(token: { raw: string; block: ReferenceBlock }) {
      const block = token.block;
      if (block.kind === "text") return escapeHtml(block.text);
      if (block.kind === "file") {
        const link = encodeFileLink(block.deviceId, block.path, block.filename, block.isDir);
        const href = link.slice(link.indexOf("](") + 2, -1);
        return renderMarkdownLink(href, block.filename, { interactiveFileLinks: interactive });
      }
      const kind = block.kind;
      if (kind === "annotation" && block.payload.kind === "conversation") {
        const excerpt = block.payload.text.length > 48 ? `${block.payload.text.slice(0, 47)}…` : block.payload.text;
        const detail = block.payload.comment || excerpt;
        return `<span class="syntax-tag syntax-tag--annotation user-annotation-chip" data-user-reference="1" data-reference-source="${escapeHtml(token.raw)}" data-chip-title="${escapeHtml(block.label)}" data-chip-detail="${escapeHtml(detail)}">`
          + `<span class="syntax-tag-icon user-annotation-chip-icon" aria-hidden="true">${iconSvg("file_text", 14)}</span>`
          + `<span class="syntax-tag-label user-annotation-chip-name">${escapeHtml(block.label)}</span></span>`;
      }
      const pendingUuid = kind === "annotation" && block.payload.kind === "browserPending" ? block.payload.uuid : null;
      const annotationImage = pendingUuid ? options.annotationImages?.().find(image => image.annotation?.id === pendingUuid) : undefined;
      const label = kind === "skill" ? block.name : kind === "content" ? contentChipLabel(block) : pendingUuid && (!annotationImage || annotationImage.restoreError) ? t("chat.annotation.missingLabel") : block.label;
      const detail = kind === "element" ? block.descriptor : kind === "content" ? block.text ?? token.raw : token.raw;
      const location = kind === "content" && interactive
        ? ` role="button" tabindex="0" data-device-id="${escapeHtml(block.deviceId)}" data-path="${escapeHtml(block.path)}"`
        : kind === "skill" && interactive ? ' role="button" tabindex="0" aria-haspopup="dialog"' : "";
      // Icons are fixed application markup; all source values are escaped.
      const icon = kind === "skill" ? skillIcon() : kind === "command" ? commandIcon("compact") : iconSvg(kind === "content" ? "link" : "file_text", 14);
      return `<span class="syntax-tag syntax-tag--${kind} user-${kind}-chip" data-user-reference="1" data-reference-source="${escapeHtml(token.raw)}" data-chip-title="${escapeHtml(label)}" data-chip-detail="${escapeHtml(detail)}"${location}>`
        + `<span class="syntax-tag-icon user-${kind}-chip-icon" aria-hidden="true">${icon}</span>`
        + `<span class="syntax-tag-label user-${kind}-chip-name">${escapeHtml(label)}</span></span>`;
    },
  }];
}
