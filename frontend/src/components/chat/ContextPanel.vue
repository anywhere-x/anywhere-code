<template>
  <!-- Main drawer: the tab bar serves as the header (i.e. the title), with the refresh button on the right. Fixed width. -->
  <el-drawer
    v-model="visible"
    direction="rtl"
    size="760px"
    append-to-body
    :z-index="drawerZ"
    header-class="ctx-header"
    body-class="ctx-body"
  >
    <template #header>
      <el-tabs v-model="activeTab" class="ctx-header-tabs">
        <el-tab-pane :label="$t('chat.context.tabOverview')" name="overview" />
        <el-tab-pane :label="$t('chat.context.tabDetail')" name="detail" />
        <el-tab-pane :label="$t('chat.context.tabFacts')" name="facts" />
      </el-tabs>
    </template>

    <el-tabs v-model="activeTab" class="ctx-tabs ctx-tabs-hidden-nav">
      <!-- ===== Tab 1: overview of the engine snapshot for the current identity ===== -->
      <el-tab-pane :label="$t('chat.context.tabOverview')" name="overview">
        <div class="context-identity" :aria-label="$t('chat.context.identityAria')">
          <div class="context-identity-values">
            <span class="context-identity-item">
              <span class="context-identity-label">Session</span>
              <code>{{ sessionId || "—" }}</code>
            </span>
            <span v-if="agentId" class="context-identity-item">
              <span class="context-identity-label">Agent</span>
              <code>{{ agentId }}</code>
            </span>
          </div>
          <button
            type="button"
            class="context-identity-copy"
            :class="{ 'is-copied': isCopied('context-identity') }"
            :aria-label="isCopied('context-identity') ? $t('chat.context.identityCopied') : $t('chat.context.copyIdentity')"
            @click="copyIdentity"
          >
            <ChatIcon :name="isCopied('context-identity') ? 'check' : 'copy'" />
            <span>{{ isCopied('context-identity') ? $t('common.copied') : $t('common.copy') }}</span>
          </button>
        </div>
        <!-- Shares the existing docs.agent snapshot with the current identity status bar. -->
        <ContextOverview
          :agent="agent"
          :loading="agentLoading ?? false"
          :error="agentError || ''"
          :distribution-identity="sessionId && agentId && agent ? { sessionId, agentId, revision: agent.rev } : null"
          :distribution-active="modelValue && activeTab === 'overview'"
        />
      </el-tab-pane>

      <!-- ===== Tab 2: context details (lazy — the heavy endpoints are only called when this tab is opened) ===== -->
      <el-tab-pane :label="$t('chat.context.tabDetail')" name="detail">
        <!-- Zero messages = an empty items list; the system prompt is shown only when the engine provides one. -->
        <ContextDetailTab
          :loading="detailLoading"
          :error="detailError"
          :detail="detail"
          :z-index="drawerZ"
        />
      </el-tab-pane>

      <el-tab-pane :label="$t('chat.context.tabFacts')" name="facts">
        <EventStreamTab v-if="modelValue && activeTab === 'facts'" ref="eventStream" :key="currentIdentity()"
          :session-id="sessionId" :agent-id="agentId" />
      </el-tab-pane>
    </el-tabs>
  </el-drawer>

</template>

<script setup lang="ts">
import { ref, computed, onBeforeUnmount, watch } from "vue";
import {
  sessions as sessionApi,
  type ContextDetailData,
} from "../../api";
import type { AgentStatusView } from "../../services/timeline/viewTypes";
import ContextDetailTab from "./ContextDetailTab.vue";
import EventStreamTab from "./EventStreamTab.vue";
import ContextOverview from "./ContextOverview.vue";
import ChatIcon from "./ChatIcon.vue";
import { useCopyFeedback } from "../../composables/useCopyFeedback";
import { t } from "../../composables/useLocale";

const { copy, isCopied } = useCopyFeedback();

const props = defineProps<{
  modelValue: boolean;
  sessionId: string | null;
  /**Without it, the main agent is debugged; with it, the given child agent under the same session. */
  agentId?: string;
  /** Current identity snapshot from the existing session sync source; the overview opens no extra connection or request. */
  agent: AgentStatusView | null;
  agentLoading?: boolean;
  agentError?: string;
  /**Raised by the caller when opened inside a subagent detail panel, ensuring the drawer covers the panel content. */
  zIndex?: number;
}>();

/**Effective z-index of the drawer (Element Plus defaults to 2000 when it is not passed explicitly). */
const drawerZ = computed(() => props.zIndex ?? 2000);
function copyIdentity() {
  const lines = [`Session ID: ${props.sessionId || "—"}`];
  if (props.agentId) lines.push(`Agent ID: ${props.agentId}`);
  void copy(lines.join("\n"), "context-identity");
}

const emit = defineEmits<{
  "update:modelValue": [v: boolean];
}>();

const visible = computed({
  get: () => props.modelValue,
  set: (v) => emit("update:modelValue", v),
});


// Lazy loading of the details
const detailLoading = ref(false);
const detailError = ref("");
const detail = ref<ContextDetailData | null>(null);
const activeTab = ref<"overview" | "detail" | "facts">("overview");
const eventStream = ref<InstanceType<typeof EventStreamTab> | null>(null);
let detailPending = false;
let detailRequestSeq = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;
/**Loaded identity (session + agent): clears details; Debug rows remount by this identity. */
const loadedIdentity = ref("");

function currentIdentity(): string {
  return `${props.sessionId || ""}\u0000${props.agentId || ""}`;
}

