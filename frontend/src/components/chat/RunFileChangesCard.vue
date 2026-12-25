<template>
  <section class="run-file-changes" :aria-label="t('chat.fileChanges.title', { count: files.length })">
    <header class="changes-header">
      <span class="changes-icon"><ChatIcon name="edit-file" /></span>
      <strong class="changes-heading">{{ t('chat.fileChanges.title', { count: files.length }) }}</strong>
      <span class="changes-counts" :title="t('chat.fileChanges.countHint')">
        <span class="added">+{{ totalAdded ?? '?' }}</span>
        <span class="removed">−{{ totalRemoved ?? '?' }}</span>
      </span>
    </header>
    <section v-for="group in deviceGroups" :key="group.key" class="device-group" :aria-label="t('chat.fileChanges.deviceGroup', { device: group.label })">
      <h3 class="device-heading" :title="group.deviceId || t('chat.fileChanges.unknownDevice')">
        <DeviceTypeIcon :type="group.type" />
        <span>{{ group.label }}</span>
      </h3>
      <div v-for="file in group.files" :key="file.key" class="changed-file">
        <div class="file-row" :class="{ 'is-open': isOpen(file.key) }">
          <button type="button" class="file-toggle" :title="file.path" :aria-label="file.path" :aria-expanded="isOpen(file.key)" @click="toggleFile(file.key)" />
          <span class="changed-path">
            <span class="file-name">
              <FileTypeIcon :name="file.path" :size="16" />
              <button v-if="file.deviceId && sessionBus" type="button" class="base-name file-open" :title="file.path" :aria-label="t('chat.fileChanges.openFile', { path: file.path })" @click.stop="openFile(file)">{{ baseName(file.path) }}</button>
              <span v-else class="base-name">{{ baseName(file.path) }}</span>
            </span>
            <TailPath class="detail-path" :path="file.path" />
          </span>
          <span class="changes-counts" :title="t('chat.fileChanges.countHint')"><span class="added">+{{ file.added ?? '?' }}</span><span class="removed">−{{ file.removed ?? '?' }}</span></span>
          <ChatIcon name="arrow-right" class="file-arrow" :class="{ open: isOpen(file.key) }" />
        </div>
        <div v-if="isOpen(file.key)" class="file-diffs">
          <p v-if="file.edits.length > 1" class="changes-hint">{{ t('chat.fileChanges.editsHint', { count: file.edits.length }) }}</p>
          <div v-for="edit in file.edits" :key="edit.key" class="edit-diff">
            <UnifiedDiffPreview v-if="edit.change.patch" :patch="edit.change.patch" :truncated="edit.change.patch_truncated" />
            <p v-else class="changes-hint">{{ t('chat.fileChanges.noPreview') }}</p>
            <p v-if="edit.change.patch_truncated" class="changes-hint">{{ t('chat.fileChanges.truncated') }}</p>
          </div>
        </div>
      </div>
    </section>
    <button v-if="files.length > previewCount" type="button" class="show-more" :aria-expanded="showAll" @click="showAll = !showAll">
      {{ t(showAll ? 'chat.fileChanges.showLess' : 'chat.fileChanges.showMore', { count: files.length - previewCount }) }}
      <ChatIcon name="arrow-right" :class="{ open: showAll }" />
    </button>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import ChatIcon from './ChatIcon.vue';
import FileTypeIcon from '../common/FileTypeIcon.vue';
import DeviceTypeIcon from '../common/DeviceTypeIcon.vue';
import TailPath from '../common/TailPath.vue';
import UnifiedDiffPreview from './UnifiedDiffPreview.vue';
import { devicesState } from '../../caches/devices';
import { deviceDisplayName } from '../../utils/deviceDisplay';
import { t } from '../../composables/useLocale';
import { useSessionBus, SESSION_BUS_EVENTS } from '../../composables/useSessionBus';
import { sumFileChangeCounts, type RunChangedFile } from '../../view/runFileChanges';

const props = defineProps<{ files: RunChangedFile[] }>();
const sessionBus = useSessionBus();
function openFile(file: RunChangedFile): void {
  if (!file.deviceId || !sessionBus) return;
  sessionBus.emit(SESSION_BUS_EVENTS.openFile, { deviceId: file.deviceId, path: file.path, isDir: false });
  sessionBus.emit(SESSION_BUS_EVENTS.focusDockFiles, undefined);
}
const previewCount = 3;
const showAll = ref(false);
const openFiles = ref(new Set<string>());
const visibleFiles = computed(() => showAll.value ? props.files : props.files.slice(0, previewCount));
const totalAdded = computed(() => sumFileChangeCounts(props.files.map(file => file.added)));
const totalRemoved = computed(() => sumFileChangeCounts(props.files.map(file => file.removed)));
const deviceGroups = computed(() => {
  const groups = new Map<string, { key: string; deviceId: string | null; label: string; type?: string; files: RunChangedFile[] }>();
  for (const file of visibleFiles.value) {
    const key = JSON.stringify(file.deviceId);
    let group = groups.get(key);
    if (!group) {
      // Names are display metadata only. Group identity always comes from the tool's execution fact.
      const device = devicesState.deviceCatalog.value.find(item => item.device_id === file.deviceId)
        || devicesState.managedDevices.value.find(item => item.device_id === file.deviceId);
      group = { key, deviceId: file.deviceId, label: deviceDisplayName(device, file.deviceId || t('chat.fileChanges.unknownDevice')), type: device?.type, files: [] };
      groups.set(key, group);
    }
    group.files.push(file);
  }
  return [...groups.values()];
});
function isOpen(key: string): boolean { return openFiles.value.has(key); }
function toggleFile(key: string): void {
  const next = new Set(openFiles.value);
  if (next.has(key)) next.delete(key); else next.add(key);
  openFiles.value = next;
}
function baseName(path: string): string { return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1); }
</script>

