<template>
  <div class="code-editor" :class="{ 'is-invalid': !!error }" :style="{ '--ce-min': minHeight }">
    <div v-if="languageLoadState === 'reload-required'" class="code-editor-language-error" role="status">
      <span>{{ translate(recoveryFailed ? 'common.moduleRecoveryFailed' : 'common.languageLoadFailed') }}</span>
      <button type="button" @click="requestLanguageReload">{{ translate('common.reloadApp') }}</button>
    </div>
    <div ref="hostRef" class="code-editor-host"></div>
  </div>
</template>

<script setup lang="ts">
/**
 * Code editor — built on CodeMirror 6, wrapping multi-language syntax highlighting.
 *
 * Design goals:
 * - visuals use VS Code Dark+/Light+ syntax colours and switch with the app's light/dark theme hot (Compartment
 *   replacement, no editor rebuild, no undo-stack loss). The editor chrome (background/cursor/line numbers) still reads CSS variables.
 * - two-way v-model; an external value change syncs into the editor (the cursor does not jump).
 * - readonly / placeholder / error-state border.
 * - the language prop accepts a file extension (such as "py"/"ts"/"json") and maps it via loadEditorLanguage to the
 *   matching CodeMirror language package; an unknown extension falls back to plain text (still editable, just unhighlighted).
 *
 * No syntax validation happens in this component; JSON validity is judged by the caller on save, which then passes error to highlight it.
 */
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, placeholder as cmPlaceholder } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { loadEditorLanguage } from "./editorLanguages";
import { createEditorLanguageController, type EditorLanguageLoadState } from "./editorLanguageController";
import { requestModuleReload } from "../../utils/moduleRecovery";
import { t as translate } from "../../composables/useLocale";

const props = withDefaults(
  defineProps<{
    modelValue: string;
    /** Language: a file extension (such as "py"/"ts"/"json"/"md"). Unknown extensions mean plain-text mode. */
    language?: string;
    readonly?: boolean;
    /** Suspend document selection tracking while the host panel is hidden; retain the editor state. */
    active?: boolean;
    placeholder?: string;
    /** Accessible name for the editable document. */
    ariaLabel?: string;
    /** Use Tab for indentation. Dialogs can leave it available for focus navigation. */
    indentOnTab?: boolean;
    /** When true the border turns red (external validation failure hint). */
    error?: boolean;
    /** Minimum number of lines (stretches the editing area). */
    minHeight?: number;
    /** Theme: decides the syntax colour scheme ("dark" → VS Code Dark+, "light" → VS Code Light+).
     *  Passed in by the parent (such as appStore.theme); the component itself knows nothing about the store. */
    theme?: string;
    /** Scroll position to restore after mount (for tab unload/rebuild); only applied on the first mount. */
    initialScrollTop?: number;
  }>(),
  {
    language: "",
    readonly: false,
    active: true,
    placeholder: "",
    ariaLabel: "",
    indentOnTab: true,
    error: false,
    minHeight: 8,
    theme: "dark",
    initialScrollTop: 0,
  },
);
const emit = defineEmits<{
  "update:modelValue": [value: string];
  /** Scroll position changed (the caller records the viewport before switching tabs away). */
  scroll: [scrollTop: number];
  /** Selection changed (used by the file panel's @content hint); null when there is no selection (cursor only). */
  "selection-range": [
    range: { startLine: number; startCol: number; endLine: number; endCol: number } | null,
  ];
}>();

const hostRef = ref<HTMLDivElement | null>(null);
let view: EditorView | null = null;
/** selectionchange pass-through handler (bound only while active). */
let selectionChangeHandler: (() => void) | null = null;
/** Syntax highlighting lives in a Compartment so a theme switch replaces it hot without rebuilding the editor. */
const highlightCompartment = new Compartment();
const languageCompartment = new Compartment();
const readonlyCompartment = new Compartment();
const placeholderCompartment = new Compartment();
const accessibilityCompartment = new Compartment();
let recoveryOwner = new AbortController();
const languageLoadState = ref<EditorLanguageLoadState>("idle");
const recoveryFailed = ref(false);
const languageLoader = createEditorLanguageController(loadEditorLanguage, (extension) => {
  view?.dispatch({ effects: languageCompartment.reconfigure(extension) });
}, (state) => {
  if (state === "loading") { recoveryOwner.abort(); recoveryOwner = new AbortController(); }
  languageLoadState.value = state;
  recoveryFailed.value = false;
});
async function requestLanguageReload() {
  const owner = recoveryOwner;
  try {
    await requestModuleReload(owner.signal);
  } catch (error) {
    if (owner.signal.aborted) return;
    recoveryFailed.value = true;
    console.error("Unable to confirm editor module recovery", error);
  }
}
function focus(): void {
  view?.focus();
}

