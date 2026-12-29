<template>
  <aside class="sidebar">
    <!-- 内容区（拖拽挂这里而非 aside 本身：顶部让位区保持非拖拽，
         避免悬浮控制行按钮被 macOS 合成层拖拽区吞掉点击） -->
    <div class="sidebar-content">

    <!-- 新建任务 -->
    <div class="sidebar-top">
      <button
        class="new-session-btn"
        data-testid="btn-new-session"
        :class="{ active: store.currentView === 'home' }"
        @click="router.push({ name: 'home' })"
      >
        <el-icon><Plus /></el-icon>
        <span>{{ t('sidebar.newSession') }}</span>
      </button>
      <nav class="settings-nav">
        <button type="button" class="nav-item" @click="showSearch = true">
          <el-icon><Search /></el-icon><span>{{ t('sidebar.searchSessions') }}</span>
        </button>
        <button
          v-for="item in quickLinks"
          :key="item.tab"
          class="nav-item"
          :data-testid="`btn-quick-${item.tab}`"
          @click="navigateSettingsTab(item.tab)"
        >
          <el-icon v-if="item.iconType === 'chat'"><ChatIcon :name="(item.icon as any)" /></el-icon>
          <el-icon v-else><component :is="item.icon" /></el-icon>
          <span>{{ t(item.labelKey) }}</span>
        </button>
      </nav>
    </div>

    <div class="sidebar-divider"></div>

    <!-- 置顶会话与项目共用滚动区；置顶会话位于项目标题上方。 -->
    <div class="project-section">
      <div class="session-section">
        <section v-if="pinnedSessions.length" class="pinned-section" :aria-label="t('sidebar.pinned')">
          <div class="section-header"><span class="section-title">{{ t('sidebar.pinned') }}</span></div>
          <SidebarSessionRow v-for="session in pinnedSessions" :key="session.id" :session="session"
            :active="session.id === store.activeSessionId" :streaming="store.isStreaming"
            :pin-pending="pendingPins.has(session.id)" :archive-pending="pendingArchives.has(session.id) || archivingGroup" :status-title="sessionStatusTitle(session)" :attention="attentionLabel(session)"
            :time="formatTime(sessionActivityAt(session))" :project-label="projectLabel(session)"
            @select="store.selectSession(session.id)" @pin="togglePin(session)"
            @rename="renameSession(session)" @archive="archiveSession(session)" />
        </section>
        <div class="section-header">
          <span class="section-title">{{ t('sidebar.sectionProjects') }}</span>
          <button type="button" class="section-add-btn" :title="t('sidebar.addProject')" :aria-label="t('sidebar.addProject')"
            data-testid="btn-add-project" @click="openAddProject">
            <el-icon><FolderAdd /></el-icon>
          </button>
        </div>
        <div v-if="sidebarProjectGroups.length === 0" class="empty-hint">
          {{ t('sidebar.emptyProjects') }}
        </div>
        <div
          v-for="group in sidebarProjectGroups"
          :key="group.key"
          class="project-group"
          :class="{ 'drag-over-top': dragOverKey === group.key && dragSide === 'top', 'drag-over-bottom': dragOverKey === group.key && dragSide === 'bottom' }"
        >
          <div
            class="project-row"
            :class="{ expanded: isExpanded(group.key), dragging: dragKey === group.key }"
            :draggable="isDraggableRow(group)"
            @dragstart="onDragStart($event, group)"
            @dragend="onDragEnd"
            @dragover="onDragOver($event, group)"
            @dragleave="onDragLeave(group)"
            @drop="onDrop($event, group)"
            @click="onProjectRowClick(group)"
          >
            <button type="button" class="project-disclosure" :aria-expanded="isExpanded(group.key)"
              :aria-label="`${isExpanded(group.key) ? t('sidebar.collapse') : t('sidebar.viewAll')} · ${group.title}`"
              @click.stop="toggleExpand(group.key)">
              <el-icon class="project-chevron" :class="{ open: isExpanded(group.key) }"><ArrowRight /></el-icon>
            </button>
            <el-icon class="project-icon" aria-hidden="true"><Folder /></el-icon>
            <ProjectDetailsPopover
              v-if="group.project"
              placement="right-start"
              :items="group.project.workspaces"
              :header="{ title: group.title, sessionCount: group.sessionCount }"
              :disabled="Boolean(dragKey)"
            >
              <template #reference>
                <button
                  type="button"
                  class="project-name project-details-trigger"
                  :aria-label="t('sidebar.viewProjectDetails', { title: group.title })"
                  :aria-expanded="isExpanded(group.key)"
                  @click.stop="onProjectRowClick(group)"
                  @keydown.enter.stop.prevent="onProjectRowClick(group)"
                  @keydown.space.stop.prevent="onProjectRowClick(group)"
                >
                  {{ group.title }}
                </button>
              </template>
            </ProjectDetailsPopover>
            <span v-else class="project-name">{{ group.title }}</span>
            <span v-if="group.sessionCount" class="project-count">{{ group.sessionCount }}</span>
            <div v-if="group.project" class="project-actions" @click.stop>
              <button
                v-if="isExpanded(group.key) && group.sessions.length > 5"
                type="button"
                class="action-btn"
                :title="showAll.has(group.key) ? t('sidebar.collapse') : t('sidebar.viewAll')"
                :data-testid="`btn-show-all-${group.key}`"
                @click="toggleShowAll(group.key)"
              >
                <span class="expand-toggle-icon" :class="{ open: showAll.has(group.key) }" aria-hidden="true">
                  <svg viewBox="0 0 12 12" width="12" height="12" fill="none">
                    <!-- 图标表示点击后的动作：当前已查看全部时显示收起图标，否则显示展开图标 -->
                    <template v-if="showAll.has(group.key)">
                      <path d="M2.5 1.0 L6 4.4 L9.5 1.0" stroke="currentColor" stroke-width="1.05" stroke-linecap="round" stroke-linejoin="round" />
                      <path d="M2.5 11 L6 7.6 L9.5 11" stroke="currentColor" stroke-width="1.05" stroke-linecap="round" stroke-linejoin="round" />
                    </template>
                    <template v-else>
                      <path d="M2.5 4.4 L6 1.0 L9.5 4.4" stroke="currentColor" stroke-width="1.05" stroke-linecap="round" stroke-linejoin="round" />
                      <path d="M2.5 7.6 L6 11 L9.5 7.6" stroke="currentColor" stroke-width="1.05" stroke-linecap="round" stroke-linejoin="round" />
                    </template>
                  </svg>
                </span>
              </button>
              <button
                type="button"
                class="action-btn"
                :disabled="!store.canSelectProject(group.project)"
                :title="t(store.canSelectProject(group.project) ? 'sidebar.newSessionInProject' : 'chat.deviceBar.deviceUnavailable')"
                @click="newSessionInProject(group.project)"
              >
                <el-icon><Plus /></el-icon>
              </button>
              <el-dropdown trigger="click" popper-class="sidebar-menu-popper" @command="(cmd: string) => onProjectCommand(cmd, group.project!)">
                <button type="button" class="action-btn" :title="t('sidebar.more')">
                  <el-icon><MoreFilled /></el-icon>
                </button>
                <template #dropdown>
                  <el-dropdown-menu>
                    <el-dropdown-item command="edit">
                      <el-icon><Edit /></el-icon>{{ t('chat.deviceBar.editProject') }}
                    </el-dropdown-item>
                    <el-dropdown-item command="remove" class="is-danger">
                      <el-icon><Delete /></el-icon>{{ t('sidebar.removeProject') }}
                    </el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
            </div>
            <div v-else-if="group.sessions.length" class="project-actions" @click.stop>
              <el-dropdown trigger="click" popper-class="sidebar-menu-popper" @command="(cmd: string) => onUngroupedCommand(cmd, group.sessions)">
                <button type="button" class="action-btn" :title="t('sidebar.more')">
                  <el-icon><MoreFilled /></el-icon>
                </button>
                <template #dropdown>
                  <el-dropdown-menu>
                    <el-dropdown-item command="archive-all">
                      <el-icon><FolderRemove /></el-icon>{{ t('sidebar.archiveAll') }}
                    </el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
            </div>
          </div>

          <div v-if="isExpanded(group.key)" class="session-items">
            <SidebarSessionRow
              v-for="session in (showAll.has(group.key) ? group.sessions : group.sessions.slice(0, 5))"
              :key="session.id" :session="session" :active="session.id === store.activeSessionId"
              :streaming="store.isStreaming" :pin-pending="pendingPins.has(session.id)" :archive-pending="pendingArchives.has(session.id) || archivingGroup"
              :status-title="sessionStatusTitle(session)" :attention="attentionLabel(session)" :time="formatTime(sessionActivityAt(session))"
              @select="store.selectSession(session.id)" @pin="togglePin(session)"
              @rename="renameSession(session)" @archive="archiveSession(session)" />
            <button
              v-if="group.sessions.length > 5"
              class="more-btn"
              @click="toggleShowAll(group.key)"
            >
              {{ showAll.has(group.key) ? t('sidebar.collapse') : t('sidebar.viewAllCount', { n: group.sessions.length }) }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <div class="sidebar-bottom">
      <div class="sidebar-divider"></div>
      <div class="sidebar-bottom-row">
        <div v-if="authStore.user" class="sidebar-user" data-testid="sidebar-user">
          <div class="sidebar-user-trigger">
            <el-avatar :size="24" class="sidebar-avatar">{{ avatarText }}</el-avatar>
            <span class="sidebar-user-name" :title="authStore.user.userId">{{ displayName }}</span>
          </div>
        </div>
        <button
          class="nav-item"
          data-testid="btn-settings"
          :class="{ active: store.currentView === 'settings' }"
          @click="router.push({ name: 'settings-models' })"
        >
          <el-icon><Setting /></el-icon>
          <span>{{ t('sidebar.settings') }}</span>
        </button>
      </div>
    </div>

    <SessionSearchDialog v-if="showSearch" @close="showSearch = false" />
    <ProjectDialog v-model="showAddProject" :project="editingProject" @saved="onProjectSaved" />
    </div>
  </aside>
</template>

<script setup lang="ts">
import SessionSearchDialog from "./SessionSearchDialog.vue";
import SidebarSessionRow from "./SidebarSessionRow.vue";
import { h, ref, computed, nextTick, onMounted, onBeforeUnmount, watch } from "vue";
import { captureSessionMutationScope, applyRemovedSessionReferences, applySessionArchiveState } from "../../services/engineSelection";
import { captureProjectScope, selectedProjectScope, selectedProjectScopeKey, type ProjectScopeCapture } from "../../services/projectScope";
import { onUserScopeReset } from "../../utils/userScope";
import { loadExpandedGroups, saveExpandedGroups } from "../../utils/persistedSidebar";
import { resolveBatchUpdateOutcome, batchFailureMessage, mergeSessionResourceCleanup, partitionArchiveBlocked } from "../../utils/batchResults";
import { archiveBlockedMessage, archiveWithConsent } from "../../utils/archiveConsent";
import { ElMessage, ElMessageBox } from "element-plus/es/components/index.mjs";
import {
  Plus, Search, Folder, FolderAdd, Edit, MoreFilled, FolderRemove, Setting, MagicStick,
  Monitor, ArrowRight, Delete, Close,
} from "../../icons/element";
import { useAppStore } from "../../stores/app";
import { useAuthStore } from "../../stores/auth";
import { router, navigateSettingsTab } from "../../router";
import * as api from "../../api";
import { useSidebarProjectGroups, UNGROUPED_KEY, sessionsCache } from "../../caches/resources";
import { sessionAttention, sessionRunIconState } from "../../utils/sessionStatus";
import { sessionActivityAt, sortSessionsByActivity } from "../../utils/sessionActivity";
import { t } from "../../composables/useLocale";
import ChatIcon from "../chat/ChatIcon.vue";
import ProjectDialog from "../chat/ProjectDialog.vue";
import ProjectDetailsPopover from "../chat/ProjectDetailsPopover.vue";

const showSearch = ref(false);
const store = useAppStore();
const authStore = useAuthStore();
const projectGroups = useSidebarProjectGroups();
const pinnedSessions = computed(() => sortSessionsByActivity(sessionsCache.items.value.filter(session => Boolean(session.pinned))));
const sidebarProjectGroups = computed(() => projectGroups.value.map(group => ({
  ...group,
  sessionCount: group.sessions.length,
  sessions: group.sessions.filter(session => !session.pinned),
})).filter(group => group.project || group.sessions.length));
const projectTitles = computed(() => new Map(projectGroups.value.map(group => [group.project?.id, group.title])));
const pendingPins = ref(new Set<string>());
const pendingArchives = ref(new Set<string>());
const archivingGroup = ref(false);
let sidebarAlive = true;
let accountEpoch = 0;
function captureSidebarMutation() {
  const scope = captureSessionMutationScope();
  const epoch = accountEpoch;
  return () => sidebarAlive && epoch === accountEpoch && scope.current();
}
function projectLabel(session: api.SessionItem): string {
  return session.project_id ? projectTitles.value.get(session.project_id) ?? "" : "";
}
async function togglePin(session: api.SessionItem) {
  if (pendingPins.value.has(session.id)) return;
  const current = captureSidebarMutation();
  pendingPins.value.add(session.id);
  try {
    await store.updateSession(session.id, { pinned: session.pinned ? 0 : 1 });
  } catch (error) {
    if (current()) ElMessage.error(error instanceof Error ? error.message : t('sidebar.pinFailed'));
  } finally {
    if (current()) pendingPins.value.delete(session.id);
  }
}

/**侧栏底部用户条：展示服务器当前用户（暂无登录/登出流程）。 */
const displayName = computed(() => authStore.user?.displayName || authStore.user?.userId || "");
const avatarText = computed(() => displayName.value.charAt(0).toUpperCase());

const quickLinks = [
  { tab: "models" as const, labelKey: "sidebar.quickLinks.models", icon: "model", iconType: "chat" },
  { tab: "tools" as const, labelKey: "sidebar.quickLinks.tools", icon: "mcp", iconType: "chat" },
  { tab: "skills" as const, labelKey: "sidebar.quickLinks.skills", icon: MagicStick, iconType: "el" },
  { tab: "devices" as const, labelKey: "sidebar.quickLinks.devices", icon: Monitor, iconType: "el" },
];

const expandedGroups = ref(loadExpandedGroups(selectedProjectScope.value));
watch(selectedProjectScopeKey, () => {
  expandedGroups.value = loadExpandedGroups(selectedProjectScope.value);
}, { flush: "sync" });
const showAll = ref(new Set<string>());
const showAddProject = ref(false);
const editingProject = ref<api.ProjectItem | null>(null);

function persistExpandedGroups() {
  const scope = selectedProjectScope.value;
  if (scope) saveExpandedGroups(scope, expandedGroups.value);
}
// 状态轮询与 on-read 初始化已上移 App.vue（根组件）——此处绑定会在应用以
// 折叠态启动时（Sidebar v-if 未挂载）漏初始化，导致绿点点不掉。

onMounted(() => {
  store.loadProjects().catch(() => {});
});

function isExpanded(key: string) {
  return expandedGroups.value.has(key);
}

function toggleExpand(key: string) {
  if (expandedGroups.value.has(key)) expandedGroups.value.delete(key);
  else expandedGroups.value.add(key);
  persistExpandedGroups();
}

function toggleShowAll(key: string) {
  if (showAll.value.has(key)) showAll.value.delete(key);
  else showAll.value.add(key);
}

// ===== 项目拖拽排序 =====
// 仅真实项目可拖（未分组是会话聚合，无实体、无 sort_order，不参与排序）。
// 拖拽期间禁用行点击展开：dragstart 后紧跟的 click 是拖拽结束的合成事件。
const dragKey = ref<string | null>(null);
const dragOverKey = ref<string | null>(null);
const dragSide = ref<"top" | "bottom">("bottom");
let dragClickGuard = 0;
let dragOrigin: ProjectScopeCapture | null = null;

const stopOwnerReset = onUserScopeReset(() => {
  accountEpoch++;
  showSearch.value = false;
  pendingPins.value.clear();
  pendingArchives.value.clear();
  archivingGroup.value = false;
  expandedGroups.value.clear();
  showAll.value.clear();
  showAddProject.value = false;
  editingProject.value = null;
  dragClickGuard = 0;
  onDragEnd();
});
onBeforeUnmount(() => { sidebarAlive = false; stopOwnerReset(); });

type SidebarGroup = { key: string; project: api.ProjectItem | null };

function isDraggableRow(group: SidebarGroup): boolean {
  return Boolean(group.project);
}

function onDragStart(e: DragEvent, group: SidebarGroup) {
  const origin = captureProjectScope();
  if (!group.project || !origin) {
    e.preventDefault();
    return;
  }
  dragOrigin = origin;
  dragKey.value = group.key;
  dragClickGuard = Date.now() + 500;
  e.dataTransfer?.setData("text/plain", group.key);
  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
}

function onDragEnd() {
  dragOrigin = null;
  dragKey.value = null;
  dragOverKey.value = null;
}

function onDragOver(e: DragEvent, group: SidebarGroup) {
  if (!dragKey.value || dragKey.value === group.key || !group.project) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  dragOverKey.value = group.key;
  dragSide.value = e.clientY < rect.top + rect.height / 2 ? "top" : "bottom";
}

function onDragLeave(group: SidebarGroup) {
  if (dragOverKey.value === group.key) dragOverKey.value = null;
}

async function onDrop(e: DragEvent, group: SidebarGroup) {
  e.preventDefault();
  const origin = dragOrigin;
  const fromKey = dragKey.value;
  const overKey = group.key;
  const side = dragSide.value;
  onDragEnd();
  if (!origin?.current() || !fromKey || fromKey === overKey) return;

  // 目标顺序：把 fromKey 移到 overKey 前/后；未分组固定在末尾，不可被跨越到其后。
  const keys = sidebarProjectGroups.value.map((g) => g.key);
  const fromIdx = keys.indexOf(fromKey);
  const toIdx = keys.indexOf(overKey);
  if (fromIdx < 0 || toIdx < 0) return;
  keys.splice(fromIdx, 1);
  let insertAt = keys.indexOf(overKey) + (side === "bottom" ? 1 : 0);
  const ungroupedIdx = keys.indexOf(UNGROUPED_KEY);
  if (ungroupedIdx >= 0) insertAt = Math.min(insertAt, ungroupedIdx);
  keys.splice(insertAt, 0, fromKey);

  const orderedIds = keys
    .filter((k) => k !== UNGROUPED_KEY)
    .map((k) => sidebarProjectGroups.value.find((g) => g.key === k)?.project?.id)
    .filter((id): id is string => Boolean(id));
  try {
    await store.reorderProjects(orderedIds, origin);
  } catch (err) {
    if (sidebarAlive && origin.current()) ElMessage.error(err instanceof Error ? err.message : t("sidebar.saveOrderFailed"));
  }
}

function attentionLabel(session: api.SessionItem): string {
  const attention = sessionAttention(session);
  if (!attention) return "";
  const kind = attention.input && attention.approval ? "inputAndApproval" : attention.input ? "input" : "approval";
  return t(`sidebar.attention.${attention.source === "child" ? "child" : "main"}.${kind}`);
}

function sessionStatusTitle(session: api.SessionItem): string {
  switch (sessionRunIconState(session)) {
    case "running": return t("sidebar.statusRunning");
    case "completed": return t("sidebar.statusCompleted");
    case "failed": return t("view.renderers.outcome.failed");
    case "stopped": return t("sidebar.statusStopped");
    case "unknown": return t("sidebar.statusUnknown");
    case "unavailable": return t("sidebar.statusUnavailable");
    case "waiting": {
      const attention = sessionAttention(session);
      const label = attentionLabel(session);
      return attention?.source === "mixed" ? t("sidebar.attentionIncludesChild", { status: label }) : label;
    }
    case "idle": return "";
  }
}

/**点项目行 = 仅折叠/展开，不做任何数据联动（不改设备绑定/工作区——
 * 否则右侧文件面板会跟着切走；新会话只走"+"按钮 newSessionInProject）。 */
function onProjectRowClick(group: { key: string; project: api.ProjectItem | null }) {
  // 拖拽刚结束的合成 click 不触发展开/收起
  if (Date.now() < dragClickGuard) return;
  toggleExpand(group.key);
}

let projectNavigationVersion = 0;
/** Apply only after home reset; an old navigation cannot select into another owner or a newly entered session. */
async function goHomeWithProject(project: api.ProjectItem, options?: { preferPrimary?: boolean }) {
  const origin = captureProjectScope();
  if (!origin || !store.canSelectProject(project)) return;
  const version = ++projectNavigationVersion;
  const sourceSessionId = store.currentSessionId;
  const current = () => sidebarAlive && version === projectNavigationVersion && origin.current();
  await router.push({ name: "home" });
  if (!current() || router.currentRoute.value.name !== "home"
    || (store.currentSessionId && store.currentSessionId !== sourceSessionId)) return;
  await nextTick();
  if (!current() || router.currentRoute.value.name !== "home" || store.currentSessionId) return;
  store.selectProject(project, options, origin);
}

function newSessionInProject(project: api.ProjectItem) {
  void goHomeWithProject(project);
}

function openAddProject() {
  editingProject.value = null;
  showAddProject.value = true;
}

async function onProjectSaved(row: api.ProjectItem, changes?: { primaryChanged: boolean }) {
  showAddProject.value = false;
  expandedGroups.value.add(row.id);
  persistExpandedGroups();
  if (changes?.primaryChanged) store.rememberProjectPrimary(row);
  if (!editingProject.value) {
    ElMessage.success(t("sidebar.projectAdded", { title: row.title }));
    await goHomeWithProject(row, { preferPrimary: changes?.primaryChanged });
  } else if (!store.currentSessionId && store.currentProjectId === row.id) {
    store.selectProject(row, { preferPrimary: changes?.primaryChanged });
  }
}

async function onProjectCommand(cmd: string, project: api.ProjectItem) {
  const origin = captureProjectScope();
  if (!origin) return;
  if (cmd === "edit") {
    editingProject.value = project;
    showAddProject.value = true;
  } else if (cmd === "remove") {
    try {
      await ElMessageBox.confirm(
        t("sidebar.removeProjectConfirm", { title: project.title }),
        t("sidebar.removeProjectTitle"),
        { type: "warning", confirmButtonText: t("sidebar.remove"), cancelButtonText: t("common.cancel") },
      );
    } catch {
      return;
    }
    if (!sidebarAlive || !origin.current()) return;
    try {
      await store.removeProject(project.id, origin);
      if (sidebarAlive && origin.current()) ElMessage.success(t("sidebar.projectRemoved"));
    } catch (error) {
      if (sidebarAlive && origin.current()) ElMessage.error(error instanceof Error ? error.message : t("chat.project.removeFailed"));
    }
  }
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const diff = now.getTime() - d.getTime();
  if (diff < 60000) return t("utils.relativeTime.justNow");
  if (diff < 3600000) return t("utils.relativeTime.minutesAgo", { n: Math.floor(diff / 60000) });
  if (diff < 86400000) return t("utils.relativeTime.hoursAgo", { n: Math.floor(diff / 3600000) });
  return d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

/** The confirm dialog can outlive a collapsed sidebar's flyout. */
async function renameSession(session: api.SessionItem) {
  const { current } = captureSessionMutationScope();
  try {
    const r = await ElMessageBox.prompt(t("sidebar.renameSessionHint"), t("chat.renameTitle"), {
      inputValue: session.title || "",
      inputPlaceholder: t("sidebar.sessionNamePlaceholder"),
      inputValidator: (v: string) => Boolean(v && v.trim()) || t("sidebar.sessionNameRequired"),
      confirmButtonText: t("common.save"),
      cancelButtonText: t("common.cancel"),
      customClass: "anywhere-rename-box",
    });
    const title = (r.value || "").trim();
    if (!title || !current()) return;
    await store.updateSession(session.id, { title });
    if (current()) ElMessage.success(t("sidebar.sessionRenamed"));
  } catch (err) {
    if (current() && err instanceof Error && err.message) ElMessage.error(err.message);
  }
}

function showArchiveNotice(ids: string[]) {
  const { current } = captureSessionMutationScope();
  let restoring = false;
  async function undo() {
    if (!current() || restoring) return;
    restoring = true;
    notice.close();
    try {
      const result = await api.sessions.batchUpdate(ids, { archived: 0 });
      if (!current()) return;
      const { updated, failed } = resolveBatchUpdateOutcome(result, ids, false);
      if (failed.length) ElMessage.error(batchFailureMessage(failed));
      if (updated.length) await store.loadSessions(true);
    } catch {
      if (current()) ElMessage.error(t("archive.restoreFailed"));
    }
  }
  const notice = ElMessage({
    customClass: "archive-notice", duration: 6000, icon: FolderRemove,
    message: h("span", { class: "archive-notice-content" }, [
      h("span", ids.length === 1 ? t("sidebar.archived") : t("sidebar.archivedCount", { n: ids.length })),
      h("button", { type: "button", onClick: undo }, t("sidebar.undoArchive")),
      h("button", { type: "button", "aria-label": t("sidebar.dismissArchive"), onClick: () => notice.close() }, [h(Close)]),
    ]),
    onClose: () => stopReset(),
  });
  const stopReset = onUserScopeReset(() => notice.close());
}

async function confirmOfflineRemoval(offers: api.RemoveSessionReferenceRequest[]) {
  if (!offers.length) return;
  const { current } = captureSessionMutationScope();
  try {
    await ElMessageBox.confirm(t("sidebar.removeOfflineWarning", { n: offers.length }), t("sidebar.engineOffline"), {
      type: "warning", confirmButtonText: t("sidebar.removeOffline"), cancelButtonText: t("common.cancel"),
      distinguishCancelAndClose: true,
    });
  } catch (error) {
    if (error === "cancel" || error === "close") return;
    throw error;
  }
  const removed = new Set<string>();
  for (const offer of offers) {
    if (!current()) return;
    try {
      const result = await api.sessions.removeReference(offer);
      if (result.id !== offer.id || !Array.isArray(result.removed_side_chat_ids)
        || result.removed_side_chat_ids.some(id => typeof id !== "string" || !id)) throw new Error("Invalid removal receipt");
      removed.add(result.id);
      for (const id of result.removed_side_chat_ids) removed.add(id);
    } catch { console.warn("Product reference removal not confirmed"); }
  }
  if (!current() || !removed.size) return;
  sessionsCache.set(sessionsCache.items.value.filter(item => !removed.has(item.id)));
  applyRemovedSessionReferences([...removed]);
  const route = router.currentRoute.value;
  if (store.currentSessionId && removed.has(store.currentSessionId)) store.currentSessionId = null;
  if (route.name === "chat" && removed.has(String(route.params.sessionId))) await router.replace({ name: "home" });
}

async function onUngroupedCommand(cmd: string, sessions: api.SessionItem[]) {
  if (cmd !== "archive-all" || sessions.length === 0 || archivingGroup.value || pendingArchives.value.size) return;
  // The confirmation belongs to the originating account, even if its flyout closes.
  const { current } = captureSessionMutationScope();
  const ids = sessions.map(s => s.id);
  archivingGroup.value = true;
  try {
    await ElMessageBox.confirm(
      t("sidebar.archiveAllConfirm", { n: sessions.length }), t("sidebar.archiveAll"),
      { type: "warning", confirmButtonText: t("sidebar.archive"), cancelButtonText: t("common.cancel") },
    );
    if (!current()) return;
    // The first request only checks every session. Those the engine refused because they still have
    // work are asked about once; only the confirmed ones are sent again with the wind-down.
    const first = await api.sessions.batchUpdate(ids, { archived: 1 });
    if (!current()) return;
    const checked = resolveBatchUpdateOutcome(first, ids, true);
    const { running } = partitionArchiveBlocked(checked.failed);
    const retry = running.length && await confirmStopAndArchive(running) ? running : [];
    if (!current()) return;
    const result = retry.length ? await api.sessions.batchUpdate(retry, { archived: 1, force: true }) : first;
    if (!current()) return;
    const confirmed = retry.length ? resolveBatchUpdateOutcome(result, retry, true) : undefined;
    const updated = [...checked.updated, ...(confirmed?.updated ?? [])];
    const failed = [...checked.failed.filter(item => !retry.includes(item.id)), ...(confirmed?.failed ?? [])];
    const resource_cleanup = mergeSessionResourceCleanup([checked.resource_cleanup, confirmed?.resource_cleanup]);
    const offers = failed.flatMap(({ id, removal_confirmation_id }) => removal_confirmation_id ? [{ id, removal_confirmation_id }] : []);
    if (failed.length > offers.length) console.warn("Archive not confirmed for some sessions", failed.length - offers.length);
    if (updated.length) {
      showArchiveNotice(updated);
      const closedIds = new Set([...updated, ...(resource_cleanup?.closed_session_ids ?? []), ...(resource_cleanup?.deleted_side_chat_ids ?? [])]);
      sessionsCache.set(sessionsCache.items.value.filter(item => !closedIds.has(item.id)));
      applySessionArchiveState(updated, true, resource_cleanup);
      // Leave a confirmed archived host or a side chat deleted by that archive.
      const route = router.currentRoute.value;
      if (route.name === "chat" && closedIds.has(String(route.params.sessionId))) {
        store.currentSessionId = null;
        await router.replace({ name: "home" });
      }
    }
    if (current()) await confirmOfflineRemoval(offers);
  } catch (err) {
    if (!current() || err === "cancel" || err === "close") return;
    console.warn("Session archive not confirmed");
  } finally {
    if (sidebarAlive && current()) archivingGroup.value = false;
  }
}

/** Ask once whether to stop what is still running in the given sessions and archive them. */
async function confirmStopAndArchive(blocked: string[]): Promise<boolean> {
  if (!blocked.length) return false;
  try {
    await ElMessageBox.confirm(t("sidebar.archiveBlockedMessage", { work: t("sidebar.archiveBlocked.count", { n: blocked.length }) }),
      t("sidebar.archiveBlockedTitle"), { type: "warning", confirmButtonText: t("sidebar.archiveBlockedConfirm"), cancelButtonText: t("common.cancel") });
    return true;
  } catch { return false; }
}

async function archiveSession(session: api.SessionItem) {
  if (pendingArchives.value.has(session.id) || archivingGroup.value) return;
  const { current } = captureSessionMutationScope();
  pendingArchives.value.add(session.id);
  try {
    // The first request only checks. A session that still has work is archived only after the user
    // confirms stopping it; the message names what the engine said is still pending.
    const consent = await archiveWithConsent({
      check: () => store.updateSession(session.id, { archived: 1 }),
      force: () => store.updateSession(session.id, { archived: 1, force: true }),
      confirm: async details => {
        try {
          await ElMessageBox.confirm(archiveBlockedMessage(details), t("sidebar.archiveBlockedTitle"),
            { type: "warning", confirmButtonText: t("sidebar.archiveBlockedConfirm"), cancelButtonText: t("common.cancel") });
          return current();
        } catch { return false; }
      },
      alive: current,
    });
    if (consent.outcome === "archived" && current()) showArchiveNotice([session.id]);
  } catch (error) {
    if (!current()) return;
    if (error instanceof api.ApiError && error.removalConfirmationId) {
      await confirmOfflineRemoval([{ id: session.id, removal_confirmation_id: error.removalConfirmationId }]);
    } else console.warn("Session archive not confirmed");
  } finally {
    if (current()) pendingArchives.value.delete(session.id);
  }
}
</script>

<style scoped src="./Sidebar.css"></style>

<!-- 更多菜单（popper 挂在 body 下，scoped 够不到，需全局覆盖 Element Plus 默认样式） -->
<style>
/* The archive action already supplies a labelled, keyboard-accessible close button. */
.archive-notice .el-message__closeBtn { display: none; }
.archive-notice-content, .archive-notice-content button {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}
.archive-notice-content button {
  flex: none;
  border: 0;
  background: transparent;
  color: inherit;
  padding: var(--space-1);
  font-size: var(--font-size-md);
  cursor: pointer;
}
.archive-notice-content button:first-of-type {
  border-radius: var(--radius-button);
  background: var(--color-bg-inverse);
  color: var(--color-text-inverse);
  padding: var(--space-1-25) var(--space-2-5);
  font-size: var(--font-size-xs);
  font-weight: 600;
}
.sidebar-menu-popper.el-popper {
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg, 0 8px 24px rgba(0, 0, 0, 0.12));
  padding: var(--space-1-25);
  user-select: none;
}
.sidebar-menu-popper .el-dropdown-menu {
  border: 0;
  background: transparent;
  box-shadow: none;
  padding: 0;
  gap: var(--space-0-25);
  display: flex;
  flex-direction: column;
}
.sidebar-menu-popper .el-dropdown-menu__item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1-75) var(--space-2-5);
  border-radius: var(--radius-sm);
  font-size: var(--font-size-sm);
  color: var(--color-text-primary);
  line-height: 1.4;
}
.sidebar-menu-popper .el-dropdown-menu__item .el-icon {
  font-size: var(--font-size-md);
  color: var(--color-text-tertiary);
}
.sidebar-menu-popper .el-dropdown-menu__item:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}
.sidebar-menu-popper .el-dropdown-menu__item:hover .el-icon {
  color: var(--color-text-secondary);
}
.sidebar-menu-popper .el-dropdown-menu__item.is-danger {
  color: var(--color-danger);
}
.sidebar-menu-popper .el-dropdown-menu__item.is-danger .el-icon {
  color: var(--color-danger);
}
.sidebar-menu-popper .el-dropdown-menu__item.is-danger:hover {
  background: var(--color-danger-bg);
  color: var(--color-danger);
}
.sidebar-menu-popper .el-dropdown-menu__item--divided {
  border-top: 0;
  margin-top: var(--space-0-5);
}
</style>
