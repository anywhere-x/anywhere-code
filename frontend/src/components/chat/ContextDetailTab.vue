<template>
  <!-- Context details: the top shows the system prompt's key metrics (click to read the full text) and below it a
       per-entry summary of the model context — one entry per row with the estimated size at the row end; clicking any
       row opens the full text. -->
  <div class="ctx-detail">
    <div v-if="loading" class="ctx-loading">{{ $t('chat.context.loading') }}</div>
    <div v-else-if="error || renderError" class="ctx-error">
      <el-icon><CircleCloseFilled /></el-icon>
      <span>{{ error || renderError }}</span>
    </div>
    <template v-else>
      <!-- ===== System prompt: metrics only, with the full text and tool list in the popover ===== -->
      <section class="ctx-section">
        <div v-if="promptAvailable" class="prompt-card" role="button" tabindex="0" :aria-label="$t('chat.context.viewSystemPrompt')" @click="openPrompt()" @keydown.enter="openPrompt()">
          <div class="prompt-head">
            <span class="prompt-title">{{ $t('chat.context.systemPrompt') }}</span>
            <span class="prompt-sub">{{ promptSub }}</span>
            <ChatIcon name="arrow-right" class="link-btn" />
          </div>
          <div class="prompt-metrics">
            <span
              v-for="metric in promptMetrics"
              :key="metric.label + metric.value"
              class="tag"
              :title="metric.title"
            >
              <em class="tag-label">{{ metric.label }}</em>{{ metric.value }}
            </span>
          </div>
        </div>
        <div v-else class="prompt-missing" role="button" tabindex="0" @click="openPrompt()" @keydown.enter="openPrompt()">
          {{ $t('chat.context.noSystemPrompt') }}
        </div>
      </section>

      <!-- ===== Context messages: one per row ===== -->
      <section class="ctx-section">
        <header class="sec-head" :title="wire?.note" :aria-description="wire?.note">
          <span class="sec-title">{{ $t('chat.context.messages') }}</span>
          <span class="sec-rule" />
          <span class="sec-note">
            {{ $t('chat.context.cardSummary', { cards: rows.length, entries: itemCount }) }}
          </span>
        </header>

        <div v-if="detail?.interrupted" class="ctx-interrupted">
          {{ $t('chat.context.interruptedHint') }}
        </div>

        <ol v-if="rows.length" class="msg-list">
          <li
            v-for="row in rows"
            :key="row.key"
            class="msg"
            role="button" tabindex="0"
            :aria-label="$t('chat.context.rowAria', { title: row.title, n: row.entries.length })"
            @keydown.enter="openMessage(row)"
            :class="{ 'is-failed': row.failed }"
            :title="row.title"
            @click="openMessage(row)"
          >
            <!-- Row 1: seq + role + (reminder sub-kind / tool name) + metric labels + estimated size -->
            <div class="line">
              <span class="msg-seq">{{ row.index }}</span>
              <span class="msg-role" :class="`role-tag-${row.role.tone}`">{{ row.role.label }}</span>
              <span v-if="row.kindLabel" class="msg-kind">{{ row.kindLabel }}</span>
              <!-- Non-model rows: the body is on this row (empty slots are not rendered); a model row's body is on the next row -->
              <span
                v-if="row.text && !row.isAssistant"
                class="msg-text"
                :class="{ 'is-mono': row.textMono }"
              >{{ row.text }}</span>
              <span v-if="row.hasImage" class="tag is-tool" :title="$t('chat.context.imageTitle')">{{ $t('chat.context.hasImage') }}</span>
              <span v-if="row.tags.length" class="tags">
                <span
                  v-for="tag in row.tags"
                  :key="tag.text"
                  class="tag"
                  :class="tag.tone ? `is-${tag.tone}` : ''"
                >{{ tag.text }}</span>
              </span>
              <span class="msg-size" :title="row.tokensNote">
                ≈ {{ row.size }} tok
              </span>
            </div>

            <!-- Row 2 (model): output content (an empty answer is not rendered) -->
            <div v-if="row.isAssistant && row.text" class="line is-sub">
              <span class="msg-text">{{ row.text }}</span>
            </div>

            <!-- Row 3 (model): tool calls -->
            <div v-if="row.isAssistant && row.tools.length" class="line is-sub">
              <span class="sub-label">{{ $t('chat.role.tool') }}</span>
              <span class="tags">
                <span v-for="(tool, toolIdx) in row.tools" :key="tool.callId || `${tool.name}-${toolIdx}`" class="tag is-tool">
                  {{ tool.name }}<span v-if="tool.dangling" class="tag-flag">{{ $t('chat.context.unclosed') }}</span>
                </span>
              </span>
            </div>
          </li>
        </ol>
        <div v-else class="ctx-empty">{{ $t('chat.context.emptyMessages') }}</div>
      </section>
    </template>
  </div>

  <!-- ===== System prompt popover: per-chapter cards / full concatenation / tool list ===== -->
  <el-dialog
    v-model="promptVisible"
    :title="$t('chat.context.systemPrompt')"
    width="var(--size-215)"
    append-to-body
    destroy-on-close
    :z-index="dialogZ"
    body-class="ctx-dialog-body is-fixed-bar"
  >
    <div class="dlg-shell">
      <div class="dlg-bar">
        <div class="sp-bar">
          <span class="mode-switch" role="tablist" :aria-label="$t('chat.context.promptShape')">
            <button
              type="button"
              role="tab"
              class="mode-btn"
              :class="{ 'is-active': promptMode === 'cards' }"
              :aria-selected="promptMode === 'cards'"
              @click="promptMode = 'cards'"
            >{{ $t('chat.context.shapeCards') }}</button>
            <button
              type="button"
              role="tab"
              class="mode-btn"
              :class="{ 'is-active': promptMode === 'raw' }"
              :aria-selected="promptMode === 'raw'"
              @click="promptMode = 'raw'"
            >{{ $t('chat.context.shapeRaw') }}</button>
            <button
              type="button"
              role="tab"
              class="mode-btn"
              :class="{ 'is-active': promptMode === 'tools' }"
              :aria-selected="promptMode === 'tools'"
              @click="promptMode = 'tools'"
            >{{ $t('chat.context.shapeTools') }}</button>
          </span>
          <span class="sp-note">
            <template v-if="promptMode === 'tools'">
              {{ $t('chat.context.toolsSummary', { count: wireTools.length, tokens: toolTokens, provider: wireProviderLabel }) }}
            </template>
            <template v-else>
              {{ $t('chat.context.promptSummary', { sections: promptSections.length, chars: promptChars, tokens: promptTokens }) }}
            </template>
          </span>
        </div>
      </div>
      <div class="dlg-scroll">
        <!-- Per-chapter cards: one row per chapter, click to read the content (collapsed by default) -->
        <div v-if="promptMode === 'cards'" class="sp-cards">
          <section v-for="section in promptSections" :key="section.id" class="sp-card">
            <button type="button" class="sp-card-head" @click="toggleSection(section.id)">
              <ChatIcon
                name="arrow-right"
                class="chevron"
                :class="{ expanded: expandedSections.has(section.id) }"
              />
              <span class="sp-card-title">{{ sectionSourceLabel(section) }}</span>
              <span class="sp-card-meta">
                {{ $t('chat.context.charsWithTokens', { chars: section.chars, tokens: formatTokens(section.estimated_tokens) }) }}
              </span>
            </button>
            <pre v-if="expandedSections.has(section.id)" class="sp-card-body">{{ section.content }}</pre>
          </section>
        </div>
        <!-- Tool list: the tools definition from the wire projection (the list the model actually receives), as cards -->
        <div v-else-if="promptMode === 'tools'" class="tool-cards">
          <section v-for="tool in wireTools" :key="tool.key" class="tool-card">
            <button type="button" class="tool-card-head" @click="toggleTool(tool.key)">
              <ChatIcon
                name="arrow-right"
                class="chevron"
                :class="{ expanded: expandedTools.has(tool.key) }"
              />
              <code class="tool-card-name">{{ tool.name }}</code>
              <span v-if="tool.source" class="tool-card-source">{{ tool.source }}</span>
              <span class="tool-card-meta">{{ tool.meta }}</span>
            </button>
            <pre v-if="expandedTools.has(tool.key)" class="tool-card-body">{{ tool.detail }}</pre>
          </section>
        </div>
        <pre v-else class="sp-raw">{{ promptText }}</pre>
      </div>
    </div>
  </el-dialog>

  <el-dialog v-model="messageVisible" :title="activeRow?.title || $t('chat.context.cardFallbackTitle')" width="var(--size-215)" append-to-body destroy-on-close :z-index="dialogZ" body-class="ctx-dialog-body is-fixed-bar">
    <div class="dlg-shell">
      <div v-if="!activeRow" class="ctx-empty">{{ $t('chat.context.cardGone') }}</div>
      <template v-else>
        <div class="dlg-bar"><div class="dlg-metrics">
          <span class="msg-role" :class="`role-tag-${activeRow.role.tone}`">{{ activeRow.role.label }}</span>
          <span v-if="activeRow.isAssistant && activeRow.sources[0]?.model" class="tag">{{ activeRow.sources[0].model }}</span>
          <span v-for="tag in activeRow.tags" :key="tag.text" class="tag">{{ tag.text }}</span>
          <span class="tag" :title="activeRow.tokensNote">{{ $t('chat.context.sizeApprox', { size: activeRow.size }) }}</span>
        </div></div>
        <div class="dlg-scroll">
          <ContextModelEntry v-for="entry in activeRow.entries" :key="entry.id" :entry="entry" />
          <div v-if="!activeRow.entries.length" class="ctx-empty">{{ activeRow.card.reason || $t('chat.context.noEntries') }}</div>
          <div v-if="activeRow.card.media.length" class="ctx-attachments">
            <figure v-for="(media, index) in activeRow.card.media" :key="index" class="ctx-attachment">
              <img v-if="previewableImage(media)" :src="imageUrl(media)" :alt="media.filename" loading="lazy" />
              <figcaption>{{ media.filename }} · {{ mediaLabel(media.status) }}<template v-if="media.size !== null"> · {{ $t('chat.context.bytes', { n: media.size }) }}</template></figcaption>
            </figure>
          </div>
          <details class="wire-raw"><summary>{{ $t('chat.context.rawSources', { n: activeRow.sources.length }) }}</summary>
            <section v-for="source in activeRow.sources" :key="source.id"><code>{{ source.id }}</code><pre class="text-block is-mono">{{ formatPrettyJson(source) }}</pre></section>
          </details>
        </div>
      </template>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { parseDeviceFileUri } from "@anywhere-x/engine-sdk/browser";