defineExpose({ languageLoadState, requestLanguageReload, focus });

/** VS Code Dark+ (dark) style syntax highlighting. */
const darkHighlightStyle = HighlightStyle.define([
  { tag: t.keyword, color: "#569cd6" },
  { tag: [t.controlKeyword, t.operatorKeyword], color: "#c586c0" },
  { tag: [t.name, t.deleted, t.character, t.macroName], color: "#9cdcfe" },
  { tag: [t.function(t.variableName), t.labelName], color: "#dcdcaa" },
  { tag: [t.color, t.constant(t.name), t.standard(t.name)], color: "#4fc1ff" },
  { tag: [t.definition(t.name), t.separator], color: "#9cdcfe" },
  { tag: [t.typeName, t.className, t.number, t.string, t.unit, t.escape, t.regexp], color: "#ce9178" },
  { tag: [t.definition(t.typeName)], color: "#4ec9b0" },
  { tag: t.comment, color: "#6a9955" },
  { tag: t.invalid, color: "#f44747" },
]);

/** VS Code Light+ (light) style syntax highlighting. */
const lightHighlightStyle = HighlightStyle.define([
  { tag: t.keyword, color: "#0000ff" },
  { tag: [t.controlKeyword, t.operatorKeyword], color: "#af00db" },
  { tag: [t.name, t.deleted, t.character, t.macroName], color: "#001080" },
  { tag: [t.function(t.variableName), t.labelName], color: "#795e26" },
  { tag: [t.color, t.constant(t.name), t.standard(t.name)], color: "#0070c1" },
  { tag: [t.definition(t.name), t.separator], color: "#001080" },
  { tag: [t.typeName, t.className, t.number, t.string, t.unit, t.escape, t.regexp], color: "#a31515" },
  { tag: [t.definition(t.typeName)], color: "#267f99" },
  { tag: t.comment, color: "#008000" },
  { tag: t.invalid, color: "#cd3131" },
]);

/** Editor chrome (background/cursor/line numbers etc.) — all read from CSS variables, adapting to light and dark automatically. */
function buildTheme(): Extension {
  return EditorView.theme({
    "&": {
      backgroundColor: "var(--el-fill-color-blank, #ffffff)",
      color: "var(--color-text-primary, #25272a)",
      fontSize: "var(--font-size-xs)",
      fontFamily: "var(--font-mono, monospace)",
      height: "100%",
    },
    ".cm-content": {
      caretColor: "var(--color-primary, #59677d)",
      padding: "var(--space-2-5) var(--space-3)",
    },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--color-primary, #59677d)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "var(--color-primary-bg, #eef0f4)",
    },
    ".cm-gutters": {
      backgroundColor: "transparent",
      color: "var(--color-text-tertiary, #8b9098)",
      border: "none",
    },
    ".cm-activeLineGutter": { backgroundColor: "transparent" },
    ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--color-bg-hover, #efefed) 50%, transparent)" },
    ".cm-placeholder": {
      color: "var(--color-text-placeholder, #a8adb4)",
      fontStyle: "italic",
    },
    ".cm-scroller": {
      fontFamily: "var(--font-mono, monospace)",
      lineHeight: "1.55",
    },
  });
}

function contentAttributes(label: string): Extension {
  return label ? EditorView.contentAttributes.of({ "aria-label": label }) : [];
}

function buildExtensions(): Extension[] {
  return [
    lineNumbers(),
    history(),
    bracketMatching(),
    indentOnInput(),
    // The editor stays usable while only the selected language's parser is fetched.
    languageCompartment.of([]),
    readonlyCompartment.of(EditorState.readOnly.of(props.readonly)),
    placeholderCompartment.of(props.placeholder ? cmPlaceholder(props.placeholder) : []),
    accessibilityCompartment.of(contentAttributes(props.ariaLabel)),
    // Syntax highlighting switches hot with the app's light/dark theme (VS Code Dark+/Light+ colours); no editor rebuild needed.
    highlightCompartment.of(syntaxHighlighting(props.theme === "dark" ? darkHighlightStyle : lightHighlightStyle)),
    buildTheme(),
    // Undo/redo take precedence over defaultKeymap so browser/framework defaults cannot swallow them.
    keymap.of([
      { key: "Mod-z", run: undo, preventDefault: true },
      { key: "Mod-Shift-z", run: redo, preventDefault: true },
      { key: "Mod-y", run: redo, preventDefault: true },
    ]),
    keymap.of([...defaultKeymap, ...historyKeymap, ...(props.indentOnTab ? [indentWithTab] : [])]),
    EditorView.lineWrapping,
    EditorView.updateListener.of((u) => {
      if (u.docChanged) emit("update:modelValue", u.state.doc.toString());
    }),
  ];
}

