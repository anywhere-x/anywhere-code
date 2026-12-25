<template>
  <div class="file-picker">
    <!-- Header: device + breadcrumb + navigation -->
    <div class="fp-topbar">
      <el-dropdown
        v-if="switchable"
        trigger="click"
        @command="onSwitchDevice"
        popper-class="fp-device-menu"
        :hide-on-click="true"
        @visible-change="onDeviceMenuVisible"
      >
        <button type="button" class="fp-device-btn" :aria-label="t('common.filePicker.selectDevice', { name: deviceName })">
          <DeviceTypeIcon class="fp-type-icon" :type="deviceType" />
          <span class="fp-device-name">{{ deviceName }}</span>
          <span v-if="currentPresence !== 'online'" class="fp-device-badge">{{ t(devicePresenceLabelKey(deviceId)) }}</span>
          <span class="fp-status-dot" :class="`dot-${currentPresence}`"></span>
          <el-icon class="fp-caret"><ArrowDown /></el-icon>
        </button>
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item
              v-for="dev in deviceList"
              :key="dev.device_id"
              :command="dev.device_id"
              :disabled="isDeviceUnavailable(dev.device_id)"
            >
              <div class="fp-dropdown-row" :class="{ offline: dev.presence === 'offline' }">
                <DeviceTypeIcon class="fp-type-icon" :type="dev.type" />
                <span class="fp-dropdown-name">{{ deviceDisplayName(dev) }}</span>
                <span v-if="dev.presence !== 'online'" class="fp-dropdown-badge">{{ t(devicePresenceLabelKey(dev.device_id)) }}</span>
                <span class="fp-status-dot" :class="`dot-${dev.presence}`"></span>
              </div>
            </el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
      <div v-else class="fp-device-static">
        <DeviceTypeIcon class="fp-type-icon" :type="deviceType" />
        <span class="fp-device-name">{{ deviceName }}</span>
        <span v-if="currentPresence !== 'online'" class="fp-device-badge muted">{{ t(devicePresenceLabelKey(deviceId)) }}</span>
        <span class="fp-status-dot" :class="`dot-${currentPresence}`"></span>
      </div>

      <nav ref="breadcrumbsEl" class="fp-breadcrumbs" :aria-label="t('common.filePicker.breadcrumbs')">
        <button
          v-for="(crumb, idx) in breadcrumbs"
          :key="crumb.path"
          type="button"
          class="crumb"
          :aria-label="crumb.name"
          :class="{ last: idx === breadcrumbs.length - 1 }"
          @click="navigateTo(crumb.path)"
        >{{ crumb.name }}<span v-if="idx < breadcrumbs.length - 1" class="crumb-sep" aria-hidden="true">/</span></button>
      </nav>

      <div class="fp-view-switch" role="group" :aria-label="t('common.filePicker.viewSwitch')">
        <button type="button" :aria-pressed="viewMode === 'drill'" @click="viewMode = 'drill'">{{ t("common.filePicker.viewDrill") }}</button>
        <button type="button" :aria-pressed="viewMode === 'columns'" @click="viewMode = 'columns'">{{ t("common.filePicker.viewColumns") }}</button>
      </div>
      <div class="fp-nav-actions">
        <button type="button" class="nav-icon-btn" :title="t('common.filePicker.newFolder')" :disabled="!currentPath" @click="onMkdir">
          <el-icon><FolderAdd /></el-icon>
        </button>
        <button type="button" class="nav-icon-btn" :title="t('common.filePicker.goRoot')" :disabled="!primaryRoot" @click="goHomeRoot">
          <el-icon><HomeFilled /></el-icon>
        </button>
        <button type="button" class="nav-icon-btn" :title="t('common.filePicker.goUp')" :disabled="!canGoUp" @click="goUp">
          <el-icon><ArrowUp /></el-icon>
        </button>
        <button type="button" class="nav-icon-btn" :title="t('common.filePicker.refreshDir')" :disabled="loading || rootsLoading" @click="retryLoad">
          <el-icon><Refresh /></el-icon>
        </button>
      </div>
    </div>

    <!-- Finder-style browsing: common locations on the left, drill-down or columns on the right. -->
    <SplitPane class="fp-body" storage-key="anywhere.file-picker.layout" :panes="pickerPanes">
      <template #locations>
      <nav class="fp-sidebar" :aria-label="t('common.filePicker.locations')">
        <template v-if="savedFavorites.length">
          <div class="sidebar-label">{{ t("common.filePicker.favorites") }}</div>
          <div class="sidebar-shortcuts">
            <button v-for="location in savedFavorites" :key="location.path" type="button" class="sidebar-item"
              :class="{ active: samePath(location.path, activePath) }" :aria-pressed="samePath(location.path, activePath)"
              :title="location.path" :disabled="rootsLoading" @click="navigateTo(location.path)"
              @contextmenu.prevent.stop="openDirectoryMenu($event, { ...location, is_dir: true })">
              <el-icon class="si-icon"><Star /></el-icon><span class="si-name">{{ location.name }}</span>
            </button>
          </div>
        </template>
        <div class="sidebar-label">{{ t("common.filePicker.commonLocations") }}</div>
        <div v-if="rootsLoading" class="sidebar-empty">{{ t("common.filePicker.loading") }}</div>
        <div v-else-if="favoritesError" class="sidebar-empty">{{ favoritesError }}</div>
        <button v-if="favoritesError && !rootsLoading" type="button" class="fp-retry" @click="bootstrap">{{ t("common.filePicker.retry") }}</button>
        <div class="sidebar-shortcuts">
          <button v-for="location in commonLocations.filter(item => !isFavorite(item.path))" :key="location.path" type="button"
            class="sidebar-item" :class="{ active: samePath(location.path, activePath) }"
            :aria-pressed="samePath(location.path, activePath)" :title="location.path" :disabled="rootsLoading" @click="navigateTo(location.path)"
            @contextmenu.prevent.stop="openDirectoryMenu($event, { ...location, is_dir: true })">
            <el-icon class="si-icon"><HomeFilled v-if="location.id === 'home'" /><Download v-else-if="location.id === 'downloads'" /><Document v-else-if="location.id === 'documents'" /><Folder v-else /></el-icon>
            <span class="si-name">{{ location.name }}</span>
          </button>
        </div>
        <div v-if="locationRoots.length && !userHome" class="sidebar-label">{{ t("common.filePicker.deviceLocations") }}</div>
        <div v-if="!userHome" class="sidebar-shortcuts">
          <button v-for="location in locationRoots.filter(root => !isFavorite(root.path) && !commonLocations.some(item => samePath(root.path, item.path)))" :key="location.path" type="button"
            class="sidebar-item" :class="{ active: samePath(location.path, activePath) }"
            :aria-pressed="samePath(location.path, activePath)" :title="location.path" @click="navigateTo(location.path)"
            @contextmenu.prevent.stop="openDirectoryMenu($event, { ...location, is_dir: true })">
            <el-icon class="si-icon"><Folder /></el-icon><span class="si-name">{{ location.name }}</span>
          </button>
        </div>
      </nav>
      </template>
      <template #files>
      <div class="fp-main" role="region" :aria-label="t('common.filePicker.fileList')" @contextmenu.prevent="openDirectoryMenu($event, { path: currentPath, is_dir: true })">
        <div v-if="viewMode === 'drill'" class="fp-list-header"><span>{{ t("common.filePicker.nameColumn") }}</span><span>{{ t("common.filePicker.itemCount", { n: visibleEntries.length }) }}</span></div>
        <div v-if="(loading || rootsLoading) && (viewMode === 'drill' || !columns.length)" class="loading-row" role="status"><el-icon class="is-loading"><Loading /></el-icon>{{ t("common.filePicker.readingDir") }}</div>
        <div v-else-if="loadError" class="empty-row" role="alert">
          <el-icon><Folder /></el-icon><span>{{ loadError }}</span>
          <button type="button" class="fp-retry" @click="retryLoad">{{ t("common.filePicker.reload") }}</button>
        </div>
        <div v-else-if="viewMode === 'columns'" ref="columnsEl" class="fp-columns" :aria-label="t('common.filePicker.columnsAria')">
          <SplitPane class="fp-columns-split" storage-key="anywhere.file-picker.columns" :panes="columnPanes" :style="{ minWidth: `${columns.length * 220}px` }">
          <template v-for="(column, columnIndex) in columns" :key="column.path" #[`column-${columnIndex}`]>
          <section class="fp-column" role="group" :aria-label="t('common.filePicker.columnAria', { path: column.path })">
            <div class="fp-column-header" :title="column.path">{{ basename(column.path) }}</div>
            <div v-if="!columnEntries(column).length" class="fp-column-empty">{{ selectDir ? t("common.filePicker.noSubdir") : t("common.filePicker.emptyDir") }}</div>
            <button v-for="item in columnEntries(column)" :key="item.path" type="button" class="dir-row"
              :class="{ selected: samePath(item.path, column.selected) }" :aria-pressed="samePath(item.path, column.selected)"
              @click="onColumnClick(item, columnIndex, $event)" @dblclick="onRowDblClick(item)"
              @contextmenu.prevent.stop="openDirectoryMenu($event, item, columnIndex)">
              <el-icon class="row-icon"><Folder v-if="item.is_dir" /><Document v-else /></el-icon>
              <span class="row-name">{{ item.name }}</span><el-icon v-if="item.is_dir" class="row-arrow"><ArrowRight /></el-icon>
            </button>
          </section>
          </template>
          </SplitPane>
        </div>
        <div v-else-if="!visibleEntries.length" class="empty-row"><el-icon><Folder /></el-icon><span>{{ selectDir ? t("common.filePicker.noSubdirHere") : t("common.filePicker.dirIsEmpty") }}</span></div>
        <div v-else class="dir-list">
          <button
            v-for="item in visibleEntries"
            :key="item.path"
            type="button"
            class="dir-row"
            :class="{ selected: !item.is_dir && samePath(item.path, selectedPath) }"
            :aria-pressed="!item.is_dir && samePath(item.path, selectedPath)"
            @click="onRowClick(item, $event)"
            @dblclick="onRowDblClick(item)"
            @contextmenu.prevent.stop="openDirectoryMenu($event, item)"
          >
            <el-icon class="row-icon"><Folder v-if="item.is_dir" /><Document v-else /></el-icon>
            <span class="row-name">{{ item.name }}</span>
            <el-icon v-if="item.is_dir" class="row-arrow"><ArrowRight /></el-icon>
            <el-icon v-else-if="samePath(item.path, selectedPath)" class="row-check"><Check /></el-icon>
          </button>
        </div>
      </div>
      </template>
    </SplitPane>

    <!-- Footer: path + confirm -->
    <div class="fp-footer">
      <div class="fp-path-field">
        <el-icon class="path-icon"><Location /></el-icon>
        <input
          v-model="pathDraft"
          class="path-input"
          type="text"
          spellcheck="false"
          :disabled="rootsLoading"
          :aria-label="selectDir ? t('common.filePicker.dirPath') : t('common.filePicker.pathLabel')"
          :placeholder="selectDir ? t('common.filePicker.dirPath') : t('common.filePicker.pathLabel')"
          @input="onPathInput"
          @keydown.enter.prevent="onPathEnter"
        />
      </div>
      <button type="button" class="fp-cancel-btn" @click="emit('cancel')">{{ t("common.cancel") }}</button>
      <button
        type="button"
        class="fp-confirm-btn"
        :disabled="!canConfirm"
        @click="confirmSelection"
      >
        <span>{{ confirmLabel }}</span>
      </button>
    </div>
    <el-dropdown ref="directoryMenu" trigger="contextmenu" virtual-triggering :virtual-ref="menuAnchor"
      popper-class="fp-directory-menu" @command="onDirectoryCommand">
      <template #dropdown>
        <el-dropdown-menu>
          <el-dropdown-item command="open">{{ t("common.filePicker.open") }}</el-dropdown-item>
          <el-dropdown-item command="copy">{{ t("common.filePicker.copyPath") }}</el-dropdown-item>
          <el-dropdown-item v-if="menuTarget?.is_dir" command="favorite" divided>{{ menuTarget && isFavorite(menuTarget.path) ? t("common.filePicker.removeFavorite") : t("common.filePicker.addFavorite") }}</el-dropdown-item>
          <el-dropdown-item v-if="menuTarget?.is_dir" command="mkdir">{{ t("common.filePicker.newFolder") }}</el-dropdown-item>
          <el-dropdown-item command="refresh">{{ t("common.filePicker.refresh") }}</el-dropdown-item>
        </el-dropdown-menu>
      </template>
    </el-dropdown>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick } from "vue";
