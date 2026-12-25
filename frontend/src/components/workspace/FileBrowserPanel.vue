<template>
  <div class="file-browser-panel" v-on="panelActive ? { keydown: onKeydown } : {}">
    <!-- Body: file tree (left, width adjustable by dragging) + edit/preview (right) -->
    <SplitPane
      ref="splitPaneRef"
      :storage-key="splitStorageKey"
      :panes="fileBrowserPanes"
      :collapsed="collapsedPanes"
      :persist-collapsed-state="false"
      hide-expand-btn
      @update:collapsed="setCollapsedPanes"
      @resize="containerWidth = $event"
      @state-loaded="splitStorageReadable = true; splitStorageError = null"
      @storage-error="splitStorageReadable = false; splitStorageError = $event"
      class="wp-body"
    >
      <template #tree>
      <!-- File tree (optional device bar + directory list; right-click CRUD and dragging are disabled in read-only mode) -->
      <div
        :id="treeRegionId"
        role="region"
        :aria-label="t('workspace.fileBrowser.treeRegion')"
        :aria-hidden="treeCollapsed"
        class="wp-tree"
        @contextmenu.prevent="!readonly && onTreeContextmenu($event, null)"
      >
        <!-- Device / path / search: the IDEA tool-window header, as one flat strip -->
        <div v-if="$slots.location || showDeviceBar || panelWorkspace" class="wp-tree-head" :class="{ 'has-location': $slots.location }">
          <div class="wp-location-row">
          <slot name="location">
          <div v-if="showDeviceBar || panelWorkspace" class="wp-device-card">
            <div v-if="showDeviceBar" class="wp-device-card-row wp-device-card-device">
              <DeviceTypeIcon class="wp-device-card-icon" :type="selectedDeviceType" />
              <span class="wp-device-card-name">{{ selectedDeviceName }}</span>
              <span
                class="wp-device-card-dot"
                :class="[`dot-${selectedDevicePresence}`, { 'dot-load-error': treeDeviceUnavailable }]"
                :title="treeDeviceUnavailable ? treeErrorText : undefined"
              ></span>
              <el-select
                :model-value="deviceId"
                size="small"
                class="wp-device-select"
                popper-class="wp-device-select-popper"
                @visible-change="onDeviceSelectVisible"
                @change="onDeviceSelect"
              >
                <el-option
                  v-for="d in devices"
                  :key="d.device_id"
                  :label="deviceDisplayName(d)"
                  :value="d.device_id"
                  :disabled="isDeviceUnavailable(d.device_id)"
                >
                  <div class="wp-device-option" :class="{ offline: d.presence === 'offline' }">
                    <DeviceTypeIcon class="wp-device-option-icon" :type="d.type" />
                    <span class="wp-device-option-name">{{ deviceDisplayName(d) }}</span>
                    <span v-if="d.presence !== 'online'" class="wp-device-option-tag">{{ t(devicePresenceLabelKey(d.device_id)) }}</span>
                    <span class="wp-status-dot" :class="`dot-${d.presence}`"></span>
                  </div>
                </el-option>
              </el-select>
            </div>
            <el-tooltip v-if="panelWorkspace" :content="panelWorkspace" effect="light" placement="bottom" :show-after="200">
              <div class="wp-device-card-row wp-device-card-path">
                <el-icon class="wp-device-card-icon"><FolderOpened /></el-icon>
                <TailPath class="wp-device-card-path-text" :path="panelWorkspace" />
              </div>
            </el-tooltip>
          </div>
          </slot>
          <button v-if="!treeCollapsed" type="button" class="icon-btn" :aria-expanded="true" :aria-controls="treeRegionId" :aria-label="t('workspace.fileBrowser.collapseTree')" :title="t('workspace.fileBrowser.collapseTree')" @click="toggleTree"><el-icon><ArrowLeft /></el-icon></button>
          </div>
          <div v-if="panelWorkspace" class="wp-tree-tools">
            <label class="wp-search">
              <el-icon class="wp-search-icon"><Search /></el-icon>
              <input
                ref="treeSearchRef"
                v-model="treeQuery"
                class="wp-search-input"
                type="search"
                :placeholder="t('workspace.fileBrowser.search')"
                :title="t('workspace.fileBrowser.searchTitle')"
                spellcheck="false"
                autocomplete="off"
                @contextmenu.stop
                v-on="panelActive ? { keydown: onSearchKeydown } : {}"
              />
              <button
                v-if="treeQuery"
                type="button"
                class="wp-search-clear"
                :title="t('workspace.fileBrowser.clear')"
                @click="treeQuery = ''"
              >
                <el-icon><Close /></el-icon>
              </button>
            </label>
          </div>
        </div>
        <!-- Directory list (scrollable) -->
        <div ref="treeListRef" class="wp-tree-list" tabindex="0">
          <div v-if="treeLoading" class="wp-empty">
            <el-icon class="wp-empty-icon"><Loading /></el-icon>
            <span>{{ t("workspace.fileBrowser.loading") }}</span>
          </div>
          <div v-else-if="treeError && !hasServerTree" class="wp-empty wp-load-error" role="alert">
            <el-icon class="wp-empty-icon" :class="{ 'wp-load-error-icon': treeDeviceUnavailable }"><FolderOpened /></el-icon>
            <span>{{ treeErrorText }}</span>
            <button type="button" class="wp-load-retry" @click="retryTreeLoad">{{ t("common.retry") }}</button>
          </div>
          <div v-else-if="!panelWorkspace" class="wp-empty">
            <el-icon class="wp-empty-icon"><FolderOpened /></el-icon>
            <span>{{ emptyRootHint || t("workspace.fileBrowser.emptyRootHint") }}</span>
          </div>
          <template v-else>
          <div
            v-if="treeError && visibleNodes.length"
            class="wp-load-inline-error"
            role="alert"
          >
            <span class="wp-load-inline-text">{{ treeErrorText }}</span>
            <button type="button" class="wp-load-retry" @click="retryTreeLoad">{{ t("common.retry") }}</button>
          </div>
          <div
            v-if="!visibleNodes.length"
            class="wp-empty"
            @contextmenu.prevent.stop="!readonly && onTreeContextmenu($event, null)"
          >
            <el-icon class="wp-empty-icon"><FolderOpened /></el-icon>
            <span>{{ treeEmptyHint }}</span>
          </div>
          </template>
          <div
            v-for="node in visibleNodes"
            :key="node.path"
            class="wp-node"
          :class="{
            selected: selectedNode?.path === node.path,
            dir: node.type === 'directory',
            dragging: dragSourcePath === node.path,
            'drop-target': dropTargetPath === node.path,
            'git-modified': node.gitModified && !node.gitUntracked,
            'git-untracked': node.gitUntracked && !node.gitModified,
            'git-mixed': node.gitModified && node.gitUntracked,
          }"
          :style="{ paddingLeft: 6 + node.depth * 14 + 'px' }"
          :draggable="!readonly"
          @click="onNodeClick(node)"
          @contextmenu.prevent.stop="!readonly && onTreeContextmenu($event, node)"
          @dragstart="!readonly && onDragStart($event, node)"
          @dragend="onDragEnd"
          @dragover="!readonly && onDragOverDir($event, node)"
          @dragenter="!readonly && onDragEnterDir(node)"
          @dragleave="!readonly && onDragLeaveDir(node)"
          @drop.prevent="!readonly && onDropToDir($event, node)"
        >
          <!-- Directory expand/collapse arrow -->
          <span
            v-if="node.type === 'directory'"
            class="wp-node-toggle"
            @click.stop="onNodeClick(node, true)"
          >
            <el-icon v-if="expanded[node.path]"><ArrowDown /></el-icon>
            <el-icon v-else><ArrowRight /></el-icon>
          </span>
          <span v-else class="wp-node-toggle"></span>
          <FileTypeIcon
            :name="node.name"
            :is-dir="node.type === 'directory'"
            :size="16"
            class="wp-node-icon"
          />
          <span
            class="wp-node-name"
            :title="nodeTitle(node)"
          >{{ node.name }}</span>
        </div>
        </div><!-- /wp-tree-list -->
      </div>
      </template>

      <template #editor>
      <div class="wp-editor" role="region" :aria-label="t('workspace.fileBrowser.contentRegion')">
        <!-- Inner tabs remain available even when empty, including the collapsed tree's restore control. -->
        <div class="wp-editor-file">
          <!-- File tab row (save state shown by a dot on the tab, Ctrl+S saves) -->
          <div class="wp-editor-bar">
            <FileTabs
              :files="tabs.files.value"
              :active-location="tabs.activeLocation.value"
              :active="panelActive"
              :is-dirty="tabs.isDirty"
              :device-name-of="props.deviceNameOf"
              class="wp-editor-tabs"
              @select="onTabSelect"
              @close="onTabClose"
              @close-others="onTabCloseOthers"
              @close-left="onTabCloseLeft"
              @close-right="onTabCloseRight"
              @close-all="onTabCloseAll"
              @reveal-in-tree="onTabRevealInTree"
              @reorder="(f, t) => tabs.reorder(f, t)"
            >
              <template #leading>
                <button v-if="treeCollapsed" type="button" class="icon-btn" :aria-expanded="false" :aria-controls="treeRegionId" :aria-label="t('workspace.fileBrowser.expandTree')" :title="t('workspace.fileBrowser.expandTree')" :disabled="autoTreeCollapsed" @click="toggleTree"><el-icon><ArrowRight /></el-icon></button>
              </template>
            </FileTabs>
          </div>
          <div v-if="instanceLease?.metadataError.value || splitStorageError" role="alert">
            {{ t("workspace.fileBrowser.stateReadFailed") }}
            <button type="button" @click="retryViewerState">{{ t("common.retry") }}</button>
          </div>
          <!-- Content container (relative: the positioning base of the floating switch card); silently reloads from disk on focus -->
          <div ref="editorContentRef" :data-find-file="activeFile && fileTabKey(activeFile)" class="wp-editor-content" tabindex="-1" v-on="panelActive ? { focusin: onEditorContentFocusIn } : {}">
            <!-- md/svg preview/edit switch (hidden in read-only mode, which forces preview) -->
            <div v-if="canTogglePreview && !readonly" class="wp-preview-toggle">
              <button
                type="button"
                class="wp-seg-btn"
                :class="{ active: !previewing }"
                @click="previewing = false"
              ><el-icon><EditPen /></el-icon>{{ t("workspace.fileBrowser.edit") }}</button>
              <button
                type="button"
                class="wp-seg-btn"
                :class="{ active: previewing }"
                @click="previewing = true"
              ><el-icon><View /></el-icon>{{ t("workspace.fileBrowser.preview") }}</button>
            </div>
          <!-- HTML documents are not previewed inside the panel: only "open in browser" remains, which
               switches to the browser panel. The panel's srcdoc iframe runs no scripts, so multi-file
               and SPA pages could never work there anyway. -->
          <div v-if="canOpenInBrowser" class="wp-preview-toggle">
            <button
              type="button"
              class="wp-seg-btn"
              :title="t('workspace.fileBrowser.openInBrowserTitle')"
              @click="openActiveInBrowser"
            ><el-icon><TopRight /></el-icon>{{ t("workspace.fileBrowser.openInBrowser") }}</button>
          </div>
          <!-- Selection hint button: appears after selecting text in edit/preview mode, inserts an @content reference into the input on click -->
          <button
            v-if="selectionHint.visible"
            type="button"
            class="wp-selection-hint"
            :style="{ left: selectionHint.x + 'px', top: selectionHint.y + 'px' }"
            :title="t('workspace.fileBrowser.addToComposerTitle')"
            @mousedown.prevent
            @click="pickSelectionRef"
          >
            <el-icon><Promotion /></el-icon>{{ t("workspace.fileBrowser.addToComposer") }}
          </button>
          <!-- markdown preview mode: frontmatter card + MarkdownRenderer -->
          <div v-if="openRequest" class="wp-empty">
            <span>{{ openRequest.error ? t("workspace.fileBrowser.readFailed", { error: fileReadErrorMessage(openRequest.error) }) : t("workspace.fileBrowser.reading") }}</span>
            <button v-if="openRequest.error" type="button" @click="openPath(openRequest.path, openRequest.name, openRequest.deviceId)">{{ t("workspace.fileBrowser.readAgain") }}</button>
          </div>
          <div v-else-if="!activeFile" class="wp-empty">{{ t("workspace.fileBrowser.selectFileToEdit") }}</div>
          <div v-else-if="!activeFile.loaded" class="wp-empty">
            <span>{{ activeFile.loadError ? t("workspace.fileBrowser.readFailed", { error: fileReadErrorMessage({ code: activeFile.loadErrorCode, message: activeFile.loadError }) }) : t("workspace.fileBrowser.reading") }}</span>
            <button v-if="activeFile.loadError" type="button" @click="openPath(activeFile.path, activeFile.name, activeFile.deviceId)">{{ t("workspace.fileBrowser.readAgain") }}</button>
          </div>
          <div v-else-if="previewMode === 'markdown' && effectivePreviewing" class="wp-md-preview">
            <div v-if="mdFrontmatter.entries.length" class="wp-frontmatter">
              <div v-for="item in mdFrontmatter.entries" :key="item.key" class="wp-fm-row">
                <span class="wp-fm-key">{{ item.key }}</span>
                <span class="wp-fm-value">{{ item.value }}</span>
              </div>
            </div>
            <!-- Fallback device for links = the device holding the current file; relative links are
                 resolved against the current file's directory (see mdLinkContext). -->
            <MarkdownRenderer
              :content="mdFrontmatter.body"
              :device-id="mdLinkContext.deviceId"
              :base-dir="mdLinkContext.baseDir"
              :file-handlers="fileHandlers"
              class="wp-md-preview-body"
            />
          </div>
          <!-- html read-only fallback: sandboxed iframe rendering (no scripts). Editable cases always
               open in edit mode and are never rendered as a preview — use "open in browser" in the
               top-right corner to view the page. -->
          <iframe
            v-else-if="panelShowsHtmlPreview(previewMode, readonly)"
            class="wp-html-preview"
            :srcdoc="editorContent"
            sandbox="allow-same-origin"
            :title="t('workspace.fileBrowser.htmlPreview')"
          ></iframe>
          <!-- svg preview mode: rendered as an img via blob URL (SVG cannot run scripts in an img context, so this prevents XSS) -->
          <div
            v-else-if="previewMode === 'svg' && effectivePreviewing"
            class="wp-svg-preview"
          >
            <img v-if="svgObjectUrl" class="wp-svg-img" :src="svgObjectUrl" :alt="activeFile?.name" />
          </div>
          <!-- Edit mode (editable + markdown/html/svg editing): CodeEditor; disabled when read-only -->
          <CodeEditor
            v-else-if="canEdit"
            ref="codeEditorRef"
            v-model="editorContent"
            :language="fileExt"
            :theme="props.theme"
            :active="panelActive"
            class="wp-code"
            :min-height="16"
            :initial-scroll-top="activeFile?.scrollTop ?? 0"
            @scroll="onEditorScroll"
            @selection-range="onEditorSelectionRange"
          />
          <!-- Image: native preview -->
          <div v-else-if="previewMode === 'image'" class="wp-image-preview">
            <img v-if="imageDataUrl" :src="imageDataUrl" :alt="activeFile?.name" />
            <span v-else class="wp-empty">{{ t("workspace.fileBrowser.imageLoading") }}</span>
          </div>
          <!-- Binary/oversized: hint plus a system-open entry on desktop (web keeps the hint only) -->
          <div v-else class="wp-empty">
            <el-icon class="wp-empty-icon"><Document /></el-icon>
            <span>{{ unsupportedHint }}</span>
            <!-- Hand over the action function bound to this render; stale events cannot retarget a new tab. -->
            <div v-if="activeShellActions" class="wp-unsupported-actions">
              <button type="button" class="wp-unsupported-btn" v-on="{ click: activeShellActions.reveal }"><el-icon><FolderOpened /></el-icon>{{ revealLabel }}</button>
              <button type="button" class="wp-unsupported-btn" v-on="{ click: activeShellActions.open }"><el-icon><Promotion /></el-icon>{{ t("workspace.fileBrowser.openInApp") }}</button>
            </div>
          </div>
          </div><!-- /wp-editor-content -->
        </div>
      </div>
      </template>
    </SplitPane>
    <!-- Right-click menu overlay (teleported to body so overflow cannot clip it); not rendered in read-only mode -->
    <teleport to="body">
      <div
        v-if="!readonly && ctxMenu.show"
        class="wp-ctx-menu"
        :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
        @click.stop
      >
        <button type="button" @click="ctxNewFile"><el-icon><DocumentAdd /></el-icon>{{ t("workspace.fileBrowser.newFile") }}</button>
        <button type="button" @click="ctxNewDir"><el-icon><FolderAdd /></el-icon>{{ t("workspace.fileBrowser.newDir") }}</button>
        <button type="button" @click="ctxUpload"><el-icon><Upload /></el-icon>{{ t("workspace.fileBrowser.upload") }}</button>
        <template v-if="ctxMenu.node">
          <div class="wp-ctx-sep"></div>
          <button v-if="treeShellActions" type="button" v-on="{ click: treeShellActions.reveal }"><el-icon><FolderOpened /></el-icon>{{ revealLabel }}</button>
          <button v-if="treeShellActions" type="button" v-on="{ click: treeShellActions.open }"><el-icon><Promotion /></el-icon>{{ t("workspace.fileBrowser.openInApp") }}</button>
        </template>
        <template v-if="ctxMenu.node">
          <div class="wp-ctx-sep"></div>
          <button type="button" @click="ctxRename"><el-icon><EditPen /></el-icon>{{ t("workspace.fileBrowser.rename") }}</button>
          <button v-if="ctxMenu.node.type === 'file'" type="button" @click="ctxDownload"><el-icon><Download /></el-icon>{{ t("workspace.fileBrowser.download") }}</button>
          <button type="button" class="wp-ctx-danger" @click="ctxDelete"><el-icon><Delete /></el-icon>{{ t("workspace.fileBrowser.delete") }}</button>
        </template>
      </div>
    </teleport>
  </div>