function createState(doc: string): EditorState {
  return EditorState.create({ doc, extensions: buildExtensions() });
}

function mount() {
  if (!hostRef.value || view) return;
  view = new EditorView({ state: createState(props.modelValue), parent: hostRef.value });
  void languageLoader.select(props.language);
  // Restore the scroll position (for tab unload/rebuild): scroll into place once after DOM layout is done.
  if (props.initialScrollTop > 0) {
    requestAnimationFrame(() => {
      const scroller = view?.scrollDOM;
      if (scroller) scroller.scrollTop = props.initialScrollTop;
    });
  }
  // Pass scroll events through (to record the scroll position before switching tabs away).
  view.scrollDOM.addEventListener("scroll", () => {
    if (view) emit("scroll", view.scrollDOM.scrollTop);
  });
  syncSelectionTracking();
}

function stopSelectionTracking() {
  if (!selectionChangeHandler) return;
  document.removeEventListener("selectionchange", selectionChangeHandler);
  selectionChangeHandler = null;
}
function syncSelectionTracking() {
  if (!view || !props.active) { stopSelectionTracking(); return; }
  if (selectionChangeHandler) return;
  // selectionchange only fires on document. Keep this pass-through detached while hidden,
  // without rebuilding the CodeMirror state or losing its history/selection/viewport.
  const onSelectionChange = () => {
    if (!view || !props.active) return;
    const sel = view.state.selection.main;
    if (sel.empty) {
      emit("selection-range", null);
      return;
    }
    const from = view.state.doc.lineAt(sel.from);
    const to = view.state.doc.lineAt(sel.to);
    emit("selection-range", {
      startLine: from.number,
      startCol: sel.from - from.from,
      endLine: to.number,
      endCol: sel.to - to.from,
    });
  };
  document.addEventListener("selectionchange", onSelectionChange);
  selectionChangeHandler = onSelectionChange;
}

watch(() => props.active, active => {
  syncSelectionTracking();
  if (!active) emit("selection-range", null);
}, { flush: "sync" });

// Value change: dispatch only a text change so history (the undo stack) survives. setState would clear history,
// making a v-model write-back impossible to undo.
watch(
  () => props.modelValue,
  (val) => {
    if (!view) return;
    if (val !== view.state.doc.toString()) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: val } });
    }
  },
);
// Configuration and late syntax imports only replace their compartments, preserving
// the current document, undo stack, selection, scroll position and independent theme.
watch(() => props.language, (language) => { if (view) void languageLoader.select(language); });
watch(
  () => [props.readonly, props.placeholder, props.ariaLabel] as const,
  ([readonly, placeholder, label]) => {
    view?.dispatch({ effects: [
      readonlyCompartment.reconfigure(EditorState.readOnly.of(readonly)),
      placeholderCompartment.reconfigure(placeholder ? cmPlaceholder(placeholder) : []),
      accessibilityCompartment.reconfigure(contentAttributes(label)),
    ] });
  },
);
// Apply a theme switch: replace the syntax colours hot (VS Code Dark+/Light+) without rebuilding the editor or clearing the undo stack.
watch(
  () => props.theme,
  (theme) => {
    if (!view) return;
    view.dispatch({
      effects: highlightCompartment.reconfigure(
        syntaxHighlighting(theme === "dark" ? darkHighlightStyle : lightHighlightStyle),
      ),
    });
  },
);

onMounted(mount);
onBeforeUnmount(() => {
  recoveryOwner.abort();
  languageLoader.dispose();
  stopSelectionTracking();
  view?.destroy();
  view = null;
});
</script>

<style scoped>
.code-editor {
  /* No border, no rounded corners — the editor blends into its container and adds no outline on focus.
     The error state still keeps the left colour bar (is-invalid). */
  border: 0;
  border-radius: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background: var(--el-fill-color-blank, var(--color-bg-primary));
  min-height: calc(var(--ce-min, 8) * 1.6em + var(--size-5));
}
.code-editor-host { flex: 1; min-height: 0; }
.code-editor-language-error {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
}
.code-editor-language-error button {
  flex-shrink: 0;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-xs);
  background: var(--color-bg-primary);
  color: var(--color-text-primary);
  cursor: pointer;
}
.code-editor :deep(.cm-editor) {
  height: 100%;
}
.code-editor :deep(.cm-scroller) {
  overflow: auto;
}
/* Remove CodeMirror's default outline on focus (the editor has no border and needs no focus outline) */
.code-editor :deep(.cm-editor.cm-focused) {
  outline: none;
}
.code-editor.is-invalid {
  border-left: 2px solid var(--color-danger, #c45c4a);
}
</style>
