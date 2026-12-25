<template>
  <!--
    Chooses which Engine a new session started from the home composer will run on. This is the only place an
    Engine is picked: a session keeps the Engine it was started with, and nothing switches globally.
  -->
  <el-popover
    :visible="open"
    placement="bottom-start"
    :width="300"
    popper-class="dw-picker-popper engine-picker-popper"
    :hide-after="0"
    :show-arrow="false"
  >
    <template #reference>
      <button
        ref="trigger"
        type="button"
        class="dw-chip engine-chip"
        :class="{ open }"
        :disabled="choosing"
        :aria-label="$t('home.enginePicker.switchAria', { name: selectedName })"
        :aria-expanded="open"
        aria-haspopup="dialog"
        :title="selected?.endpoint"
        @click="toggleMenu"
        @keydown.down.prevent="showMenu(true)"
        @keydown.esc.stop.prevent="closeMenu()"
      >
        <span class="dw-chip-icon"><EngineRunIcon :kind="selected?.kind" :color="engineIconColor(selected)" /></span>
        <span class="engine-chip-label">{{ selectedName }}</span>
        <el-icon class="dw-caret" aria-hidden="true"><ArrowDown /></el-icon>
      </button>
    </template>
    <section v-if="open" ref="menu" class="dw-menu engine-menu" role="dialog" :aria-label="$t('home.enginePicker.title')"
      @keydown.esc.stop.prevent="closeMenu(true)">
      <h3 class="dw-menu-header">{{ $t('home.enginePicker.title') }}</h3>
      <div class="dw-options engine-options">
        <button
          v-for="connection in usable"
          :key="connection.connection_id"
          type="button"
          class="dw-option engine-option"
          :class="{ active: connection.connection_id === selected?.connection_id }"
          :aria-pressed="connection.connection_id === selected?.connection_id"
          :disabled="choosing"
          @click="choose(connection)"
        >
          <EngineRunIcon class="engine-option-icon" :kind="connection.kind" :color="engineIconColor(connection)" />
          <span class="engine-option-main">
            <span class="dw-option-name engine-option-name">{{ displayName(connection) }}</span>
            <span class="engine-option-kind" :class="{ 'is-endpoint': connection.kind === 'manual_remote' }"
              :title="kindLabel(connection)">{{ kindLabel(connection) }}</span>
          </span>
        </button>
        <div v-if="!usable.length" class="dw-empty">{{ $t('home.enginePicker.noneUsable') }}</div>
      </div>
      <button type="button" class="engine-manage" @click="manage">{{ $t('home.enginePicker.manage') }}</button>
    </section>
  </el-popover>
</template>

