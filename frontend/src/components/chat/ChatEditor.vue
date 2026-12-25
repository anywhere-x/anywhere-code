<template>
  <div class="chat-editor">
    <div ref="hostRef" class="ce-host"></div>
    <!-- Slash command panel (teleported to body, fixed to the viewport so overflow containers cannot clip it) -->
    <Teleport to="body">
      <FileMentionPanel
        v-if="fileSearch.visible.value"
        ref="filePanelRef"
        :mode="fileSearch.mode.value"
        :workspace="currentWorkspace"
        :items="fileSearch.items.value"
        :highlight-index="fileSearch.index.value"
        :position="mentionPosition"
        :loading="fileSearch.loading.value"
        :error="fileSearch.error.value"
        :retryable="fileSearch.retryable.value"
        :incomplete="fileSearch.incomplete.value"
        :has-directory-errors="fileSearch.hasDirectoryErrors.value"
        @retry="retryFileSearch"
        @browse-files="browseMentionFiles"
        @select="applyFileSelection"
        @hover="fileSearch.index.value = $event"
        @close="dismissFilePanel"
      />
      <SlashCommandPanel
        v-if="slashVisible"
        :query="slashQuery"
        :items="slashItems"
        :highlight-index="slashIndex"
        :position="slashPosition"
        :loading="slashLoading"
        :load-warning="slashLoadWarning"
        @retry="refreshSlashSkills"
        @select="applySlashSelection"
        @hover="onSlashHover"
        @close="closeSlashPanel"
      />
    </Teleport>
    <ResourcePreviewDialog
      v-if="skillPreview.visible.value"
      :visible="skillPreview.visible.value"
      :loading="skillPreview.loading.value"
      :error="skillPreview.error.value"
      :target="skillPreview.target.value"
      @close="skillPreview.close"
      @retry="skillPreview.retry"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * Chat input editor — built on CodeMirror 6.
 *
 * Replaces the ChatInput <textarea> and provides:
 * - Inline file references: `[file name](file://deviceId/path)` renders as a non-editable inline
 *   reference (a widget decoration: icon plus bold blue text, matching message rendering);
 * - Slash commands: typing / at the start of a line opens the category panel (session actions /
 *   skills) and picking an entry inserts the command line;
 * - Command-line highlight: lines at the very top of the document get a background hint;
 * - Markdown language mode (users can write Markdown directly).
 *
 * Public interface:
 * - v-model emits plain text, which the parent parses with editorParser;
 * - insertFile(deviceId, path) inserts a file reference at the cursor (adding a separator space);
 * - clear() / focus() are exposed through defineExpose.
 */
import { ref, onMounted, onBeforeUnmount, watch, nextTick } from "vue";
import { Compartment, EditorState, type Extension, type Range } from "@codemirror/state";
import { EditorView, keymap, placeholder as cmPlaceholder, ViewPlugin, Decoration, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, insertNewlineAndIndent, isolateHistory } from "@codemirror/commands";
import { syntaxHighlighting, syntaxTree, defaultHighlightStyle, bracketMatching, indentOnInput } from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import {
  extractAtomicTokens,
  type AtomicToken,
} from "../../utils/editorParser";
import { encodeFileLink } from "../../utils/markdownLinks";
import type { StoredUserImage } from "../../types/userImages";
import { readPasteFile, getDragData, readLocalFilePaths } from "../../utils/fileClipboard";
import { planPasteIntake } from "../../utils/pasteIntake";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { fetchSkillCandidates, skillSlashItemsFor } from "../../caches/resources";
import { resolveFileIconUrl } from "../../utils/fileIcon";
import { elementChipLabel } from "../../utils/elementDescriptor";
import { hideElementPopover, scheduleHideElementPopover } from "../../utils/elementPopover";
import { showReferenceDetails } from "../../utils/referenceDetails";
import { useSkillReferencePreview } from "../../composables/useSkillReferencePreview";
import ResourcePreviewDialog from "../common/ResourcePreviewDialog.vue";
import SlashCommandPanel, { type SlashItem } from "./SlashCommandPanel.vue";
import FileMentionPanel from './FileMentionPanel.vue';
import { fileMentionAt, mentionNavigation, type FileMentionRange } from './fileMention';
import { useFileMentionSearch } from '../../composables/useFileMentionSearch';
import type { FileSearchItem } from '../../../../contracts/file-search';
import { commandIcon, skillIcon } from "./chatIcons";
import { iconSvg } from "../../icons/svg";
import { contentChipLabel } from "./userMessageMarkdown";
import { t } from "../../composables/useLocale";
import "../../styles/syntaxTags.css";


const props = withDefaults(
  defineProps<{
    modelValue: string;
    annotationImages?: StoredUserImage[];
    placeholder?: string;
    disabled?: boolean;
    /** Whether the slash panel offers built-in commands (compact context). Pass false where there is no existing context, such as the home page. */
    showCommands?: boolean;
    /** Current working directory on currentDeviceId; used to refresh slash skill candidates. */
    currentWorkspace?: string;
    currentDeviceId?: string;
    /** Product session identity; the home composer uses its own empty context. */
    currentSessionId?: string;
  }>(),
  {
    placeholder: "",
    disabled: false,
    showCommands: true,
    currentWorkspace: "",
    currentDeviceId: "",
  },
);