import { ElMessage, ElMessageBox, type DropdownInstance } from "element-plus/es/components/index.mjs";
import {
  ArrowDown, ArrowRight, ArrowUp, Check, Document, Folder, FolderAdd,
  HomeFilled, Loading, Location, Refresh, Download, Star,
} from "../../icons/element";
import { appStorage } from "../../utils/appStorage";
import * as api from "../../api";
import {
  getDevicePresence,
  isDeviceUnavailable,
  devicePresenceLabelKey,
  listPickerDevices,
  refreshDeviceStatus,
} from "../../caches/devices";
import DeviceTypeIcon from "./DeviceTypeIcon.vue";
import SplitPane from "./SplitPane.vue";
import type { PaneConfig } from "./splitPaneSize";
import { useCopyFeedback } from "../../composables/useCopyFeedback";
import { useLocale } from "../../composables/useLocale";
import { deviceDisplayName } from "../../utils/deviceDisplay";
import { dirLoadErrorMessage } from "../../utils/fileReadError";

const { t } = useLocale();

const pickerPanes: PaneConfig[] = [
  { id: "locations", default: 170, min: 104, max: "50%" },
  { id: "files", flex: true, min: 140 },
];

const props = withDefaults(
  defineProps<{
    deviceId?: string;
    modelValue?: string;
    selectDir?: boolean;
    switchable?: boolean;
    allowedDeviceIds?: readonly string[];
    resolveWorkspace?: (deviceId: string) => string;
    resolveWorkspaceRoot?: (deviceId: string) => string;
  }>(),
  { selectDir: true, switchable: false, resolveWorkspace: () => "", resolveWorkspaceRoot: () => "" },
);
const emit = defineEmits<{
  "update:modelValue": [value: string];
  confirm: [path: string, isDir: boolean];
  cancel: [];
  "switch-device": [deviceId: string];
}>();

