<template>
  <div class="archived-view">
    <header class="archived-heading">
      <h2>{{ t("archive.title") }}</h2>
      <p class="retention-notice">{{ t("archive.retentionNotice") }}</p>
    </header>

    <div class="archive-toolbar">
      <div class="archive-search" role="search">
        <el-input
          v-model="searchText"
          type="search"
          class="search-input"
          :aria-label="t('archive.searchPlaceholder')"
          :placeholder="t('archive.searchPlaceholder')"
          clearable
          :prefix-icon="Search"
          data-testid="input-archived-search"
          @keydown.esc="searchText = ''"
        />
      </div>
      <div class="archive-filters">
        <button type="button" class="archive-control group-toggle" @click="groupByProject = !groupByProject">
          <Folder aria-hidden="true" />
          <span>{{ t(groupByProject ? 'sidebar.flatSessions' : 'sidebar.groupByProject') }}</span>
        </button>
        <div class="engine-filter">
          <select class="archive-control archive-engine-filter" :aria-label="t('sidebar.engineFilter')" :value="selectedEngine"
            @change="selectedEngine = ($event.target as HTMLSelectElement).value">
            <option value="">{{ t('sidebar.allEngines') }}</option>
            <option v-for="engine in engineOptions" :key="engine.id" :value="engine.id">{{ engine.label }}</option>
          </select>
          <ArrowDown aria-hidden="true" />
        </div>
      </div>
    </div>

    <p v-if="operationError" class="archive-error" role="alert">{{ operationError }}</p>
    <div v-if="loadError" class="archive-error" role="alert">
      {{ loadError }}
      <button type="button" class="quiet-action" :disabled="loading || busy" @click="reload">{{ t("common.retry") }}</button>
    </div>
    <div v-if="loading" class="hint" role="status">{{ t("archive.loading") }}</div>
    <div v-else-if="groups.length === 0 && !loadError" class="hint" role="status">
      {{ searchText.trim() || selectedEngine ? t("archive.noMatch") : t("archive.empty") }}
    </div>

    <div v-if="groups.length" class="group-list">
      <section v-for="group in groups" :key="group.key" class="project-group"
        :aria-labelledby="groupByProject ? groupDomId(group.key, 'name') : undefined"
        :aria-label="groupByProject ? undefined : group.title">
        <div class="group-header">
          <button v-if="groupByProject" type="button" class="group-disclosure"
            :aria-expanded="isGroupOpen(group.key)" :aria-controls="groupDomId(group.key, 'list')"
            :aria-labelledby="groupDomId(group.key, 'name')" @click="toggleExpand(group.key)">
            <ArrowRight class="group-chevron" aria-hidden="true" />
            <Folder class="group-folder" aria-hidden="true" />
            <span :id="groupDomId(group.key, 'name')" class="group-title" :title="group.path || group.title">{{ group.title }}</span>
            <span class="group-count">{{ group.sessions.length }}</span>
          </button>
          <label class="select-all">
            <input
              type="checkbox"
              :checked="isGroupFullySelected(group)"
              :indeterminate.prop="isGroupPartiallySelected(group)"
              :disabled="!canMutate"
              @change="toggleSelectGroup(group, ($event.target as HTMLInputElement).checked)"
            />
            {{ t("archive.selectAll") }}
          </label>
          <div v-if="isGroupOpen(group.key) && selectedInGroup(group).length" class="group-actions">
            <button type="button" class="quiet-action" :disabled="!canMutate"
              @click="batchRestore(selectedInGroup(group))">{{ t("archive.restoreSelected") }}</button>
            <button type="button" class="quiet-action delete-action" :disabled="!canMutate"
              @click="batchDelete(selectedInGroup(group))">{{ t("archive.deleteSelected") }}</button>
          </div>
        </div>

        <ul :id="groupDomId(group.key, 'list')" class="session-list" :hidden="!isGroupOpen(group.key)">
          <template v-if="isGroupOpen(group.key)">
            <li v-for="session in group.sessions" :key="session.id" class="session-row" :class="{ selected: selected.has(session.id) }">
              <label class="row-selection">
                <input
                  type="checkbox"
                  :aria-label="t('archive.selectSession', { title: sessionTitle(session) })"
                  :aria-describedby="sessionDomId(session.id, 'engine')"
                  :checked="selected.has(session.id)"
                  @change="toggleSelect(session.id, ($event.target as HTMLInputElement).checked)"
                />
              </label>
              <span class="session-engine" :title="sessionEngineLabel(session) || t('engines.error.legacy')">
                <EngineRunIcon :kind="sessionEngineConnection(session)?.kind" :color="engineIconColor(sessionEngineConnection(session))" />
              </span>
              <div class="session-main">
                <span :id="sessionDomId(session.id, 'title')" class="session-title" :title="sessionTitle(session)">{{ sessionTitle(session) }}</span>
                <LegacySessionNotice v-if="session.binding_state === 'legacy_unresolved'" :id="sessionDomId(session.id, 'engine')" />
                <span v-else :id="sessionDomId(session.id, 'engine')" hidden>{{ sessionEngineLabel(session) }}</span>
              </div>
              <time class="session-time" :datetime="sessionActivityAt(session)">{{ formatTime(sessionActivityAt(session)) }}</time>
              <button type="button" class="quiet-action row-restore" data-testid="btn-restore" :disabled="!canMutate"
                :aria-describedby="sessionDomId(session.id, 'title')" @click="batchRestore([session.id])">{{ t("archive.restore") }}</button>
              <button type="button" class="quiet-action row-more" :id="sessionDomId(session.id, 'more')"
                :disabled="!catalogComplete" :aria-disabled="busy || undefined" aria-haspopup="menu" :aria-expanded="rowMenu?.id === session.id"
                :aria-controls="rowMenu?.id === session.id ? menuId : undefined"
                :aria-label="`${t('archive.moreActions')} · ${sessionTitle(session)}`" :title="t('archive.moreActions')"
                @click="toggleRowMenu(session.id, $event)" @keydown.up.down.prevent="openRowMenu(session.id, $event)">
                <MoreFilled aria-hidden="true" />
              </button>
            </li>
          </template>
        </ul>
      </section>
    </div>

    <Teleport v-if="rowMenu" to="body">
      <div ref="rowMenuElement" :id="menuId" class="archive-row-menu" role="menu" :aria-labelledby="sessionDomId(rowMenu.id, 'more')">
        <button type="button" role="menuitem" tabindex="-1" class="archive-menu-delete" data-testid="btn-delete-archived"
          @click="deleteFromRowMenu">
          <Delete aria-hidden="true" />
          {{ t("archive.delete") }}
        </button>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