const emit = defineEmits<{
  "update:modelValue": [text: string];
  /** Send shortcut (Enter without Shift and not while composing), carrying the full document text. */
  send: [text: string];
  /** Emitted when the user clicks a file chip's × or deletes a reference (the parent may clean up related state; optional). */
  /** Image files from the clipboard; images never enter the editor text and are managed by the page separately. */
  "paste-images": [files: File[]];
}>();

const hostRef = ref<HTMLDivElement | null>(null);
const filePanelRef = ref<InstanceType<typeof FileMentionPanel> | null>(null);
const editorPopoverOwner = {};
const skillPreview = useSkillReferencePreview(() => ({ deviceId: props.currentDeviceId, workspace: props.currentWorkspace }));
let view: EditorView | null = null;

// === Slash panel state ===
const slashVisible = ref(false);
const slashQuery = ref("");
const slashItems = ref<SlashItem[]>([]);
const slashIndex = ref(0);
const slashLoading = ref(false);
const slashLoadWarning = ref("");
let slashRequest = 0;
const slashPosition = ref<{ left: number; width: number; top?: number; bottom?: number; maxHeight?: number }>({ left: 0, width: 0 });
const slashLineFrom = ref(0);
const slashQueryTo = ref(0);
// IME composition state (tracked via compositionstart/end); Enter must only send when not composing.
const composing = ref(false);
const fileSearch = useFileMentionSearch(() => ({ deviceId: props.currentDeviceId, workspace: props.currentWorkspace, sessionId: props.currentSessionId ?? '', disabled: props.disabled }));
let mentionRange: FileMentionRange | null = null;
const mentionPosition = ref<{ left: number; width: number; top?: number; bottom?: number; maxHeight?: number }>({ left: 0, width: 0 });
function closeFilePanel() { mentionRange = null; fileSearch.close(); }
function positionFilePanel() {
  const host = hostRef.value;
  const rect = (host?.closest<HTMLElement>('.chat-input-shell') ?? host)?.getBoundingClientRect();
  if (!rect) return;
  const gap = 8, height = window.innerHeight;
  const left = Math.max(gap, Math.min(rect.left, window.innerWidth - gap * 2));
  const width = Math.max(0, Math.min(rect.width, window.innerWidth - gap - left));
  mentionPosition.value = rect.top - gap >= 60
    ? { left, width, bottom: height - rect.top + gap, maxHeight: rect.top - gap }
    : rect.bottom + gap + 60 <= height
      ? { left, width, top: rect.bottom + gap, maxHeight: height - rect.bottom - gap * 2 }
      : { left, width, top: gap, maxHeight: height - gap * 2 };
}
function updateFilePanel(editor: EditorView, allowOpen: boolean) {
  if (!allowOpen && !fileSearch.visible.value) return;
  const range = fileMentionAt(editor.state, { disabled: props.disabled, composing: composing.value || editor.composing });
  if (!range) { closeFilePanel(); return; }
  const moved = mentionRange?.from !== range.from;
  mentionRange = range;
  closeSlashPanel();
  positionFilePanel();
  if (!range.query && (moved || fileSearch.mode.value === 'categories')) fileSearch.openCategories();
  else fileSearch.open(range.query, moved);
}
function currentMentionRange(): FileMentionRange | null {
  if (!view || !mentionRange || !fileSearch.isCurrent()) return null;
  const range = fileMentionAt(view.state, { disabled: props.disabled, composing: composing.value || view.composing });
  return range && range.from === mentionRange.from && range.to === mentionRange.to && range.query === fileSearch.query.value && view.state.doc.sliceString(range.from, range.to) === '@' + range.query ? range : null;
}
function browseMentionFiles() {
  if (!view || !currentMentionRange()) { closeFilePanel(); return; }
  view.focus();
  fileSearch.open(fileSearch.query.value, true);
}
function retryFileSearch() {
  if (!view || !currentMentionRange()) { closeFilePanel(); return; }
  // A keyboard-activated retry button is removed by loading. Restore the editor before that
  // transition so the next Escape/arrow/Enter still reaches its completion keymap.
  view.focus();
  fileSearch.retry();
}
function dismissFilePanel() {
  closeFilePanel();
  if (!props.disabled && !view?.state.readOnly) view?.focus();
}
function applyFileSelection(item: FileSearchItem) {
  if (!view || !fileSearch.canSelect(item)) return;
  const range = currentMentionRange();
  if (!range) { closeFilePanel(); return; }
  let text: string;
  try { text = encodeFileLink(props.currentDeviceId, item.path, item.name, item.type === 'directory'); }
  catch (cause) { ElMessage.error(cause instanceof Error ? cause.message : String(cause)); return; }
  closeFilePanel();
  view.dispatch({ changes: { from: range.from, to: range.to, insert: text }, selection: { anchor: range.from + text.length }, annotations: isolateHistory.of('full') });
  view.focus();
}
watch(fileSearch.visible, (visible, _previous, onCleanup) => {
  if (!visible) { mentionRange = null; return; }
  let frame: number | undefined;
  const schedule = (event?: Event) => {
    if (event?.target instanceof Element && event.target.closest('.file-mention-panel')) return;
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => { frame = undefined; if (fileSearch.visible.value) positionFilePanel(); });
  };
  const dismiss = (event: Event) => {
    const target = event.target;
    if (target instanceof Element && (target.closest('.file-mention-panel') || hostRef.value?.contains(target))) return;
    closeFilePanel();
  };
  const observer = new ResizeObserver(() => schedule());
  const shell = hostRef.value?.closest<HTMLElement>('.chat-input-shell') ?? hostRef.value;
  if (shell) observer.observe(shell);
  window.addEventListener('pointerdown', dismiss, true);
  window.addEventListener('focusin', dismiss, true);
  window.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
  onCleanup(() => {
    observer.disconnect();
    window.removeEventListener('pointerdown', dismiss, true); window.removeEventListener('focusin', dismiss, true);
    window.removeEventListener('scroll', schedule, true); window.removeEventListener('resize', schedule);
    if (frame !== undefined) cancelAnimationFrame(frame);
  });
});