import { computed, ref } from "vue";
import { CircleCloseFilled } from "../../icons/element";
import type { ContextDetailData, ContextMedia } from "../../api";
import ChatIcon from "./ChatIcon.vue";
import ContextModelEntry from "./ContextModelEntry.vue";
import { cardEntries, cardRole, cardSources, flattenLine, formatDetailTokens, formatDuration, formatPrettyJson, reminderKindLabel, sectionSourceLabel, wireRequestTools, assistantMetricGroups } from "./contextDetailView";
import { locale, t } from "../../composables/useLocale";

const props = defineProps<{loading: boolean; error: string; detail: ContextDetailData | null; zIndex?: number}>();
const dialogZ = computed(() => (props.zIndex ?? 2000) + 100);
const wire = computed(() => props.detail?.wire ?? null);
const prepared = computed(() => {
  try {
    const detail = props.detail;
    const projection = wire.value;
    if (!detail || !projection) return {rows: [], error: ""};
    if (!Array.isArray(projection.cards)) return {rows: [], error: t("chat.context.projectionMissingCards")};
    if (!Array.isArray(projection.system_sections) || typeof projection.system_tokens_estimated !== "number" || projection.cards.some(card => typeof card.preview !== "string" || typeof card.tokens_estimated !== "number" || card.entries.some(entry => !Array.isArray(entry.blocks) || typeof entry.tokens_estimated !== "number"))) return {rows:[],error:t("chat.context.projectionIncomplete")};
    const done = new Set(detail.items.filter(item => item.role === "tool").map(item => item.tool_call_id));
    const rows = projection.cards.map((card, index) => {
      const sources = cardSources(card, detail);
      const source = sources[0];
      const role = cardRole(card);
      const entries = cardEntries(card, projection);
      const isAssistant = card.kind === "assistant";
      const title = source?.tool_name ? t("chat.context.toolResultTitle", { tool: source.tool_name }) : role.label;
      const tags: Array<{text: string; tone?: string}> = [];
      if (isAssistant && source) for (const group of assistantMetricGroups(source)) {
        for (const metric of group.items) tags.push({text: `${metric.label} ${metric.value}`});
      }
      if (card.kind === "tool" && source) {
        const outcomes: Record<string,string> = {completed:t("chat.context.outcomeCompleted"),failed:t("chat.context.outcomeFailed"),denied:t("chat.context.outcomeDenied"),interrupted:t("chat.context.outcomeInterrupted")};
        if (source.outcome) tags.push({text:outcomes[source.outcome] || source.outcome,tone:source.is_error?"error":"ok"});
        const duration = formatDuration(source.execution_time_ms);
        if (duration) tags.push({text:t("chat.context.elapsed", { time: duration })});
      }
      if (entries.length > 1) tags.push({text:t("chat.context.entryCount", { n: entries.length })});
      if (card.status !== "emitted") tags.push({text:card.status === "overridden" ? t("chat.context.statusOverridden") : t("chat.context.statusNotEmitted")});
      if (card.media.some(media => media.status === "unsupported")) tags.push({text:t("chat.context.mediaUnsupportedTag")});
      if (card.media.some(media => media.status === "read_failed")) tags.push({text:t("chat.context.mediaReadFailedTag"),tone:"error"});
      return {card,sources,entries,role,title,tags,key:card.id,index:index+1,isAssistant,
        kindLabel:card.kind === "tool" ? source?.tool_name : card.kind === "system-reminder" ? reminderKindLabel(source?.kind) : "",
        text:flattenLine(card.preview),textMono:card.kind === "tool",hasImage:card.media.some(media=>media.status === "included"),
        tools:card.status === "emitted" ? (source?.tool_calls || []).map(call=>({name:call.name,callId:call.id,dangling:!done.has(call.id)})) : [],
        failed:source?.is_error === true,sizeTokens:card.tokens_estimated,size:formatDetailTokens(card.tokens_estimated),
        tokensNote:[...new Set(entries.map(entry=>entry.tokens_note))].join("；")};
    });
    return {rows,error:""};
  } catch (error) {return {rows:[],error:error instanceof Error ? error.message : t("chat.context.projectionUnavailable")};}
});
const renderError = computed(()=>prepared.value.error);
const rows = computed(()=>prepared.value.rows.filter(row=>row.card.kind !== "system").map((row,index)=>({...row,index:index+1})));
const itemCount = computed(()=>rows.value.reduce((sum,row)=>sum+row.entries.length,0));
const promptVisible = ref(false);
const promptMode = ref<"cards"|"raw"|"tools">("cards");
const expandedSections = ref<Set<string>>(new Set());
const promptSections = computed(()=>wire.value?.system_sections || []);
const promptAvailable = computed(()=>promptSections.value.length>0);
const promptText = computed(()=>promptSections.value.map(section=>section.content).join("\n\n"));
const promptChars = computed(()=>promptText.value.length.toLocaleString("en-US"));
const promptTokens = computed(()=>formatDetailTokens(wire.value?.system_tokens_estimated || 0));
const toolTokens = computed(()=>formatDetailTokens(wire.value?.tool_tokens_estimated || 0));
const promptSub = computed(()=>[...new Set(promptSections.value.map(section=>sectionSourceLabel(section)))].join(" · "));
const promptMetrics = computed(()=>[
  {label:t("chat.context.metricSystemPrompt"),value:`≈ ${promptTokens.value} tok`,title:t("chat.context.metricSystemPromptNote")},
  {label:t("chat.context.metricTools"),value:`≈ ${toolTokens.value} tok`,title:wire.value?.tool_tokens_note},
  {label:t("chat.context.metricSections"),value:String(promptSections.value.length)},
]);
function openPrompt(mode:"cards"|"raw"|"tools"="cards"):void {promptMode.value=mode;expandedSections.value=new Set();promptVisible.value=true;}
function toggleSection(id:string):void {const next=new Set(expandedSections.value);if(next.has(id))next.delete(id);else next.add(id);expandedSections.value=next;}
function formatTokens(value:number|undefined):string {return formatDetailTokens(value || 0);}
interface WireToolCard {
  key: string;
  /**Declared name (the name the model sees and calls). */
  name: string;
  /**Source label: the server name split out of mcp__<source>__; empty for built-in tools. */
  source: string;
  /**One line of meta: parameter count + estimated size. */
  meta: string;
  /**Full definition once expanded (JSON). */
  detail: string;
}