const deviceId = computed(() => props.deviceId || "local");
const deviceList = computed(() => listPickerDevices().filter(device => !props.allowedDeviceIds || props.allowedDeviceIds.includes(device.device_id)));
const deviceName = computed(() => {
  const dev = deviceList.value.find((d) => d.device_id === deviceId.value);
  return deviceDisplayName(dev, deviceId.value);
});
const deviceType = computed(() => {
  const dev = deviceList.value.find((d) => d.device_id === deviceId.value);
  return dev?.type;
});
const currentPresence = computed(() => getDevicePresence(deviceId.value));

function onDeviceMenuVisible(visible: boolean) {
  if (visible) refreshDeviceStatus().catch(() => {});
}
function onSwitchDevice(devId: string) {
  if ((props.allowedDeviceIds && !props.allowedDeviceIds.includes(devId)) || isDeviceUnavailable(devId)) return;
  emit("switch-device", devId);
}

/** Device OS: windows uses \\, everything else uses /. */
const deviceOs = ref("unknown");
const pathSep = computed(() => (deviceOs.value === "windows" ? "\\" : "/"));
function windowsShareRoot(path: string): string | undefined {
  if (deviceOs.value !== "windows") return undefined;
  return path.match(/^[\\/]{2}(?![.?][\\/])[^\\/]+[\\/][^\\/]+/)?.[0];
}

function pickerPath(value: string): string {
  if (deviceOs.value !== "windows") return value;
  const path = value
    .replace(/^(?:[\\/]{2})?\?[\\/]UNC[\\/](?=[^\\/]+[\\/][^\\/]+)/i, "\\\\")
    .replace(/^(?:[\\/]{2})?\?[\\/]([a-z]:[\\/])/i, "$1");
  return windowsShareRoot(path) ? path.replaceAll("/", "\\") : path;
}

const currentPath = ref("");
const requestedPath = ref("");
const selectedPath = ref(props.modelValue || "");
const activePath = computed(() => selectedPath.value || currentPath.value);
const FAVORITES_KEY = "anywhere.file-picker.favorites";
const savedFavorites = ref<BrowserRoot[]>([]);
const directoryMenu = ref<DropdownInstance>();
const menuPoint = ref({ x: 0, y: 0 });
const menuTarget = ref<{ path: string; is_dir: boolean; name?: string; column?: number; device: string } | null>(null);
const menuAnchor = computed(() => {
  const { x, y } = menuPoint.value;
  return { getBoundingClientRect: () => new DOMRect(x, y, 0, 0) };
});
const { copy: copyPath } = useCopyFeedback();

function loadFavorites() {
  try {
    const items: unknown = JSON.parse(appStorage.getItem(`${FAVORITES_KEY}:${deviceId.value}`) || "[]");
    savedFavorites.value = Array.isArray(items) ? items.filter((item): item is BrowserRoot =>
      item && typeof item.path === "string" && Boolean(item.path) && typeof item.name === "string") : [];
  } catch { savedFavorites.value = []; }
}

function isFavorite(path: string) { return savedFavorites.value.some(item => samePath(item.path, path)); }