</template>

<script setup lang="ts">
/**
 * Reusable device file browser: directory tree + multi-file tabs + preview/edit.
 *
 * The caller passes deviceId / rootPath; the chat page wraps it in WorkspacePanel (session
 * workspace + device bar + open-file bus) and the skill detail page passes the skill directory
 * directly, with readonly deciding whether writing is allowed.
 */
import { ref, computed, watch, onBeforeUnmount, onMounted, provide, getCurrentInstance } from "vue";
import {
  DocumentAdd,
  FolderAdd,
  EditPen,
  Delete,
  Upload,
  Download,
  FolderOpened,
  Document,
  ArrowDown,
  ArrowRight,
  ArrowLeft,
  Loading,
  View,
  Search,
  Close,
  Promotion,
  TopRight,
} from "../../icons/element";
import { ElMessage, ElMessageBox } from "element-plus/es/components/index.mjs";
import * as api from "../../api";
import { authedFetch } from "../../api";
import { useMarkdownFileHandlers } from "../../composables/useMarkdownFileHandlers";
import { isDeviceUnavailable, devicePresenceLabelKey, type PickerDeviceOption } from "../../caches/devices";
import { fileCategory } from "../../utils/fileType";
import { onUserScopeReset, userScopeVersion } from "../../utils/userScope";
import { currentEngineNamespaceKey, onEngineSelectionChange } from "../../services/engineSelection";
import { parseMarkdownFrontmatter } from "../../utils/markdownFrontmatter";
import { createSvgObjectUrl } from "../../utils/svgPreview";
import {
  setDragData,
  getDragData,
  writeFileClipboard,
} from "../../utils/fileClipboard";
import { createFileTabs, useFileTabs, type OpenFile } from "../../composables/useFileTabs";
import { acquireInstanceFileTabs } from "../../composables/useInstanceFileTabs";
import { absoluteTreeRoot, useFileTree, useFilePanelActivity } from "../../composables/useFileTree";
import { appStorage } from "../../utils/appStorage";
import { useFileTreeActions } from "../../composables/useFileTreeActions";
import { filterFileTree, flattenFileTree } from "../../utils/fileTreeFilter";
import {
  openTabsPayload,
  fileTabKey,
  parseOpenTabs,
  readOpenTabsPayload,
  writeOpenTabsPayload,
} from "../../utils/openTabsCache";
import { isDesktopEnv, windowEnv } from "../../utils/windowEnv";
import { encodeContentPayload } from "../../utils/editorParser";
import { fileUrlOf } from "../../utils/markdownLinks";
import {
  hasPreviewToggle,
  opensInBrowser,
  panelShowsEditor,
  panelShowsHtmlPreview,
} from "../../utils/filePanelView";
import { browserEnabled } from "../../caches/browserSettings";
import { isEmbeddedBrowserAvailable, createBrowserTab } from "../../composables/useEmbeddedBrowser";
import { useSessionBus, SESSION_BUS_EVENTS, SESSION_BUS_KEY, type SessionBus } from "../../composables/useSessionBus";
import CodeEditor from "../common/CodeEditor.vue";
import SplitPane from "../common/SplitPane.vue";
import { DIVIDER_WIDTH, resolveSize, type PaneConfig } from "../common/splitPaneSize";
import FileTypeIcon from "../common/FileTypeIcon.vue";
import TailPath from "../common/TailPath.vue";
import DeviceTypeIcon from "../common/DeviceTypeIcon.vue";
import FileTabs from "./FileTabs.vue";
import MarkdownRenderer from "../chat/MarkdownRenderer.vue";
import { useLocale } from "../../composables/useLocale";
import { deviceDisplayName } from "../../utils/deviceDisplay";
import { fileReadErrorMessage, dirLoadErrorMessage, isDeviceLevelLoadError } from "../../utils/fileReadError";

const { t } = useLocale();