// === Atomic block widgets (one chip for files / commands / skills) ===
/** Generic atomic chip: icon + label (+ subtitle). contentEditable=false keeps the whole block uneditable.
 * Deletion goes through the keyboard: the chip is an atomic range, so Backspace/Delete removes it whole. */
class AtomicChipWidget extends WidgetType {
  reference?: AtomicToken;

  constructor(
    readonly variant: "file" | "command" | "skill" | "element" | "content" | "annotation",
    readonly icon: string,
    readonly label: string,
    readonly subtitle: string | null,
    readonly title: string,
    /** File variant only: the img URL of FileTypeIcon (a coloured SVG matched by extension/directory). */
    readonly fileIconUrl?: string,
    /** Structured hover detail. */
    readonly detail?: string,
  ) {
    super();
  }

  toDOM(): HTMLElement {
    // Inline flow preserves the text baseline; the wrapper reserves caret spacing.
    const wrap = document.createElement("span");
    wrap.className = "cm-chip-wrap";
    wrap.contentEditable = "false";

    const chip = document.createElement("span");
    chip.className = `cm-chip cm-chip--${this.variant} syntax-tag syntax-tag--${this.variant}`;

    const iconWrap = document.createElement("span");
    iconWrap.className = "cm-chip-icon syntax-tag-icon";
    iconWrap.setAttribute("aria-hidden", "true");
    if (this.variant === "file" && this.fileIconUrl) {
      const img = document.createElement("img");
      img.src = this.fileIconUrl;
      img.draggable = false;
      img.alt = "";
      iconWrap.appendChild(img);
    } else {
      iconWrap.innerHTML = CHIP_ICONS[this.icon] || CHIP_ICONS.file;
      const svg = iconWrap.querySelector("svg");
      svg?.setAttribute("width", "1em");
      svg?.setAttribute("height", "1em");
    }
    const label = document.createElement("span");
    label.className = "cm-chip-label syntax-tag-label";
    label.textContent = this.label;
    chip.append(iconWrap, label);
    wrap.append(chip);
    chip.addEventListener("mouseenter", () => {
      if (this.reference) showReferenceDetails(chip, this.reference, () => ({
        deviceId: props.currentDeviceId, workspace: props.currentWorkspace,
      }), editorPopoverOwner, props.annotationImages);
    });
    chip.addEventListener("mouseleave", scheduleHideElementPopover);
    if (this.reference?.block.type === "skill") {
      const name = this.reference.block.name;
      chip.setAttribute("role", "button");
      chip.setAttribute("tabindex", "0");
      chip.setAttribute("aria-haspopup", "dialog");
      const open = () => {
        hideElementPopover(editorPopoverOwner);
        void skillPreview.open(name);
      };
      chip.addEventListener("mousedown", (event) => event.preventDefault());
      chip.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); open(); });
      chip.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault(); event.stopPropagation(); open();
      });
    }
    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    // Let mousedown bubble to the chip (× handles itself; the chip as a whole does not intercept the editing cursor).
    return event.type !== "mousedown";
  }
}

/** Builds the matching chip widget from a token. */
function tokenToWidget(tk: AtomicToken): AtomicChipWidget {
  const widget = createTokenWidget(tk);
  widget.reference = tk;
  return widget;
}