/**
 * Archived session management page (page-local state, not in the global store).
 *
 * - flat by default, optionally grouped by project_id / project_path
 * - supports multi-select, confirmed restore and irreversible archived-data deletion
 */
import { ref, shallowRef, computed, watch, nextTick, onMounted, onBeforeUnmount, useId } from "vue";
import { ElMessage, ElMessageBox } from "element-plus/es/components/index.mjs";
import { Search, Folder, ArrowRight, ArrowDown, MoreFilled, Delete } from "../icons/element";
import * as api from "../api";
import { loadSessionMetadata, sessionEngineConnection, sessionEngineLabel, sessionEngineFilterOptions } from "../caches/sessionMetadata";
import { projectsCache } from "../caches/resources";
import { captureSessionMutationScope } from "../services/engineSelection";
import { onUserScopeReset, onUserScopeChange, userScopeOwner } from "../utils/userScope";
import { sessionActivityAt, sessionActivityTime } from "../utils/sessionActivity";
import EngineRunIcon from "../components/common/EngineRunIcon.vue";
import LegacySessionNotice from "../components/common/LegacySessionNotice.vue";
import { resolveBatchUpdateOutcome, resolveBatchDeleteOutcome, batchFailureMessage } from "../utils/batchResults";
import { useAppStore } from "../stores/app";
import { engineIconColor } from "../stores/engineAppearance";
import { useLocale } from "../composables/useLocale";

const { t } = useLocale();
const archiveId = useId();
const menuId = `${archiveId}-row-actions`;
const groupDomId = (key: string, part: string) => `${archiveId}-group-${part}-${encodeURIComponent(key)}`;
const sessionDomId = (id: string, part: string) => `${archiveId}-session-${part}-${encodeURIComponent(id)}`;
const sessionTitle = (session: api.SessionItem) => session.title || t("archive.untitledSession");

const UNGROUPED = "__ungrouped__";

interface ArchiveGroup {
  key: string;
  title: string;
  path: string;
  sessions: api.SessionItem[];
}

const store = useAppStore();