const fileHandlers = useMarkdownFileHandlers();
const sessionBus = useSessionBus();
const props = withDefaults(
  defineProps<{
    deviceId: string;
    rootPath: string;
    /** Read-only: editing, saving, right-click CRUD and dragging are disabled and preview is forced. */
    readonly?: boolean;
    /** Whether the device selector bar is shown (true in chat, false for skills). */
    showDeviceBar?: boolean;
    /** Device dropdown options (used only when showDeviceBar is set). */
    devices?: PickerDeviceOption[];
    /** Relative path opened by default after mount (e.g. SKILL.md). */
    initialFile?: string;
    /** Whether the panel is currently visible; the periodic poll is cancelled while it is not. */
    active?: boolean;
    /** Use the chat-wide tab singleton (an attachment's open-file request must land in the same tabs). */
    sharedTabs?: boolean;
    /** Stable dynamic panel identity. Its drafts survive navigation away from the session. */
    instanceId?: string;
    /** Session id — with sharedTabs, open files are cached per session (switching sessions swaps the tab set). */
    sessionId?: string | null;
    /** SplitPane localStorage key (distinguishes multiple instances). */
    splitStorageKey?: string;
    /** Hint shown when the root path is empty. */
    emptyRootHint?: string;
    /** Device id bound to the current session; file references and preview addressing use the file's own device. */
    currentDeviceId?: string;
    /** Theme (dark/light) — handed down to CodeEditor. */
    theme?: string;
    /** Device id → display name; used by FileTabs tooltips. */
    deviceNameOf?: (deviceId: string) => string;
  }>(),
  {
    readonly: false,
    showDeviceBar: false,
    devices: () => [],
    initialFile: "",
    active: true,
    sharedTabs: false,
    instanceId: "",
    sessionId: null,
    splitStorageKey: "anywhere.file-browser.tree-split",
    emptyRootHint: "",
    currentDeviceId: "local",
    theme: "light",
    deviceNameOf: (deviceId: string) => deviceId,
  },
);

const emit = defineEmits<{
  "update:deviceId": [deviceId: string];
  "device-select-visible": [visible: boolean];
  /** Cross-device tab addressing: the panel tree belongs to the current device only, and switching devices is the host's (WorkspacePanel) decision. */
  "reveal-in-tree": [loc: { deviceId: string; path: string }];
  openFile: [target: { deviceId: string; path: string; isDir?: boolean }];
  /** An explicit inner selection supersedes any older external opening intent. */
  userNavigation: [location: api.FileLocation];
  titleChange: [title: string];
}>();

// Markdown links belong to this viewer. WorkspacePanel resolves cross-root/device targets;
// standalone resource previews open their own inner tabs without broadcasting to other viewers.
const hasLocationHost = !!getCurrentInstance()!.vnode.props?.onOpenFile;
const localBus: SessionBus = {
  on: (event, handler) => event === SESSION_BUS_EVENTS.openFile ? (() => {}) : sessionBus?.on(event, handler) ?? (() => {}),
  emit(event, payload) {
    if (event === SESSION_BUS_EVENTS.openFile) {
      if (!panelActive.value || retired) return;
      const target = payload as { deviceId: string; path: string; isDir?: boolean };
      if (hasLocationHost) emit("openFile", target);
      else if (target.isDir) {
        if (target.deviceId === props.deviceId) void revealDirectoryInTree(target.path);
      } else void openPath(target.path, target.path.split(/[\\/]/).pop() || target.path, target.deviceId);
    } else if (event !== SESSION_BUS_EVENTS.focusDockFiles) sessionBus?.emit(event, payload);
  },
};
provide(SESSION_BUS_KEY, localBus);

const fileBrowserPanes: PaneConfig[] = [
  { id: "tree", default: 200, min: 140, max: 350, collapsible: true, collapseOnMin: true, stableWhenCollapsed: true },
  { id: "editor", flex: true, min: 200 },
];
const sourceEngine = currentEngineNamespaceKey(), engineRevision = ref(0);
const observedEngine = ref(sourceEngine);
const fileContextCurrent = computed(() => observedEngine.value === sourceEngine);
const { active: panelActive, focusRevision, dispose: disposePanelActivity } = useFilePanelActivity(() => props.active && fileContextCurrent.value);
const manualTreeCollapsed = ref(false), containerWidth = ref(0), splitStorageReadable = ref(false);
const splitStorageError = ref<unknown | null>(null);
const splitPaneRef = ref<InstanceType<typeof SplitPane> | null>(null);
const autoTreeCollapsed = computed(() => containerWidth.value > 0 && containerWidth.value <
  fileBrowserPanes.reduce((sum, pane) => sum + resolveSize(pane.min, containerWidth.value), DIVIDER_WIDTH));
const treeCollapsed = computed(() => manualTreeCollapsed.value || autoTreeCollapsed.value);
const collapsedPanes = computed(() => treeCollapsed.value ? ["tree"] : []);
const treeActive = computed(() => panelActive.value && !treeCollapsed.value);
const treeRegionId = `file-viewer-tree-${getCurrentInstance()!.uid}`;
let pendingDirectoryReveal: AbortController | null = null;
function cancelDirectoryReveal() { pendingDirectoryReveal?.abort(); }
function retireRevealOnManualCollapse() {
  if (!pendingDirectoryReveal || pendingDirectoryReveal.signal.aborted) return;
  cancelDirectoryReveal();
  emit("userNavigation", { deviceId: props.deviceId, path: panelWorkspace.value });
}
function toggleTree() {
  if (!treeCollapsed.value) retireRevealOnManualCollapse();
  manualTreeCollapsed.value = !treeCollapsed.value;
}
function setCollapsedPanes(ids: string[]) {
  const collapsed = ids.includes("tree");
  if (collapsed) retireRevealOnManualCollapse();
  manualTreeCollapsed.value = collapsed;
}
watch(manualTreeCollapsed, collapsed => {
  if (splitStorageReadable.value) appStorage.setItem(`${props.splitStorageKey}.collapsed`, JSON.stringify(collapsed ? ["tree"] : []));
});
watch(() => props.splitStorageKey, () => { splitStorageReadable.value = false; manualTreeCollapsed.value = false; }, { flush: "sync" });

const readonly = computed(() => props.readonly);
const showDeviceBar = computed(() => props.showDeviceBar);
const devices = computed(() => props.devices);
const deviceId = computed(() => props.deviceId);
const selectedDevice = computed(() =>
  devices.value.find((d) => d.device_id === deviceId.value),
);
const selectedDeviceType = computed(() => selectedDevice.value?.type);
const selectedDeviceName = computed(
  () => deviceDisplayName(selectedDevice.value, deviceId.value || t("workspace.fileBrowser.device")),
);
const selectedDevicePresence = computed(() => selectedDevice.value?.presence || "unknown");

let retired = false;
const instanceId = props.instanceId;
const instanceLease = instanceId ? acquireInstanceFileTabs(props.sessionId, instanceId) : null;
const sharedTabs = !instanceLease && props.sharedTabs;
const ownsTabs = !instanceLease && !sharedTabs;
const tabs = instanceLease?.tabs ?? (ownsTabs ? createFileTabs({ isCurrent: () => fileContextCurrent.value }) : useFileTabs());
const stopEngineBoundary = onEngineSelectionChange(() => { observedEngine.value = currentEngineNamespaceKey(); engineRevision.value++; tabs.invalidateRequests(); });
const storageNamespace = instanceLease?.storageNamespace;
let approvedCloseSnapshot: string | null = null;
function draftSnapshot(): string {
  return JSON.stringify(tabs.files.value.filter(file => tabs.isDirty(file))
    .map(file => [file.deviceId, file.path, file.content, file.originalContent]));
}

function onDeviceSelectVisible(visible: boolean) {
  emit("device-select-visible", visible);
}

import type { TreeNode } from "../../composables/useFileTree";

/** Root of the panel tree: the absolute path the caller passed in. */
const panelWorkspace = computed(() => absoluteTreeRoot(props.rootPath || ""));

// Navigating away and back also invalidates an in-flight tree reveal.
let locationRevision = 0;
watch(
  () => [props.deviceId, panelWorkspace.value, props.sessionId],
  () => { locationRevision++; cancelDirectoryReveal(); },
  { flush: "sync" },
);

const treeQuery = ref("");
const treeSearchRef = ref<HTMLInputElement | null>(null);
const treeFiltering = computed(() => treeQuery.value.trim().length > 0);
const filteredTree = computed(() => filterFileTree(treeNodes.value, treeQuery.value));
const visibleNodes = computed<TreeNode[]>(() =>
  flattenFileTree(filteredTree.value, expanded.value, treeFiltering.value),
);
const treeEmptyHint = computed(() => {
  if (treeFiltering.value) return t("workspace.fileBrowser.noMatch");
  return readonly.value ? t("workspace.fileBrowser.dirEmpty") : t("workspace.fileBrowser.rightClickHint");
});

/** Tooltip of one tree row: the name, plus its git status when the listing declared one. */
function nodeTitle(node: TreeNode): string {
  if (node.gitModified && node.gitUntracked) return `${node.name} · ${t("workspace.fileBrowser.git.mixed")}`;
  if (node.gitUntracked) return `${node.name} · ${t("workspace.fileBrowser.git.untracked")}`;
  if (node.gitModified) return `${node.name} · ${t("workspace.fileBrowser.git.modified")}`;
  return node.name;
}

function onSearchKeydown(e: KeyboardEvent) {
  e.stopPropagation();
  if (e.key === "Escape") {
    treeQuery.value = "";
    treeSearchRef.value?.blur();
  }
}
const selectedNode = ref<TreeNode | null>(null);

const dragSourcePath = ref<string | null>(null);
const dropTargetPath = ref<string | null>(null);

// === File-tree data domain (loading / expanded-state persistence / silent refresh / locate / polling)
//     and the right-click action domain (create / upload / rename / delete / download) live in
//     composables, with no behaviour change. ===
const {
  treeNodes, treeLoading, treeError, expanded, treeListRef,
  restoreExpanded, loadExpandedChildren, refresh, silentRefreshTree,
  toggleExpand, locateDir, revealFile, refreshSubtree, startPolling, stopPolling, dispose: disposeTree,
} = useFileTree({ deviceId: () => props.deviceId, panelWorkspace, selectedNode, storageNamespace, enabled: () => treeActive.value, gitAnnotations: () => !readonly.value });
/** A stale server snapshot may still be rendered under a fresh load error; only a bare error hides the tree. */
const hasServerTree = computed(() => treeNodes.value.length > 0);
const treeDeviceUnavailable = computed(() => isDeviceLevelLoadError(treeError.value));
const treeErrorText = computed(() => treeError.value === null ? "" : dirLoadErrorMessage(treeError.value));
function retryTreeLoad() { void refresh({ coalesce: true }); }
let activityRevision = 0, treeActivityRevision = 0;
watch(panelActive, active => {
  activityRevision++;
  if (!active) cancelDirectoryReveal();
}, { flush: "sync" });
watch(treeActive, () => { treeActivityRevision++; }, { flush: "sync" });
const {
  ctxMenu, onTreeContextmenu, closeCtxMenu,
  ctxNewFile, ctxNewDir, ctxUpload, ctxRename, ctxDelete, ctxDownload, dispose: disposeTreeActions,
} = useFileTreeActions({
  readonly: () => props.readonly || !treeActive.value,
  deviceId: () => props.deviceId,
  panelWorkspace,
  selectedNode,
  refreshSubtree,
});