const PROVIDER_LABELS: Record<string, string> = {
  "openai-chat": "OpenAI Chat",
  "anthropic-messages": "Anthropic Messages",
  "openai-responses": "OpenAI Responses",
};

const wireProviderLabel = computed(
  () => PROVIDER_LABELS[wire.value?.provider || ""] || wire.value?.provider || t("chat.context.unknownProvider"),
);

/**The protocol name of a wire tools entry (openai-chat nests it in function, the rest keep it top-level). */
function wireToolName(tool: Record<string, unknown>): string {
  const fn = tool.function;
  if (fn && typeof fn === "object" && typeof (fn as Record<string, unknown>).name === "string") {
    return (fn as Record<string, unknown>).name as string;
  }
  return typeof tool.name === "string" ? tool.name : t("chat.context.unnamedTool");
}

const wireTools = computed<WireToolCard[]>(() => {
  const tools = wireRequestTools(wire.value);
  return tools.map((tool, index) => {
    const name = wireToolName(tool);
    const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
    let paramCount = 0;
    const schema = (tool.parameters ?? (tool as Record<string, unknown>).input_schema) as
      | Record<string, unknown>
      | undefined;
    if (schema && typeof schema === "object" && Array.isArray(schema.properties)) {
      paramCount = Object.keys(schema.properties as unknown as Record<string, unknown>).length;
    }
    let detail = "";
    try {
      detail = JSON.stringify(tool, null, 2);
    } catch {
      detail = String(tool);
    }
    return {
      key: `tool-${index}-${name}`,
      name,
      source: mcp ? `MCP · ${mcp[1]}` : "",
      meta: t("chat.context.toolMeta", { count: paramCount, tokens: formatDetailTokens(Math.ceil(detail.length / 4)) }),
      detail,
    };
  });
});