function openDirectoryMenu(event: MouseEvent, item: { path: string; is_dir: boolean; name?: string }, column?: number) {
  if (!item.path || rootsLoading.value) return;
  // A directory menu has its own target; opening it is not a navigation or selection.
  if (!item.is_dir) {
    directoryRequest += 1;
    loading.value = false;
    loadError.value = "";
    if (column !== undefined && columns.value[column]) {
      const parent = columns.value[column]!;
      currentPath.value = parent.path;
      entries.value = parent.entries;
      columns.value = columns.value.slice(0, column + 1).map((entry, at) => at === column ? { ...entry, selected: item.path } : entry);
    }
    selectPath(item.path, false);
  }
  menuTarget.value = { ...item, column, device: deviceId.value };
  menuPoint.value = { x: event.clientX, y: event.clientY };
  void nextTick(() => directoryMenu.value?.handleOpen());
}

async function onDirectoryCommand(command: string) {
  const target = menuTarget.value;
  directoryMenu.value?.handleClose();
  if (!target || target.device !== deviceId.value) return;
  if (command === "favorite") {
    savedFavorites.value = isFavorite(target.path)
      ? savedFavorites.value.filter(item => !samePath(item.path, target.path))
      : [...savedFavorites.value, { name: target.name || basename(target.path), path: target.path }];
    appStorage.setItem(`${FAVORITES_KEY}:${deviceId.value}`, JSON.stringify(savedFavorites.value));
  } else if (command === "copy") {
    if (await copyPath(target.path, target.path)) ElMessage.success(t("common.filePicker.pathCopied"));
  } else if (command === "open") {
    const item = target.column === undefined ? undefined : columns.value[target.column]?.entries.find(entry => samePath(entry.path, target.path));
    if (viewMode.value === "columns" && target.column !== undefined && item) await onColumnClick(item, target.column);
    else if (target.is_dir) await navigateTo(target.path);
    else { selectPath(target.path, false); if (!props.selectDir) confirmSelection(); }
  } else if (command === "mkdir") await makeDirectory(target.path);
  else if (command === "refresh") retryLoad();
}
const selectedIsDir = ref(props.selectDir);
const pathDraft = ref(props.modelValue || "");
const entries = ref<api.FsEntry[]>([]);
const loading = ref(false);
const loadError = ref("");
const rootsLoading = ref(false);
const breadcrumbsEl = ref<HTMLElement | null>(null);
let generation = 0;
let directoryRequest = 0;
/** The version the user typed or picked explicitly; a late reply about directory facts cannot override a newer path intent. */
let pathDraftRevision = 0;
function onPathInput() { pathDraftRevision += 1; }

interface BrowserRoot {
  id?: string;
  name: string;
  path: string;
}
const locationRoots = ref<BrowserRoot[]>([]);
const commonLocations = ref<BrowserRoot[]>([]);
const userHome = ref("");
const favoritesError = ref("");
const primaryRoot = computed(() => userHome.value || locationRoots.value[0]?.path || "");
interface BrowserColumn { path: string; entries: api.FsEntry[]; selected: string }
const columns = ref<BrowserColumn[]>([]);
const columnPanes = computed<PaneConfig[]>(() => columns.value.map((_, index) => ({
  id: `column-${index}`, default: 220, min: 150, max: 520, flex: index === columns.value.length - 1,
})));
const columnsEl = ref<HTMLElement | null>(null);
const VIEW_KEY = "anywhere.file-picker.view";
const viewMode = ref<"drill" | "columns">(appStorage.getItem(VIEW_KEY) === "columns" ? "columns" : "drill");
watch(viewMode, mode => appStorage.setItem(VIEW_KEY, mode));
watch(columns, async () => { await nextTick(); if (columnsEl.value) columnsEl.value.scrollLeft = columnsEl.value.scrollWidth; });
function columnEntries(column: BrowserColumn) { return props.selectDir ? column.entries.filter(item => item.is_dir) : column.entries; }

const LAST_BROWSED_KEY = "anywhere.file-picker.last-directory";

function lastBrowsedDirectory(): string {
  try { return appStorage.getItem(`${LAST_BROWSED_KEY}:${deviceId.value}`) || ""; }
  catch { return ""; }
}

const visibleEntries = computed(() =>
  props.selectDir ? entries.value.filter((e) => e.is_dir) : entries.value,
);

const canConfirm = computed(() => {
  if (loading.value || rootsLoading.value || loadError.value || isDeviceUnavailable(deviceId.value)) return false;
  const p = selectedPath.value.trim();
  if (!p) return false;
  if (selectedIsDir.value) {
    return samePath(p, currentPath.value) && samePath(pathDraft.value.trim(), currentPath.value);
  }
  return !props.selectDir;
});

const confirmLabel = computed(() => {
  return props.selectDir || selectedIsDir.value ? t("common.filePicker.useThisDir") : t("common.filePicker.selectThisFile");
});

const canGoUp = computed(() => {
  if (!currentPath.value) return false;
  if (isVolumeRoot(currentPath.value)) return false;
  if (locationRoots.value.some((r) => samePath(r.path, currentPath.value))) return false;
  return Boolean(parentOf(currentPath.value));
});

const breadcrumbs = computed(() => {
  const p = currentPath.value;
  if (!p) return [] as Array<{ name: string; path: string }>;
  const sep = pathSep.value;
  const norm = p.replace(/[\\/]+$/, "");
  const share = windowsShareRoot(norm);
  // Windows: C:\Users\foo → ["C:", "Users", "foo"]
  let parts: string[];
  if (share) {
    parts = norm.slice(share.length).split(/[\\/]+/).filter(Boolean);
  } else if (/^[a-zA-Z]:/.test(norm)) {
    const rest = norm.slice(2).replace(/^[\\/]+/, "");
    parts = [norm.slice(0, 2), ...(rest ? rest.split(/[\\/]+/) : [])];
  } else {
    parts = norm.split(/[\\/]+/).filter(Boolean);
  }
  const crumbs: Array<{ name: string; path: string }> = share ? [{ name: share, path: share }] : [];
  let acc = share || "";
  for (const part of parts) {
    if (!acc && /^[a-zA-Z]:$/.test(part)) {
      acc = part + sep;
    } else if (!acc) {
      acc = sep + part;
    } else if (acc.endsWith(sep) || acc.endsWith("/") || acc.endsWith("\\")) {
      acc = acc + part;
    } else {
      acc = acc + sep + part;
    }
    crumbs.push({ name: part, path: acc });
  }
  return crumbs;
});