function createTokenWidget(tk: AtomicToken): AtomicChipWidget {
  if (tk.block.type === "annotation") {
    const payload = tk.block.payload;
    // Self-describing tokens carry everything on the block; the pending browser pick still
    // resolves its screenshot through the pending-image list by UUID.
    if (payload.kind === "conversation") {
      const excerpt = payload.text.length > 48 ? `${payload.text.slice(0, 47)}…` : payload.text;
      return new AtomicChipWidget("annotation", "element", t("chat.annotation.messageTextLabel"), null,
        payload.comment || excerpt);
    }
    if (payload.kind === "browserImage" || payload.kind === "browserPending") {
      const uuid = payload.kind === "browserPending" ? payload.uuid : null;
      const image = uuid ? props.annotationImages?.find(image => image.annotation?.id === uuid) : undefined;
      if (payload.kind === "browserImage" || image) {
        return new AtomicChipWidget("annotation", "element", t("chat.annotation.label"), null,
          payload.comment || payload.descriptor);
      }
    }
    return new AtomicChipWidget("annotation", "element", t("chat.annotation.missingLabel"), null, t("chat.annotation.missing"));
  }
  if (tk.kind === "file") {
    const loc = (tk.block as { location: { deviceId: string; filename: string; path: string; isDir?: boolean } }).location;
    // isDir is already normalized by editorParser (new links have a trailing slash; old ones used the @file=|dir marker).
    const isDir = loc.isDir === true;
    const fileIconUrl = resolveFileIconUrl(loc.filename, isDir);
    return new AtomicChipWidget("file", "file", loc.filename, null, loc.path, fileIconUrl);
  }
  if (tk.kind === "command") {
    const blk = tk.block as { command: "compact" };
    return new AtomicChipWidget(
      "command",
      "compact",
      t("chat.message.compactLabel"),
      null,
      `/${blk.command}`,
    );
  }
  if (tk.kind === "skill") {
    const name = (tk.block as { name: string }).name;
    return new AtomicChipWidget("skill", "skill", name, null, `/skill ${name}`);
  }
  if (tk.kind === "content") {
    const blk = tk.block as {
      location: { deviceId: string; filename: string; path: string };
      range?: { startLine: number; startCol: number; endLine: number | null; endCol: number | null };
      text?: string;
    };
    const label = contentChipLabel({ kind: "content", ...blk.location, range: blk.range, text: blk.text });
    return new AtomicChipWidget("content", "content", label, null, tk.raw, undefined,
      blk.range
        ? t("chat.editor.contentRefRange", {
          path: blk.location.path,
          startLine: blk.range.startLine,
          startCol: blk.range.startCol,
          endLine: blk.range.endLine ?? blk.range.startLine,
          endCol: blk.range.endCol ?? 0,
        })
        : t("chat.editor.contentRefPreview", { path: blk.location.path }),
    );
  }
  const descriptor = (tk.block as unknown as { descriptor: string }).descriptor;
  // Compact label (tag#id / tag.class); the full descriptor goes into the title tooltip.
  return new AtomicChipWidget("element", "element", elementChipLabel(descriptor), null, `@element[${descriptor}]`);
}

/** Block-level command widget: the /compact and /skill lines at the top of the document, occupying a whole non-editable line. */
/** Inline SVG icon — consistent across platforms and not dependent on emoji rendering. */
const CHIP_ICONS: Record<string, string> = {
  file: iconSvg("file", 14),
  compact: commandIcon("compact", 14),
  skill: skillIcon(14),
  element: iconSvg("file_text", 14),
  content: iconSvg("link", 14),
};

/** Builds the atomic block DecorationSet: every file link/@skill/@cmd token becomes a chip widget.
 * Extraction always goes through extractAtomicTokens, so no distinction between command lines and
 * body text is needed. */
/** Markdown examples remain editable text instead of turning into references. */
function editorReferenceTokens(view: EditorView): AtomicToken[] {
  const tree = syntaxTree(view.state);
  return extractAtomicTokens(view.state.doc.toString()).filter((token) => {
    let node = tree.resolveInner(token.from, 1);
    for (;;) {
      if (["InlineCode", "FencedCode", "CodeBlock", "Link", "Image"].includes(node.name)) {
        // A file link is itself a reference; references inside other Markdown links are literal.
        return token.kind === "file" && node.name === "Link" && node.from === token.from && node.to === token.to;
      }
      if (!node.parent) return true;
      node = node.parent;
    }
  });
}

function buildAtomicDecorations(view: EditorView): DecorationSet {
  const tokens = editorReferenceTokens(view);
  const ranges: Range<Decoration>[] = [];
  for (const tk of tokens) {
    // Multi-line tokens (@content in content mode may contain newlines): an inline replace is not
    // allowed to span lines and a block decoration cannot be supplied from a ViewPlugin. The fix is
    // to split per line into several inline replaces — the first carries the widget and the rest
    // carry empty widgets, so it still looks like one chip.
    const fromLine = view.state.doc.lineAt(tk.from).number;
    const toLine = view.state.doc.lineAt(tk.to).number;
    if (fromLine === toLine) {
      ranges.push(
        Decoration.replace({
          widget: tokenToWidget(tk),
          inclusive: true,
        }).range(tk.from, tk.to),
      );
      continue;
    }
    for (let n = fromLine; n <= toLine; n++) {
      const line = view.state.doc.line(n);
      const segFrom = Math.max(tk.from, line.from);
      const segTo = Math.min(tk.to, line.to);
      if (segFrom >= segTo) continue;
      ranges.push(
        Decoration.replace({
          widget: n === fromLine
            ? tokenToWidget(tk)
            : undefined,
          inclusive: true,
        }).range(segFrom, segTo),
      );
    }
  }
  return Decoration.set(ranges);
}

/** Atomic range extension: makes CodeMirror treat a chip token as one indivisible unit.
 * Backspace at a chip boundary deletes the whole chip instead of leaving partial token text. */
const atomicRangesExt = EditorView.atomicRanges.of((view: EditorView) => {
  const tokens = editorReferenceTokens(view);
  const ranges: Range<Decoration>[] = [];
  for (const tk of tokens) {
    ranges.push(Decoration.mark({}).range(tk.from, tk.to));
  }
  return Decoration.set(ranges);
});