const activeFile = computed(() => tabs.activeFile());
watch(() => activeFile.value?.name || "", title => emit("titleChange", title), { immediate: true });

/** Link context for the Markdown preview: the fallback device is the device holding the current
 * file (the tab carries its own deviceId, unrelated to the device the tree is browsing); relative
 * path links resolve against the current file's directory. With no active file it falls back to
 * the panel's browsing device and does not resolve relative links. */
const mdLinkContext = computed(() => {
  const f = activeFile.value;
  const path = f?.path || "";
  const dirEnd = path.lastIndexOf("/");
  return {
    deviceId: f?.deviceId || props.deviceId,
    baseDir: dirEnd > 0 ? path.slice(0, dirEnd) : undefined,
  };
});

const fileExt = computed(() => {
  const name = activeFile.value?.name || "";
  const ext = name.split(".").pop() || "";
  return ext.toLowerCase();
});

const previewMode = computed(() => {
  const f = activeFile.value;
  if (!f) return "editable";
  // Prefer the category decided on open (including the size probe); without a category (history or an external push), fall back to classifying by name.
  return f.category ?? fileCategory(f.name);
});

// SVG is previewed as an img with a blob URL: SVG scripts (onload and friends) do not run in an
// img context, which is safer than regex-filtering <script> (a regex can be bypassed by
// <svg onload=...> and similar).
const svgObjectUrl = ref("");

function releaseSvgObjectUrl() {
  if (svgObjectUrl.value) {
    URL.revokeObjectURL(svgObjectUrl.value);
    svgObjectUrl.value = "";
  }
}

watch(
  () =>
    previewMode.value === "svg" && effectivePreviewing.value
      ? activeFile.value?.content ?? ""
      : "",
  (raw) => {
    releaseSvgObjectUrl();
    if (raw.trim()) svgObjectUrl.value = createSvgObjectUrl(raw);
  },
  { immediate: true },
);

const editorContent = computed({
  get: () => activeFile.value?.content ?? "",
  set: (v: string) => {
    if (props.readonly) return;
    const f = activeFile.value;
    if (f) tabs.updateContent(f, v);
  },
});

/** markdown preview: split the frontmatter card from the body. */
const mdFrontmatter = computed(() => parseMarkdownFrontmatter(editorContent.value));

const previewing = ref(true);

/** Read-only mode forces preview. */
const effectivePreviewing = computed(() => props.readonly || previewing.value);

const imageDataUrl = ref("");

/** Current scroll position of the editor (saved back into OpenFile.scrollTop before switching tabs). */
let lastEditorScrollTop = 0;
function onEditorScroll(scrollTop: number) {
  lastEditorScrollTop = scrollTop;
}

// ── Selection hint (@content reference): edit mode reads CodeMirror line/column, preview mode reads the DOM text ──
const codeEditorRef = ref<InstanceType<typeof CodeEditor> | null>(null);

/** Edit-mode selection (CodeMirror line/column, lines 1-based and columns 0-based); null = no selection. */
let editorSelection: { startLine: number; startCol: number; endLine: number; endCol: number } | null = null;
function onEditorSelectionRange(range: typeof editorSelection) {
  editorSelection = panelActive.value ? range : null;
  if (!editorSelection) hideSelectionHint();
}

const selectionHint = ref({ visible: false, x: 0, y: 0 });
/** Content container (the positioning base of the hint button and the scope of mouseup). */
const editorContentRef = ref<HTMLElement | null>(null);
/** Selection snapshot used when the hint button is clicked. */
let pendingSelection: {
  mode: "position" | "text";
  range?: { startLine: number; startCol: number; endLine: number; endCol: number };
  text?: string;
} | null = null;

function showHintAt(clientX: number, clientY: number) {
  selectionHint.value = {
    visible: true,
    // The button is positioned as fixed and uses viewport coordinates directly, so editor or preview scrolling does not move it.
    x: clientX,
    y: clientY + 8,
  };
}

function hideSelectionHint() {
  selectionHint.value.visible = false;
  pendingSelection = null;
}

/**
 * Content-area global mouseup: handles the selection hint for both edit and preview mode.
 * The selection is read one tick later — at mouseup the browser has not finished computing it
 * (CodeMirror dispatches selectionchange asynchronously too), so a synchronous read returns the
 * previous value. Clicks on the hint button itself are skipped (mousedown.prevent keeps the
 * button from stealing focus, but mouseup still bubbles).
 */
let selectionTimer: number | null = null;
function onContentMouseup(e: MouseEvent) {
  if (!panelActive.value) return;
  const revision = activityRevision;
  const contentEl = editorContentRef.value;
  if (!contentEl || !contentEl.contains(e.target as Node)) return;
  // The click landed on the hint button itself → ignore it (pickSelectionRef consumes it instead).
  if ((e.target as HTMLElement).closest?.(".wp-selection-hint")) return;
  if (selectionTimer != null) window.clearTimeout(selectionTimer);
  selectionTimer = window.setTimeout(() => {
    selectionTimer = null;
    if (!panelActive.value || revision !== activityRevision || retired) return;
    const f = activeFile.value;
    if (!f) return;
    // Branch on the current view: editor visible → CodeMirror line/column (position mode);
    // preview view (markdown rendering) → DOM selection text (content mode).
    const editorVisible = canEdit.value && !!codeEditorRef.value?.$el && (codeEditorRef.value.$el as HTMLElement).offsetParent !== null;
    if (editorVisible && editorSelection) {
      pendingSelection = { mode: "position", range: editorSelection };
      showHintAt(e.clientX, e.clientY);
      return;
    }
    // Preview mode: DOM selection → content mode.
    const sel = window.getSelection();
    const text = sel?.toString().trim();
    if (sel && sel.rangeCount && text) {
      pendingSelection = { mode: "text", text };
      showHintAt(e.clientX, e.clientY);
      return;
    }
    hideSelectionHint();
  }, 0);
}

/** Hint button click: encodes the selection as an @content token and inserts it into the input through the session bus. */
function pickSelectionRef() {
  const f = activeFile.value;
  const sel = pendingSelection;
  hideSelectionHint();
  if (!f || !sel) return;
  let payload: string | null = null;
  if (sel.mode === "position" && sel.range) {
    payload = encodeContentPayload({ range: sel.range });
  } else if (sel.mode === "text") {
    payload = encodeContentPayload({ text: sel.text! });
  }
  if (!payload) return;
  sessionBus?.emit(SESSION_BUS_EVENTS.contentRefPicked, {
    deviceId: f.deviceId,
    filename: f.name,
    path: f.path,
    payload,
  });
}

const canTogglePreview = computed(() => hasPreviewToggle(previewMode.value));

/** HTML documents are only edited in the panel and never rendered as a preview; switch to the
 * browser panel to view the page. The entry is offered only on desktop, on the local device, with
 * the browser available and a session present (other environments have no built-in browser). */
const canOpenInBrowser = computed(() => opensInBrowser(previewMode.value)
  && activeFile.value?.deviceId === "local"
  && isDesktopEnv
  && browserEnabled.value
  && isEmbeddedBrowserAvailable()
  && !!props.sessionId);

async function openActiveInBrowser(): Promise<void> {
  const f = activeFile.value;
  const sessionId = props.sessionId;
  if (retired || !canOpenInBrowser.value || !f || f.deviceId !== "local" || !sessionId) return;
  const scopeVersion = userScopeVersion();
  const tab = await createBrowserTab(sessionId, fileUrlOf(f.path));
  if (!tab || retired || scopeVersion !== userScopeVersion() || props.sessionId !== sessionId) return;
  sessionBus?.emit(SESSION_BUS_EVENTS.focusDockBrowser, { sessionId, tabId: tab.tabId, guestId: tab.guestId });
}

const canEdit = computed(
  () => !!activeFile.value?.loaded && panelShowsEditor(previewMode.value, previewing.value, props.readonly),
);

const unsupportedHint = computed(() => {
  if (previewMode.value === "large") return t("workspace.fileBrowser.tooLargeHint");
  if (previewMode.value === "binary") return t("workspace.fileBrowser.binaryHint");
  return t("workspace.fileBrowser.unsupportedHint");
});

// ── System-level open (desktop only, local device only; the web deployment has no local disk path, so behaviour is unchanged) ──
/** The caption branches on the host platform: Finder on mac, Explorer on win. */
const revealLabel = computed(() => (windowEnv === "darwin"
  ? t("workspace.fileBrowser.revealInFinder")
  : t("workspace.fileBrowser.revealInExplorer")));

async function dispatchShell(
  kind: "reveal" | "open",
  target: { deviceId: string; path: string; scope: number },
  current: () => boolean,
): Promise<void> {
  const valid = () => !retired && isDesktopEnv && target.deviceId === "local"
    && target.scope === userScopeVersion() && current();
  if (!valid()) return;
  const bridge = window.anywhereDesktop;
  const error = kind === "reveal" ? await bridge?.shellReveal?.(target.path) : await bridge?.shellOpen?.(target.path);
  if (error && valid()) ElMessage.error(kind === "reveal"
    ? t("workspace.fileBrowser.revealFailed", { error })
    : t("workspace.fileBrowser.openFailed", { error }));
}

/** The active tab's action closure is bound to the file identity; the tree's device is not its device. */
const activeShellActions = computed(() => {
  const file = activeFile.value;
  if (!isDesktopEnv || !file || file.deviceId !== "local") return null;
  const target = { deviceId: file.deviceId, path: file.path, scope: userScopeVersion() };
  const current = () => activeFile.value === file && file.deviceId === target.deviceId && file.path === target.path;
  return {
    reveal: () => { void dispatchShell("reveal", target, current); },
    open: () => { void dispatchShell("open", target, current); },
  };
});

/** The context menu belongs to the tree object and keeps the tree's own device and root boundary. */
const treeShellActions = computed(() => {
  const node = ctxMenu.node;
  if (!isDesktopEnv || props.deviceId !== "local" || !ctxMenu.show || !node) return null;
  const target = { deviceId: props.deviceId, path: node.path, scope: userScopeVersion() };
  const root = panelWorkspace.value;
  const current = () => !props.readonly && ctxMenu.node === node && node.path === target.path
    && props.deviceId === target.deviceId && panelWorkspace.value === root;
  function invoke(kind: "reveal" | "open") {
    if (retired || target.scope !== userScopeVersion() || !ctxMenu.show || !current()) return;
    closeCtxMenu();
    void dispatchShell(kind, target, current);
  }
  return { reveal: () => invoke("reveal"), open: () => invoke("open") };
});

const dirty = computed(() => {
  const f = activeFile.value;
  return !!f && tabs.isDirty(f);
});



