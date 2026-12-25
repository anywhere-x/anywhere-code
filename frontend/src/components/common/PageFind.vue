<template>
  <Teleport to="body">
    <div v-if="open" ref="bar" class="page-find" role="search" data-window-no-drag @keydown.stop="onBarKey">
      <input ref="input" v-model="query" type="search" autocomplete="off" :aria-label="label" :placeholder="label" />
      <span aria-live="polite">{{ count ? index + 1 : 0 }} / {{ count }}</span>
      <button type="button" :disabled="!count" :aria-label="t('find.previous')" @click="move(-1)"><ArrowUp /></button>
      <button type="button" :disabled="!count" :aria-label="t('find.next')" @click="move(1)"><ArrowDown /></button>
      <button type="button" :aria-label="t('find.close')" @click="close()"><Close /></button>
    </div>
  </Teleport>
</template>
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Compartment, StateEffect } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { ArrowDown, ArrowUp, Close } from "../../icons/element";
import { t } from "../../composables/useLocale";
import { onUserScopeReset } from "../../utils/userScope";
import { revealRange, textRanges } from "../../utils/textFind";

const open = ref(false), inFile = ref(false), query = ref("");
const count = ref(0), index = ref(0);
const bar = ref<HTMLElement>(), input = ref<HTMLInputElement>();
const label = computed(() => t(inFile.value ? "find.file" : "find.page"));
const findLayer = new Compartment();
let root: HTMLElement | null = null;
let editor: EditorView | null = null;
let restore: HTMLElement | null = null;
let ranges: Range[] = [];
let positions: Array<{ from: number; to: number }> = [];
let owner = "";
let frame = 0;
const observer = new MutationObserver(() => {
  if (!open.value || frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    if (!root?.isConnected || !root.checkVisibility() || (root.dataset.findFile ?? "") !== owner) return close(false);
    if (!editor) search(false);
  });
});
function close(focus = true) {
  observer.disconnect();
  cancelAnimationFrame(frame);
  frame = 0;
  CSS.highlights?.delete("page-matches");
  CSS.highlights?.delete("page-current");
  if (editor?.dom.isConnected && findLayer.get(editor.state)) editor.dispatch({ effects: findLayer.reconfigure([]) });
  if (focus && restore?.isConnected) restore.focus({ preventScroll: true });
  root = editor = restore = null;
  open.value = false;
  ranges = [];
  positions = [];
  query.value = "";
}
function paint(scroll: boolean) {
  if (editor) {
    const marks = Decoration.set(positions.map(({ from, to }, i) => Decoration.mark({ class: i === index.value ? "find-current" : "find-match" }).range(from, to)));
    const effects = [findLayer.reconfigure(EditorView.decorations.of(marks))];
    const pos = positions[index.value];
    if (scroll && pos) effects.push(EditorView.scrollIntoView(pos.from, { y: "center", x: "nearest" }));
    editor.dispatch({ effects });
  } else {
    const range = ranges[index.value];
    CSS.highlights.delete("page-current");
    if (!range) return;
    const current = new Highlight(range);
    current.priority = 2;
    CSS.highlights.set("page-current", current);
    if (scroll) revealRange(range);
  }
}
function search(scroll = true) {
  if (!root) return;
  const needle = query.value;
  if (editor) {
    const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
    positions = needle ? Array.from(editor.state.doc.toString().matchAll(pattern), m => ({ from: m.index, to: m.index + m[0].length })) : [];
    count.value = positions.length;
  } else {
    ranges = textRanges(root, needle);
    const marks = new Highlight();
    for (const range of ranges) marks.add(range);
    CSS.highlights.set("page-matches", marks);
    count.value = ranges.length;
  }
  index.value = scroll ? 0 : Math.max(0, Math.min(count.value - 1, index.value));
  paint(scroll);
}
function move(delta: number) {
  if (!count.value) return;
  index.value = (index.value + delta + count.value) % count.value;
  paint(true);
}
function onBarKey(e: KeyboardEvent) {
  if (e.isComposing) return;
  if (e.key === "Escape") { e.preventDefault(); close(); }
  if (e.key === "Enter" && e.target === input.value) { e.preventDefault(); move(e.shiftKey ? -1 : 1); }
}
function shortcut(e: KeyboardEvent) {
  if (e.isComposing || e.shiftKey || e.altKey || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
  const target = e.target instanceof HTMLElement ? e.target : document.body;
  if (target.closest(".wp-tree")) return;
  e.preventDefault();
  e.stopPropagation();
  if (bar.value?.contains(target)) { input.value?.select(); return; }
  const file = target.closest(".wp-editor")?.querySelector<HTMLElement>(".wp-editor-content");
  const scope = file ?? target.closest<HTMLElement>('[role="dialog"], .skeleton-timeline')
    ?? document.querySelector<HTMLElement>(".chat-pane .skeleton-timeline, .app-content .settings-view")
    ?? document.querySelector<HTMLElement>(".app-content") ?? document.body;
  const cm = file?.querySelector<HTMLElement>(".cm-content");
  const view = cm && EditorView.findFromDOM(cm);
  const selection = window.getSelection();
  const selected = view ? view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)
    : selection?.anchorNode && scope.contains(selection.anchorNode) ? selection.toString() : "";
  close(false);
  CSS.highlights.delete("session-match");
  restore = target;
  root = scope;
  owner = root.dataset.findFile ?? "";
  inFile.value = !!file;
  editor = view ?? null;
  if (editor && findLayer.get(editor.state) === undefined) editor.dispatch({ effects: StateEffect.appendConfig.of(findLayer.of([])) });
  open.value = true;
  count.value = 0;
  if (selected && selected.length <= 512 && !selected.includes("\n")) query.value = selected;
  observer.observe(root, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["data-find-file"] });
  void nextTick(() => { input.value?.focus(); input.value?.select(); });
}
function outside(event: Event) { if (open.value && !bar.value?.contains(event.target as Node)) close(false); }
watch(query, () => search());
const stop = onUserScopeReset(() => close(false));
onMounted(() => {
  window.addEventListener("keydown", shortcut, true);
  window.addEventListener("pointerdown", outside, true);
  window.addEventListener("hashchange", outside);
});
onBeforeUnmount(() => {
  stop(); close(false);
  window.removeEventListener("keydown", shortcut, true);
  window.removeEventListener("pointerdown", outside, true);
  window.removeEventListener("hashchange", outside);
});
</script>
<style>
.page-find { position: fixed; z-index: 5000; right: 18px; top: 48px; display: flex; align-items: center; gap: 4px; padding: 6px 8px; border-radius: 10px; color: var(--color-text-primary); background: var(--el-bg-color, Canvas); box-shadow: 0 4px 18px #0003; border: 1px solid var(--el-border-color, #8885); }
.page-find input { width: min(210px, 38vw); background: transparent; color: inherit; border: none; outline: none; padding: 6px; font: inherit; }
.page-find span { color: var(--color-text-secondary); font-size: 12px; white-space: nowrap; padding: 0 6px; }
.page-find button { display: grid; place-items: center; width: 26px; height: 26px; border: none; color: inherit; background: transparent; border-radius: 5px; cursor: pointer; }
.page-find button:hover { background: var(--color-bg-hover); }
.page-find button:disabled { opacity: .4; }
.page-find svg { width: 16px; height: 16px; }
::highlight(page-matches) { background-color: #ffe499; color: #211700; }
::highlight(page-current) { background-color: #ffac36; color: #211700; }
.cm-editor .find-match { background-color: #ffe499; color: #211700; }
.cm-editor .find-current { background-color: #ffac36; color: #211700; }
</style>