const expandedTools = ref<Set<string>>(new Set());

function toggleTool(key: string): void {
  const next = new Set(expandedTools.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  expandedTools.value = next;
}


const messageVisible = ref(false);
const activeCardId = ref<string|null>(null);
const activeRow = computed(()=>prepared.value.rows.find(row=>row.card.id===activeCardId.value) ?? null);
function openMessage(row:{card:{id:string}}):void {activeCardId.value=row.card.id;messageVisible.value=true;}
function mediaLabel(status: ContextMedia["status"]): string {
  const labels: Record<ContextMedia["status"], string> = {
    included: t("chat.context.mediaIncluded"),
    unsupported: t("chat.context.mediaUnsupported"),
    omitted: locale.value === "zh-CN"
      ? "模型支持此媒体。请求预览仅保留引用，未从设备读取附件数据。"
      : "The model supports this media. The request preview keeps the reference without reading the attachment bytes from the device.",
    read_failed: t("chat.context.mediaReadFailed"),
  };
  return Object.hasOwn(labels, status) ? labels[status] : t("chat.role.unknown");
}
/**
 * Which declared media statuses may load a preview image.
 *
 * `included`: the engine read the bytes for the request preview. `omitted`: the model supports the media, the engine
 * declares the reference (device_id + path) and did not read the bytes *for the request preview*; the product can still
 * read that file for display. `unsupported`, `read_failed` and an unknown status are not a previewable declaration, so
 * they keep their caption only. The decision is made from the engine's declared `status` field, never from the filename,
 * the size or whether a read happens to succeed.
 */
function previewableImage(media: ContextMedia): boolean {
  return media.mime_type.startsWith("image/") && (media.status === "included" || media.status === "omitted");
}
function imageUrl(media: ContextMedia): string | undefined {
  const location = media.uri == null ? { device: media.device_id, path: media.path } : parseDeviceFileUri(media.uri);
  return location ? `/api/files/get?${new URLSearchParams({ deviceId: location.device, path: location.path })}` : undefined;
}
</script>

<style scoped>
.ctx-detail {
  padding: 0 var(--space-0-5) var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-2-5);
}

