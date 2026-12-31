<template>
  <div v-if="loading && !agent" class="notice">{{ $t('chat.context.loading') }}</div>
  <div v-else-if="error" class="notice error" role="alert">{{ error }}</div>
  <section v-else class="overview" :aria-label="$t('chat.context.tabOverview')">
    <dl class="identity" :aria-label="$t('chat.context.identityAria')">
      <dt>{{ $t('chat.mounts.main') }}</dt>
      <dd>
        <strong v-if="overview?.main_agent_label">{{ overview.main_agent_label }}</strong>
        <code>{{ overview?.main_agent_id || '—' }}</code>
      </dd>
      <template v-if="agentId && overview?.main_agent_id !== agentId">
        <dt>{{ $t('chat.mounts.currentAgent') }}</dt>
        <dd>
          <strong v-if="inventory?.agent_label">{{ inventory.agent_label }}</strong>
          <code v-if="inventory?.agent_name && inventory.agent_name !== agentId">{{ inventory.agent_name }}</code>
          <code>{{ agentId }}</code>
        </dd>
      </template>
      <dt>{{ $t('chat.mounts.session') }}</dt>
      <dd>
        <code>{{ sessionId || '—' }}</code>
        <button v-if="sessionId" type="button" class="inline-action" @click="copyIdentity"
          :aria-label="isCopied('identity') ? $t('chat.context.identityCopied') : $t('chat.context.copyIdentity')">
          <ChatIcon :name="isCopied('identity') ? 'check' : 'copy'" />
          {{ isCopied('identity') ? $t('common.copied') : $t('common.copy') }}
        </button>
      </dd>
      <dt>{{ $t('chat.context.model') }}</dt>
      <dd>{{ model?.name || $t('chat.context.modelMissing') }}
        <span v-if="model?.thinking_level">{{ thinkingNameLabel(model.thinking_level) }}</span>
        <span v-if="model?.provider">{{ model.provider }}</span>
      </dd>
      <dt>{{ $t('chat.mounts.workspace') }}</dt>
      <dd class="workspaces">
        <div v-for="space in spaces" :key="space.id">
          <div class="workspace">
            <ChatIcon name="folder" /><b v-if="space.name">{{ space.name }}</b><code>{{ space.root || space.cwd || space.id }}</code>
            <span v-if="space.device">{{ space.device }}</span>
            <em v-if="space.id === workspace?.id">{{ $t('chat.mounts.current') }}</em>
          </div>
          <span v-if="space.root && space.cwd && space.root !== space.cwd" class="cwd">
            {{ $t('chat.mounts.cwd') }} <code>{{ space.cwd }}</code>
          </span>
        </div>
        <span v-if="!spaces.length">—</span>
      </dd>
      <dt>{{ $t('chat.mounts.permission') }}</dt>
      <dd>
        <ChatIcon name="full-access" />{{ permissionLabel }}
        <span v-if="agent?.permissionPolicy === 'inherit'">{{ $t('chat.subagent.permissionInherit') }}</span>
        <button v-if="inventory?.permission" type="button" class="inline-action policy" @click="showPolicy = true">
          {{ $t('chat.mounts.table') }}<ChatIcon name="arrow-right" />
        </button>
      </dd>
    </dl>
    <header class="mount-head">
      <strong>{{ $t('chat.mounts.heading') }}</strong>
      <span v-if="inventory" class="caption">{{ $t('chat.mounts.effective') }}</span>
      <ContextDistributionStatus v-if="reading" :loading="reading" :refreshing="!!overview" />
    </header>
    <div v-if="failure" class="notice error" role="alert">
      {{ failure }} <button type="button" @click="refresh">{{ $t('common.retry') }}</button>
    </div>
    <MountInventory v-if="inventory && sessionId && active" :inventory="inventory" :session-id="sessionId"
      :workspace="workspace" :distribution="distribution" :z-index="dialogZ" />
    <div v-else-if="!failure" class="notice">{{ reading ? $t('chat.context.loading') : emptyLabel }}</div>
    <PermissionTable v-if="showPolicy && active && inventory?.permission" :policy="inventory.permission"
      :label="permissionLabel" :z-index="dialogZ" @close="showPolicy = false" />

    <details class="metric">
      <summary><ChatIcon name="context-window" />{{ $t('chat.context.window') }}
        <span><strong>{{ contextUsed === null ? $t('chat.context.usageUnknown') : formatTokens(contextUsed) }}</strong> / {{ contextWindow === null ? $t('chat.context.windowUnknown') : formatTokens(contextWindow) }}<template v-if="percent !== null"> · {{ percent }}%</template></span>
        <ChatIcon name="arrow-right" class="chevron" />
      </summary>
      <ContextDistribution :distribution="distribution" :loading="reading" :error="failure" />
    </details>
    <details class="metric">
      <summary>{{ $t('chat.context.lastCall') }}
        <span v-if="lastCall">{{ quantity(lastCall.durationMs) }}</span><ChatIcon name="arrow-right" class="chevron" />
      </summary>
      <dl v-if="lastCall" class="call">
        <dt>{{ $t('chat.context.outputToken') }}</dt><dd>{{ quantity(lastCall.completionTokens, 'tokens') }}</dd>
        <dt>{{ $t('chat.context.elapsedLabel') }}</dt><dd>{{ quantity(lastCall.durationMs) }}</dd>
        <dt>{{ $t('chat.context.firstChunk') }}</dt><dd>{{ quantity(lastCall.firstTokenMs) }}</dd>
        <dt>{{ $t('chat.context.firstText') }}</dt><dd>{{ quantity(lastCall.textFirstMs) }}</dd>
        <dt>{{ $t('chat.context.outputSpeed') }}</dt><dd>{{ quantity(lastCall.tokensPerS, 'rate') }}</dd>
      </dl>
      <span v-else>{{ $t('chat.context.lastCallMissing') }}</span>
    </details>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { AgentStatusView } from "../../services/timeline/viewTypes";