// === Atomic block decorations (ViewPlugin): file/command/skill tokens → chip widgets ===
const atomicDecorationExt = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildAtomicDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || update.transactions.length || syntaxTree(update.state) !== syntaxTree(update.startState)) {
        this.decorations = buildAtomicDecorations(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

function refreshSlashSkills(): void {
  const workspace = props.currentWorkspace;
  const deviceId = props.currentDeviceId;
  const request = ++slashRequest;
  slashLoading.value = true;
  slashLoadWarning.value = "";
  void fetchSkillCandidates(workspace, deviceId).then(success => {
    if (request !== slashRequest || workspace !== props.currentWorkspace || deviceId !== props.currentDeviceId) return;
    slashLoading.value = false;
    slashLoadWarning.value = success ? "" : t("settings.loadFailedNamed", { label: t("chat.slash.groupSkills") });
    if (slashVisible.value) {
      slashItems.value = buildSlashItems(slashQuery.value);
      slashIndex.value = Math.min(slashIndex.value, Math.max(0, slashItems.value.length - 1));
    }
  });
}

watch(() => [props.currentDeviceId, props.currentWorkspace] as const, () => {
  hideElementPopover(editorPopoverOwner);
  if (!slashVisible.value) return;
  refreshSlashSkills();
  slashItems.value = buildSlashItems(slashQuery.value);
  slashIndex.value = 0;
});

function buildSlashItems(query: string): SlashItem[] {
  const builtin: SlashItem[] = props.showCommands ? [
    { type: "command", id: "compact", label: t("chat.message.compactLabel"), description: t("chat.editor.compactCommandDescription") },
  ] : [];
  const all = [...builtin, ...skillSlashItemsFor(props.currentWorkspace, props.currentDeviceId)];
  const q = query.trim().toLowerCase();
  if (!q) return all;
  // Keyword = the query string without its leading slash ("/comp" -> "comp").
  // Matching covers label (the localized display text), id (the English command/skill name) and
  // description, so both localized and English input work: a localized label matches on
  // localized keywords while "/comp" hits the English id.
  const kw = q.replace(/^\/+/, "").trim();
  if (!kw) return all;
  return all.filter((i) => {
    const label = i.label.toLowerCase();
    const id = i.id.toLowerCase();
    const desc = (i.description || "").toLowerCase();
    return label.includes(kw) || id.includes(kw) || desc.includes(kw);
  });
}

/** Slash completion starts at a line boundary or after whitespace and replaces only the query. */
function maybeShowSlashPanel(view: EditorView) {
  if (props.disabled || view.state.readOnly || composing.value || view.composing) return;
  const pos = view.state.selection.main.head;
  const line = view.state.doc.lineAt(pos);
  const prefix = view.state.doc.sliceString(line.from, pos);
  const match = /(?:^|\s)\/((?:skill\s+)?[^\s/]*)$/u.exec(prefix);
  if (!match || !view.state.selection.main.empty) {
    closeSlashPanel();
    return;
  }
  closeFilePanel();
  if (!slashVisible.value) refreshSlashSkills();
  const query = match[1];
  slashQuery.value = query;
  slashItems.value = buildSlashItems(query);
  if (slashItems.value.length === 0) {
    // With no matches the panel still stays open (showing the empty state) so the user can keep typing or press Esc to close.
    slashIndex.value = 0;
  } else {
    // Wrap around the highlight when its index leaves the range.
    if (slashIndex.value >= slashItems.value.length) slashIndex.value = 0;
  }
  slashLineFrom.value = pos - query.length - 1;
  slashQueryTo.value = pos;
  // The panel is teleported to body with position:fixed, using viewport coordinates.
  // Positioning base: the whole input shell .chat-input-shell rather than the inner .ce-host,
  // so the panel floats directly above the input box
  // at the same width as the whole input area.
  // By default it floats above the input (bottom positioning: the panel's bottom sits 8px above the
  // input's top and it grows upward); only when there is not enough room above does it fall back to
  // below the input (top positioning).
  const host = hostRef.value;
  // Walk up to the whole input shell; fall back to the editor host when it is not found.
  const shell = host?.closest<HTMLElement>(".chat-input-shell") ?? host;
  const rect = shell?.getBoundingClientRect();
  const gap = 8;
  const vh = window.innerHeight;
  if (rect) {
    const left = Math.max(gap, Math.min(rect.left, window.innerWidth - gap * 2));
    const width = Math.max(0, Math.min(rect.width, window.innerWidth - gap - left));
    // Even the panel's minimum height (empty state, or commands only) must fit; placing it above while shorter than this would overflow the top of the viewport.
    const MIN_PANEL_H = 60;
    // Space available above the input.
    const spaceAbove = rect.top - gap;
    if (spaceAbove >= MIN_PANEL_H) {
      // Enough room above → float above the input: the bottom edge sits gap above the input's top and
      // the panel grows upward; maxHeight is limited to the space above so overflowing content
      // scrolls inside and the panel's top never leaves the viewport.
      slashPosition.value = { left, width, bottom: vh - rect.top + gap, maxHeight: spaceAbove };
    } else if (rect.bottom + gap + MIN_PANEL_H <= vh) {
      // Not enough room above but enough below → place it below the input, its top gap below the input's bottom.
      slashPosition.value = { left, width, top: rect.bottom + gap, maxHeight: vh - rect.bottom - gap * 2 };
    } else {
      // Neither side has room → pin it to the top of the viewport and show as much as possible.
      slashPosition.value = { left, width, top: gap, maxHeight: vh - gap * 2 };
    }
  }
  slashVisible.value = true;
}

function closeSlashPanel() {
  slashVisible.value = false;
}

// The composer can scroll independently when its panels grow. Keep this teleported panel
// attached to the input shell without responding to scrolling inside the command menu itself.
watch(slashVisible, (visible, _previous, onCleanup) => {
  if (!visible) return;
  let frame: number | null = null;
  const schedulePosition = (event: Event) => {
    if (event.target instanceof Element && !event.target.contains(hostRef.value)) return;
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      if (view && slashVisible.value) maybeShowSlashPanel(view);
    });
  };
  const dismissOutside = (event: PointerEvent) => {
    const target = event.target;
    if (!(target instanceof Element) || target.closest(".slash-panel") || hostRef.value?.contains(target)) return;
    closeSlashPanel();
  };
  window.addEventListener("pointerdown", dismissOutside, true);
  window.addEventListener("scroll", schedulePosition, true);
  window.addEventListener("resize", schedulePosition);
  onCleanup(() => {
    window.removeEventListener("pointerdown", dismissOutside, true);
    window.removeEventListener("scroll", schedulePosition, true);
    window.removeEventListener("resize", schedulePosition);
    if (frame !== null) cancelAnimationFrame(frame);
  });
});