function retryViewerState() {
  splitPaneRef.value?.reloadState();
  if (instanceLease?.retryMetadataRestore()) void onEditorFocusIn();
}
let contentRefresh: { file: OpenFile; revision: number; promise: Promise<void> } | null = null;
function onEditorFocusIn(): Promise<void> {
  const scope = userScopeVersion(), revision = activityRevision, location = locationRevision;
  const f = activeFile.value;
  if (!panelActive.value || openRequest.value || !f || dirty.value) return Promise.resolve();
  if (contentRefresh?.file === f && contentRefresh.revision === revision) return contentRefresh.promise;
  const current = () => !retired && panelActive.value && revision === activityRevision
    && location === locationRevision && scope === userScopeVersion() && activeFile.value === f;
  const promise = (async () => {
    try { await tabs.reloadActive({ isCurrent: current }); }
    catch (error) {
      if (current()) ElMessage.error(t("workspace.fileBrowser.refreshFailed", { error: error instanceof Error ? error.message : String(error) }));
      return;
    }
    if (current() && fileCategory(f.name) === "image" && f.category === "image") {
      await loadImageDataUrl(f.path, f.deviceId, current);
    }
  })();
  const pending = { file: f, revision, promise };
  contentRefresh = pending;
  void promise.finally(() => { if (contentRefresh === pending) contentRefresh = null; });
  return promise;
}

/** A directory reveal can focus the content container or the preview's file link. */
function onEditorContentFocusIn(event: FocusEvent): Promise<void> {
  const target = event.target as Element | null;
  if (target === editorContentRef.value || target?.closest?.("a.md-inline-file-link")) {
    return Promise.resolve();
  }
  return onEditorFocusIn();
}


let openRevision = 0;
const openRequest = ref<{
  deviceId: string; path: string; name: string;
  error?: { message: string; code?: string };
} | null>(null);
let pendingOpen: { deviceId: string; path: string; scope: number; engine: number; promise: Promise<boolean> } | null = null;
function openPath(path: string, name: string, forDeviceId?: string): Promise<boolean> {
  cancelDirectoryReveal();
  const deviceId = forDeviceId || props.deviceId, scope = userScopeVersion(), engine = engineRevision.value;
  if (pendingOpen?.deviceId === deviceId && pendingOpen.path === path && pendingOpen.scope === scope && pendingOpen.engine === engine) return pendingOpen.promise;
  const pending = { deviceId, path, scope, engine, promise: performOpenPath(path, name, deviceId) };
  pendingOpen = pending;
  void pending.promise.finally(() => { if (pendingOpen === pending) pendingOpen = null; });
  return pending.promise;
}
async function performOpenPath(path: string, name: string, forDeviceId: string): Promise<boolean> {
  if (retired || !fileContextCurrent.value) return false;
  const scope = userScopeVersion(), revision = ++openRevision, engine = engineRevision.value;
  const current = () => !retired && fileContextCurrent.value && engine === engineRevision.value && scope === userScopeVersion() && revision === openRevision;
  const did = forDeviceId || props.deviceId;
  const cat = fileCategory(name);
  const request = { deviceId: did, path, name };
  const existing = tabs.files.value.find(file => file.deviceId === did && file.path === path && file.loaded);
  openRequest.value = existing ? null : request;
  hideSelectionHint();
  try {
    // Keep the tab domain's failed-read contract (no editable empty file). The panel owns a
    // retryable loading/error placeholder until this explicit target has actually loaded.
    await tabs.openFile(did, path, { activate: false });
  } catch (err) {
    if (!current()) return false;
    openRequest.value = { ...request, error: {
      message: err instanceof Error ? err.message : String(err),
      code: err instanceof api.ApiError ? err.code : undefined,
    } };
    ElMessage.error(t("workspace.fileBrowser.readFailed", { error: fileReadErrorMessage(err) }));
    return false;
  }
  if (!current()) return false;
  const loaded = tabs.files.value.find(file => file.deviceId === did && file.path === path && file.loaded);
  if (!loaded) { openRequest.value = null; return false; }
  tabs.selectFile({ deviceId: did, path });
  openRequest.value = null;
  previewing.value = cat === "markdown" || cat === "svg";
  imageDataUrl.value = "";
  if (cat === "image" && loaded.category === "image") await loadImageDataUrl(path, did);
  return current();
}

function captureTreeReveal(isLatest: () => boolean) {
  const location = locationRevision, activity = treeActivityRevision, scope = userScopeVersion();
  return () => !retired && treeActive.value && activity === treeActivityRevision
    && location === locationRevision && scope === userScopeVersion() && isLatest();
}

/** Refresh once for a file that may be newer than the poll. A superseded reveal has no outcome. */
async function revealFileInTree(path: string, isLatest: () => boolean = () => true): Promise<boolean | undefined> {
  const current = captureTreeReveal(isLatest);
  if (!current()) return;
  const found = await revealFile(path, current);
  if (!current()) return;
  if (found) return true;
  await refresh({ coalesce: true });
  if (!current()) return;
  const retried = await revealFile(path, current);
  return current() ? retried : undefined;
}

function waitForTreeWidth(signal: AbortSignal): Promise<void> {
  if (!autoTreeCollapsed.value || signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    function finish() {
      stop();
      signal.removeEventListener("abort", finish);
      resolve();
    }
    const stop = watch(autoTreeCollapsed, collapsed => { if (!collapsed) finish(); }, { flush: "sync" });
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function revealDirectoryInTree(path: string, isLatest: () => boolean = () => true): Promise<boolean> {
  if (retired || !panelActive.value || !isLatest()) return false;
  retirePendingFileOpen();
  cancelDirectoryReveal();
  const request = pendingDirectoryReveal = new AbortController();
  const latest = () => !request.signal.aborted && !retired && panelActive.value && isLatest();
  try {
    // Automatic collapse pauses the read. A deliberate collapse cancels the navigation.
    while (latest()) {
      if (autoTreeCollapsed.value) await waitForTreeWidth(request.signal);
      if (!latest()) break;
      manualTreeCollapsed.value = false;
      treeQuery.value = "";
      const current = captureTreeReveal(latest);
      const found = await locateDirectory(path, current, request.signal);
      if (current()) return found;
    }
    return false;
  } finally {
    if (pendingDirectoryReveal === request) pendingDirectoryReveal = null;
  }
}

async function locateDirectory(path: string, current: () => boolean, signal: AbortSignal): Promise<boolean> {
  if (!current()) return false;
  let interrupt!: () => void;
  const interrupted = new Promise<false>(resolve => { interrupt = () => resolve(false); });
  const stop = watch(treeActive, active => { if (!active) interrupt(); }, { flush: "sync" });
  signal.addEventListener("abort", interrupt, { once: true });
  try {
    return await Promise.race([attempt(), interrupted]);
  } finally {
    stop();
    signal.removeEventListener("abort", interrupt);
  }

  async function attempt() {
    try {
      if (await locateDir(path, current)) return current();
      if (!current() || treeError.value) return false; // The root-load error is rendered in the tree.
      await refresh({ coalesce: true });
      if (!current() || treeError.value) return false;
      if (await locateDir(path, current)) return current();
      if (current()) ElMessage.info(t("workspace.fileBrowser.error.dirNotFound"));
    } catch (error) {
      if (current()) ElMessage.error(dirLoadErrorMessage(error));
    }
    return false;
  }
}

/** The session panel is located by the host per workspace, and the same device may belong to another root directory. */
async function onTabRevealInTree(location: api.FileLocation) {
  if (!panelActive.value || retired) return;
  cancelDirectoryReveal();
  const { path, deviceId: did } = location;
  if (hasLocationHost || sharedTabs || did !== props.deviceId) {
    emit("reveal-in-tree", { deviceId: did, path });
    return;
  }
  if ((await revealFileInTree(path)) === false) {
    ElMessage.info(t("workspace.fileBrowser.fileNotFound"));
  }
}

async function loadImageDataUrl(path: string, forDeviceId?: string, isCurrent?: () => boolean) {
  const did = forDeviceId || props.deviceId;
  const scope = userScopeVersion(), engine = engineRevision.value;
  const f = tabs.activeFile();
  const current = () => !retired && fileContextCurrent.value && engine === engineRevision.value && isCurrent?.() !== false && scope === userScopeVersion() && tabs.activeFile() === f;
  if (!f || f.deviceId !== did || f.path !== path || !current()) return;
  try {
    const resp = await authedFetch(api.files.get({ deviceId: did, path }));
    if (!resp.ok) throw new Error(t("workspace.fileBrowser.imageLoadFailed", { status: resp.status }));
    if (!current()) return;
    const data = await blobToDataUrl(await resp.blob());
    if (current()) imageDataUrl.value = data;
  } catch {
    if (current()) imageDataUrl.value = "";
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function saveFile() {
  if (props.readonly || !dirty.value) return;
  const scope = userScopeVersion();
  try {
    await tabs.saveActive();
    if (retired || scope !== userScopeVersion()) return;
    ElMessage.success(t("workspace.fileBrowser.saved"));
  } catch (err) {
    if (retired || scope !== userScopeVersion()) return;
    ElMessage.error(t("workspace.fileBrowser.saveFailed", { error: err instanceof Error ? err.message : String(err) }));
  }
}

function retirePendingFileOpen() {
  openRevision++;
  openRequest.value = null;
  pendingOpen = null;
}

function onTabSelect(location: api.FileLocation) {
  if (!panelActive.value || retired) return;
  cancelDirectoryReveal();
  emit("userNavigation", location);
  retirePendingFileOpen();
  // Record the current tab's scroll position before switching away (so the viewport is restored after the rebuild).
  const prev = tabs.activeFile();
  if (prev) prev.scrollTop = lastEditorScrollTop;
  lastEditorScrollTop = 0;
  hideSelectionHint();
  tabs.selectFile(location);
  syncSelectionFromTabs();
  const f = tabs.activeFile();
  if (f) {
    previewing.value = fileCategory(f.name) === "markdown" || fileCategory(f.name) === "svg";
    imageDataUrl.value = "";
    if (fileCategory(f.name) === "image" && f.category === "image") loadImageDataUrl(f.path, f.deviceId);
  }
}
function syncSelectionFromTabs() {
  const f = tabs.activeFile();
  const root = panelWorkspace.value.replace(/\\/g, "/").replace(/\/+$/, "");
  const path = f?.path.replace(/\\/g, "/") || "";
  selectedNode.value = f && f.deviceId === props.deviceId && panelWorkspace.value && path.startsWith(`${root}/`)
    ? { name: f.name, path: f.path, type: "file", depth: 0 } : null;
}
let closeConfirmationPending = false;
function dismissCloseConfirmation() {
  if (!closeConfirmationPending) return;
  closeConfirmationPending = false;
  ElMessageBox.close();
}
const stopCloseConfirmationReset = onUserScopeReset(() => {
  cancelDirectoryReveal();
  dismissCloseConfirmation();
  retirePendingFileOpen();
});
let pendingBeforeClose: Promise<boolean> | null = null;
/** Closing a host tab is a two-phase operation: approval here, destruction by the host. */
function beforeClose(): Promise<boolean> {
  if (pendingBeforeClose) return pendingBeforeClose;
  const scope = userScopeVersion(), snapshot = draftSnapshot();
  const operation = (async () => {
    if (tabs.files.value.some(file => tabs.isDirty(file))) {
      try {
        closeConfirmationPending = true;
        await ElMessageBox.confirm(
          t("workspace.fileBrowser.unsavedCloseMessage"),
          t("workspace.fileBrowser.unsavedCloseTitle"),
          {
            confirmButtonText: t("workspace.fileBrowser.discardAndClose"),
            cancelButtonText: t("common.cancel"),
            type: "warning",
          },
        );
      } catch { return false; }
      finally { closeConfirmationPending = false; }
    }
    if (retired || scope !== userScopeVersion() || snapshot !== draftSnapshot()) return false;
    approvedCloseSnapshot = snapshot;
    return true;
  })();
  pendingBeforeClose = operation;
  void operation.finally(() => { if (pendingBeforeClose === operation) pendingBeforeClose = null; });
  return operation;
}
async function closeTabs(targets: OpenFile[]) {
  if (targets.some((f) => tabs.isDirty(f))) {
    try {
      closeConfirmationPending = true;
      await ElMessageBox.confirm(
        t("workspace.fileBrowser.unsavedCloseMessage"),
        t("workspace.fileBrowser.unsavedCloseTitle"),
        {
          confirmButtonText: t("workspace.fileBrowser.discardAndClose"),
          cancelButtonText: t("common.cancel"),
          type: "warning",
        },
      );
    } catch { return; }
    finally { closeConfirmationPending = false; }
  }
  // The session or account may have changed while waiting for confirmation; only close the tab instance captured by this operation.
  for (const f of targets) {
    if (tabs.files.value.includes(f)) tabs.closeFile(f);
  }
  syncSelectionFromTabs();
}
function onTabClose(location: api.FileLocation) {
  void closeTabs(tabs.files.value.filter((f) => fileTabKey(f) === fileTabKey(location)));
}
function onTabCloseOthers(location: api.FileLocation) {
  void closeTabs(tabs.files.value.filter((f) => fileTabKey(f) !== fileTabKey(location)));
}
function onTabCloseLeft(location: api.FileLocation) {
  const idx = tabs.files.value.findIndex((f) => fileTabKey(f) === fileTabKey(location));
  if (idx > 0) void closeTabs(tabs.files.value.slice(0, idx));
}
function onTabCloseRight(location: api.FileLocation) {
  const idx = tabs.files.value.findIndex((f) => fileTabKey(f) === fileTabKey(location));
  if (idx >= 0) void closeTabs(tabs.files.value.slice(idx + 1));
}
function onTabCloseAll() {
  void closeTabs([...tabs.files.value]);
}

function onKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "F")) {
    const target = e.target as HTMLElement | null;
    if (!target?.closest?.(".wp-tree")) return;
    e.preventDefault();
    treeSearchRef.value?.focus();
    treeSearchRef.value?.select();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === "s") {
    e.preventDefault();
    if (!props.readonly && dirty.value) saveFile();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === "c" || e.key === "C")) {
    const inTree = !!treeListRef.value && treeListRef.value.contains(document.activeElement);
    if (inTree && selectedNode.value) {
      e.preventDefault();
      writeFileClipboard({
        deviceId: props.deviceId,
        path: selectedNode.value.path,
        name: selectedNode.value.name,
        type: selectedNode.value.type,
      })
        .then(() => ElMessage.success(t("workspace.fileBrowser.pathCopied")))
        .catch(() => ElMessage.error(t("workspace.fileBrowser.copyFailed")));
    }
  }
}