.ctx-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-0-5);
}
.sec-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 0 var(--space-1-5) var(--space-1);
}
.sec-title {
  flex: none;
  font-size: var(--font-size-xs);
  font-weight: 600;
  color: var(--color-text-primary);
}
.sec-rule {
  flex: 1;
  height: var(--size-0-25);
  background: var(--color-border-lighter);
}
.sec-note {
  flex: none;
  color: var(--color-text-tertiary);
  font: 0.625rem var(--font-mono);
  font-variant-numeric: tabular-nums;
}

/* ===== System prompt metric card ===== */
.prompt-card {
  margin: 0 var(--space-1-5);
  padding: var(--space-2) var(--space-2-5);
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-sm);
  background: var(--color-bg-secondary);
  display: flex;
  flex-direction: column;
  gap: var(--space-1-5);
}
.prompt-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
}
.prompt-title {
  flex: none;
  font-size: var(--font-size-xs);
  font-weight: 600;
  color: var(--color-text-primary);
}
.prompt-sub {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-tertiary);
  font-size: 0.65625rem;
}
.link-btn {
  flex: none;
  margin-left: auto;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-primary);
  font-size: var(--font-size-caption);
  cursor: pointer;
}
.link-btn:hover { text-decoration: underline; }
.prompt-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1-25);
}
.prompt-note {
  color: var(--color-text-tertiary);
  font-size: 0.65625rem;
  line-height: 1.5;
}
.prompt-missing {
  display: flex;
  align-items: center;
  gap: var(--space-2-5);
  margin: 0 var(--space-1-5);
  padding: var(--space-1-5) var(--space-2-5);
  border-radius: var(--radius-compact);
  background: var(--color-bg-tertiary);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-caption);
}
.prompt-missing .link-btn { margin-left: auto; }