<style scoped>
.run-file-changes {
  --changes-border: color-mix(in srgb, var(--color-border) 65%, transparent);
  --changes-divider: color-mix(in srgb, var(--color-border) 38%, transparent);
  --changes-wash: color-mix(in srgb, var(--color-primary) 5%, transparent);
  position: relative;
  margin: 12px 0 4px;
  border: 1px solid transparent;
  border-radius: 10px;
  overflow: hidden;
  background:
    linear-gradient(90deg, color-mix(in srgb, var(--color-primary) 5%, var(--color-bg-primary)), var(--color-bg-primary) 70%) padding-box,
    linear-gradient(90deg, color-mix(in srgb, var(--color-primary) 25%, var(--changes-border)), var(--changes-border) 70%) border-box;
  background-color: var(--color-bg-primary);
  color: var(--color-text-primary);
  font-size: var(--font-size-sm, 13px);
}
.changes-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--changes-divider);
  background: transparent;
}
.changes-icon { display: inline-flex; flex-shrink: 0; color: var(--color-primary); }
.changes-icon .chat-icon { width: 14px; height: 14px; }
.changes-heading { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: inherit; font-weight: 500; letter-spacing: .01em; }
.changes-counts { display: inline-flex; align-items: center; flex-shrink: 0; gap: 7px; font: 12px/1.5 var(--font-mono, 'SF Mono', Menlo, monospace); font-variant-numeric: tabular-nums; white-space: nowrap; }
.added { color: var(--color-success, #299c60); }
.removed { color: var(--color-danger, #df5452); }
.changes-header .changes-counts { gap: 5px; }
.changes-header .added, .changes-header .removed { padding: 1px 6px; border-radius: 4px; font-weight: 500; }
.changes-header .added { background: color-mix(in srgb, var(--color-success) 8%, transparent); }
.changes-header .removed { background: color-mix(in srgb, var(--color-danger) 7%, transparent); }
button { font: inherit; color: inherit; cursor: pointer; }
button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
.device-group { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; }
.device-group + .device-group { border-top: 1px solid var(--changes-divider); }
.device-heading { display: flex; align-items: center; gap: 4px; margin: 0; padding: 3px 2px; color: var(--color-text-tertiary); font-size: var(--font-size-xs, 12px); font-weight: 400; }
.device-heading span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.device-heading::after { content: ''; flex: 1; min-width: 12px; height: 1px; margin-left: 3px; background: var(--changes-divider); }
.changed-file { overflow: hidden; border: 1px solid var(--changes-divider); border-radius: 6px; background: transparent; transition: border-color .15s; }
.changed-file:hover { border-color: color-mix(in srgb, var(--color-primary) 25%, var(--changes-border)); }
.file-row { position: relative; display: flex; align-items: center; gap: 12px; width: 100%; padding: 8px 10px; text-align: left; transition: background-color .15s; }
.file-toggle { position: absolute; inset: 0; width: 100%; border: 0; background: transparent; }
.file-row > .changed-path, .file-row > .changes-counts, .file-row > .file-arrow { pointer-events: none; }
.file-row:hover, .file-row.is-open { background: var(--changes-wash); }
.changed-path { display: grid; grid-template-columns: minmax(0, .9fr) minmax(0, 1.1fr); align-items: center; column-gap: 24px; flex: 1; min-width: 0; white-space: nowrap; }
.file-name { display: inline-flex; align-items: center; gap: 7px; min-width: 0; font-weight: 500; }
.base-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.file-open { position: relative; z-index: 1; pointer-events: auto; padding: 0; border: 0; background: transparent; font: inherit; text-align: left; white-space: nowrap; }
.file-open:hover, .file-open:focus-visible { text-decoration: underline; text-underline-offset: 3px; }
.detail-path { min-width: 0; color: var(--color-text-tertiary); font-size: var(--font-size-xs, 12px); }
.file-arrow { flex-shrink: 0; width: 12px; height: 12px; color: var(--color-text-tertiary); opacity: .65; transition: transform .15s, color .15s, opacity .15s; }
.file-row:hover .file-arrow, .file-row.is-open .file-arrow { color: var(--color-primary); opacity: 1; }
.open { transform: rotate(90deg); }
.file-diffs {
  max-height: min(360px, 50vh);
  overflow-y: auto;
  overscroll-behavior-y: contain;
  border-top: 1px solid var(--changes-divider);
}
.edit-diff + .edit-diff { border-top: 1px dashed var(--changes-divider); }
.changes-hint { margin: 8px 10px; color: var(--color-text-secondary); font-size: var(--font-size-xs, 12px); line-height: 1.5; }
.show-more { display: flex; align-items: center; gap: 8px; padding: 10px 14px; width: 100%; border: 0; border-top: 1px solid var(--changes-divider); background: transparent; color: var(--color-text-secondary); text-align: left; transition: background-color .15s, color .15s; }
.show-more:hover { background: var(--changes-wash); color: var(--color-primary); }
.show-more .chat-icon { width: 12px; height: 12px; }
@media (max-width: 480px) {
  .changes-header { padding: 10px; gap: 8px; }
  .device-group { padding: 7px; }
  .file-row { padding: 8px; gap: 7px; }
  .changed-path { column-gap: 14px; }
}
@media (prefers-reduced-motion: reduce) {
  .changed-file, .file-row, .file-arrow, .show-more { transition: none; }
}
</style>