function onNodeClick(node: TreeNode, toggleOnly = false) {
  if (!treeActive.value || retired) return;
  cancelDirectoryReveal();
  emit("userNavigation", { deviceId: props.deviceId, path: node.path });
  if (!toggleOnly) selectedNode.value = node;
  if (node.type === "directory") void toggleExpand(node);
  else void openPath(node.path, node.name);
  if (!toggleOnly) treeListRef.value?.focus();
}

function onDragStart(e: DragEvent, node: TreeNode) {
  dragSourcePath.value = node.path;
  setDragData(e.dataTransfer, {
    deviceId: props.deviceId,
    path: node.path,
    name: node.name,
    type: node.type,
  });
  if (e.dataTransfer) e.dataTransfer.effectAllowed = "copyMove";
}
function onDragEnd() {
  dragSourcePath.value = null;
  dropTargetPath.value = null;
}
function onDragOverDir(e: DragEvent, node: TreeNode) {
  if (node.type !== "directory") return;
  const src = getDragData(e.dataTransfer);
  const illegal =
    !src ||
    src.deviceId !== props.deviceId ||
    src.path === node.path ||
    node.path.startsWith(src.path + "/");
  if (illegal) {
    if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
    return;
  }
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
}
function onDragEnterDir(node: TreeNode) {
  if (node.type === "directory") dropTargetPath.value = node.path;
}
function onDragLeaveDir(node: TreeNode) {
  if (dropTargetPath.value === node.path) dropTargetPath.value = null;
}
async function onDropToDir(e: DragEvent, node: TreeNode) {
  if (!treeActive.value || retired) return;
  dropTargetPath.value = null;
  if (node.type !== "directory") return;
  const src = getDragData(e.dataTransfer);
  if (!src) return;
  if (src.deviceId !== props.deviceId) {
    ElMessage.warning(t("workspace.fileBrowser.crossDeviceMove"));
    return;
  }
  if (src.path === node.path || node.path.startsWith(src.path + "/")) {
    ElMessage.warning(t("workspace.fileBrowser.moveIntoSelf"));
    return;
  }
  const dest = `${node.path}/${src.name}`;
  if (dest === src.path) return;
  try {
    await api.files.move(
      { deviceId: props.deviceId, path: src.path },
      dest,
    );
    await refreshSubtree(node.path);
    await refreshSubtree(src.path.replace(/\/[^/]+$/, ""));
    ElMessage.success(t("workspace.fileBrowser.moved"));
  } catch (err) {
    ElMessage.error(t("workspace.fileBrowser.moveFailed", { error: err instanceof Error ? err.message : String(err) }));
  }
}

function onDeviceSelect(nextId: string) {
  if (isDeviceUnavailable(nextId)) {
    return;
  }
  expanded.value = {};
  selectedNode.value = null;
  emit("update:deviceId", nextId);
}




async function openInitialFile() {
  const root = panelWorkspace.value;
  const rel = (props.initialFile || "").replace(/^\/+/, "");
  if (!root || !rel) return;
  const full = `${root}/${rel}`;
  const name = rel.split("/").pop() || rel;
  selectedNode.value = { name, path: full, type: "file", depth: 0 };
  await openPath(full, name);
}

function onBeforeUnload(event: BeforeUnloadEvent) {
  if (!tabs.files.value.some((f) => tabs.isDirty(f))) return;
  event.preventDefault();
  event.returnValue = "";
}
const mounted = ref(false);
onMounted(() => {
  // Instance drafts (including unmounted sessions) are guarded by their shared registry.
  // Legacy shared/owned tabs still need this panel's exit protection while hidden.
  if (!instanceLease) window.addEventListener("beforeunload", onBeforeUnload);
  mounted.value = true;
});
watch(
  () => mounted.value && panelActive.value,
  (active, _old, cleanup) => {
    if (!active) return;
    document.addEventListener("click", closeCtxMenu);
    document.addEventListener("mouseup", onContentMouseup);
    cleanup(() => {
      document.removeEventListener("click", closeCtxMenu);
      document.removeEventListener("mouseup", onContentMouseup);
      if (selectionTimer != null) { window.clearTimeout(selectionTimer); selectionTimer = null; }
      editorSelection = null;
      hideSelectionHint();
      closeCtxMenu();
      onDragEnd();
    });
  },
  { flush: "sync" },
);
watch(treeActive, active => {
  if (!active) stopPolling();
}, { immediate: true, flush: "sync" });
watch(() => [panelActive.value, focusRevision.value], ([active]) => {
  if (active) void onEditorFocusIn();
}, { immediate: true });
onBeforeUnmount(() => {
  retired = true;
  cancelDirectoryReveal();
  mounted.value = false;
  if (!instanceLease) window.removeEventListener("beforeunload", onBeforeUnload);
  stopCloseConfirmationReset();
  stopEngineBoundary();
  dismissCloseConfirmation();
  if (ownsTabs) tabs.dispose();
  instanceLease?.release(approvedCloseSnapshot !== null && approvedCloseSnapshot === draftSnapshot());
  disposeTreeActions();
  disposeTree();
  disposePanelActivity();
  document.removeEventListener("click", closeCtxMenu);
  document.removeEventListener("mouseup", onContentMouseup);
  stopPolling();
  releaseSvgObjectUrl();
});

// Initialize only the visible root. Returning to the same stable instance reconciles its
// existing tree in place, retaining expanded directories, selection, editor drafts and scroll.
let initializedLocation: string | null = null;
let initializingKey: string | null = null;
watch(
  () => [props.deviceId, panelWorkspace.value, treeActive.value, focusRevision.value] as const,
  async (n, old) => {
    const location = JSON.stringify([n[0], n[1], userScopeVersion()]);
    if (old && (n[0] !== old[0] || n[1] !== old[1])) {
      initializedLocation = null;
      treeQuery.value = "";
    }
    stopPolling();
    if (!n[2] || !n[0] || !n[1]) return;
    const revision = locationRevision, activity = activityRevision, treeActivity = treeActivityRevision, scope = userScopeVersion();
    const current = () => !retired && treeActive.value && activity === activityRevision && treeActivity === treeActivityRevision
      && revision === locationRevision && scope === userScopeVersion();
    if (initializedLocation !== location) {
      const key = JSON.stringify([location, activity, treeActivity, revision]);
      if (initializingKey === key) return;
      initializingKey = key;
      try {
        restoreExpanded();
        await refresh({ coalesce: true });
        if (!current()) return;
        await loadExpandedChildren(treeNodes.value);
        if (!current()) return;
        initializedLocation = location;
        if (props.initialFile) await openInitialFile();
        if (!current()) return;
        if (sharedTabs) syncSelectionFromTabs();
      } finally {
        if (initializingKey === key) initializingKey = null;
      }
    } else {
      await silentRefreshTree();
    }
    if (current()) startPolling();
  },
  { immediate: true },
);

/**
 * Chat page: open files are cached per session, so a refresh or a return to the session reopens
 * them. Only tab placeholders are registered (disk reads are lazy) and content loads on
 * selection; switching device/workspace inside a session does not swap tabs.
 */
function tabsSessionId(): string {
  return (props.sessionId || "").trim();
}

/** Payload already persisted under the current session key (including the restored value): when it matches, do not write again. */
let persistedOpenTabs: string | null = null;