/* Metric/status labels: shared by the list and the popover */
.tag {
  display: inline-flex;
  align-items: baseline;
  gap: var(--space-0-5);
  padding: 0 var(--space-1-5);
  border-radius: var(--radius-xs);
  background: var(--color-bg-tertiary);
  color: var(--color-text-secondary);
  font: 0.625rem/1.7 var(--font-mono);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tag-label {
  font-style: normal;
  color: var(--color-text-tertiary);
}
.tag.is-ok { color: var(--color-success-dark); }
.tag.is-error { color: var(--color-danger); }
.tag.is-tool { color: var(--color-warning-dark); }
.tag-flag {
  margin-left: var(--space-1);
  color: var(--color-danger);
}

/* ===== Message list: one entry per row ===== */
.msg-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}
.msg {
  display: flex;
  flex-direction: column;
  gap: var(--space-0-5);
  padding: var(--space-1-25) var(--space-1-5);
  border-bottom: 1px solid var(--color-border-lighter);
  cursor: pointer;
  user-select: none;
}
.msg:last-child { border-bottom: 0; }
.msg:hover { background: var(--color-bg-hover); }

.line {
  display: flex;
  align-items: baseline;
  gap: var(--space-1-75);
  min-width: 0;
}
.msg-seq {
  flex: none;
  width: var(--size-4);
  color: var(--color-text-placeholder);
  font: 0.625rem var(--font-mono);
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.msg-role {
  flex: none;
  padding: 0 var(--space-1-25);
  border-radius: var(--radius-xs);
  font-size: var(--font-size-xxs);
  font-weight: 600;
  line-height: 1.8;
  white-space: nowrap;
}
.msg-kind {
  flex: none;
  color: var(--color-text-secondary);
  font-size: 0.65625rem;
}
.tags {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  min-width: 0;
}
.msg-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-primary);
  font-size: var(--font-size-xs);
}
.msg-text.is-mono {
  color: var(--color-text-secondary);
  font: 0.6875rem var(--font-mono);
}
.msg-size {
  flex: none;
  margin-left: auto;
  color: var(--color-text-placeholder);
  font: 0.625rem var(--font-mono);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.line.is-sub { padding-left: var(--space-5-75); }
.sub-label {
  flex: none;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xxs);
}
.msg.is-failed .msg-text.is-mono { color: var(--color-danger); }

