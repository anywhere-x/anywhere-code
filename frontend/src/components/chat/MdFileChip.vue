<template>
  <!-- File reference chip: reuses the user-message attachment chip visuals (FileTypeIcon +
       filename, clickable to open). Used by MarkdownRenderer's fileComponent callback for the file
       cards of show/files blocks. With exists=false (missing file) it is greyed out and not
       clickable. -->
  <span
    class="md-file-chip"
    :class="{ clickable: available, disabled: !available }"
    role="link"
    :aria-disabled="!available"
    :title="titleText"
    @mouseenter="showChipPopover($event.currentTarget as HTMLElement, t('chat.chip.fileTitle', { name: filename }), titleText)"
    @mouseleave="scheduleHideElementPopover"
    @click="onClick"
  >
    <FileTypeIcon :name="filename" :is-dir="isDir" :size="16" class="md-file-chip-icon" />
    <span class="md-file-chip-name">{{ filename }}</span>
  </span>
</template>

<script setup lang="ts">
/**
 * Markdown file reference chip — the card for a single file/directory inside a show/files
 * block.
 *
 * Visuals and interaction follow the user-message attachment chip (styles under
 * .user-file-chip in MessageTimeline.css): a colored FileTypeIcon plus the filename, and a
 * click emits openFile on the session bus to raise the file panel on the right.
 *
 * MarkdownRenderer.vue's fileComponent callback mounts it onto a bare DOM node via
 * createApp. The session bus is provided with app.provide (the micro app is not inside
 * ChatView's provide tree, so inject needs an explicit provider).
 */
import { computed } from "vue";
import FileTypeIcon from "../common/FileTypeIcon.vue";
import { useSessionBus, SESSION_BUS_EVENTS } from "../../composables/useSessionBus";
import { showChipPopover, scheduleHideElementPopover } from "../../utils/elementPopover";
import { t } from "../../composables/useLocale";

const props = withDefaults(
  defineProps<{
    /** Absolute path (the fileSymbol handed to fileComponent, with deviceId already stripped). */
    path: string;
    /** Owning device id (Mi() strips the prefix, so the callback side adds it back as a fallback). */
    deviceId?: string;
    /** Whether this is a directory. */
    isDir?: boolean;
    /** Whether the file exists (confirmed by stat). Missing files are greyed out and not clickable. */
    exists?: boolean;
  }>(),
  { isDir: false, exists: true },
);

const bus = useSessionBus();
const available = computed(() => !!props.deviceId && props.exists);
const filename = computed(() => props.path.split("/").pop() || props.path);
const titleText = computed(() => {
  if (!props.deviceId) return t("chat.chip.deviceUnavailable", { path: props.path });
  if (!props.exists) return t("chat.chip.fileMissing", { device: props.deviceId, path: props.path });
  const action = props.isDir ? t("chat.chip.revealDirectory") : t("chat.chip.open");
  return t("chat.chip.clickToAct", { device: props.deviceId, path: props.path, action });
});

function onClick() {
  if (!bus || !available.value || !props.deviceId) return;
  bus.emit(SESSION_BUS_EVENTS.openFile, {
    deviceId: props.deviceId,
    path: props.path,
    isDir: props.isDir === true,
  });
  bus.emit(SESSION_BUS_EVENTS.focusDockFiles, undefined);
}
</script>

<style scoped>
/* Same visuals as the user-message attachment chip (.user-file-chip), block-level display only inside the markdown body. */
.md-file-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-0-5) var(--space-1-5);
  border-radius: var(--radius-subtle);
  font-size: var(--font-size-xs);
  line-height: 1;
  max-width: var(--size-65);
  margin: var(--space-0-5) 0;
  white-space: nowrap;
  box-sizing: border-box;
  user-select: none;
  background: color-mix(in srgb, var(--color-primary, #59677d) 10%, var(--color-bg-secondary, #f2eee6));
  border: 1px solid color-mix(in srgb, var(--color-primary, #59677d) 24%, var(--color-border-light, #e8e2d8));
  color: var(--color-text-primary, #2d2a26);
}
.md-file-chip-icon { flex-shrink: 0; width: var(--size-4); height: var(--size-4); }
.md-file-chip-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.md-file-chip.clickable { cursor: pointer; transition: all var(--transition-fast, 0.2s ease); }
.md-file-chip.clickable:hover {
  border-color: var(--color-primary, #59677d);
  color: var(--color-primary, #59677d);
  background: color-mix(in srgb, var(--color-primary, #59677d) 18%, var(--color-bg-secondary, #f2eee6));
}
/* Missing file: greyed out and non-interactive, distinct from a normal clickable chip. */
.md-file-chip.disabled {
  opacity: 0.5;
  cursor: not-allowed;
  border-style: dashed;
}
</style>