watch(
  () => currentPath.value,
  async () => {
    await nextTick();
    const el = breadcrumbsEl.value;
    if (el) el.scrollLeft = el.scrollWidth;
  },
);

function samePath(a: string, b: string): boolean {
  if (!a || !b) return false;
  const normalize = (value: string) => {
    const path = pickerPath(value).replace(/[\\/]+$/, "");
    return deviceOs.value === "windows" ? path.replaceAll("/", "\\").toLowerCase() : path;
  };
  return normalize(a) === normalize(b);
}

function isVolumeRoot(p: string): boolean {
  const path = p.replace(/[\\/]+$/, "");
  return /^[a-zA-Z]:[\\/]?$/.test(p) || windowsShareRoot(path) === path;
}

function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

function parentOf(p: string): string {
  const sep = /\\/.test(p) ? "\\" : "/";
  const norm = p.replace(/[\\/]+$/, "");
  if (isVolumeRoot(norm) || isVolumeRoot(norm + sep)) return "";
  if (windowsShareRoot(norm)) return norm.replace(/[\\/][^\\/]+$/, "");
  const parts = norm.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 1) {
    // /Users → /
    return sep === "/" ? "/" : "";
  }
  if (/^[a-zA-Z]:$/.test(parts[0])) {
    if (parts.length === 1) return parts[0] + sep;
    return parts[0] + sep + parts.slice(1, -1).join(sep);
  }
  return sep + parts.slice(0, -1).join(sep);
}

function joinPath(base: string, name: string): string {
  const sep = /\\/.test(base) || deviceOs.value === "windows" ? "\\" : "/";
  if (isVolumeRoot(base)) {
    const root = base.endsWith("\\") || base.endsWith("/") ? base : base + sep;
    return root + name;
  }
  const trimmed = base.replace(/[\\/]+$/, "");
  return `${trimmed}${sep}${name}`;
}

function selectPath(path: string, isDir: boolean) {
  pathDraftRevision += 1;
  selectedPath.value = path;
  selectedIsDir.value = isDir;
  pathDraft.value = path;
  emit("update:modelValue", path);
}

async function loadDir(dirPath: string, opts?: { selectCurrent?: boolean; columnFrom?: number; draftRevision?: number }) {
  dirPath = pickerPath(dirPath);
  if (!dirPath) return false;
  const epoch = generation;
  const request = ++directoryRequest;
  const targetDevice = deviceId.value;
  const draftRevision = opts?.draftRevision ?? pathDraftRevision;
  requestedPath.value = dirPath;
  loading.value = true;
  loadError.value = "";
  try {
    const result = await api.files.list(targetDevice, dirPath);
    if (epoch !== generation || request !== directoryRequest || targetDevice !== deviceId.value) return false;
    currentPath.value = pickerPath(result.path || dirPath);
    const base = currentPath.value;
    entries.value = (result.entries || []).map((e) => ({
      name: e.name,
      path: joinPath(base, e.name),
      is_dir: e.type === "directory",
      size: e.size ?? 0,
      modified: e.modified_at ? new Date(e.modified_at * 1000).toISOString() : "",
    }));
    const column = { path: currentPath.value, entries: entries.value, selected: "" };
    if (opts?.columnFrom !== undefined) {
      const prefix = columns.value.slice(0, opts.columnFrom + 1);
      if (prefix[opts.columnFrom]) prefix[opts.columnFrom] = { ...prefix[opts.columnFrom]!, selected: currentPath.value };
      columns.value = [...prefix, column];
    } else columns.value = [column];
    try { appStorage.setItem(`${LAST_BROWSED_KEY}:${targetDevice}`, currentPath.value); }
    catch { /* Browsing remains usable when local storage is unavailable. */ }
    if (opts?.selectCurrent !== false && draftRevision === pathDraftRevision) {
      // On entering a directory the current path is selected by default (both workspace and attachment selection can confirm a directory)
      selectPath(currentPath.value, true);
    }
    return true;
  } catch (error) {
    if (epoch !== generation || request !== directoryRequest || targetDevice !== deviceId.value) return false;
    entries.value = [];
    loadError.value = dirLoadErrorMessage(error);
    return false;
  } finally {
    if (epoch === generation && request === directoryRequest && targetDevice === deviceId.value) loading.value = false;
  }
}

async function navigateTo(dirPath: string) {
  if (!(await loadDir(dirPath))) return false;
  return true;
}

async function loadBrowserRoots() {
  const epoch = generation;
  const targetDevice = deviceId.value;
  rootsLoading.value = true;
  try {
    const res = await api.files.browserRoots(targetDevice);
    if (epoch !== generation || targetDevice !== deviceId.value) return;
    deviceOs.value = res.os === "win32" ? "windows" : res.os || "unknown";
    locationRoots.value = Array.isArray(res.roots) ? res.roots.map(root => ({ ...root, path: pickerPath(root.path) })) : [];
    userHome.value = pickerPath(res.user_home || "");
    commonLocations.value = Array.isArray(res.locations) ? res.locations.map(location => ({ ...location, path: pickerPath(location.path) })) : [];
    favoritesError.value = res.locations_error || "";
  } catch {
    if (epoch !== generation || targetDevice !== deviceId.value) return;
    locationRoots.value = [];
    commonLocations.value = [];
    userHome.value = "";
    favoritesError.value = t("common.filePicker.favoritesReadFailed");
  } finally {
    if (epoch === generation && targetDevice === deviceId.value) rootsLoading.value = false;
  }
}