.role-tag-system { background: rgba(59, 130, 246, 0.12); color: var(--color-info); }
.role-tag-user { background: color-mix(in srgb, var(--color-primary) 12%, transparent); color: var(--color-primary); }
.role-tag-assistant { background: rgba(34, 197, 94, 0.12); color: var(--color-success); }
.role-tag-tool { background: rgba(245, 158, 11, 0.12); color: var(--color-warning); }
.role-tag-notice { background: rgba(14, 165, 233, 0.12); color: #0284c7; }
.role-tag-unknown { background: rgba(110, 104, 96, 0.12); color: var(--color-text-secondary); }

/* Interruption marker */
.ctx-interrupted {
  display: flex;
  align-items: center;
  margin: var(--space-0-5) var(--space-1-5) var(--space-1);
  padding: var(--space-0-5) 0 var(--space-0-5) var(--space-2);
  border-left: 2px solid var(--color-danger);
  color: var(--color-danger);
  font-size: var(--font-size-caption);
}

/* Wire role label (a light hint showing the wire-side role in the popover's metric row) */
.msg-wire-role {
  flex: none;
  color: var(--color-text-placeholder);
  font: 0.59375rem var(--font-mono);
  white-space: nowrap;
}

/* ===== Tool list card ===== */
.tool-cards {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.tool-card {
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-control);
  overflow: hidden;
}
.tool-card-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  width: 100%;
  padding: var(--space-1-25) var(--space-2-5);
  border: 0;
  background: transparent;
  text-align: left;
  font: inherit;
  cursor: pointer;
  user-select: none;
}
.tool-card-head:hover { background: var(--color-bg-hover); }
.tool-card .chevron {
  flex: none;
  width: var(--size-2-5);
  height: var(--size-2-5);
  align-self: center;
  color: var(--color-text-tertiary);
  transition: transform 0.2s ease;
}
.tool-card .chevron.expanded { transform: rotate(90deg); }
.tool-card-name {
  flex: none;
  max-width: 46%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-primary);
  font: 0.6875rem var(--font-mono);
}
.tool-card-source {
  flex: none;
  padding: 0 var(--space-1-25);
  border-radius: var(--radius-xs);
  background: color-mix(in srgb, var(--color-primary) 10%, transparent);
  color: var(--color-primary);
  font-size: 0.59375rem;
  line-height: 1.7;
  white-space: nowrap;
}
.tool-card-meta {
  flex: none;
  margin-left: auto;
  color: var(--color-text-tertiary);
  font: 0.625rem var(--font-mono);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tool-card-body {
  margin: 0;
  padding: var(--space-1-5) var(--space-2-5) var(--space-2-5);
  border-top: 1px solid var(--color-border-lighter);
  color: var(--color-text-primary);
  font: 0.6875rem/1.6 var(--font-mono);
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}

/* Raw wire block inside the popover */
.wire-raw {
  margin-top: var(--space-2-5);
  padding-top: var(--space-2);
  border-top: 1px dashed var(--color-border-light);
}
.wire-raw-note {
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xxs);
}

/* ===== Popover shell (shared by both popovers) ===== */
.dlg-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.dlg-bar { flex: none; padding-bottom: var(--space-2); }
.dlg-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: var(--space-1);
}
.dlg-metrics {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-1-25);
}
.dlg-kind {
  color: var(--color-text-secondary);
  font-size: var(--font-size-caption);
}

/* System prompt popover: mode switch */
.sp-bar {
  display: flex;
  align-items: center;
  gap: var(--space-2-5);
}
.mode-switch {
  display: inline-flex;
  flex: none;
  gap: var(--space-0-5);
  padding: var(--space-0-5);
  border-radius: var(--radius-control);
  background: var(--color-bg-tertiary);
}
.mode-btn {
  padding: var(--space-0-25) var(--space-2-5);
  border: 0;
  border-radius: var(--radius-subtle);
  background: transparent;
  color: var(--color-text-tertiary);
  font: inherit;
  font-size: var(--font-size-caption);
  line-height: 1.6;
  cursor: pointer;
}
.mode-btn:hover { color: var(--color-text-secondary); }
.mode-btn.is-active {
  background: var(--color-bg-primary);
  color: var(--color-text-primary);
  font-weight: 500;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
}
.sp-note {
  color: var(--color-text-tertiary);
  font: 0.65625rem var(--font-mono);
  font-variant-numeric: tabular-nums;
}

