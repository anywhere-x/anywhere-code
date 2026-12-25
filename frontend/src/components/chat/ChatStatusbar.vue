<template>
  <div class="chat-statusbar" :class="{ 'sidebar-collapsed': controlsCollapsed }">
    <div class="statusbar-title-wrap" :class="{ 'has-project': projectLabel }">
      <ProjectDetailsPopover
        v-if="projectLabel && projectDirectories"
        :key="projectDirectories.key"
        :items="projectDirectories.items"
        :loading="projectDirectories.loading"
        :error="projectDirectories.error"
        :busy="projectDirectories.busy"
        :kind="projectDirectories.kind"
        placement="bottom-start"
      >
        <template #reference>
          <button type="button" class="statusbar-project project-trigger" data-window-no-drag>
            <el-icon><Folder /></el-icon><span>{{ projectLabel }}</span>
          </button>
        </template>
      </ProjectDetailsPopover>
      <span v-else-if="projectLabel" class="statusbar-project" :title="projectLabel">
        <el-icon><Folder /></el-icon><span>{{ projectLabel }}</span>
      </span>
      <span v-if="projectLabel" class="statusbar-divider" aria-hidden="true">|</span>
      <span class="statusbar-title" :title="title">{{ title || $t('chat.session.untitled') }}</span>
      <button type="button" class="statusbar-edit-btn" data-window-no-drag
        :title="$t('chat.session.editTitle')" @click="$emit('rename')">
        <el-icon><Edit /></el-icon>
      </button>
    </div>
    <div class="statusbar-fill" v-drag-region></div>
  </div>
</template>

<script setup lang="ts">
import type { WorkspaceDirectory } from "../../api";
import { Edit, Folder } from "../../icons/element";
import ProjectDetailsPopover from "./ProjectDetailsPopover.vue";

defineProps<{
  title: string;
  projectLabel?: string;
  projectDirectories?: {
    key: string;
    items: readonly WorkspaceDirectory[];
    kind: "project" | "standalone";
    loading: boolean;
    error: string;
    busy: boolean;
  };
  controlsCollapsed: boolean;
}>();
defineEmits<{ (e: "rename"): void }>();
</script>

<style scoped>
.chat-statusbar {
  flex-shrink: 0; display: flex; align-items: center; justify-content: space-between;
  padding-left: var(--space-4);
  padding-right: calc(var(--space-11) + var(--tb-right, 0px));
  height: var(--size-10); border-bottom: 1px solid var(--color-border-lighter);
  background: var(--color-bg-secondary);
}
.chat-statusbar.sidebar-collapsed { padding-left: var(--statusbar-collapsed-pad, var(--space-28)); }
.statusbar-fill { flex: 1; height: 100%; }
.statusbar-title-wrap { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: var(--space-1-5); min-width: 0; max-width: 100%; flex-shrink: 1; font-size: var(--font-size-sm); }
/* Allocate the project's intrinsic width before the session's flexible track.
   Once the session is exhausted, minmax(0, …) still lets very long projects clip. */
.statusbar-title-wrap.has-project { grid-template-columns: minmax(0, max-content) auto minmax(0, 1fr) auto; }
.statusbar-project { display: inline-flex; align-items: center; gap: var(--space-1-5); min-width: 0; color: var(--color-text-secondary); font-size: inherit; }
.statusbar-project .el-icon { flex-shrink: 0; }
.statusbar-project > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.project-trigger { background: transparent; border: 0; padding: 0; cursor: pointer; -webkit-app-region: no-drag; }
.project-trigger:hover { color: var(--color-text-primary); }
.project-trigger:focus-visible {
  outline: 2px solid var(--color-border-focus);
  outline-offset: var(--space-0-5);
  border-radius: var(--radius-xs);
}
.statusbar-divider { color: var(--color-text-tertiary); }
.statusbar-title { max-width: var(--size-125); min-width: 0; font-size: inherit; font-weight: 600; line-height: var(--font-size-heading); color: var(--color-text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.statusbar-edit-btn { display: inline-flex; align-items: center; justify-content: center; width: var(--size-5-5); height: var(--size-5-5); flex-shrink: 0; border: 0; border-radius: var(--radius-subtle); background: transparent; color: var(--color-text-tertiary); font-size: var(--font-size-sm); cursor: pointer; -webkit-app-region: no-drag; }
.statusbar-edit-btn:hover { background: var(--color-bg-hover); color: var(--color-text-primary); }
</style>
