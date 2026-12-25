<template>
  <section class="model-entry">
    <header class="entry-head">
      <span class="entry-label">{{ entry.label }}</span>
      <span class="entry-role">{{ entry.role ? $t('chat.context.protocolRole', { role: entry.role }) : entry.kind }}</span>
      <span class="entry-size" :title="entry.tokens_note">≈ {{ formatDetailTokens(entry.tokens_estimated) }} tok<span v-if="entry.blocks.some(block => block.kind === 'image')">{{ $t('chat.context.plusImage') }}</span></span>
    </header>
    <template v-for="(block, index) in entry.blocks" :key="index">
      <pre v-if="block.kind === 'text' || block.kind === 'reasoning'" class="entry-text" :class="{ reasoning: block.kind === 'reasoning' }">{{ block.text }}</pre>
      <div v-else-if="block.kind === 'tool_call'" class="entry-call">
        <div class="call-heading"><strong>{{ block.name }}</strong><code>{{ block.call_id }}</code></div>
        <dl class="argument-fields">
          <div v-for="field in argumentRows(block.arguments)" :key="field.label" class="argument-field">
            <dt>{{ field.label }}<small class="field-type">{{ field.type }}</small></dt><dd><pre>{{ field.value }}</pre></dd>
          </div>
        </dl>
      </div>
      <div v-else-if="block.kind === 'image'" class="entry-image">{{ $t('chat.context.imageOmitted', { label: block.label }) }}</div>
      <pre v-else-if="block.kind === 'data'" class="entry-text">{{ formatPrettyJson(block.value) }}</pre>
    </template>
    <details class="native-json">
      <summary>{{ $t('chat.context.protocolRaw', { path: entry.pathText }) }}</summary>
      <pre class="entry-text">{{ entry.text }}</pre>
    </details>
  </section>
</template>

<script setup lang="ts">
import { argumentRows, formatDetailTokens, formatPrettyJson, type ContextEntryView } from "./contextDetailView";
defineProps<{ entry: ContextEntryView }>();
</script>

<style scoped>
.model-entry { border: 1px solid var(--color-border-lighter); border-radius: var(--radius-sm); overflow: hidden; margin: 0 0 var(--space-3); }
.entry-head { display: flex; align-items: center; gap: var(--space-2-5); padding: var(--space-2-25) var(--space-3); background: var(--color-fill-lighter); }
.entry-label { font-size: var(--font-size-xs); font-weight: 600; color: var(--color-text-primary); }
.entry-role, .entry-size { color: var(--color-text-tertiary); font-size: var(--font-size-caption); }
.entry-size { margin-left: auto; font-variant-numeric: tabular-nums; }
.entry-text { margin: 0; padding: var(--space-3); color: var(--color-text-primary); white-space: pre-wrap; overflow-wrap: anywhere; font: 0.75rem/1.7 var(--font-mono); }
.entry-text.reasoning { color: var(--color-text-secondary); }
.entry-call { padding: var(--space-3); }
.call-heading { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2-5); font-size: var(--font-size-xs); }
.call-heading code { color: var(--color-text-tertiary); font-size: var(--font-size-xxs); overflow-wrap: anywhere; }
.argument-fields { margin: var(--space-2-5) 0 0; }
.argument-field { display: grid; grid-template-columns: var(--size-25) minmax(0,1fr); border-top: 1px solid var(--color-border-lighter); padding: var(--space-2) 0; gap: var(--space-2-5); }
.field-type { display: block; font-size: 0.5625rem; opacity: .65; }
dt { color: var(--color-text-tertiary); font: 0.6875rem/1.6 var(--font-mono); overflow-wrap: anywhere; }
dd { margin: 0; min-width: 0; }
dd pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: 0.75rem/1.6 var(--font-mono); color: var(--color-text-primary); }
.entry-image { padding: var(--space-2-5) var(--space-3); color: var(--color-text-secondary); font-size: var(--font-size-xs); }
.native-json { border-top: 1px solid var(--color-border-lighter); }
.native-json summary { padding: var(--space-2) var(--space-3); color: var(--color-text-tertiary); cursor: pointer; font-size: var(--font-size-caption); }
</style>