/* Per-chapter card */
.sp-cards {
  display: flex;
  flex-direction: column;
  gap: var(--space-1-5);
}
.sp-card {
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-control);
  overflow: hidden;
}
.sp-card-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  width: 100%;
  padding: var(--space-1-5) var(--space-2-5);
  border: 0;
  background: transparent;
  text-align: left;
  font: inherit;
  cursor: pointer;
  user-select: none;
}
.sp-card-head:hover { background: var(--color-bg-hover); }
.chevron {
  flex: none;
  width: var(--size-2-75);
  height: var(--size-2-75);
  color: var(--color-text-tertiary);
  transition: transform 0.2s ease;
}
.chevron.expanded { transform: rotate(90deg); }
.sp-card-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-primary);
  font-size: var(--font-size-xs);
  font-weight: 600;
}
.sp-card-meta {
  flex: none;
  color: var(--color-text-tertiary);
  font: 0.625rem var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.sp-card-body {
  margin: 0;
  padding: var(--space-1-5) var(--space-2-5) var(--space-2-5);
  color: var(--color-text-primary);
  font: 0.71875rem/1.65 var(--font-mono);
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}
.sp-raw {
  margin: 0;
  padding: var(--space-2) var(--space-2-5);
  border-radius: var(--radius-compact);
  background: var(--color-bg-tertiary);
  color: var(--color-text-primary);
  font: 0.71875rem/1.65 var(--font-mono);
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}

/* ===== Content of the single-message popover ===== */
.blocks {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.env {
  border-left: 2px solid var(--color-border-dark);
  padding-left: var(--space-2-5);
  display: flex;
  flex-direction: column;
  gap: var(--space-0-25);
}
.env-tag {
  margin: 0;
  color: var(--color-text-tertiary);
  font: 0.625rem/1.6 var(--font-mono);
  white-space: pre-wrap;
  word-break: break-all;
  user-select: text;
}
.env-tag.is-close { color: var(--color-text-placeholder); }
.text-block {
  margin: 0;
  color: var(--color-text-primary);
  font: 0.75rem/1.7 var(--font-family);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  user-select: text;
}
.text-block.is-mono {
  padding: var(--space-1-5) var(--space-2-25);
  border-radius: var(--radius-compact);
  background: var(--color-bg-tertiary);
  font: 0.6875rem/1.55 var(--font-mono);
}
.block-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  margin-bottom: var(--space-0-5);
  min-width: 0;
}
.block-label {
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xxs);
  font-weight: 600;
}
.block-id {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-placeholder);
  font: 0.59375rem var(--font-mono);
}
.msg-flag {
  flex: none;
  padding: 0 var(--space-1-25);
  border-radius: var(--radius-xs);
  background: color-mix(in srgb, var(--color-danger) 10%, transparent);
  color: var(--color-danger);
  font-size: 0.59375rem;
  line-height: 1.7;
}

.ctx-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2-5);
  margin-bottom: var(--space-2-5);
}
.ctx-attachment { margin: 0; max-width: var(--size-55); }
.ctx-attachment img {
  max-width: 100%;
  max-height: var(--size-40);
  border-radius: var(--radius-compact);
  border: 1px solid var(--color-border-light);
  object-fit: contain;
}
.ctx-attachment figcaption {
  font-size: var(--font-size-caption);
  color: var(--color-text-tertiary);
  margin-top: var(--space-0-75);
  word-break: break-all;
}

.ctx-loading,
.ctx-empty {
  padding: var(--space-8) 0;
  text-align: center;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
}
.ctx-error {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-4);
  color: var(--color-danger);
  font-size: var(--font-size-xs);
}
</style>

<!-- Non-scoped: the popover is appended to body, so body-class elements live outside the component's DOM tree. -->
<style>
.ctx-dialog-body {
  max-height: 62vh;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.ctx-dialog-body.is-fixed-bar {
  height: 62vh;
  max-height: 62vh;
  overflow: hidden;
}
</style>