async function onColumnClick(item: api.FsEntry, index: number, event?: MouseEvent) {
  if (event && ignoreRowClick(item, event)) return;
  if (item.is_dir) {
    await loadDir(item.path, { columnFrom: index });
  } else {
    columns.value = columns.value.slice(0, index + 1).map((column, at) => at === index ? { ...column, selected: item.path } : column);
    selectPath(item.path, false);
    directoryRequest += 1;
    loading.value = false;
    loadError.value = "";
    const column = columns.value[index];
    if (column) {
      currentPath.value = column.path;
      entries.value = column.entries;
      appStorage.setItem(`${LAST_BROWSED_KEY}:${deviceId.value}`, column.path);
    }
  }
}

function ignoreRowClick(item: api.FsEntry, event: MouseEvent) {
  // The second click can land on a new row after a fast directory response.
  return loading.value || rootsLoading.value || (event.detail > 1 && (item.is_dir || selectedIsDir.value));
}

function onRowClick(item: api.FsEntry, event: MouseEvent) {
  if (ignoreRowClick(item, event)) return;
  if (item.is_dir) {
    void navigateTo(item.path);
  } else selectPath(item.path, false);
}

function onRowDblClick(item: api.FsEntry) {
  if (item.is_dir || selectedIsDir.value || loading.value || rootsLoading.value) return;
  // File: a double click confirms directly
  selectPath(item.path, false);
  if (!props.selectDir) confirmSelection();
}

function goHomeRoot() {
  const root = primaryRoot.value;
  if (root) void navigateTo(root);
}

function goUp() {
  const parent = parentOf(currentPath.value);
  if (parent) void navigateTo(parent);
}

async function onMkdir() {
  await makeDirectory(currentPath.value);
}

async function makeDirectory(parentPath: string) {
  if (!parentPath) return;
  const targetDevice = deviceId.value;
  const epoch = generation;
  try {
    const { value } = await ElMessageBox.prompt(
      t("common.filePicker.folderName"),
      t("common.filePicker.newFolder"),
      {
        confirmButtonText: t("common.filePicker.create"),
        cancelButtonText: t("common.cancel"),
        inputPattern: /^(?!\.{1,2}$)[^\\/]+$/,
        inputErrorMessage: t("common.filePicker.nameInvalid"),
      },
    );
    const name = (value || "").trim();
    if (!name) return;
    if (epoch !== generation || targetDevice !== deviceId.value) return;
    const dest = joinPath(parentPath, name);
    await api.files.mkdir(targetDevice, dest);
    if (epoch === generation && targetDevice === deviceId.value) await navigateTo(parentPath);

  } catch (err) {
    if (err === "cancel" || err === "close") return;
    ElMessage.error(err instanceof Error ? err.message : t("common.filePicker.createFailed"));
  }
}

function onPathEnter() {
  const draft = pathDraft.value.trim();
  if (!draft) return;
  void navigateTo(draft);
}

function confirmSelection() {
  if (!canConfirm.value) return;
  const path = selectedPath.value.trim();
  emit("update:modelValue", path);
  emit("confirm", path, selectedIsDir.value);
}

async function bootstrap() {
  directoryMenu.value?.handleClose();
  menuTarget.value = null;
  loadFavorites();
  const epoch = ++generation;
  const targetDevice = deviceId.value, draftRevision = pathDraftRevision, initialRequest = directoryRequest;
  entries.value = [];
  selectedPath.value = "";
  currentPath.value = "";
  requestedPath.value = "";
  loadError.value = "";
  loading.value = false;
  columns.value = [];
  commonLocations.value = [];
  userHome.value = "";
  locationRoots.value = [];
  favoritesError.value = "";
  refreshDeviceStatus().catch(() => {});
  await loadBrowserRoots();
  if (epoch !== generation || targetDevice !== deviceId.value || initialRequest !== directoryRequest) return;
  const start =
    props.modelValue
    || lastBrowsedDirectory()
    || userHome.value
    || props.resolveWorkspace(deviceId.value)
    || primaryRoot.value
    || "/";
  if (start) {
    const pending = loadDir(start, { draftRevision });
    const request = directoryRequest;
    const loaded = await pending;
    if (!loaded && epoch === generation && targetDevice === deviceId.value
        && request === directoryRequest && draftRevision === pathDraftRevision
        && !props.modelValue && primaryRoot.value && !samePath(start, primaryRoot.value)) {
      await loadDir(primaryRoot.value, { draftRevision });
    }
  } else if (primaryRoot.value) {
    await loadDir(primaryRoot.value, { draftRevision });
  }
}

function retryLoad() {
  const target = loadError.value ? requestedPath.value : currentPath.value;
  if (target) void navigateTo(target);
  else void bootstrap();
}

onBeforeUnmount(() => { generation += 1; directoryRequest += 1; });
onMounted(() => { void bootstrap(); });
watch(deviceId, () => { void bootstrap(); });
</script>