import { sessions } from "../../api";
import { useContextRead } from "../../composables/useContextDistribution";
import { useCopyFeedback } from "../../composables/useCopyFeedback";
import { t } from "../../composables/useLocale";
import { permissionPresetByName, permissionSelectionId } from "../../utils/permissionGroup";
import { thinkingNameLabel } from "../../utils/modelConfig";
import { formatStripRate } from "../../utils/contextSize";
import { formatTokens } from "./contextWindowRing";
import ContextDistribution from "./ContextDistribution.vue";
import ContextDistributionStatus from "./ContextDistributionStatus.vue";
import ChatIcon from "./ChatIcon.vue";
import MountInventory from "./MountInventory.vue";
import PermissionTable from "./PermissionTable.vue";

const props = defineProps<{
  agent: AgentStatusView | null; loading: boolean; error: string;
  sessionId: string | null; agentId?: string; active: boolean; zIndex: number;
}>();
const { result: overview, loading: reading, error: failure, refresh } = useContextRead(
  () => props.sessionId && props.agentId ? { sessionId: props.sessionId, agentId: props.agentId, revision: props.agent?.rev ?? 0 } : null,
  () => props.active && !props.error && !!props.agent,
  async ({ sessionId, agentId }) => {
    const data = await sessions.contextOverview(sessionId, agentId);
    if (data.session_id !== sessionId || data.agent_id !== agentId) throw new Error("Context identity mismatch");
    return data;
  }, () => t("chat.context.loadFailed"),
);
const inventory = computed(() => failure.value ? null : overview.value?.mounts);
const distribution = computed(() => overview.value?.token_distribution ?? null);
const workspace = computed(() => props.agent?.appliedWorkspace ?? null);
const spaces = computed(() => {
  const current = workspace.value;
  return current?.spaces.length ? current.spaces : current ? [{ id: current.id, cwd: current.cwd, name: undefined, device: undefined, root: undefined }] : [];
});
const emptyLabel = computed(() => {
  if (overview.value?.projection_status === "no_effective_config") return t("chat.mounts.unconfigured");
  if (overview.value?.projection_status === "unsupported") return t("chat.mounts.unsupported");
  return t("chat.mounts.unavailable");
});
const model = computed(() => props.agent?.appliedModel === undefined ? props.agent?.model : props.agent.appliedModel);
const dialogZ = computed(() => props.zIndex + 300);
const showPolicy = ref(false);
watch([() => props.active, () => props.agent?.configRequestId, () => !!inventory.value], () => { showPolicy.value = false; });
const permissionLabel = computed(() => {
  const p = inventory.value?.permission ?? props.agent?.appliedPermission;
  if (!p) return t("chat.permission.notProvided");
  if (p.attitude === "ai_review") return t("utils.permissionGroup.preset.aiReview.label");
  return p.name || permissionPresetByName(permissionSelectionId(p))?.label || p.preset || t("chat.permission.custom");
});
const { copy, isCopied } = useCopyFeedback();
function copyIdentity() {
  const lines = ["Session ID: " + props.sessionId];
  if (props.agentId) lines.push("Agent ID: " + props.agentId);
  void copy(lines.join("\n"), "identity");
}
function knownNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function quantity(value: unknown, unit: "ms" | "tokens" | "rate" = "ms"): string {
  const number = knownNumber(value);
  if (number === null) return t("chat.context.notProvidedShort");
  if (unit === "tokens") return formatTokens(number);
  if (unit === "rate") return formatStripRate(number) + " Tok/s";
  return number + " ms";
}
const contextUsed = computed(() => knownNumber(props.agent?.contextUsage?.used));
const contextWindow = computed(() => knownNumber(props.agent?.contextUsage?.window));
const percent = computed(() => contextUsed.value !== null && contextWindow.value !== null && contextWindow.value > 0
  ? Math.round(contextUsed.value / contextWindow.value * 100) : null);