/** Syncs the highlight index when the mouse hovers a panel item (keyboard and mouse cooperate). */
function onSlashHover(index: number) {
  if (index >= 0 && index < slashItems.value.length) {
    slashIndex.value = index;
  }
}

/** Picks a panel item: replaces the current command mnemonic line with the text command.
 * /compact and /skill insert a token with the cursor right after it so the user can keep typing
 * details or body text. The command line is rendered by the decoration layer as a block-level
 * non-editable chip. */
function applySlashSelection(item: SlashItem) {
  if (!view || view.state.readOnly) return;
  const from = slashLineFrom.value;
  const insert = item.type === "command"
    ? "@cmd[compact]"
    : `@skill[${item.id}]`;
  view.dispatch({
    changes: { from, to: slashQueryTo.value, insert },
    selection: { anchor: from + insert.length },
  });
  closeSlashPanel();
  view.focus();
}

// === Keyboard handling ===
// Enter-to-send and slash panel navigation must use a keymap (with high precedence, registered
// before defaultKeymap); otherwise defaultKeymap's Enter→insertNewlineAndIndent dispatches first and
// inserts a newline, and preventDefault on the DOM keydown cannot stop CodeMirror's internal
// keymap dispatch.
function emitSend() {
  emit("send", view?.state.doc.toString() ?? "");
}

/** Enter/Shift-Enter: while the panel is open, complete/navigate first; otherwise Enter sends and Shift-Enter inserts a newline. */
function enterKeymapBinding(view: EditorView): boolean {
  if (composing.value || view.composing) return false;
  if (props.disabled || view.state.readOnly) return true;
  // A visible completion menu owns Enter, including the loading and empty states.
  if (fileSearch.visible.value) {
    fileNavKeymapBinding(view, 'Enter');
    return true;
  }
  if (slashVisible.value) {
    const item = slashItems.value[slashIndex.value];
    if (item) applySlashSelection(item);
    return true;
  }
  emitSend();
  return true;
}

/** Slash panel navigation (↑↓/Esc) — also goes through the keymap so it is consumed before defaultKeymap. */
function fileNavKeymapBinding(editor: EditorView, key: string): boolean {
  if (!fileSearch.visible.value || composing.value || editor.composing) return false;
  const categories = fileSearch.mode.value === 'categories';
  const action = mentionNavigation(key, fileSearch.index.value, categories ? 1 : fileSearch.items.value.length);
  fileSearch.index.value = action.index;
  if (action.select !== undefined) {
    if (categories) browseMentionFiles();
    else applyFileSelection(fileSearch.items.value[action.select]);
  }
  if (action.close) closeFilePanel();
  return action.handled;
}
function slashNavKeymapBinding(view: EditorView, key: string): boolean {
  if (fileSearch.visible.value) return fileNavKeymapBinding(view, key);
  if (!slashVisible.value || composing.value || view.composing) return false;
  if (key === "Tab") {
    const item = slashItems.value[slashIndex.value];
    if (!item) return false;
    applySlashSelection(item);
    return true;
  }
  if (key === "ArrowDown") {
    slashIndex.value = (slashIndex.value + 1) % (slashItems.value.length || 1);
    return true;
  }
  if (key === "ArrowUp") {
    const len = slashItems.value.length || 1;
    slashIndex.value = (slashIndex.value - 1 + len) % len;
    return true;
  }
  if (key === "Escape") {
    closeSlashPanel();
    return true;
  }
  return false;
}

/** Tries to open the panel after typing / or moving the cursor; modifier-only keys and arrows are ignored. */
function handleDomKeyup(event: KeyboardEvent) {
  // After Enter (send/complete) or Escape (close) there is nothing to evaluate; arrows and modifiers do not trigger it either.
  if (["Shift", "Control", "Alt", "Meta", "Enter", "Escape"].includes(event.key)) return;
  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
    return;
  }
  if (view) maybeShowSlashPanel(view);
}

const slashTriggerExt = ViewPlugin.fromClass(
  class {
    update(update: ViewUpdate) {
      // Keep the replacement range current when editing or moving the caret inside an open query.
      if ((update.docChanged || update.selectionSet) && slashVisible.value) maybeShowSlashPanel(update.view);
      if (update.docChanged || update.selectionSet) {
        const userEdit = update.docChanged && update.transactions.some(transaction => ['input', 'delete', 'undo', 'redo'].some(event => transaction.isUserEvent(event)));
        updateFilePanel(update.view, userEdit);
      }
    }
  },
);