<style scoped>
:global(.el-dialog:has(> .el-dialog__body > .file-picker)) {
  max-width: calc(100vw - var(--size-8));
  padding: var(--space-6);
  border-radius: var(--radius-pill);
  background: var(--color-bg-secondary);
}
:global(.el-dialog:has(> .el-dialog__body > .file-picker) .el-dialog__title) { font-size: 1.1875rem; font-weight: 600; }
:global(.el-dialog:has(> .el-dialog__body > .file-picker) .el-dialog__header) { padding-bottom: var(--space-4-5); }
.file-picker { display: flex; flex-direction: column; height: min(var(--size-130), 65vh); min-height: var(--size-70); color: var(--color-text-primary); }
.fp-topbar { display: flex; align-items: center; gap: var(--space-3); padding-bottom: var(--space-3-5); flex-shrink: 0; }
.fp-device-btn, .fp-device-static { display: inline-flex; align-items: center; gap: var(--space-1-75); max-width: var(--size-45); min-height: var(--size-8); padding: 0 var(--space-2-5); border: 1px solid var(--color-border-light); border-radius: var(--radius-button); background: transparent; color: var(--color-text-primary); font: inherit; font-size: var(--font-size-sm); }
.fp-device-btn { cursor: pointer; }
.fp-device-btn:hover { background: var(--color-bg-hover); }
.fp-device-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.fp-type-icon { width: var(--size-3-75); height: var(--size-3-75); flex-shrink: 0; color: var(--color-text-secondary); }
.fp-status-dot { width: var(--size-1-5); height: var(--size-1-5); border-radius: 50%; background: var(--color-text-tertiary); flex-shrink: 0; }
.fp-status-dot.dot-online { background: var(--color-success); }
.fp-status-dot.dot-offline { background: var(--color-text-disabled); }
.fp-status-dot.dot-loading { opacity: .5; }
.fp-device-badge, .fp-dropdown-badge { color: var(--color-text-tertiary); font-size: var(--font-size-caption); white-space: nowrap; }
.fp-caret { font-size: var(--font-size-caption); color: var(--color-text-tertiary); flex-shrink: 0; }
.fp-dropdown-row { display: flex; align-items: center; gap: var(--space-2); width: var(--size-45); min-height: var(--size-8); }
.fp-dropdown-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fp-dropdown-row.offline { opacity: .55; }
.fp-breadcrumbs { flex: 1; min-width: 0; display: flex; align-items: center; overflow-x: auto; scrollbar-width: thin; }
.crumb { display: inline-flex; align-items: center; gap: var(--space-1-5); padding: var(--space-1); border: 0; background: transparent; color: var(--color-text-tertiary); font: inherit; font-size: var(--font-size-xs); cursor: pointer; white-space: nowrap; border-radius: var(--radius-xs); }
.crumb:hover { color: var(--color-text-primary); background: var(--color-bg-hover); }
.crumb.last { color: var(--color-text-primary); }
.crumb-sep { color: var(--color-text-disabled); }
.fp-view-switch { display: inline-flex; flex-shrink: 0; gap: var(--space-0-5); padding: var(--space-0-5); border: 1px solid var(--color-border-light); border-radius: var(--radius-control); }
.fp-view-switch button { padding: var(--space-0-75) var(--space-2); border: 0; border-radius: var(--radius-xs); background: transparent; color: var(--color-text-tertiary); font: inherit; font-size: var(--font-size-caption); cursor: pointer; }
.fp-view-switch button[aria-pressed="true"] { background: var(--color-bg-selected); color: var(--color-text-primary); }
.fp-nav-actions { display: flex; align-items: center; gap: var(--space-0-5); margin-left: auto; }
.nav-icon-btn, .tree-toggle { display: inline-flex; align-items: center; justify-content: center; width: var(--size-7); height: var(--size-7); padding: 0; border: 0; border-radius: var(--radius-compact); background: transparent; color: var(--color-text-secondary); cursor: pointer; }
.nav-icon-btn:hover:not(:disabled), .tree-toggle:hover { background: var(--color-bg-hover); color: var(--color-text-primary); }
.nav-icon-btn:disabled { opacity: .3; cursor: default; }
.fp-body { display: flex; flex: 1; min-height: 0; border: 1px solid var(--color-border-light); border-radius: var(--radius-md); overflow: hidden; }
.fp-sidebar { box-sizing: border-box; height: 100%; padding: var(--space-3-5) var(--space-2); overflow-y: auto; border-right: 1px solid var(--color-border-light); background: var(--color-bg-muted); }
.sidebar-label { padding: 0 var(--space-2) var(--space-1-5); font-size: var(--font-size-caption); font-weight: 500; color: var(--color-text-tertiary); }
.sidebar-shortcuts { display: flex; flex-direction: column; gap: var(--space-1); margin-bottom: var(--space-4-5); }
.sidebar-recent { display: flex; flex-direction: column; gap: var(--space-1); margin-bottom: var(--space-4-5); }
.sidebar-tree { display: flex; flex-direction: column; gap: var(--space-0-75); }
.sidebar-item { display: flex; align-items: center; gap: var(--space-1-75); width: 100%; padding: var(--space-1-75) var(--space-2); border: 0; border-radius: var(--radius-compact); background: transparent; color: var(--color-text-secondary); text-align: left; cursor: pointer; }
.sidebar-item:hover { background: var(--color-bg-hover); color: var(--color-text-primary); }
.sidebar-item.active, .tree-row.active { background: var(--color-bg-selected); color: var(--color-text-primary); }
.si-icon { flex-shrink: 0; font-size: var(--font-size-md); }
.si-text { display: flex; flex-direction: column; gap: var(--space-0-5); min-width: 0; }
.si-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-size-xs); }
.si-parent { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-tertiary); font-size: var(--font-size-xxs); }
.sidebar-empty { padding: var(--space-2); color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
.tree-row { display: flex; align-items: center; min-height: var(--size-7-5); border-radius: var(--radius-compact); }
.tree-toggle { flex: 0 0 18px; width: var(--size-4-5); height: var(--size-6); font-size: var(--font-size-xxs); }
.tree-toggle.invisible { visibility: hidden; }
.tree-select { display: flex; align-items: center; gap: var(--space-1-5); min-width: 0; flex: 1; padding: var(--space-1-25) var(--space-1); border: 0; background: transparent; color: var(--color-text-secondary); text-align: left; font: inherit; cursor: pointer; }
.tree-icon { flex-shrink: 0; font-size: var(--font-size-md); color: var(--color-text-tertiary); }
.tree-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-size-xs); }
.fp-main { height: 100%; display: flex; flex-direction: column; min-width: 0; overflow-y: auto; background: var(--color-bg-primary); }
.fp-list-header { display: flex; justify-content: space-between; padding: var(--space-2-75) var(--space-3-5); color: var(--color-text-tertiary); font-size: var(--font-size-caption); border-bottom: 1px solid var(--color-border-lighter); }
.fp-columns { display: flex; flex: 1; min-width: 0; overflow-x: auto; overflow-y: hidden; }
.fp-columns-split { width: 100%; flex: 0 0 auto; }
.fp-column { box-sizing: border-box; height: 100%; min-width: 0; padding: var(--space-1-25); overflow-y: auto; border-right: 1px solid var(--color-border-light); }
.fp-column-header { padding: var(--space-1-75) var(--space-2) var(--space-3); color: var(--color-text-tertiary); font-size: var(--font-size-caption); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fp-column-empty { padding: var(--space-5) var(--space-2-5); color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
.dir-list { display: flex; flex-direction: column; gap: var(--space-0-75); padding: var(--space-1-25); }
.dir-row { display: flex; align-items: center; gap: var(--space-2-25); width: 100%; min-height: var(--size-9-5); padding: 0 var(--space-2-25); border: 0; border-radius: var(--radius-control); background: transparent; color: var(--color-text-primary); text-align: left; font: inherit; cursor: pointer; }
.dir-row:hover { background: var(--color-bg-hover); }
.dir-row.selected { background: var(--color-bg-selected); }
.row-icon { color: var(--color-text-tertiary); font-size: 1.0625rem; flex-shrink: 0; }
.row-name { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-size-sm); }
.row-check { color: var(--color-text-primary); font-size: var(--font-size-md); }
.row-arrow { color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
.empty-row, .loading-row { display: flex; flex-direction: column; align-items: center; justify-content: center; flex: 1; gap: var(--space-2-5); min-height: var(--size-30); padding: var(--space-6); color: var(--color-text-tertiary); text-align: center; font-size: var(--font-size-sm); overflow-wrap: anywhere; }
.empty-row > .el-icon { font-size: 1.875rem; opacity: .6; }
.fp-retry { padding: var(--space-1-25) var(--space-2-5); border: 1px solid var(--color-border-light); border-radius: var(--radius-compact); background: transparent; color: var(--color-text-primary); cursor: pointer; }
.fp-footer { display: flex; align-items: center; gap: var(--space-3); padding-top: var(--space-4); }
.fp-path-field { display: flex; align-items: center; gap: var(--space-2-25); flex: 1; min-width: 0; min-height: var(--size-9); padding: 0 var(--space-2-75); border: 1px solid var(--color-border-light); border-radius: var(--radius-button); }
.fp-path-field:focus-within { border-color: var(--color-border-focus); }
.path-icon { flex-shrink: 0; color: var(--color-text-tertiary); font-size: var(--font-size-md); }
.path-input { flex: 1; width: 0; min-width: 0; padding: 0; border: 0; outline: 0; background: transparent; color: var(--color-text-primary); font: inherit; font-size: var(--font-size-xs); }
.fp-cancel-btn { min-height: var(--size-9); padding: 0 var(--space-1-75); border: 0; background: transparent; color: var(--color-text-secondary); font: inherit; font-size: var(--font-size-sm); cursor: pointer; }
.fp-cancel-btn:hover { color: var(--color-text-primary); }
.fp-confirm-btn { min-height: var(--size-9); padding: 0 var(--space-3-75); border: 0; border-radius: var(--radius-button); background: var(--color-text-primary); color: var(--color-bg-primary); font: inherit; font-size: var(--font-size-sm); cursor: pointer; white-space: nowrap; }
.fp-confirm-btn:disabled { opacity: .35; cursor: not-allowed; }
.file-picker button:focus-visible { outline: 2px solid var(--color-border-focus); outline-offset: -2px; }
@media (max-width: 600px) {
  .fp-topbar { flex-wrap: wrap; gap: var(--space-1-5); }
  .fp-nav-actions { order: 1; }
  .fp-breadcrumbs { order: 2; flex-basis: calc(100% - var(--size-28)); }
  .fp-view-switch { order: 3; margin-left: auto; }
  .fp-sidebar { box-sizing: border-box; height: 100%; padding: var(--space-2-5) var(--space-0-75); }
  .si-parent { display: none; }
  .fp-footer { flex-wrap: wrap; gap: var(--space-2-5); }
  .fp-path-field { flex-basis: 100%; }
  .fp-cancel-btn { margin-left: auto; }
  .fp-confirm-btn { margin-left: 0; }
  :global(.el-dialog:has(> .el-dialog__body > .file-picker)) { padding: var(--space-4-5); }
}
</style>
<style>
.fp-device-menu.el-popper { padding: var(--space-1); border: 1px solid var(--color-border-light); border-radius: var(--radius-medium); background: var(--color-bg-primary); }
.fp-device-menu .el-dropdown-menu { padding: 0; background: transparent; }
.fp-device-menu .el-dropdown-menu__item { padding: var(--space-1) var(--space-2-25); border-radius: var(--radius-compact); color: var(--color-text-primary); font-size: var(--font-size-xs); }
.fp-device-menu .el-dropdown-menu__item:not(.is-disabled):hover { color: var(--color-text-primary); background: var(--color-bg-hover); }
</style>

<style>
.fp-directory-menu.el-popper { padding: var(--space-1-25); border: 1px solid var(--color-border-light); border-radius: var(--radius-medium); background: var(--color-bg-primary); box-shadow: var(--shadow-lg, 0 8px 24px rgba(0, 0, 0, .15)); }
.fp-directory-menu .el-dropdown-menu { min-width: var(--size-37-5); padding: 0; background: transparent; }
.fp-directory-menu .el-dropdown-menu__item { padding: var(--space-1-75) var(--space-3); border-radius: var(--radius-subtle); color: var(--color-text-primary); font-size: var(--font-size-sm); }
.fp-directory-menu .el-dropdown-menu__item:not(.is-disabled):hover { color: var(--color-text-primary); background: var(--color-bg-hover); }
</style>
