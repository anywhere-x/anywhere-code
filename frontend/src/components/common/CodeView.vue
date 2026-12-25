<template>
  <div ref="hostRef" class="code-view"></div>
</template>

<script setup lang="ts">
/**
 * Read-only code view — uses the project's own renderCode (@anywhere-x/markdown-renderer) for syntax highlighting.
 *
 * Distinct from the editable CodeEditor: this component only displays, reusing MarkdownRenderer's built-in code-block
 * rendering (the same highlight theme, so it looks identical to code blocks in the conversation). Suited to showing JSON config,
 * tool input_schema and the like.
 */
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { renderCodeCard } from "@anywhere-x/markdown-renderer";
import { createDefaultHighlighter } from "@anywhere-x/markdown-renderer";

const props = withDefaults(
  defineProps<{
    code: string;
    language?: string;
    /** Card title copy (renderCode options.title); defaults to the language name. */
    title?: string;
    /** Maximum height of the code area (renderCode options.maxHeight): a number of px / a string such as "48vh";
        the code area scrolls inside the card. 400px by default. */
    maxHeight?: number | string;
  }>(),
  { language: "json" },
);

const hostRef = ref<HTMLDivElement | null>(null);

// 高亮器只建一次：语言注册在这一步完成，避免每次重渲染重复注册。
const highlighter = createDefaultHighlighter();

function render() {
  if (!hostRef.value) return;
  hostRef.value.innerHTML = "";
  renderCodeCard(hostRef.value, props.code || "", props.language, {
    title: props.title,
    maxHeight: props.maxHeight,
    highlightjs: highlighter,
  });
}

onMounted(render);
watch(() => [props.code, props.language, props.title, props.maxHeight], render);
onBeforeUnmount(() => {
  if (hostRef.value) hostRef.value.innerHTML = "";
});
</script>

<style scoped>
/* renderCode 1.10 ships a flat card of its own (surface + language title + icon button), so the container only handles the scroll height
   limit and no longer draws its own border/background, avoiding a double frame. */
.code-view {
  overflow: auto;
  max-height: 60vh;
}
.code-view :deep(code.md-code-content.hljs) {
  background: transparent;
  color: var(--hljs-color, inherit);
}
.code-view :deep(.hljs-comment),
.code-view :deep(.hljs-quote) {
  color: var(--hljs-comment);
}
.code-view :deep(.hljs-keyword),
.code-view :deep(.hljs-selector-tag),
.code-view :deep(.hljs-literal) {
  color: var(--hljs-keyword);
}
.code-view :deep(.hljs-string),
.code-view :deep(.hljs-regexp),
.code-view :deep(.hljs-attribute) {
  color: var(--hljs-string);
}
.code-view :deep(.hljs-number),
.code-view :deep(.hljs-symbol),
.code-view :deep(.hljs-bullet) {
  color: var(--hljs-number);
}
.code-view :deep(.hljs-title),
.code-view :deep(.hljs-section),
.code-view :deep(.hljs-function) {
  color: var(--hljs-function);
}
.code-view :deep(.hljs-variable),
.code-view :deep(.hljs-template-variable),
.code-view :deep(.hljs-params) {
  color: var(--hljs-variable);
}
</style>