const allSessions = ref<api.SessionItem[]>([]);
const projectRegistry = projectsCache.items;
const searchText = ref("");
const loading = ref(false);
const catalogComplete = ref(false);
const busy = ref(false);
const canMutate = computed(() => catalogComplete.value && !busy.value);
const operationError = ref("");
const loadError = ref("");
let operationGeneration = 0;
let alive = true;
const expanded = ref(new Set<string>());
const selected = ref(new Set<string>());
const rowMenu = shallowRef<{ id: string; trigger: HTMLButtonElement }>();
const rowMenuElement = ref<HTMLElement>();

const groupByProject = ref(false);
const selectedEngine = ref("");
const engineOptions = computed(() => sessionEngineFilterOptions(allSessions.value));
const projectsById = computed(() => new Map(projectRegistry.value.map(project => [project.id, project])));
watch(engineOptions, options => {
  if (!options.some(engine => engine.id === selectedEngine.value)) selectedEngine.value = "";
});

const groups = computed<ArchiveGroup[]>(() => {
  const q = searchText.value.trim().toLowerCase();
  const filtered = allSessions.value.filter(s => (!selectedEngine.value || s.connection_id === selectedEngine.value)
    && (!q || (s.title || "").toLowerCase().includes(q)));
  if (!groupByProject.value) {
    return filtered.length ? [{ key: "all", title: t("sidebar.sectionSessions"), path: "",
      sessions: filtered.sort(byActivity) }] : [];
  }

  const map = new Map<string, ArchiveGroup>();
  for (const s of filtered) {
    const key = s.project_id ? `project:${s.project_id}` : s.project_path ? `path:${s.project_path}` : UNGROUPED;
    let group = map.get(key);
    if (!group) {
      const registered = s.project_id ? projectsById.value.get(s.project_id) : undefined;
      group = {
        key,
        title: registered?.title
          || formatProjectName(s.project_path || "")
          || t("archive.ungrouped"),
        path: registered?.workspaces.map((workspace) => workspace.path).join("\n") || s.project_path || "",
        sessions: [],
      };
      map.set(key, group);
    }
    group.sessions.push(s);
  }

  const list = [...map.values()];
  list.sort((a, b) => {
    if (a.key === UNGROUPED) return 1;
    if (b.key === UNGROUPED) return -1;
    return a.title.localeCompare(b.title, "zh-CN");
  });
  for (const group of list) group.sessions.sort(byActivity);
  return list;
});
function byActivity(a: api.SessionItem, b: api.SessionItem): number {
  return sessionActivityTime(b) - sessionActivityTime(a) || b.id.localeCompare(a.id);
}

let archiveReadGeneration = 0;
async function reload() {
  if (!userScopeOwner()) return;
  const generation = ++archiveReadGeneration;
  loading.value = true;
  catalogComplete.value = false;
  loadError.value = "";
  void projectsCache.get(true).catch(() => { /* Archive rows do not depend on project labels. */ });
  try {
    const sess = await loadSessionMetadata(true, allSessions.value.length ? undefined : items => {
      if (generation === archiveReadGeneration) allSessions.value = items;
    });
    if (generation !== archiveReadGeneration) return;
    allSessions.value = sess;
    const existing = new Set(sess.map((s) => s.id));
    selected.value = new Set([...selected.value].filter((id) => existing.has(id)));
    catalogComplete.value = true;
  } catch (err) {
    if (generation !== archiveReadGeneration || err instanceof DOMException && err.name === "AbortError") return;
    loadError.value = err instanceof Error ? err.message : t("archive.loadFailed");
  } finally {
    if (generation === archiveReadGeneration) loading.value = false;
  }
}
function resetDirectory() {
  closeRowMenu();
  operationGeneration++;
  archiveReadGeneration++;
  catalogComplete.value = false;
  allSessions.value = [];
  selected.value.clear();
  expanded.value.clear();
  searchText.value = "";
  selectedEngine.value = "";
  groupByProject.value = false;
  busy.value = false;
  loading.value = false;
  operationError.value = "";
  loadError.value = "";
}
const stopReset = onUserScopeReset(resetDirectory);
const stopOwnerChange = onUserScopeChange(() => { void reload(); });
onBeforeUnmount(() => { alive = false; operationGeneration++; archiveReadGeneration++; stopReset(); stopOwnerChange(); });

function isGroupOpen(key: string) {
  return !groupByProject.value || expanded.value.has(key);
}

function toggleExpand(key: string) {
  closeRowMenu();
  if (expanded.value.has(key)) expanded.value.delete(key);
  else expanded.value.add(key);
}

