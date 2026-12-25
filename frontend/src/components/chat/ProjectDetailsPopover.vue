<template>
  <ElPopover
    :trigger="['hover', 'focus']"
    :placement="placement"
    :fallback-placements="placement === 'right-start' ? ['left-start', 'bottom-start', 'top-start'] : ['top-start']"
    :popper-options="popperOptions"
    width="max-content"
    :show-after="placement === 'right-start' ? 350 : 120"
    :hide-after="placement === 'right-start' ? 120 : 100"
    :show-arrow="false"
    :persistent="false"
    :disabled="disabled"
    :popper-class="`project-hover-card ${header ? 'project-details-popper' : 'project-directory-popper'}`"
    @show="refreshDevices"
  >
    <template #reference><slot name="reference" /></template>
    <section class="project-hover-content"
      :role="header ? 'region' : undefined"
      :aria-label="header ? $t('sidebar.projectDetailsAria', { title: header.title }) : undefined">
      <header v-if="header" class="project-hover-heading">
        <strong :title="header.title">{{ header.title }}</strong>
        <span>{{ $t('sidebar.projectSessionCount', header.sessionCount) }}</span>
      </header>
      <div v-if="loading" class="project-directory-status" role="status">{{ $t('chat.deviceBar.loading') }}</div>
      <div v-else-if="error" class="project-directory-status" role="status">{{ error }}</div>
      <ul v-else-if="directories.length" class="project-directory-list" role="list" :aria-label="$t(kind === 'standalone' ? 'chat.deviceBar.workspaceDirectory' : 'chat.projectDirectories.title')">
        <ProjectDirectoryGit
          v-for="(item, index) in directories"
          :key="item.directory.id"
          :directory="item.directory"
          :device-name="item.deviceName"
          :device-type="item.deviceType"
          :device-presence="item.devicePresence"
          :device-status="item.deviceStatus"
          :primary="index === 0"
          :busy="busy"
        />
      </ul>
      <div v-else class="project-directory-status" role="status">{{ $t(kind === 'standalone' ? 'chat.deviceBar.workspaceUnassigned' : 'chat.projectDirectories.empty') }}</div>
    </section>
  </ElPopover>
</template>

<script setup lang="ts">
import { ElPopover } from "element-plus/es/components/index.mjs";
import { computed } from "vue";
import type { WorkspaceDirectory } from "../../api";
import { devicePresenceLabelKey, devicesState, getDevicePresence, refreshDeviceStatus } from "../../caches/devices";
import { t } from "../../composables/useLocale";
import { deviceDisplayName } from "../../utils/deviceDisplay";
import ProjectDirectoryGit from "./ProjectDirectoryGit.vue";

const props = withDefaults(defineProps<{
  items: readonly WorkspaceDirectory[];
  /** `standalone` lists the directory allocated to a projectless session, `project` the project's own rows. */
  kind?: "project" | "standalone";
  placement: "bottom-start" | "right-start";
  header?: { title: string; sessionCount: number };
  loading?: boolean;
  error?: string;
  busy?: boolean;
  disabled?: boolean;
}>(), { busy: false, kind: "project" });

const popperOptions = {
  modifiers: [
    { name: "flip", options: { padding: 8 } },
    { name: "preventOverflow", options: { altAxis: true, tether: false, padding: 8 } },
  ],
};

const directories = computed(() => props.items.map(directory => {
  const deviceId = directory.device_id;
  const device = devicesState.deviceCatalog.value.find(item => item.device_id === deviceId)
    ?? devicesState.managedDevices.value.find(item => item.device_id === deviceId);
  return {
    directory,
    deviceName: deviceDisplayName(device, deviceId),
    deviceType: device?.type,
    devicePresence: getDevicePresence(deviceId),
    deviceStatus: t(devicePresenceLabelKey(deviceId)),
  };
}));

function refreshDevices(): void {
  if (props.items.length) void refreshDeviceStatus();
}
</script>

<style scoped>
.project-hover-content {
  display: flex;
  flex-direction: column;
  max-height: min(440px, calc(100dvh - 96px));
}
.project-hover-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--color-border-lighter);
}
.project-hover-heading strong {
  min-width: 0;
  color: var(--color-text-primary);
  font-size: var(--font-size-sm);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.project-hover-heading span {
  flex-shrink: 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.project-directory-list {
  margin: 0;
  padding: 0;
  min-height: 0;
  list-style: none;
  overflow: auto;
  overscroll-behavior: contain;
}
.project-directory-status {
  padding: var(--space-2) 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  overflow-wrap: anywhere;
}
</style>

<style>
.el-popper.el-popover.project-hover-card {
  min-width: min(var(--size-90), calc(100vw - var(--size-6)));
  max-width: min(var(--size-180), calc(100vw - var(--size-6)));
  padding: var(--space-1-5) var(--space-3);
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-roomy);
  background: var(--color-bg-primary);
  color: var(--color-text-primary);
  box-shadow: var(--shadow-lg);
}
</style>