// === Theme (visually consistent with the existing ChatInput, reading CSS variables) ===
function buildTheme(): Extension {
  return EditorView.theme({
    "&": {
      backgroundColor: "transparent",
      color: "var(--color-text-primary, #2d2a26)",
      fontSize: "var(--font-size-md)",
      fontFamily: "inherit",
      height: "auto",
      width: "100%",
      // Undo the text centring inherited from containers such as the home page's .hero{text-align:center}.
      textAlign: "left",
    },
    ".cm-content": {
      caretColor: "var(--color-primary, #3d7a6e)",
      padding: "6px 0",
      minHeight: "40px",
      lineHeight: "1.6",
      width: "100%",
      maxWidth: "none",
      textAlign: "left",
    },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--color-primary, #3d7a6e)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "color-mix(in srgb, var(--color-primary, #3d7a6e) 18%, transparent)",
    },
    ".cm-scroller": {
      fontFamily: "inherit",
      overflow: "hidden",
    },
    ".cm-line": { padding: "0" },
    ".cm-placeholder": {
      color: "var(--color-text-placeholder, #9e978d)",
      fontStyle: "normal",
    },
    // Presentation is shared with Markdown; only editor caret spacing belongs here.
    ".cm-chip-wrap": {
      display: "inline",
      padding: "0",
      margin: "0",
      verticalAlign: "baseline",
      lineHeight: "inherit",
      userSelect: "none",
      cursor: "default",
    },
  });
}

function buildExtensions(): Extension[] {
  const exts: Extension[] = [
    history(),
    bracketMatching(),
    indentOnInput(),
    markdown(),
    syntaxHighlighting(defaultHighlightStyle),
    buildTheme(),
    atomicDecorationExt,
    atomicRangesExt,
    slashTriggerExt,
    EditorView.lineWrapping,
    // High-precedence keymap (registered before defaultKeymap):
    // - Enter sends, Shift-Enter inserts a newline, ↑↓/Esc navigate the slash panel.
    // It must come before defaultKeymap, otherwise Enter→insertNewlineAndIndent dispatches first.
    keymap.of([
      { key: "Enter", preventDefault: true, run: enterKeymapBinding },
      { key: "Shift-Enter", run: editor => { closeFilePanel(); closeSlashPanel(); return insertNewlineAndIndent(editor); } },
      { key: "ArrowDown", run: (v) => slashNavKeymapBinding(v, "ArrowDown") },
      { key: "ArrowUp", run: (v) => slashNavKeymapBinding(v, "ArrowUp") },
      { key: "Tab", run: (v) => slashNavKeymapBinding(v, "Tab") },
      { key: "Escape", run: (v) => slashNavKeymapBinding(v, "Escape") },
    ]),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) {
        hideElementPopover(editorPopoverOwner);
        emit("update:modelValue", u.state.doc.toString());
      }
    }),
    // DOM events: track IME composition state and open the slash panel after typing (the panel is triggered from keyup).
    EditorView.domEventHandlers({
      compositionstart: () => { composing.value = true; closeFilePanel(); closeSlashPanel(); return false; },
      compositionend: () => {
        composing.value = false;
        // CodeMirror finalizes the composed document after this DOM event.
        queueMicrotask(() => { if (view) { updateFilePanel(view, true); if (!fileSearch.visible.value) maybeShowSlashPanel(view); } });
        return false;
      },
      blur: event => {
        const next = (event as FocusEvent).relatedTarget;
        if (!(next instanceof Element) || !next.closest('.file-mention-panel')) closeFilePanel();
        return false;
      },
      keyup: (event) => {
        if (!event.isComposing) handleDomKeyup(event);
        return event.defaultPrevented;
      },
      // Pasted clipboard files are routed by kind: whitelisted bitmaps go into the image attachment
      // pipeline, while other files (SVG and other vector images, documents, archives …) become file
      // links. Only the desktop environment exposes absolute OS file paths. The private marker
      // (text/html) written when copying from the file tree is recognized too → inserts a file link.
      paste: (event) => {
        if (props.disabled) { event.preventDefault(); return true; }
        const files = Array.from(event.clipboardData?.files || []);
        // The local path is staged by the desktop shell and cleared once taken: read it only when this
        // event really carries a file, otherwise a path left over from the previous event would be
        // consumed and a plain-text paste would turn into a file link.
        const intake = planPasteIntake(files, files.length ? readLocalFilePaths() : []);
        let handled = false;
        if (intake.images.length) {
          event.preventDefault();
          emit("paste-images", intake.images);
          handled = true;
        }
        if (intake.localFiles.length && view) {
          event.preventDefault();
          for (const f of intake.localFiles) insertFile("local", f.path, f.isDir);
          handled = true;
        }
        if (handled) return true;
        const data = readPasteFile(event);
        if (data && view) {
          event.preventDefault();
          insertFile(data.deviceId, data.path, data.type === "directory");
          return true;
        }
        if (intake.unplaceable.length) {
          // A pure browser environment has no disk path, so the file itself has nowhere to go (attachments use the device file picker).
          ElMessage.warning(t("chat.editor.pasteFileUnsupported"));
        }
        return false;
      },
      // Dropping a file-tree node → insert a file link (intercept CodeMirror's default "insert the path
      // text" and stopPropagation so it does not also reach the shell's onDropFile, which would insert
      // it twice); dropping an OS file on desktop → handled the same way (preload resolves the absolute
      // path with webUtils).
      drop: (event) => {
        if (props.disabled) { event.preventDefault(); event.stopPropagation(); return true; }
        const data = getDragData(event.dataTransfer);
        if (data && view) {
          event.preventDefault();
          event.stopPropagation();
          insertFile(data.deviceId, data.path, data.type === "directory");
          return true;
        }
        const droppedFiles = event.dataTransfer?.files?.length ?? 0;
        const localPaths = droppedFiles ? readLocalFilePaths() : [];
        if (localPaths.length && view) {
          event.preventDefault();
          event.stopPropagation();
          for (const f of localPaths) insertFile("local", f.path, f.isDir);
          return true;
        }
        return false;
      },
    }),
    keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
  ];
  exts.push(cmPlaceholder(props.placeholder || t("chat.input.placeholder")));
  exts.push(editability.of([EditorState.readOnly.of(props.disabled), EditorView.editable.of(!props.disabled)]));
  return exts;
}

