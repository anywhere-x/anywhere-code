<template>
  <div class="inventory">
    <details @toggle="builtinsOpen = ($event.target as HTMLDetailsElement).open">
      <summary><ChatIcon name="toolkit" />{{ $t('chat.mounts.builtins') }}
        <small>{{ inventory.builtins.length }}</small><small class="tail">{{ estimate('builtin_tools') }}</small>
        <ChatIcon class="chevron" name="arrow-right" />
      </summary>
      <div v-if="builtinsOpen && inventory.builtins.length" class="grid">
        <button v-for="tool in inventory.builtins" :key="tool.name" type="button" class="tile"
          aria-haspopup="dialog" @click="selected = { name: tool.name }">
          <strong>{{ tool.title || tool.name }}<ChatIcon name="open-detail" /></strong>
          <code v-if="tool.title && tool.title !== tool.name">{{ tool.name }}</code>
          <span>{{ tool.description || $t('chat.mcp.noDescription') }}</span>
        </button>
      </div>
      <p v-else-if="!inventory.builtins.length">{{ $t('chat.mounts.none') }}</p>
    </details>
    <details open>
      <summary><ChatIcon name="mcp" />{{ $t('chat.mounts.services') }}
        <small>{{ $t('chat.mounts.availability', { ok: available, total: inventory.mcps.length }) }}</small>
        <small class="tail">{{ estimate('mcp_tools') }}</small><ChatIcon class="chevron" name="arrow-right" />
      </summary>
      <div v-if="inventory.mcps.length" class="services">
        <details v-for="service in inventory.mcps" :key="sourceKey(service)"
          @toggle="loadOrigin($event, service)">
          <summary>
            <ChatIcon class="chevron" name="arrow-right" />
            <b>{{ service.name }}</b><code v-if="service.transport" class="transport">{{ service.transport.toUpperCase() }}</code>
            <small class="tail">{{ service.status === 'ok' ? $t('chat.mounts.toolCount', { n: service.tools.length }) : reason(service.reason) }}</small>
            <span class="state" :class="service.status">{{ statusLabel(service.status) }}</span>
          </summary>
          <div class="metadata">
            <span>{{ $t('chat.mcp.source') }} · {{ originLabel(service) }}</span>
            <span v-if="service.transport === 'stdio'">{{ $t('chat.mounts.perCall') }}</span>
            <span v-else-if="service.device">{{ $t('chat.mounts.device') }} · {{ service.device }}</span>
          </div>
          <div v-if="expanded.has(sourceKey(service)) && service.tools.length" class="grid">
            <button v-for="tool in service.tools" :key="tool.name" type="button" class="tile" aria-haspopup="dialog"
              @click="selected = { service: service.name, name: tool.name }">
              <strong>{{ tool.title?.trim() || tool.name }}<ChatIcon name="open-detail" /></strong>
              <code v-if="tool.title?.trim() && tool.title !== tool.name">{{ tool.name }}</code>
              <span>{{ tool.description || $t('chat.mcp.noDescription') }}</span>
            </button>
          </div>
          <p v-else-if="!service.tools.length">{{ service.status === 'ok' ? $t('chat.mounts.noTools') : $t('chat.mounts.noList') }}</p>
        </details>
      </div>
      <p v-else>{{ $t('chat.mounts.none') }}</p>
    </details>
    <details open>
      <summary><ChatIcon name="skill" />{{ $t('chat.mounts.skills') }}<small>{{ inventory.skills.length }}</small>
        <small class="tail">{{ estimate('skills') }}</small><ChatIcon class="chevron" name="arrow-right" />
      </summary>
      <div v-if="inventory.skills.length" class="grid skills">
        <button v-for="skill in inventory.skills" :key="skill.name" type="button" class="tile"
          aria-haspopup="dialog" @click="previewSkill(skill)">
          <strong>{{ skill.name }}<ChatIcon name="open-detail" /></strong>
          <code>{{ skillScope(skill) }}</code>
          <span>{{ skill.description || $t('chat.mcp.noDescription') }}</span>
        </button>
      </div>
      <p v-else>{{ $t('chat.mounts.none') }}</p>
    </details>
    <details v-if="inventory.is_main">
      <summary><ChatIcon name="subagent" />{{ $t('chat.mounts.subagents') }}<small>{{ inventory.subagents.length }}</small>
        <ChatIcon class="chevron tail" name="arrow-right" />
      </summary>
      <div v-if="inventory.subagents.length" class="grid">
        <div v-for="child in inventory.subagents" :key="child.name" class="tile">
          <strong>{{ child.label || child.name }}</strong><code v-if="child.label">{{ child.name }}</code>
          <span>{{ child.description }}</span>
        </div>
      </div>
      <p v-else>{{ $t('chat.mounts.none') }}</p>
    </details>
    <details>
      <summary><ChatIcon name="file" />{{ $t('chat.mounts.rules') }}<small>{{ inventory.rule_sections.length }}</small>
        <ChatIcon class="chevron tail" name="arrow-right" />
      </summary>
      <div v-for="section in inventory.rule_sections" :key="section.scope" class="rule">
        <b>{{ section.scope === 'project' ? $t('chat.mounts.project') : $t('chat.mounts.global') }}</b>
        <pre>{{ section.content }}</pre>
      </div>
      <p v-if="!inventory.rule_sections.length">{{ $t('chat.mounts.noRules') }}</p>
    </details>
    <ToolSchemaDialog v-if="tool" :tool="tool" :builtin="!selected?.service" :z-index="zIndex" @close="selected = null" />
    <ResourcePreviewDialog v-if="preview" visible :target="preview.target" :loading="preview.loading" :error="preview.error"
      :z-index="zIndex" @close="closePreview" @retry="previewSkill(preview.skill)" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import type { MountedService, MountedSkill, SessionMounts } from "../../../../contracts/session-mounts";