function closeRowMenu(restoreFocus = false) {
  const trigger = rowMenu.value?.trigger;
  rowMenu.value = undefined;
  if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
}

function toggleRowMenu(id: string, event: MouseEvent) {
  if (rowMenu.value?.id === id) closeRowMenu(true);
  else openRowMenu(id, event);
}

function openRowMenu(id: string, event: Event) {
  if (!canMutate.value) return;
  const trigger = event.currentTarget as HTMLButtonElement;
  const menu = { id, trigger };
  rowMenu.value = menu;
  void nextTick(() => {
    const element = rowMenuElement.value;
    if (rowMenu.value !== menu || !element) return;
    // The settings pane scrolls independently, so layer the menu above it and fit to the window.
    const { clientWidth, clientHeight } = trigger.ownerDocument.documentElement;
    const anchor = trigger.getBoundingClientRect();
    const width = element.offsetWidth, height = element.offsetHeight;
    const inset = 6;
    const below = anchor.bottom + inset;
    const top = below + height <= clientHeight - inset ? below : anchor.top - height - inset;
    element.style.left = `${Math.max(inset, Math.min(anchor.right - width, clientWidth - width - inset))}px`;
    element.style.top = `${Math.max(inset, top)}px`;
    element.style.visibility = "visible";
    element.querySelector("button")?.focus({ preventScroll: true });
  });
}

watch(rowMenu, (menu, _, cleanup) => {
  if (!menu) return;
  const document = menu.trigger.ownerDocument;
  const outside = (event: Event) => {
    const path = event.composedPath();
    if (!path.includes(menu.trigger) && (!rowMenuElement.value || !path.includes(rowMenuElement.value))) closeRowMenu();
  };
  const keydown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeRowMenu(true);
    } else if (event.key === "Tab") {
      // Move the tab origin back into the list before its default navigation.
      closeRowMenu(true);
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) && rowMenuElement.value?.contains(event.target as Node)) {
      event.preventDefault(); // The menu has one item.
    }
  };
  const dismiss = () => closeRowMenu();
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("focusin", outside);
  document.addEventListener("keydown", keydown, true);
  document.addEventListener("scroll", dismiss, true);
  document.defaultView?.addEventListener("resize", dismiss);
  cleanup(() => {
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("focusin", outside);
    document.removeEventListener("keydown", keydown, true);
    document.removeEventListener("scroll", dismiss, true);
    document.defaultView?.removeEventListener("resize", dismiss);
  });
}, { flush: "sync" });
watch([searchText, selectedEngine, groupByProject, loading, busy], () => closeRowMenu(), { flush: "sync" });

function deleteFromRowMenu() {
  const menu = rowMenu.value;
  if (!menu) return;
  closeRowMenu(true);
  void batchDelete([menu.id]);
}

function toggleSelect(id: string, on: boolean) {
  if (on) selected.value.add(id);
  else selected.value.delete(id);
}

function selectedInGroup(group: ArchiveGroup): string[] {
  return group.sessions.map((s) => s.id).filter((id) => selected.value.has(id));
}

function isGroupFullySelected(group: ArchiveGroup): boolean {
  return group.sessions.length > 0
    && group.sessions.every((s) => selected.value.has(s.id));
}

function isGroupPartiallySelected(group: ArchiveGroup): boolean {
  const n = selectedInGroup(group).length;
  return n > 0 && n < group.sessions.length;
}

function toggleSelectGroup(group: ArchiveGroup, on: boolean) {
  if (!canMutate.value) return;
  for (const s of group.sessions) {
    if (on) selected.value.add(s.id);
    else selected.value.delete(s.id);
  }
}

/** Remove restored/deleted sessions in place: only the affected rows are recomputed, no whole-page remount, so scroll position and expanded state survive. */
function removeLocalSessions(ids: string[]) {
  const removed = new Set(ids);
  allSessions.value = allSessions.value.filter((s) => !removed.has(s.id));
  for (const id of ids) selected.value.delete(id);
}