async function loadDetail(silent = false) {
  if (!props.sessionId || detailPending) return;
  detailPending = true;
  const requestSeq = ++detailRequestSeq;
  const requestIdentity = currentIdentity();
  const showLoading = detail.value == null;
  if (showLoading) detailLoading.value = true;
  if (!silent || detail.value == null) detailError.value = "";
  try {
    const next = await sessionApi.contextDetail(props.sessionId, props.agentId);
    if (requestIdentity !== currentIdentity()) return;
    detail.value = next;
    detailError.value = "";
  } catch (err) {
    if (requestIdentity !== currentIdentity()) return;
    detailError.value = err instanceof Error ? err.message : t("chat.context.loadFailed");
  } finally {
    // Stale responses do not run the epilogue (guarded by requestSeq; equivalent to returning inside the former
    // finally — no-unsafe-finally).
    if (requestSeq === detailRequestSeq) {
      detailPending = false;
      if (showLoading) detailLoading.value = false;
    }
  }
}

function stopPolling() {
  if (pollTimer != null) clearInterval(pollTimer);
  pollTimer = null;
}

function startPolling() {
  stopPolling();
  if (!props.modelValue || activeTab.value !== "detail") return;
  pollTimer = setInterval(() => {
    if (!props.modelValue) return;
    if (typeof document !== "undefined" && document.hidden) return;
    if (activeTab.value === "detail") {
      void loadDetail(true);
    }
  }, 2000);
}

onBeforeUnmount(() => {
  stopPolling();
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", refreshOnVisible);
  }
});

// Refresh once immediately when the page becomes visible again instead of waiting for the next poll cycle.
function refreshOnVisible() {
  if (document.hidden || !props.modelValue) return;
  if (activeTab.value === "facts") void eventStream.value?.reload();
  if (activeTab.value === "detail") {
    void loadDetail(true);
  }
}
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", refreshOnVisible);
}

// Keep the existing DOM while open and clear it only when the identity really changes, avoiding refresh flicker and scroll position resets.
watch(
  () => [props.modelValue, props.sessionId, props.agentId],
  ([open]) => {
    if (!open) {
      stopPolling();
      return;
    }
    const identity = currentIdentity();
    if (loadedIdentity.value !== identity) {
      loadedIdentity.value = identity;
      detailRequestSeq += 1;
      detailPending = false;
      detail.value = null;
      detailError.value = "";
      // The stream tab resets and reloads itself through a :key remount.
    }
    if (activeTab.value === "detail") {
      void loadDetail(detail.value != null);
      }
    startPolling();
  },
);

// Tab switch -> auto-refresh the corresponding content (replacing the manual refresh button).
watch(activeTab, (tab) => {
  if (!props.modelValue) return;
  startPolling();
  if (tab === "detail") {
    void loadDetail(detail.value != null);
  }
});

</script>

<style scoped>
/* Tab navigation in the header (acting as the title) */
.ctx-header-tabs {
  width: 100%;
}
/* Header tabs drop the bottom content spacing (they serve as navigation only, with no content) */
.ctx-header-tabs :deep(.el-tabs__content) { display: none; }
.ctx-header-tabs :deep(.el-tabs__header) { margin: 0; }
.ctx-header-tabs :deep(.el-tabs__item) {
  height: var(--size-9-5);
  padding: 0 var(--space-4);
  font-size: var(--font-size-sm);
  color: var(--color-text-secondary);
}
.ctx-header-tabs :deep(.el-tabs__item.is-active) {
  color: var(--color-text-primary);
  font-weight: 600;
}
.ctx-header-tabs :deep(.el-tabs__active-bar) { height: var(--size-0-5); }
.ctx-header-tabs :deep(.el-tabs__nav-wrap::after) {
  height: var(--size-0-25);
  background: var(--color-border-lighter);
}

/* Tabs in the body hide their own nav (the navigation is carried by the header) and keep only the content */
.ctx-tabs-hidden-nav :deep(.el-tabs__nav-wrap) { display: none; }
.ctx-tabs-hidden-nav :deep(.el-tabs__content) { padding-top: 0; }

.ctx-tabs {
  padding: 0 var(--space-0-5);
}

/* Identity row: a quiet monospaced label, no longer wrapped in another tinted box */
.context-identity {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-3-5);
  padding: 0 var(--space-1-5) var(--space-2);
  border-bottom: 1px solid var(--color-border-lighter);
}
.context-identity-values {
  display: flex;
  flex: 1;
  align-items: baseline;
  gap: var(--space-4-5);
  min-width: 0;
}
.context-identity-item {
  display: flex;
  align-items: baseline;
  gap: var(--space-1-5);
  min-width: 0;
}
.context-identity-label {
  flex: none;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xxs);
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
.context-identity-copy {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: var(--space-1);
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-caption);
  cursor: pointer;
}
.context-identity-copy:hover,
.context-identity-copy.is-copied {
  color: var(--color-primary);
}
.context-identity-copy :deep(svg) { width: var(--size-3); height: var(--size-3); }
.context-identity code {
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-secondary);
  font: 0.6875rem/1.4 var(--font-mono, "SF Mono", Menlo, monospace);
  text-overflow: ellipsis;
  white-space: nowrap;
}

</style>

<!-- Non-scoped: el-drawer teleports to body by default, so header-class elements live outside the component's DOM
     tree where scoped styles can never match — global styles must override. -->
<style>
.ctx-header {
  margin-bottom: 0 !important;
  padding-bottom: var(--space-1);
}
.ctx-body {
  padding-top: var(--space-1) !important;
}
</style>