<script setup lang="ts">
/**
 * The picker only records the user's choice for the next session. It does not stop anything, move any session,
 * or change what another Engine is doing. Remote connections are confirmed with their Engine on selection, so a
 * choice that cannot be used is refused here rather than failing when the message is sent.
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { ArrowDown } from "../../icons/element";
import type { EngineConnectionDTO } from "../../../../contracts/engine-connections";
import EngineRunIcon from "../common/EngineRunIcon.vue";
import { chooseEngineForHome, engineDirectory, homeEngine as selected, homeEngineChoosing as choosing } from "../../services/engineSelection";
import { engineIconColor } from "../../stores/engineAppearance";
import { engineDirectoryError } from "../../stores/engineDirectory";
import { engineErrorMessageKey } from "../../utils/engineErrorMessage";
import { engineDisplayName as displayName } from "../../utils/engineDisplay";
import { useLocale } from "../../composables/useLocale";
import { userScopeOwner } from "../../utils/userScope";
import { router } from "../../router";

const { t } = useLocale();
const open = ref(false);
const trigger = ref<HTMLButtonElement>();
const menu = ref<HTMLElement>();
const directory = computed(() => engineDirectory.value);
const selectedName = computed(() => selected.value ? displayName(selected.value) : t('home.enginePicker.title'));
const usable = computed(() => (directory.value?.items.value ?? [])
  .filter(item => item.state === "active" && item.credential_configured && item.owner_user_id === userScopeOwner()));

function kindLabel(connection: Readonly<EngineConnectionDTO>): string {
  return connection.kind === "builtin_local" ? t('engines.runsOnThisComputer') : connection.endpoint;
}

function outsideClick(event: PointerEvent) {
  if (!(event.target instanceof Node) || menu.value?.contains(event.target) || trigger.value?.contains(event.target)) return;
  closeMenu();
}
watch(open, showing => {
  if (typeof document === "undefined") return;
  if (showing) document.addEventListener("pointerdown", outsideClick);
  else document.removeEventListener("pointerdown", outsideClick);
});
onBeforeUnmount(() => {
  if (typeof document !== "undefined") document.removeEventListener("pointerdown", outsideClick);
});
async function showMenu(focusFirst: boolean) {
  if (choosing.value) return;
  open.value = true;
  if (focusFirst) {
    await nextTick();
    menu.value?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus();
  }
}
function closeMenu(restoreFocus = false) {
  open.value = false;
  if (restoreFocus) trigger.value?.focus();
}
function toggleMenu(event: MouseEvent) {
  if (open.value) closeMenu();
  else void showMenu(event.detail === 0);
}
async function choose(connection: Readonly<EngineConnectionDTO>) {
  if (choosing.value) return;
  closeMenu(true);
  if (connection.connection_id === selected.value?.connection_id && connection.configuration_sharing_allowed) return;
  try { await chooseEngineForHome(router, connection); }
  catch (error) { ElMessage.error(t(engineErrorMessageKey(engineDirectoryError(error).code))); }
}

function manage() { closeMenu(); void router.push({ name: "settings-engines" }); }
</script>

<style scoped>
/* Match the entry variant of DeviceWorkspaceBar in the compact row above the input card. */
.engine-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-5);
  min-width: 0;
  max-width: min(100%, var(--size-50));
  height: var(--size-8);
  padding: 0 var(--space-1-5);
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-secondary);
  font: inherit;
  font-size: var(--font-size-sm);
  cursor: pointer;
}
.engine-chip:hover:not(:disabled),
.engine-chip.open {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}
.engine-chip:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}
.engine-chip .dw-chip-icon {
  flex: none;
  font-size: var(--font-size-md);
  color: var(--color-text-tertiary);
}
.engine-chip-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.engine-chip .dw-caret {
  flex: none;
  font-size: var(--font-size-xxs);
  color: var(--color-text-tertiary);
}
@media (pointer: coarse) {
  .engine-chip { min-height: var(--size-11); }
}
</style>

<style>
/* The popover renders under <body>, outside the component's own tree, so its menu is styled through the
   popper class. Every rule is scoped to that class. */
.engine-picker-popper.engine-menu-root,
.engine-picker-popper .engine-menu {
  color: var(--color-text-primary);
  user-select: none;
}
.engine-picker-popper .dw-menu-header {
  margin: 0;
  padding: var(--space-2) var(--space-2-5);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  font-weight: 400;
  line-height: 1.5;
}
.engine-picker-popper .engine-options {
  max-height: min(var(--size-80), 45vh);
  overflow-y: auto;
  overflow-x: hidden;
}
.engine-picker-popper .engine-option {
  display: flex;
  align-items: center;
  gap: var(--space-2-5);
  width: 100%;
  min-width: 0;
  padding: var(--space-2) var(--space-2-5);
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--color-text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.engine-picker-popper .engine-option:hover:not(:disabled) { background: var(--color-bg-hover); }
.engine-picker-popper .engine-option.active { background: var(--color-bg-selected); }
.engine-picker-popper .engine-option.active:hover:not(:disabled) { background: var(--color-bg-active); }
.engine-picker-popper .engine-option:disabled { cursor: not-allowed; color: var(--color-text-tertiary); }
.engine-picker-popper .engine-option-icon { font-size: var(--size-4-5); }
.engine-option-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.engine-picker-popper .engine-option-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.engine-picker-popper .engine-option-kind {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xxs);
}
.engine-picker-popper .engine-option-kind.is-endpoint {
  font-family: var(--font-mono, "SF Mono", Menlo, monospace);
}
.engine-picker-popper .dw-empty {
  padding: var(--space-2-5);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
}
.engine-picker-popper .engine-manage {
  display: block;
  width: 100%;
  margin-top: var(--space-1);
  padding: var(--space-2) var(--space-2-5);
  border: 0;
  border-top: 1px solid var(--color-border-light);
  border-radius: 0;
  background: transparent;
  color: var(--color-text-secondary);
  font: inherit;
  font-size: var(--font-size-xs);
  text-align: left;
  cursor: pointer;
}
.engine-picker-popper .engine-manage:hover { background: var(--color-bg-hover); color: var(--color-text-primary); }
</style>