function showOperationError(message: string) { operationError.value = message; ElMessage.error(message); }
function errorText(error: unknown, fallback: string): string {
  return error instanceof api.ApiError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : fallback;
}
function beginOperation() {
  const generation = ++operationGeneration, scope = captureSessionMutationScope();
  busy.value = true; operationError.value = "";
  return () => alive && generation === operationGeneration && scope.current();
}
function commitRemoved(ids: string[]) {
  // Fence a list reload that began before the confirmed write.
  archiveReadGeneration++; loading.value = false;
  removeLocalSessions(ids);
}
async function batchRestore(ids: string[]) {
  if (!ids.length || !canMutate.value) return;
  const current = beginOperation();
  try {
    const result = await api.sessions.batchUpdate(ids, { archived: 0 });
    if (!current()) return;
    const { updated, failed } = resolveBatchUpdateOutcome(result, ids, false);
    if (updated.length) {
      commitRemoved(updated);
      ElMessage.success(t("archive.restored", { n: updated.length }));
    }
    if (failed.length) showOperationError(batchFailureMessage(failed));
    if (updated.length) await store.loadSessions(true);
  } catch (err) {
    if (current()) showOperationError(errorText(err, t("archive.restoreFailed")));
  } finally {
    if (current()) busy.value = false;
  }
}
async function batchDelete(ids: string[]) {
  if (!ids.length || !canMutate.value) return;
  const current = beginOperation();
  try {
    await ElMessageBox.confirm(t("archive.deleteConfirm", { n: ids.length }), t("archive.deleteTitle"), {
      type: "warning", confirmButtonText: t("archive.delete"), cancelButtonText: t("common.cancel"),
    });
    if (!current()) return;
    const result = await api.sessions.batchDelete(ids);
    if (!current()) return;
    const { deleted, missing, failed } = resolveBatchDeleteOutcome(result, ids);
    if (deleted.length) {
      commitRemoved(deleted);
      ElMessage.success(t("archive.deleted", { n: deleted.length }));
    }
    const failures = [...failed, ...missing.map(id => ({ id, code: "SESSION_NOT_FOUND" }))];
    if (failures.length) showOperationError(batchFailureMessage(failures));
  } catch (err) {
    if (current() && err !== "cancel" && err !== "close") showOperationError(errorText(err, t("archive.deleteFailed")));
  } finally {
    if (current()) busy.value = false;
  }
}

onMounted(() => { void reload(); });

function formatProjectName(path: string): string {
  if (!path) return t("archive.ungrouped");
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || path;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const diff = now.getTime() - d.getTime();
  if (diff < 60000) return t("archive.justNow");
  if (diff < 3600000) return t("archive.minutesAgo", { n: Math.floor(diff / 60000) });
  if (diff < 86400000) return t("archive.hoursAgo", { n: Math.floor(diff / 3600000) });
  return d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}
</script>

