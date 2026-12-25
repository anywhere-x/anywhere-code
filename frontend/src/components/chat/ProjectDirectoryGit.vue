<template>
  <li class="project-directory" :class="{ 'is-primary': primary }">
    <span
      class="directory-icon"
      :role="primary ? 'img' : undefined"
      :aria-hidden="!primary"
      :aria-label="primary ? $t('chat.project.primaryWorkspace') : undefined"
      :title="primary ? $t('chat.project.primaryWorkspace') : undefined"
    ><ChatIcon name="folder" aria-hidden="true" /></span>
    <div class="directory-content">
      <div class="directory-heading">
        <span class="directory-name" :title="directoryName">{{ directoryName }}</span>
        <span class="directory-device" :title="`${deviceName} · ${deviceStatus}`">
          <DeviceTypeIcon :type="deviceType" />
          <span class="directory-device-name">{{ deviceName }}</span>
          <span class="directory-device-dot" :data-presence="devicePresence" role="img" :aria-label="deviceStatus" />
        </span>
      </div>
      <TailPath class="directory-path" :path="directory.path" />
      <div v-if="view" class="directory-git">
        <span class="directory-branch" :title="branchDetails">
          <ChatIcon name="git-branch" aria-hidden="true" />
          <span class="directory-head">{{ view.head }}</span>
          <span v-if="view.detached && view.commit" class="directory-commit">{{ view.commit }}</span>
        </span>
        <span v-if="view.ahead || view.behind || view.changed !== 0" class="directory-git-counts">
          <span v-if="view.ahead" class="git-count git-ahead" role="img"
            :title="$t('chat.git.aheadCommits', { n: view.ahead })"
            :aria-label="$t('chat.git.aheadCommits', { n: view.ahead })">
            <ChatIcon name="git-pull" aria-hidden="true" /><span>{{ view.ahead }}</span>
          </span>
          <span v-if="view.behind" class="git-count git-behind" role="img"
            :title="$t('chat.git.behindCommits', { n: view.behind })"
            :aria-label="$t('chat.git.behindCommits', { n: view.behind })">
            <ChatIcon name="git-pull" aria-hidden="true" /><span>{{ view.behind }}</span>
          </span>
          <span v-if="view.changed" class="git-count git-changed" role="img"
            :title="$t('chat.git.uncommittedChanges', { n: view.changed })"
            :aria-label="$t('chat.git.uncommittedChanges', { n: view.changed })">
            <span class="git-changed-dot" aria-hidden="true" /><span>{{ view.changed }}</span>
          </span>
          <span v-else-if="view.changed === null" class="git-count" role="img"
            :title="view.changesLine" :aria-label="view.changesLine">
            <ChatIcon name="question" aria-hidden="true" />
          </span>
        </span>
      </div>
      <div v-else class="directory-status" :title="status?.reason || error || undefined">
        {{ loading ? $t('chat.git.statusLoading') : directoryStatus }}
      </div>
    </div>
  </li>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { WorkspaceDirectory } from "../../api";
import type { DevicePresence } from "../../caches/devices";
import { t } from "../../composables/useLocale";
import { useWorkspaceGit } from "../../composables/useWorkspaceGit";
import DeviceTypeIcon from "../common/DeviceTypeIcon.vue";
import TailPath from "../common/TailPath.vue";
import ChatIcon from "./ChatIcon.vue";
import { workspaceGitBadgeView } from "./workspaceGitView";

const props = defineProps<{
  directory: WorkspaceDirectory;
  deviceName: string;
  deviceType?: string;
  devicePresence: DevicePresence;
  deviceStatus: string;
  primary: boolean;
  busy: boolean;
}>();
const { status, loading, error } = useWorkspaceGit({
  deviceId: computed(() => props.directory.device_id),
  path: computed(() => props.directory.path),
  busy: computed(() => props.busy),
});
const view = computed(() => workspaceGitBadgeView(status.value));
const directoryName = computed(() => props.directory.name
  || props.directory.path.split(/[\\/]/).filter(Boolean).at(-1) || props.directory.path);
const branchDetails = computed(() => {
  const git = view.value;
  if (!git) return undefined;
  return [git.head, git.detached ? git.commit : '', git.upstream, git.tracking, git.changesLine].filter(Boolean).join('\n');
});
const directoryStatus = computed(() => status.value?.state === 'not_repo'
  ? t('chat.git.notRepository') : status.value?.reason || error.value || t('chat.git.statusUnavailable'));
</script>

<style scoped>
.project-directory {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: var(--space-2-5);
  padding: var(--space-2-5) 0;
}
.project-directory + .project-directory { border-top: 1px solid var(--color-border-lighter); }
.directory-icon {
  display: grid;
  place-items: center;
  width: var(--size-7);
  height: var(--size-7);
  border-radius: var(--radius-sm);
  background: var(--color-bg-tertiary);
  color: var(--color-text-secondary);
  font-size: var(--font-size-body);
}
.is-primary .directory-icon {
  background: color-mix(in srgb, var(--color-text-link) 11%, var(--color-bg-primary));
  color: var(--color-text-link);
}
.directory-content { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-0-5); }
.directory-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  min-height: var(--size-7);
  font-size: var(--font-size-sm);
  line-height: 1.4;
}
.directory-name {
  min-width: 0;
  color: var(--color-text-primary);
  font-weight: 600;
}
.directory-name,
.directory-device-name,
.directory-head {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.directory-device {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
  max-width: 55%;
  color: var(--color-text-secondary);
}
.directory-device-dot {
  width: var(--size-1-5);
  height: var(--size-1-5);
  flex: none;
  border-radius: 50%;
  background: var(--color-text-placeholder);
}
.directory-device-dot:is([data-presence="online"], [data-presence="enabled"]) {
  background: var(--color-success);
}
.directory-device-dot:is([data-presence="offline"], [data-presence="unreachable"], [data-presence="disconnected"], [data-presence="error"]) {
  background: var(--color-warning);
}
.directory-path {
  color: var(--color-text-tertiary);
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
  line-height: 1.4;
}
.directory-git {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  margin-top: var(--space-1);
  font-size: var(--font-size-xs);
  line-height: 1.4;
}
.directory-branch {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
  color: var(--color-text-secondary);
}
.directory-branch > .chat-icon, .directory-commit { color: var(--color-text-tertiary); }
.directory-commit { font-family: var(--font-mono); }
.directory-git-counts {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  max-width: 100%;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
  color: var(--color-text-tertiary);
  font-variant-numeric: tabular-nums;
}
.git-count {
  display: inline-flex;
  align-items: center;
  gap: var(--space-0-5);
  min-height: 1lh;
}
.git-ahead { color: color-mix(in srgb, var(--color-success-dark) 66%, var(--color-text-primary)); }
.git-behind, .git-changed { color: color-mix(in srgb, var(--color-warning-dark) 62%, var(--color-text-primary)); }
.git-changed-dot {
  width: var(--size-1-5);
  height: var(--size-1-5);
  flex: none;
  border-radius: 50%;
  background: currentColor;
}
.directory-status {
  color: var(--color-text-tertiary);
  font-size: var(--font-size-caption);
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.directory-status { margin-top: var(--space-1); }
</style>
