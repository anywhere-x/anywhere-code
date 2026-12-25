<template>
  <div class="mcp-detail">
    <!-- Transport (the title is carried by the drawer's shared header, so only the transport tag is kept here) -->
    <div class="mcp-detail-meta">
      <el-tag size="small" effect="plain">{{ mcp.transport }}</el-tag>
    </div>

    <div class="mcp-detail-body">
      <!-- Source path: global pool / project mcp.json / Claude project scope -->
      <section v-if="config?.source_path || config?.discovered_from || config?.source_kind" class="mcp-section">
        <h4 class="mcp-section-title">{{ $t('chat.mcp.source') }}</h4>
        <div class="mcp-source">
          <el-tag v-if="config.source_kind === 'builtin'" size="small" effect="plain" type="success">
            {{ $t('chat.mcp.builtin', { kind: config.origin?.builtin_kind || $t('chat.mcp.desktopBrowser') }) }}
          </el-tag>
          <el-tag v-else-if="config.discovered_from" size="small" effect="plain" type="info">
            {{ config.discovered_from }}
          </el-tag>
          <el-tag v-else-if="config.source === 'local'" size="small" effect="plain">{{ $t('chat.mcp.productManaged') }}</el-tag>
          <code v-if="config.source_path" class="mcp-source-path">{{ config.source_path }}</code>
          <code v-if="config.resource_key" class="mcp-source-path">{{ config.resource_key }}</code>
        </div>
      </section>

      <!-- Configuration (read-only JSON) -->
      <section class="mcp-section">
        <h4 class="mcp-section-title">{{ $t('chat.mcp.config') }}</h4>
        <div v-if="configLoading" class="mcp-state">{{ $t('chat.mcp.loading') }}</div>
        <div v-else-if="configError" class="mcp-state error">{{ configError }}</div>
        <CodeView v-else-if="config" :code="configJson" language="json" />
      </section>

      <!-- Tool list (liveness probe) -->
      <section class="mcp-section">
        <div class="mcp-section-head">
          <h4 class="mcp-section-title">{{ $t('chat.mcp.tools') }}</h4>
          <el-button
            v-if="!probeLoading"
            size="small"
            type="primary"
            plain
            :icon="Connection"
            :disabled="!props.mcp.name"
            @click="runProbe"
          >{{ $t('chat.mcp.probe') }}</el-button>
        </div>

        <!-- idle: not probed yet -->
        <div v-if="probeStatus === 'idle'" class="mcp-state placeholder">
          <el-icon><Tools /></el-icon>
          <span>{{ $t('chat.mcp.probeHint') }}</span>
        </div>

        <!-- loading -->
        <div v-else-if="probeStatus === 'loading'" class="mcp-state">
          <el-icon class="is-loading"><Loading /></el-icon>
          <span>{{ $t('chat.mcp.connecting', { name: props.mcp.name }) }}</span>
        </div>

        <!-- Success -->
        <template v-else-if="probeStatus === 'success' && probeResult">
          <div class="probe-summary" :class="{ healthy: probeResult.healthy }">
            <el-icon class="probe-status-icon"><CircleCheck v-if="probeResult.healthy" /><CircleClose v-else /></el-icon>
            <span v-if="probeResult.healthy">{{ $t('chat.mcp.probeOk', { n: probeResult.tools.length }) }}</span>
            <span v-else>{{ $t('chat.mcp.probeFailed') }}</span>
          </div>

          <!-- Tool card list -->
          <div v-if="probeResult.healthy && probeResult.tools.length" class="tool-cards">
            <div
              v-for="tool in probeResult.tools"
              :key="tool.name"
              class="tool-card"
              role="button"
              tabindex="0"
              @click="openToolSchema(tool)"
              @keydown.enter="openToolSchema(tool)"
            >
              <div class="tool-card-head">
                <span class="tool-card-identity">
                  <span class="tool-card-title">{{ displayNameOf(tool.name, tool.title) }}</span>
                  <span v-if="tool.title" class="tool-card-name mono">{{ tool.name }}</span>
                </span>
                <span class="tool-card-params">{{ $t('chat.mcp.paramCount', { n: paramCount(tool) }) }}</span>
              </div>
              <div class="tool-card-desc">{{ firstLine(tool.description) || $t('chat.mcp.noDescription') }}</div>
            </div>
          </div>
          <div v-else-if="probeResult.healthy && !probeResult.tools.length" class="mcp-state">
            {{ $t('chat.mcp.probeOkNoTools') }}
          </div>

          <!-- The probe returned but healthy=false (connection failure/timeout/process exit etc.) -->
          <div v-else-if="!probeResult.healthy" class="probe-error">
            <div class="probe-error-msg">{{ probeError }}</div>
            <el-button size="small" :icon="RefreshRight" @click="runProbe">{{ $t('common.retry') }}</el-button>
          </div>
        </template>

        <!-- Failure -->
        <div v-else-if="probeStatus === 'error'" class="probe-error">
          <div class="probe-summary">
            <el-icon class="probe-status-icon failed"><CircleClose /></el-icon>
            <span>{{ $t('chat.mcp.probeFailed') }}</span>
          </div>
          <div class="probe-error-msg">{{ probeError }}</div>
          <el-button size="small" :icon="RefreshRight" @click="runProbe">{{ $t('common.retry') }}</el-button>
        </div>
      </section>
    </div>

    <!-- Tool input schema details -->
    <el-dialog
      v-model="showSchemaDialog"
      :title="schemaTool?.title || schemaTool?.name || $t('chat.mcp.toolDetail')"
      width="var(--size-150)"
      append-to-body
      :z-index="dialogZ"
    >
      <div v-if="schemaTool" class="schema-dialog-body">
        <p v-if="schemaTool.title" class="schema-tool-name mono">{{ schemaTool.name }}</p>
        <p v-if="schemaTool.description" class="schema-desc">{{ schemaTool.description }}</p>
        <CodeView :code="schemaJson" language="json" />
      </div>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { displayNameOf } from "./toolcards/registry";
import { computed, ref, watch } from "vue";
import { CircleCheck, CircleClose, Connection, Loading, RefreshRight, Tools } from "../../icons/element";
import { tools as toolsApi, type McpProbeResult, type McpProbeTool, type ToolItem } from "../../api";
import CodeView from "../common/CodeView.vue";
import { t } from "../../composables/useLocale";

const props = defineProps<{
  mcp: { name: string; resource_key?: string; transport: string };
  /**When a session Context Panel passes it, project-level MCPs are resolved by that session's project_path. */
  sessionId?: string | null;
  /**z-index of the ContextPanel drawer this panel sits in, used to lift the schema popover above the drawer.
   * The drawer z-index may be raised (3100 in the subagent scenario), and a hardcoded 2300 would be buried
   * under the drawer and the MCP detail popover, leaving the tool detail popover invisible. */
  zIndex?: number;
}>();

/**schema popover stacking: always raised relative to the drawer it sits in (the same convention as ContextPanel). */
const dialogZ = computed(() => (props.zIndex ?? 2000) + 300);

const config = ref<ToolItem | null>(null);
const configLoading = ref(false);
const configError = ref("");

/**The configuration is serialized to read-only JSON for display (including source metadata; sensitive fields are already masked by the backend as {configured}). */
const configJson = computed(() => {
  if (!config.value) return "{}";
  const c = config.value;
  const view: Record<string, unknown> = { name: c.name, transport: c.config.transport };
  if (c.config.command) view.command = c.config.command;
  if (c.config.args?.length) view.args = c.config.args;
  if (c.config.url) view.url = c.config.url;
  if (c.config.env && Object.keys(c.config.env).length) view.env = c.config.env;
  if (c.config.headers && Object.keys(c.config.headers).length) view.headers = c.config.headers;
  if (c.source_path) view.source_path = c.source_path;
  if (c.discovered_from) view.discovered_from = c.discovered_from;
  if (c.source_kind) view.source_kind = c.source_kind;
  if (c.scope) view.scope = c.scope;
  if (c.origin) view.origin = c.origin;
  view.source = c.source === "discovered"
    ? `discovered (${c.discovered_from || "external"})`
    : c.source_kind === "builtin" ? "builtin" : "local";
  return JSON.stringify(view, null, 2);
});

async function loadConfig() {
  configLoading.value = true;
  configError.value = "";
  config.value = null;
  try {
    config.value = await toolsApi.detail(props.mcp.name, props.mcp.resource_key, props.sessionId);
  } catch (err) {
    configError.value = err instanceof Error ? err.message : t("chat.mcp.configLoadFailed");
  } finally {
    configLoading.value = false;
  }
}

// === Liveness probe ===
// Note: the watch below uses immediate:true, which fires the callback synchronously during setup, so the
// probe-related refs and resetProbe must already be initialized before the watch is declared — otherwise the
// callback references refs in TDZ and throws a ReferenceError (which blanks the whole component).
type ProbeStatus = "idle" | "loading" | "success" | "error";
const probeStatus = ref<ProbeStatus>("idle");
const probeLoading = computed(() => probeStatus.value === "loading");
const probeResult = ref<McpProbeResult | null>(null);
const probeError = ref("");

function resetProbe() {
  probeStatus.value = "idle";
  probeResult.value = null;
  probeError.value = "";
}

watch(() => [props.mcp.name, props.mcp.resource_key, props.sessionId] as const, () => {
  loadConfig();
  resetProbe();
}, { immediate: true });

async function runProbe() {
  probeStatus.value = "loading";
  probeResult.value = null;
  probeError.value = "";
  try {
    const result = await toolsApi.probe(props.mcp.name, props.mcp.resource_key, props.sessionId);
    probeResult.value = result;
    if (result.healthy) {
      probeStatus.value = "success";
    } else {
      probeError.value = friendlyProbeError(result.error_code, result.error_message);
      probeStatus.value = "success"; // healthy=false still goes through the success branch to show the failure state
    }
  } catch (err) {
    probeError.value = err instanceof Error ? err.message : t("chat.mcp.probeRequestFailed");
    probeStatus.value = "error";
  }
}

// === Tool input schema detail popover ===
const showSchemaDialog = ref(false);
const schemaTool = ref<McpProbeTool | null>(null);
const schemaJson = computed(() =>
  schemaTool.value ? JSON.stringify(schemaTool.value.input_schema, null, 2) : "{}",
);
function openToolSchema(tool: McpProbeTool) {
  schemaTool.value = tool;
  showSchemaDialog.value = true;
}
/**Number of tool input parameters (used for the card badge). */
function paramCount(tool: McpProbeTool): number {
  return Object.keys(tool.input_schema?.properties || {}).length;
}

/**Turns the engine/BFF's stable error code into a user-readable localized message. */
function friendlyProbeError(code: string | undefined, message: string | undefined): string {
  const detail = message || t("chat.mcp.unknownError");
  switch (code) {
    case "MCP_CONNECT_TIMEOUT":
      return t("chat.mcp.errorTimeout", { detail });
    case "MCP_REQUEST_TIMEOUT":
    case "MCP_LIST_TIMEOUT":
      return t("chat.mcp.errorListToolsTimeout", { detail });
    case "MCP_PROCESS_START_FAILED":
      return t("chat.mcp.errorSpawnFailed", { detail });
    case "MCP_PROCESS_EXITED":
      return t("chat.mcp.errorProcessExited", { detail });
    case "MCP_AUTH_FAILED":
      return t("chat.mcp.errorAuthFailed", { detail });
    case "MCP_CONFIG_INVALID":
      return t("chat.mcp.errorInvalidConfig", { detail });
    default:
      return detail;
  }
}

function firstLine(text: string): string {
  return (text || "").split("\n").map((l) => l.trim()).find(Boolean) || "";
}
</script>

<style scoped>
.mcp-detail {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.mcp-detail-meta {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-1) var(--space-2-5);
  margin-bottom: var(--space-2-5);
  border-bottom: 1px solid var(--color-border-light, #e8e2d8);
}
.mcp-detail-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}
.mcp-section {
  display: flex;
  flex-direction: column;
}
.mcp-source {
  display: flex;
  flex-direction: column;
  gap: var(--space-1-5);
  align-items: flex-start;
}
.mcp-source-path {
  display: block;
  width: 100%;
  box-sizing: border-box;
  padding: var(--space-2) var(--space-2-5);
  border-radius: var(--radius-compact);
  background: var(--color-bg-secondary, #f5f2ec);
  color: var(--color-text-secondary, #666);
  font-size: var(--font-size-xs);
  line-height: 1.4;
  word-break: break-all;
  white-space: pre-wrap;
}
.mcp-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--space-2);
}
.mcp-section-title {
  font-size: var(--font-size-xs);
  font-weight: 600;
  color: var(--color-text-secondary, #6e6860);
  margin: 0 0 var(--space-2) 0;
}
.mcp-section-head .mcp-section-title {
  margin: 0;
}
.mcp-state {
  padding: var(--space-4) var(--space-2);
  color: var(--color-text-tertiary, #9e978d);
  font-size: var(--font-size-xs);
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
}
.mcp-state.error {
  color: var(--color-danger);
}
.mcp-state.placeholder {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  color: var(--color-text-tertiary, #9e978d);
}
/* Probe result */
.probe-summary {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  padding: var(--space-2) var(--space-2-5);
  border-radius: var(--radius-sm);
  font-size: var(--font-size-xs);
  font-weight: 500;
  background: var(--color-bg-secondary, #f5f5f3);
  color: var(--color-text-secondary, #60646b);
}
.probe-summary.healthy {
  color: var(--color-success, #5f8068);
}
.probe-status-icon.failed {
  color: var(--color-danger);
}
.probe-error {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--color-border-light, #e5e5e5);
  border-radius: var(--radius-sm);
  background: var(--color-bg-secondary, #f5f5f3);
}
.probe-error-msg {
  font-size: var(--font-size-xs);
  color: var(--color-danger);
  word-break: break-all;
  line-height: 1.5;
}

/* Tool card list */
.tool-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(var(--size-55), 1fr));
  gap: var(--space-2);
  margin-top: var(--space-2);
}
.tool-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2-5) var(--space-3);
  border: 1px solid var(--color-border-light, #e5e5e5);
  border-radius: var(--radius-md);
  background: var(--color-bg-primary, #fbfbfa);
  cursor: pointer;
  transition: border-color var(--transition-fast, 0.2s ease),
    background var(--transition-fast, 0.2s ease);
}
.tool-card:hover {
  border-color: var(--color-primary-light, #748197);
  background: var(--color-bg-hover, #efefed);
}
.tool-card:focus-visible {
  outline: 2px solid var(--color-primary, #59677d);
  outline-offset: 1px;
}
.tool-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
.tool-card-identity {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-0-5);
}
.tool-card-title {
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--color-text-primary, #25272a);
}
.tool-card-name {
  font-size: var(--font-size-caption);
  color: var(--color-text-tertiary, #8a8f98);
  word-break: break-all;
}
.tool-card-params {
  flex-shrink: 0;
  font-size: var(--font-size-xxs);
  color: var(--color-text-tertiary, #8b9098);
}
.tool-card-desc {
  font-size: var(--font-size-caption);
  color: var(--color-text-tertiary, #8b9098);
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* Schema detail popover */
.schema-dialog-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-2-5);
}
.schema-tool-name {
  margin: 0;
  font-size: var(--font-size-caption);
  color: var(--color-text-tertiary, #8a8f98);
}
.schema-desc {
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary, #60646b);
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.5;
}
.mono {
  font-family: var(--font-mono, "SF Mono", Menlo, monospace);
}
</style>