<style scoped>
.archived-view {
  --archive-control-height: var(--size-8-5);
  --archive-list-padding: var(--space-3);
  min-width: 0;
  container-type: inline-size;
}
.archived-heading { margin-bottom: var(--space-4); }
.archived-heading h2 {
  color: var(--color-text-primary);
  font-size: var(--font-size-heading);
  font-weight: 700;
  line-height: var(--line-height-tight);
  margin: 0 0 var(--space-1-5);
}
.retention-notice {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-sm);
  line-height: var(--line-height-normal);
}
.archive-toolbar, .archive-filters {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  min-width: 0;
}
.archive-toolbar { flex-wrap: wrap; margin-bottom: var(--space-3); }
.archive-filters { max-width: 100%; }
.archive-search { flex: 1 1 var(--size-55); min-width: min(100%, var(--size-42)); }
.search-input {
  --el-input-height: var(--archive-control-height);
  --el-input-bg-color: var(--color-bg-primary);
  --el-input-border-radius: var(--radius-sm);
  font-size: var(--font-size-sm);
}
.search-input :deep(input::-webkit-search-cancel-button) { appearance: none; }
.archive-control {
  height: var(--archive-control-height);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg-primary);
  color: var(--color-text-secondary);
  font-size: var(--font-size-sm);
  cursor: pointer;
}
.group-toggle {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  padding: 0 var(--space-2-5);
  min-width: 0;
}
.group-toggle svg { flex: none; }
.group-toggle span, .archive-engine-filter {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.engine-filter { position: relative; min-width: 0; }
.engine-filter > svg {
  position: absolute;
  inset-inline-end: var(--space-2);
  top: 50%;
  transform: translateY(-50%);
  color: var(--color-text-tertiary);
  pointer-events: none;
}
.archive-engine-filter {
  display: block;
  appearance: none;
  width: var(--size-40);
  max-width: 100%;
  padding: 0 var(--space-7) 0 var(--space-2-5);
}
.archive-control:hover { border-color: var(--color-border-dark); }
.archived-view :is(button, select, input[type="checkbox"]):focus-visible {
  outline: 2px solid var(--color-border-focus);
  outline-offset: 1px;
}
.archive-error {
  color: var(--color-danger);
  font-size: var(--font-size-sm);
  margin: 0 0 var(--space-3);
  overflow-wrap: anywhere;
}
.hint {
  padding: var(--space-8) 0;
  text-align: center;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-sm);
}
.group-list { display: flex; flex-direction: column; gap: var(--space-3); }
.project-group {
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-md);
  background: var(--color-bg-primary);
}
.group-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1) var(--space-3);
  min-height: var(--size-10);
  padding: var(--space-1) var(--archive-list-padding);
}
.group-disclosure {
  display: flex;
  flex: 1 1 var(--size-32);
  align-items: center;
  gap: var(--space-1-5);
  min-height: var(--size-8);
  min-width: 0;
  padding: 0 var(--space-1);
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
  text-align: start;
}
.group-disclosure:hover { background: var(--color-bg-hover); }
.group-disclosure svg { flex: none; }
.group-chevron { font-size: var(--font-size-xs); }
.group-disclosure[aria-expanded="true"] .group-chevron { transform: rotate(90deg); }
.group-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--color-text-primary);
}
.group-count {
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
  color: var(--color-text-tertiary);
}
.group-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
.select-all, .row-selection {
  display: inline-flex;
  align-items: center;
  min-height: var(--size-8);
  cursor: pointer;
  user-select: none;
}
.select-all {
  gap: var(--space-1-5);
  padding-inline-start: var(--space-1-75);
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
}
.archived-view input[type="checkbox"] {
  flex: none;
  width: var(--size-3-5);
  height: var(--size-3-5);
  accent-color: var(--color-primary);
  color-scheme: var(--md-color-scheme);
  cursor: pointer;
}
.session-list { list-style: none; }
.session-row {
  display: grid;
  grid-template-columns: var(--size-7) var(--size-5) minmax(0, 1fr) max-content max-content var(--size-8);
  align-items: center;
  gap: var(--space-2);
  min-height: var(--size-12);
  padding: var(--space-1) var(--archive-list-padding);
  border-top: 1px solid var(--color-border-light);
}
.session-row:last-child { border-radius: 0 0 calc(var(--radius-md) - 1px) calc(var(--radius-md) - 1px); }
.session-row.selected { background: var(--color-bg-hover); }
.row-selection { justify-content: center; }
.session-engine { display: grid; place-items: center; font-size: var(--size-4-5); }
.session-main { display: flex; align-items: baseline; gap: var(--space-1-5); min-width: 0; }
.session-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-sm);
  color: var(--color-text-primary);
}
.session-main :deep(.legacy-session-notice) { flex: none; max-width: 55%; }
.session-time {
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
  color: var(--color-text-tertiary);
  white-space: nowrap;
  text-align: end;
}
.quiet-action {
  min-height: var(--size-8);
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.quiet-action:hover:not(:disabled, [aria-disabled="true"]), .row-more[aria-expanded="true"] {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}
.quiet-action:is(:disabled, [aria-disabled="true"]) { opacity: 0.45; cursor: not-allowed; }
.delete-action, .delete-action:hover:not(:disabled) { color: var(--color-danger); }
.row-more {
  display: grid;
  place-items: center;
  width: var(--size-8);
  padding: 0;
  font-size: var(--size-4);
}
.archive-row-menu {
  position: fixed;
  top: 0;
  left: 0;
  z-index: var(--z-popover);
  visibility: hidden;
  max-width: calc(100vw - var(--space-3));
  padding: var(--space-1);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg-secondary);
  box-shadow: var(--shadow-lg);
}
.archive-menu-delete {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  min-height: var(--size-8);
  padding: var(--space-1) var(--space-2);
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-danger);
  font-size: var(--font-size-sm);
  cursor: pointer;
}
.archive-menu-delete:hover, .archive-menu-delete:focus-visible { background: var(--color-bg-hover); }
.archive-menu-delete:focus-visible { outline: 2px solid var(--color-border-focus); outline-offset: -2px; }
@container (max-width: 520px) {
  .archive-search { flex-basis: 100%; }
}
@container (max-width: 380px) {
  .group-header, .session-row { padding-inline: var(--space-2); }
  .session-row { gap: var(--space-1); }
  .row-restore { padding-inline: var(--space-1-5); }
}
</style>