const lastCall = computed(() => props.agent?.lastCall ?? null);
</script>

<style scoped>
.overview { font-size:var(--font-size-xs); color:var(--color-text-primary); font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
.identity,.call { display:grid; grid-template-columns:auto minmax(0,1fr); gap:var(--space-2-5) var(--space-5); margin:0; padding:var(--space-3) 0; line-height:1.6; }
.identity { border-bottom:1px solid var(--color-border-lighter); }
dt,.overview span,.notice { color:var(--color-text-secondary); }
dd { display:flex; margin:0; align-items:center; flex-wrap:wrap; gap:var(--space-1) var(--space-2); }
code { font:var(--font-size-caption)/1.6 var(--font-mono,monospace); }
button,summary { color:inherit; font:inherit; cursor:pointer; }
button { border:0; padding:0; background:none; }
.inline-action,.workspace,.mount-head,summary { display:flex; align-items:center; gap:var(--space-1-5); }
.inline-action { color:var(--color-text-secondary); margin-left:auto; font-size:var(--font-size-caption); }
.inline-action:hover,.policy,.notice button { color:var(--color-primary); }
.policy:hover { text-decoration:underline; }
.workspaces { display:grid; grid-template-columns:minmax(0,1fr); gap:var(--space-2); }
.cwd { margin-left:var(--space-5); font-size:var(--font-size-caption); }
.workspace { flex-wrap:wrap; }
.workspace b { font-weight:500; }
em { font-size:var(--font-size-caption); font-style:normal; padding:0 var(--space-1-5); border-radius:var(--radius-xs); color:var(--color-primary); background:color-mix(in srgb,var(--color-primary) 10%,transparent); }
.mount-head { margin:var(--space-4) 0 var(--space-2); }
.mount-head .caption,summary span { margin-left:auto; font-size:var(--font-size-caption); }
.notice { padding:var(--space-3) 0; }
.error { color:var(--color-danger); }
.metric { margin-top:var(--space-2); }
.metric + .metric { border-top:1px solid var(--color-border-lighter); }
summary { list-style:none; padding:var(--space-2-5) 0; }
summary::-webkit-details-marker { display:none; }
summary:hover { color:var(--color-primary); }
.chevron:first-child { margin-left:auto; }
details[open] .chevron { transform:rotate(90deg); }
.call { gap:var(--space-1) var(--space-4); padding-top:0; }
.call dd { justify-content:flex-end; }
</style>