import { skillsApi, tools, type ContextTokenDistribution, type SkillCandidateItem } from "../../api";
import type { AgentStatusView } from "../../services/timeline/viewTypes";
import { hasMessage, t } from "../../composables/useLocale";
import { formatTokens } from "./contextWindowRing";
import { skillPreviewTarget, type ResourcePreviewTarget } from "../common/resourcePreview";
import ResourcePreviewDialog from "../common/ResourcePreviewDialog.vue";
import ToolSchemaDialog from "./ToolSchemaDialog.vue";
import ChatIcon from "./ChatIcon.vue";

const props = defineProps<{ inventory: SessionMounts; workspace: AgentStatusView["workspace"];
  sessionId: string; distribution: ContextTokenDistribution | null; zIndex: number }>();
const available = computed(() => props.inventory.mcps.filter(s => s.status === "ok").length);
const builtinsOpen = ref(false);
const expanded = ref(new Set<string>());
const selected = ref<{ service?: string; name: string } | null>(null);
const tool = computed(() => {
  const choice = selected.value;
  if (!choice) return;
  const list = choice.service ? props.inventory.mcps.find(s => s.name === choice.service)?.tools : props.inventory.builtins;
  return list?.find(item => item.name === choice.name);
});
watch(tool, value => { if (!value) selected.value = null; });
function estimate(kind: string) {
  const count = props.distribution?.parts.find(part => part.kind === kind)?.tokens_estimated;
  return count == null ? "" : "≈ " + formatTokens(count) + " tok";
}
function statusLabel(status: MountedService["status"]) {
  return status === "ok" ? t("chat.mounts.available") : status === "failed" ? t("chat.mounts.failed") : t("chat.mounts.unconfirmed");
}
function reason(code: string | null) {
  if (!code) return "";
  const key = "view.notice.mcpReason." + code;
  return hasMessage(key) ? t(key) : code;
}

// Catalogue lookups annotate the committed inventory only. They never probe a
// service, append a tool, replace a schema or change an availability decision.
const origins = ref(new Map<string, string>());
function sourceKey(service: MountedService) { return JSON.stringify([props.sessionId, active.value?.id, service.name, service.transport]); }
async function loadOrigin(event: Event, service: MountedService) {
  const key = sourceKey(service);
  if (!(event.target as HTMLDetailsElement).open) {
    expanded.value.delete(key);
    return;
  }
  expanded.value.add(key);
  if (origins.value.has(key) && origins.value.get(key) !== "unknown") return;
  origins.value.set(key, "loading");
  try {
    const item = await tools.detail(service.name, undefined, props.sessionId);
    const kind = item.source_kind === "builtin" ? "builtin" : item.scope === "session" ? "sessionScope" : item.scope;
    origins.value.set(key, item.name === service.name && item.config.transport === service.transport && kind ? kind : "unknown");
  } catch { origins.value.set(key, "unknown"); }
}
function originLabel(service: MountedService) {
  const kind = origins.value.get(sourceKey(service));
  return kind && kind !== "loading" ? t("chat.mounts." + kind) : t("chat.context.loading");
}