const editability = new Compartment();
function createState(doc: string): EditorState {
  return EditorState.create({ doc, extensions: buildExtensions() });
}

function releaseEmptyMenuTab(event: KeyboardEvent) {
  if (event.key === 'Tab' && fileSearch.visible.value && fileSearch.mode.value === 'files' && !fileSearch.items.value.length && !composing.value && !event.isComposing) {
    // The teleported menu follows unrelated page controls in tab order. Move directly to
    // retry so removing the close button does not make recovery unreachable by keyboard.
    if (!event.shiftKey && ((fileSearch.error.value && fileSearch.retryable.value) || fileSearch.incomplete.value)) {
      event.preventDefault();
      filePanelRef.value?.focusRetry();
    } else closeFilePanel();
    // Stop before CodeMirror's indentWithTab; otherwise preserve the default focus move.
    event.stopPropagation();
  }
}
function mount() {
  if (!hostRef.value || view) return;
  hostRef.value.addEventListener('keydown', releaseEmptyMenuTab, true);
  view = new EditorView({ state: createState(props.modelValue), parent: hostRef.value });
}

watch(
  () => props.modelValue,
  (val) => {
    if (!view) return;
    if (val !== view.state.doc.toString()) {
      closeFilePanel();
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: val } });
    }
  },
);
watch(() => props.disabled, disabled => {
  if (disabled) closeSlashPanel();
  view?.dispatch({ effects: editability.reconfigure([EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled)]) });
});

// === Public interface ===
function insertFile(deviceId: string, path: string, isDir = false) {
  if (!view || view.state.readOnly) return;
  const pos = view.state.selection.main.head;
  // Standard file link (the same format message rendering uses): a directory is expressed with a trailing slash.
  const text = encodeFileLink(deviceId, path, undefined, isDir);
  view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length } });
  view.focus();
}

function clear() {
  if (!view) return;
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "" }, annotations: isolateHistory.of('full') });
}

/** Inserts a browser element reference token at the cursor (echoed after picking in the element picker). */
function insertElement(descriptor: string) {
  if (!view || view.state.readOnly || !descriptor) return;
  const pos = view.state.selection.main.head;
  const text = `@element[${descriptor}]`;
  view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length } });
  view.focus();
}

/**
 * Inserts an @content file-content range reference token at the cursor (echoed after the selection
 * hint in the file panel).
 * payload is the already-encoded range/content segment (the output of encodeContentPayload).
 */
function insertContent(deviceId: string, filename: string, path: string, payload: string) {
  if (!view || view.state.readOnly || !payload) return;
  const pos = view.state.selection.main.head;
  const text = `@content[${deviceId}:${path}:${payload}]`;
  view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length } });
  view.focus();
}

function focus(position?: "end") {
  if (!view) return;
  if (position === "end") {
    view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true });
  }
  view.focus();
}

/** Inserts an already-encoded self-describing annotation token at the cursor. */
function insertAnnotation(token: string): boolean {
  if (!view || view.state.readOnly || !token.startsWith("@annotation[")) return false;
  const pos = view.state.selection.main.head;
  view.dispatch({ changes: { from: pos, insert: token }, selection: { anchor: pos + token.length } });
  view.focus();
  return true;
}

watch(() => props.annotationImages, () => {
  hideElementPopover(editorPopoverOwner);
  if (view) view.dispatch({ effects: [] });
}, { deep: true });

defineExpose({ insertFile, insertElement, insertAnnotation, insertContent, clear, focus, blur: () => view?.contentDOM.blur() });

onMounted(() => {
  nextTick(mount);
});
onBeforeUnmount(() => {
  hideElementPopover(editorPopoverOwner);
  closeSlashPanel();
  closeFilePanel();
  hostRef.value?.removeEventListener('keydown', releaseEmptyMenuTab, true);
  view?.destroy();
  view = null;
});
</script>

<style scoped>
.chat-editor {
  position: relative;
  width: 100%;
}
.ce-host {
  width: 100%;
  min-height: var(--size-6);
}
.chat-editor :deep(.cm-editor) {
  outline: none;
}
.chat-editor :deep(.cm-editor.cm-focused) {
  outline: none;
}
</style>
