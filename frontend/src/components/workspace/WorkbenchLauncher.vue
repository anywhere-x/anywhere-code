<template>
  <section class="workbench-launcher" :aria-label="t('chat.dockNewPanel')">
    <h2>{{ t('chat.dockNewPanel') }}</h2>
    <div class="wl-options">
      <button v-for="option in options" :key="option.id" type="button" class="wl-option" @click="emit('create', option.id)">
        <el-icon v-if="option.icon === 'files'"><FolderOpened /></el-icon>
        <el-icon v-else-if="option.icon === 'browser'"><Compass /></el-icon>
        <el-icon v-else-if="option.icon === 'side-chat'"><ChatLineSquare /></el-icon>
        <ChatIcon v-else :name="option.icon === 'agent' ? 'agent' : option.icon === 'process' ? 'background-process' : 'terminal'" />
        <span>{{ option.title }}</span>
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { FolderOpened, Compass, ChatLineSquare } from "../../icons/element";
import { useLocale } from "../../composables/useLocale";
import ChatIcon from "../chat/ChatIcon.vue";
defineProps<{ options: Array<{ id: string; title: string; icon: string }> }>();
const emit = defineEmits<{ create: [kind: string] }>();
const { t } = useLocale();
</script>

<style scoped>
.workbench-launcher { width: 100%; max-width: 960px; max-height: 100%; min-height: 0; margin: auto; padding: clamp(var(--space-3), 5%, var(--space-8)); box-sizing: border-box; }
.workbench-launcher h2 { margin: 0 0 var(--space-4); color: var(--color-text-tertiary); font-size: var(--font-size-sm); font-weight: 500; text-align: center; }
.wl-options { display: grid; width: 100%; max-width: calc(330px + var(--space-3) * 2); margin-inline: auto; grid-template-columns: repeat(auto-fit, minmax(min(100%, 110px), 1fr)); gap: var(--space-3); }
.wl-option { display: flex; align-items: center; flex-direction: column; gap: var(--space-4); padding: var(--space-4); border: 1px solid transparent; border-radius: var(--radius-lg); background: var(--color-bg-primary); color: var(--color-text-primary); font: inherit; font-size: var(--font-size-sm); cursor: pointer; text-align: center; min-width: 0; }
.wl-option > span { width: 100%; overflow-wrap: anywhere; }
.wl-option:hover { border-color: var(--color-border-light); background: var(--color-bg-hover); }
.wl-option:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; }
.wl-option > .el-icon, .wl-option > svg { width: 22px; height: 22px; font-size: 22px; }
</style>