const active = computed(() => props.workspace?.spaces.find(s => s.id === props.workspace?.id));
const candidates = shallowRef<SkillCandidateItem[]>([]);
type Preview = { skill: MountedSkill; target?: ResourcePreviewTarget; loading?: boolean; error?: string };
const preview = shallowRef<Preview>();
let request: AbortController | undefined;
function closePreview() { request?.abort(); preview.value = undefined; }
function match(items: SkillCandidateItem[], skill: MountedSkill) {
  return items.find(item => item.name === skill.name && item.location.deviceId === skill.device && item.location.path === skill.path);
}
function skillScope(skill: MountedSkill) {
  const current = match(candidates.value, skill);
  if (!current) return skill.device || t("chat.mounts.unknown");
  return current.source === "builtin" ? t("chat.mounts.builtin") : t("chat.mounts." + current.scope);
}
async function candidatesForWorkspace(signal: AbortSignal) {
  const space = active.value;
  if (!space?.device || !(space.root || space.cwd)) return [];
  return (await skillsApi.listForProject(space.root || space.cwd, space.device, signal)).items;
}
const binding = computed(() => JSON.stringify([props.sessionId, active.value, props.inventory.skills.map(s => [s.name,s.device,s.path])]));
watch(binding, (_, __, cleanup) => {
  closePreview();
  candidates.value = [];
  const controller = new AbortController();
  cleanup(() => { controller.abort(); request?.abort(); });
  if (props.inventory.skills.length) {
    void candidatesForWorkspace(controller.signal).then(items => {
      if (!controller.signal.aborted) candidates.value = items;
    }).catch(() => { /* Source labels are optional. Opening a preview retries the authorized read. */ });
  }
}, { immediate: true });
async function previewSkill(skill: MountedSkill) {
  request?.abort();
  const controller = request = new AbortController();
  const pending = { skill, loading: true };
  preview.value = pending;
  try {
    const items = await candidatesForWorkspace(controller.signal);
    if (controller.signal.aborted || preview.value !== pending) return;
    candidates.value = items;
    const item = match(items, skill);
    preview.value = item ? { skill, target: skillPreviewTarget(item) } : { skill, error: t("chat.reference.skillUnavailable") };
  } catch (error) {
    if (controller.signal.aborted || preview.value !== pending) return;
    preview.value = { skill, error: t("chat.reference.previewFailed", { message: String(error) }) };
  }
}
</script>

<style scoped>
.inventory { border:1px solid var(--color-border-light); border-radius:var(--radius-medium); overflow:hidden; container-type:inline-size; }
.inventory > details + details { border-top:1px solid var(--color-border-lighter); }
summary { display:flex; align-items:center; gap:var(--space-2); padding:var(--space-2-5) var(--space-3); cursor:pointer; list-style:none; font-weight:500; }
summary::-webkit-details-marker { display:none; }
summary:hover { background:var(--color-bg-secondary); }
summary .chat-icon { font-size:var(--font-size-sm); color:var(--color-text-secondary); }
details[open] > summary > .chevron { transform:rotate(90deg); }
small,.metadata,.tile span,.tile code,p { color:var(--color-text-secondary); font-size:var(--font-size-caption); font-weight:400; }
.tail { margin-left:auto; }
.services { padding:0 var(--space-3) var(--space-2) var(--space-4); }
.services summary { padding:var(--space-2); border-radius:var(--radius-small); }
.services summary b { font-weight:500; }
.services summary small { max-width:50%; text-align:right; }
.transport { background:var(--color-bg-tertiary); padding:var(--space-0-5) var(--space-1-5); font:var(--font-size-caption)/1.4 var(--font-mono,monospace); border-radius:var(--radius-xs); color:var(--color-text-secondary); }
.state { display:flex; align-items:center; gap:var(--space-1-5); flex:none; font-size:var(--font-size-caption); justify-content:flex-end; min-width:var(--size-14); color:var(--color-text-secondary); }
.state::before { content:""; width:var(--size-1-5); height:var(--size-1-5); background:currentColor; border-radius:50%; }
.state.ok { color:var(--color-success-dark); }
.state.failed { color:var(--color-warning-dark); }
.metadata { display:flex; flex-wrap:wrap; gap:var(--space-2); padding:0 var(--space-2) var(--space-2) var(--space-7); }
.grid { display:grid; gap:var(--space-2); grid-template-columns:repeat(2,minmax(0,1fr)); padding:var(--space-1) var(--space-3) var(--space-3); }
.services .grid { padding-inline:var(--space-2); }
.skills { grid-template-columns:repeat(3,minmax(0,1fr)); }
.tile { display:flex; flex-direction:column; gap:var(--space-1); min-width:0; padding:var(--space-3); background:var(--color-bg-secondary); border:1px solid var(--color-border-lighter); border-radius:var(--radius-medium); text-align:left; color:inherit; font:inherit; line-height:1.5; word-break:break-word; }
button.tile { cursor:pointer; }
button.tile:hover,button.tile:focus-visible { border-color:var(--color-border); background:var(--color-bg-tertiary); }
.tile strong { display:flex; justify-content:space-between; align-items:center; gap:var(--space-1); width:100%; font-weight:600; }
.tile .chat-icon { font-size:var(--font-size-sm); color:var(--color-text-tertiary); transform:rotate(-45deg); }
.tile span { display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; margin-top:var(--space-1); }
p,.rule { margin:0; padding:0 var(--space-4) var(--space-3); }
pre { white-space:pre-wrap; font:inherit; line-height:1.6; }
@container(max-width:550px) { .skills { grid-template-columns:repeat(2,minmax(0,1fr)); } }
@container(max-width:420px) {
  .grid { grid-template-columns:1fr; }
  .services { padding-inline:var(--space-1); }
  .inventory > details > summary small.tail { display:none; }
  .inventory > details > summary .chevron { margin-left:auto; }
  .services summary { flex-wrap:wrap; }
  .services summary small { order:1; flex-basis:100%; margin-left:var(--space-5); max-width:none; text-align:left; }
  .state { margin-left:auto; }
}
</style>