function persistSharedOpenTabs() {
  if (!sharedTabs) return;
  const sessionId = tabsSessionId();
  if (!sessionId) return;
  const payload = openTabsPayload(
    tabs.files.value.map((f) => ({ deviceId: f.deviceId, path: f.path })),
    tabs.activeLocation.value,
  );
  // Restoring (replaying) a load must not produce a write: skip when it already matches what was persisted.
  if (payload === persistedOpenTabs) return;
  persistedOpenTabs = payload;
  writeOpenTabsPayload(sessionId, payload);
}

async function restoreSharedOpenTabs() {
  if (!sharedTabs) return;
  const sessionId = tabsSessionId();
  const raw = sessionId ? readOpenTabsPayload(sessionId) : null;
  persistedOpenTabs = raw ?? "";
  tabs.closeAll();
  if (!sessionId || !raw) return;
  const saved = parseOpenTabs(raw);
  if (!saved?.files.length) return;
  for (const item of saved.files) {
    tabs.openLazy(item.deviceId, item.path);
  }
  if (saved.activeLocation) tabs.selectFile(saved.activeLocation);
}

// Open files are loaded per session: on first mount and on every session switch.
// This must stay below the device/workspace watch above: loading finishes synchronously here, so
// the persistence watch that follows initialises from the already-loaded tabs and cannot write
// another session's tabs across.
watch(
  () => (sharedTabs ? tabsSessionId() : null),
  async () => {
    if (!sharedTabs) return;
    await restoreSharedOpenTabs();
    syncSelectionFromTabs();
  },
  { immediate: true },
);

watch(
  () =>
    JSON.stringify([sharedTabs ? tabsSessionId() : "", tabs.files.value.map(fileTabKey), tabs.activeLocation.value]),
  () => {
    persistSharedOpenTabs();
  },
);

defineExpose({
  beforeClose,
  hasOpenFiles: () => tabs.files.value.length > 0,
  hasViewerMetadata: () => instanceLease?.metadataPresent.value ?? false,
  getLastHandledRequestId: () => instanceLease?.lastHandledRequestId.value ?? null,
  markOpenRequestHandled: (id: string | number) => { if (instanceLease) instanceLease.lastHandledRequestId.value = id; },
  openPath,
  locateDir: revealDirectoryInTree,
  revealFileInTree,
  refresh,
  clearSelection: () => {
    expanded.value = {};
    selectedNode.value = null;
    // Restore the expanded state for the current device + workspace right after clearing, so expanded directories are not reset when switching sessions.
    restoreExpanded();
    if (Object.keys(expanded.value).length) {
      void loadExpandedChildren(treeNodes.value);
    }
  },
});
</script>

<style scoped>
/* ── Container ── */
.file-browser-panel {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  background: var(--color-bg-secondary);
  min-width: 0;
  padding: var(--space-2) var(--space-2-5) var(--space-2-5);
}

/* ── Generic icon button (the site-wide .icon-btn spec: 26px / radius-sm / no border / tertiary) ── */
.icon-btn {
  flex-shrink: 0;
  width: var(--size-6-5);
  height: var(--size-6-5);
  border: 0;
  background: transparent;
  color: var(--color-text-tertiary);
  border-radius: var(--radius-sm);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--font-size-body);
  transition: all var(--transition-fast);
}
.icon-btn .el-icon { font-size: var(--font-size-body); }
.icon-btn:hover:not(:disabled) {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}
.icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.icon-btn-danger:hover:not(:disabled) {
  background: var(--color-danger-bg);
  color: var(--color-danger);
}

.wp-location-row {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: var(--space-1);
}
.wp-location-row > :first-child { flex: 1 1 auto; min-width: 0; }

/* ── Header: device selector + breadcrumb + refresh ── */
.wp-header {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  padding: var(--space-2) var(--space-2-5);
  border-bottom: 1px solid var(--color-border-lighter);
}
.wp-crumbs {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  overflow: hidden;
}
.wp-crumb {
  display: inline-flex;
  align-items: center;
  border: 0;
  background: transparent;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  cursor: pointer;
  padding: var(--space-0-5) var(--space-1);
  max-width: var(--size-30);
}
.wp-crumb:hover { color: var(--color-text-secondary); }
.wp-crumb.last { color: var(--color-text-primary); font-weight: 600; }
.wp-crumb span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wp-crumb-sep {
  margin: 0 var(--space-0-5);
  color: var(--color-border-dark);
}

/* ── Toolbar: compact icon button group ── */
/* ── Body: file tree on the left + preview on the right, two rounded cards ── */
.wp-body {
  flex: 1 1 auto;
  display: flex;
  min-height: 0;
  overflow: hidden;
}
.file-browser-panel :deep(.split-pane) {
  background: transparent;
}
.file-browser-panel :deep(.sp-divider) {
  flex-basis: var(--size-2);
  width: var(--size-2);
  background: transparent;
}
.file-browser-panel :deep(.sp-divider:hover),
.file-browser-panel :deep(.split-pane.dragging > .sp-divider) {
  background: transparent;
}
.wp-tree,
.wp-editor {
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-md);
}
:global(.dark) .file-browser-panel {
  background: var(--color-sidebar-bg);
}
:global(.dark) .wp-tree {
  background: var(--color-bg-secondary);
  border-color: rgba(255, 255, 255, 0.16);
}
:global(.dark) .wp-editor {
  background: var(--color-bg-primary);
  border-color: rgba(255, 255, 255, 0.16);
}
:global(.dark) .wp-tree-head,
:global(.dark) .wp-editor-bar {
  background: var(--color-bg-muted);
  border-color: rgba(255, 255, 255, 0.12);
}
.wp-tree-head {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-2-5) var(--space-2-5) var(--space-2);
  flex-shrink: 0;
  border-bottom: 1px solid var(--color-border-lighter);
}
.wp-tree-head.has-location {
  gap: var(--space-1-5);
  padding: var(--space-1-5);
}
.wp-tree-head :deep(.el-tooltip__trigger) {
  display: flex;
  width: 100%;
  min-width: 0;
}
.wp-device-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-sm);
  background: var(--color-bg-secondary);
  overflow: hidden;
}
.wp-device-card-row {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.wp-device-card-device {
  position: relative;
  min-height: var(--size-8);
  padding: 0 var(--space-7) 0 var(--space-2-5);
}
.wp-device-card-path {
  min-height: var(--size-7);
  padding: 0 var(--space-2-5);
}
.wp-device-card:has(.wp-device-card-device) .wp-device-card-path {
  border-top: 1px solid var(--color-border-lighter);
  background: color-mix(in srgb, var(--color-bg-primary) 55%, transparent);
}
.wp-device-card-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--size-3-5);
  height: var(--size-3-5);
  font-size: var(--font-size-md);
  color: var(--color-text-secondary);
  flex-shrink: 0;
}
.wp-device-card-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-sm);
  font-weight: 600;
  line-height: var(--font-size-heading);
  color: var(--color-text-primary);
}
.wp-device-card-path-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-caption);
  line-height: var(--font-size-lg);
  color: var(--color-text-tertiary);
  font-family: var(--font-family-mono, monospace);
}
.wp-device-card-dot {
  width: var(--size-1-75);
  height: var(--size-1-75);
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--color-text-placeholder, #adb2b8);
  opacity: 0.45;
}
.wp-device-card-dot.dot-online {
  background: var(--color-success, #3d9a6a);
  opacity: 1;
}
.wp-device-card-dot.dot-offline {
  background: var(--color-text-placeholder, #adb2b8);
  opacity: 1;
}
/* Root load failed for device-level reasons: the dot turns to the error colour and carries the reason. */
.wp-device-card-dot.dot-load-error {
  background: var(--color-danger, #d9534f);
  opacity: 1;
}
.wp-device-card-device:hover .wp-device-card-name {
  color: var(--color-primary);
}
.wp-tree-tools {
  display: flex;
  align-items: center;
  min-width: 0;
}
.wp-search {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--space-1-5);
  width: 100%;
  height: var(--size-7);
  min-width: 0;
  padding: 0 var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border-lighter);
  box-sizing: border-box;
}
.wp-search:focus-within {
  border-color: var(--color-border-focus, var(--color-primary));
}
.wp-search-icon {
  font-size: var(--font-size-sm);
  color: var(--color-text-tertiary);
  flex-shrink: 0;
}
.wp-search-input {
  flex: 1 1 auto;
  min-width: 0;
  height: var(--size-5);
  border: 0;
  background: transparent;
  outline: none;
  color: var(--color-text-primary);
  font-size: var(--font-size-xs);
  line-height: var(--font-size-heading);
}
.wp-search-input::placeholder {
  color: var(--color-text-placeholder);
}
.wp-search-input::-webkit-search-cancel-button {
  display: none;
}
.wp-search-clear {
  flex-shrink: 0;
  width: var(--size-4-5);
  height: var(--size-4-5);
  border: 0;
  padding: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-tertiary);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.wp-search-clear:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}
.wp-device-select {
  position: absolute;
  inset: 0;
  width: 100%;
  min-width: 0;
}
.wp-device-select :deep(.el-select__wrapper) {
  height: 100%;
  min-height: 100%;
  padding: 0 var(--space-2);
  border: 0;
  border-radius: 0;
  box-shadow: none !important;
  background: transparent !important;
  cursor: pointer;
}
.wp-device-select :deep(.el-select__wrapper.is-focused),
.wp-device-select :deep(.el-select__wrapper.is-hovering) {
  box-shadow: none !important;
  background: transparent !important;
}
.wp-device-select :deep(.el-select__selection),
.wp-device-select :deep(.el-select__selected-item),
.wp-device-select :deep(.el-select__placeholder) {
  opacity: 0;
}
.wp-device-select :deep(.el-select__caret) {
  color: var(--color-text-tertiary);
  font-size: var(--font-size-caption);
}
/* Directory list area: scrolls on its own */
.wp-tree-list {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: var(--space-1-5);
  min-height: 0;
  user-select: none;
}

/* File-tree node (the selected state drops the left colour bar and uses a small radius —
   highlighting relies on the background only, geometry stays plain with no decorative cue) */
.wp-node {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  padding: var(--space-1-25) var(--space-2);
  border-radius: var(--radius-tight);
  cursor: pointer;
  font-size: var(--font-size-sm);
  color: var(--color-text-primary);
  transition: background var(--transition-fast);
  user-select: none; /* 文件名不可选中：拖拽不误选文字，Ctrl+C 复制路径无选区干扰 */
}
.wp-node:hover { background: var(--color-bg-hover); }
.wp-node.dragging { opacity: 0.4; }
.wp-node.drop-target {
  outline: 1px dashed var(--color-primary);
  outline-offset: -1px;
  background: var(--color-bg-selected);
}
.wp-node.selected { background: var(--color-bg-selected); }
/* Git status colours the file name itself (the producer-declared flags of the listing). */
.wp-node.git-modified .wp-node-name { color: var(--color-git-modified); }
.wp-node.git-untracked .wp-node-name { color: var(--color-git-untracked); }
.wp-node.git-mixed .wp-node-name {
  color: var(--color-git-mixed);
}
.wp-node-icon {
  display: inline-flex;
  color: var(--color-text-tertiary);
  flex-shrink: 0;
  font-size: var(--font-size-body);
}
.wp-node.dir .wp-node-icon { color: var(--color-text-secondary); }
.wp-node-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1 1 auto;
}
/* Directory expand/collapse arrow (its placeholder keeps files and directories aligned) */
.wp-node-toggle {
  flex-shrink: 0;
  width: var(--size-4);
  height: var(--size-4);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-caption);
  cursor: pointer;
  border-radius: var(--radius-tight);
}
.wp-node-toggle:hover {
  background: var(--color-bg-active);
  color: var(--color-text-primary);
}

/* ── Edit/preview area (its card shares the border rules with .wp-tree) ── */
.wp-editor {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}
/* Empty state */
.wp-empty {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-sm);
  padding: var(--space-6);
  text-align: center;
}
.wp-empty-icon {
  font-size: var(--font-size-display);
  color: var(--color-text-placeholder);
}
/* Directory load failure rendered in place instead of a global toast */
.wp-empty.wp-load-error {
  color: var(--color-text-secondary);
}
.wp-empty.wp-load-error .wp-load-error-icon {
  color: var(--color-danger, #d9534f);
}
.wp-load-retry {
  padding: var(--space-1) var(--space-2-5);
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-sm);
  background: var(--color-bg-primary);
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  cursor: pointer;
  transition: all var(--transition-fast);
}
.wp-load-retry:hover {
  border-color: var(--color-primary);
  color: var(--color-primary);
}
/* Inline error strip above a stale-but-visible tree snapshot */
.wp-load-inline-error {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  margin: 0 0 var(--space-1-5);
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--color-danger-bg, rgba(217, 83, 79, 0.08));
  color: var(--color-danger, #d9534f);
  font-size: var(--font-size-xs);
}
.wp-load-inline-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wp-load-inline-error .wp-load-retry {
  flex-shrink: 0;
  border-color: transparent;
  background: transparent;
  color: inherit;
  padding: var(--space-0-5) var(--space-1);
}
.wp-load-inline-error .wp-load-retry:hover {
  border-color: transparent;
  background: var(--color-bg-hover);
  color: inherit;
}
/* System-open button group of the cannot-preview empty state */
.wp-unsupported-actions {
  display: inline-flex;
  gap: var(--space-2);
  margin-top: var(--space-1);
}
.wp-unsupported-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-25);
  padding: var(--space-1-25) var(--space-3);
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-sm);
  background: var(--color-bg-primary);
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  cursor: pointer;
  transition: all var(--transition-fast);
}
.wp-unsupported-btn .el-icon { font-size: var(--font-size-sm); }
.wp-unsupported-btn:hover {
  border-color: var(--color-primary);
  color: var(--color-primary);
}
.wp-editor-file {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
/* Content container (positioning base of the floating switch card) */
.wp-editor-content {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
/* Selection hint button: appears near the selection after selecting text and inserts an @content
   reference on click. Purple theme (same family as the @content chip), darker on hover. */
.wp-selection-hint {
  position: fixed;
  z-index: 20;
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-25);
  padding: var(--space-1) var(--space-2-5);
  border: 0;
  border-radius: var(--radius-sm);
  background: #8b5cf6;
  color: #fff;
  font-size: var(--font-size-xs);
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(139, 92, 246, 0.35), 0 1px 3px rgba(0, 0, 0, 0.12);
  white-space: nowrap;
}
.wp-selection-hint .el-icon { font-size: var(--font-size-xs); opacity: 0.9; }
.wp-selection-hint:hover {
  background: #7c3aed;
  box-shadow: 0 3px 10px rgba(124, 58, 237, 0.4), 0 1px 3px rgba(0, 0, 0, 0.14);
}
/* Preview/edit switch: frosted two-segment tabs in the top-right corner */
.wp-preview-toggle {  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 10;
  display: inline-flex;
  padding: var(--space-0-5);
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--color-bg-secondary) 70%, transparent);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid color-mix(in srgb, var(--color-border-light) 50%, transparent);
  gap: var(--space-0-5);
}
.wp-seg-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-0-75) var(--space-2-5);
  border: 0;
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  cursor: pointer;
  transition: all var(--transition-fast);
}
.wp-seg-btn .el-icon { font-size: var(--font-size-xs); }
.wp-seg-btn:hover { color: var(--color-text-secondary); }
.wp-seg-btn.active {
  background: color-mix(in srgb, var(--color-bg-active) 85%, transparent);
  color: var(--color-text-primary);
}
.wp-editor-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-1-5) var(--space-2);
  border-bottom: 1px solid var(--color-border-lighter);
  gap: var(--space-2);
  background: transparent;
}
.wp-editor-path {
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
}
.wp-editor-actions {
  display: inline-flex;
  gap: var(--space-1);
  flex-shrink: 0;
}
/* Save button: highlighted and clickable while dirty, muted otherwise */
.wp-save-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-1) var(--space-2-5);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  cursor: default;
  transition: all var(--transition-fast);
}
.wp-save-btn .el-icon { font-size: var(--font-size-md); }
.wp-save-btn.dirty {
  background: var(--color-primary);
  color: var(--color-text-inverse);
  cursor: pointer;
}
.wp-save-btn.dirty:hover { background: var(--color-primary-dark); }
.wp-code {
  flex: 1 1 auto;
  overflow: auto;
  min-height: 0;
}
/* markdown rich-text preview area */
.wp-md-preview {
  flex: 1 1 auto;
  overflow: auto;
  min-height: 0;
  padding: var(--space-3) var(--space-4);
}
/* YAML frontmatter metadata card (SKILL.md and similar) */
.wp-frontmatter {
  display: flex;
  flex-direction: column;
  gap: var(--space-1-5);
  padding: var(--space-2-5) var(--space-3);
  margin-bottom: var(--space-3);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--color-primary, #3d7a6e) 6%, var(--color-bg-secondary, #f2eee6));
  border: 1px solid color-mix(in srgb, var(--color-primary, #3d7a6e) 18%, var(--color-border-light, #e8e2d8));
}
.wp-fm-row {
  display: flex;
  gap: var(--space-2);
  font-size: var(--font-size-xs);
  line-height: 1.5;
}
.wp-fm-key {
  flex-shrink: 0;
  min-width: var(--size-20);
  font-family: var(--font-mono, "SF Mono", Menlo, monospace);
  font-size: var(--font-size-caption);
  font-weight: 600;
  color: var(--color-primary, #3d7a6e);
}
.wp-fm-value {
  color: var(--color-text-primary, #2d2a26);
  word-break: break-word;
}
/* html rendering preview area (sandboxed iframe) */
.wp-html-preview {
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
  border: 0;
  background: #fff;
}
/* SVG preview area: centred, with a light checkerboard background showing transparent regions */
.wp-svg-preview {
  flex: 1 1 auto;
  overflow: auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-6);
  background:
    conic-gradient(var(--color-bg-tertiary) 0 25%, transparent 0 50%, var(--color-bg-tertiary) 0 75%, transparent 0) 0 0 / 16px 16px,
    var(--color-bg-secondary);
}
.wp-svg-preview img {
  max-width: 100%;
  max-height: 100%;
}
.wp-md-preview :deep(.markdown-body) {
  font-size: var(--font-size-sm);
  line-height: 1.7;
}
/* Image preview area */
.wp-image-preview {
  flex: 1 1 auto;
  overflow: auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
  background: var(--color-bg-secondary);
}
.wp-image-preview img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: var(--radius-sm);
}
/* FileTabs fills the remaining space inside editor-bar */
.wp-editor-tabs {
  flex: 1 1 auto;
  min-width: 0;
}
.wp-editor-tabs :deep(.file-tabs) {
  border-bottom: 0;
  min-height: 0;
}
/* Right-click menu overlay */
.wp-ctx-menu {
  position: fixed;
  z-index: 9999;
  min-width: var(--size-35);
  padding: var(--space-1);
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
  display: flex;
  flex-direction: column;
  gap: var(--space-0-25);
}
.wp-ctx-menu button {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1-5) var(--space-2-5);
  border: 0;
  background: transparent;
  color: var(--color-text-primary);
  font-size: var(--font-size-sm);
  cursor: pointer;
  border-radius: var(--radius-sm);
  text-align: left;
}
.wp-ctx-menu button .el-icon {
  font-size: var(--font-size-md);
  color: var(--color-text-tertiary);
}
.wp-ctx-menu button:hover {
  background: var(--color-bg-hover);
}
.wp-ctx-menu button:hover .el-icon {
  color: var(--color-text-primary);
}
.wp-ctx-menu .wp-ctx-danger:hover {
  background: var(--color-danger-bg);
  color: var(--color-danger);
}
.wp-ctx-menu .wp-ctx-danger:hover .el-icon {
  color: var(--color-danger);
}
.wp-ctx-sep {
  height: var(--size-0-25);
  background: var(--color-border-lighter);
  margin: var(--space-0-75) var(--space-1-5);
}
</style>

<style>
/* Teleported dropdown: online/offline status dot and label */
.wp-device-select-popper .el-select-dropdown__item {
  /* Compact option row (the default 34px is too tall) */
  height: var(--size-7-5);
  line-height: 1.875rem;
  padding: 0 var(--space-2-5);
}
.wp-device-select-popper .wp-device-option {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.wp-device-select-popper .wp-device-option-icon {
  font-size: var(--font-size-md);
  color: var(--color-text-secondary);
  flex-shrink: 0;
}
.wp-device-select-popper .wp-device-option.offline {
  cursor: not-allowed;
}
/* Offline entries stay readable: no global opacity drop (it nearly disappears in dark mode) — text uses tertiary and the dot uses placeholder grey */
.wp-device-select-popper .wp-device-option.offline .wp-device-option-name {
  color: var(--color-text-tertiary);
}
.wp-device-select-popper .wp-device-option-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wp-device-select-popper .wp-device-option-tag {
  flex-shrink: 0;
  font-size: var(--font-size-xxs);
  font-weight: 600;
  padding: var(--space-0-25) var(--space-1-25);
  border-radius: var(--radius-tight);
  background: var(--color-bg-tertiary, #f0ede8);
  color: var(--color-text-secondary, #61666b);
}
.wp-device-select-popper .wp-status-dot {
  display: inline-block;
  width: var(--size-1-75);
  height: var(--size-1-75);
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--color-text-placeholder, #adb2b8);
  opacity: 0.45;
}
.wp-device-select-popper .wp-status-dot.dot-online {
  background: var(--color-success, #3d9a6a);
  opacity: 1;
}
.wp-device-select-popper .wp-status-dot.dot-offline {
  /* Offline status dot: a placeholder-level grey keeps it visible in the dark theme */
  background: var(--color-text-placeholder, #adb2b8);
  opacity: 1;
}
.wp-device-select-popper .wp-status-dot.dot-loading {
  opacity: 0.55;
  animation: wp-dot-pulse 1s ease-in-out infinite;
}
@keyframes wp-dot-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 0.2; }
}
</style>
