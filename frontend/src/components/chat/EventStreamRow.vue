<template>
  <!-- Each summary expands directly to the event's JSON payload. -->
  <div class="event-row" :class="[`tone-${tone}`, { expanded }]">
    <button type="button" class="event-main" :title="hoverTitle" :aria-expanded="expanded" @click="emit('toggle')">
      <span class="seq">{{ row.seq }}</span>
      <span class="time">{{ shortClock(row.occurred_at) }}</span>
      <span class="type">{{ eventBadgeLabel(row.type) }}</span>
      <span class="step">{{ stepLabel }}</span>
      <span class="summary" :class="{ 'is-error': error }">
        {{ eventRowSummary(row) || "—" }}
      </span>
      <span class="expander" aria-hidden="true">
        <ChatIcon name="arrow-right" class="expander-icon" :class="{ open: expanded }" />
      </span>
    </button>

    <div v-if="expanded" class="payload">
      <CodeView
        class="payload-json"
        :code="journalRowDisplay(row)"
        language="json"
        max-height="320px"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { EventJournalRow } from "../../api";
import CodeView from "../common/CodeView.vue";
import ChatIcon from "./ChatIcon.vue";
import {
  eventBadgeLabel,
  eventRowSummary,
  eventTone,
  isErrorEvent,
  journalRowDisplay,
  shortClock,
} from "./eventStreamView";
import { t } from "../../composables/useLocale";

const props = defineProps<{
  row: EventJournalRow;
  expanded: boolean;
}>();

const emit = defineEmits<{ toggle: [] }>();

const tone = computed(() => eventTone(props.row.type));
const error = computed(() => isErrorEvent(props.row.type, props.row.payload));
/** Step column: only present on step-level events (non-step events leave it blank rather than using placeholder text). */
const stepLabel = computed(() =>
  props.row.step === null || props.row.step === undefined ? "" : t("chat.eventLog.stepBadge", { step: props.row.step }),
);

const hoverTitle = computed(() =>
  [
    `#${props.row.seq}`,
    props.row.type,
    shortClock(props.row.occurred_at),
    props.row.run_id ? `run ${props.row.run_id}` : "",
  ]
    .filter(Boolean)
    .join(" · "),
);
</script>

<style scoped>
.event-row {
  display: flex;
  flex-direction: column;
  border-bottom: 1px solid var(--color-border-lighter);
}
.event-row:last-child { border-bottom: 0; }

.event-main {
  display: grid;
  grid-template-columns: var(--size-8-5) var(--size-19) var(--size-13) var(--size-8-5) minmax(0, 1fr) var(--size-3-5);
  align-items: baseline;
  column-gap: var(--space-2);
  width: 100%;
  min-height: var(--size-6);
  padding: var(--space-0-5) var(--space-0-5);
  border: 0;
  background: transparent;
  text-align: left;
  font: inherit;
  cursor: pointer;
  user-select: none;
}
.event-main:hover { background: var(--color-bg-hover); }
.event-row.expanded .event-main { background: var(--color-bg-hover); }

.seq {
  color: var(--color-text-placeholder);
  font: 0.625rem var(--font-mono);
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.time {
  color: var(--color-text-tertiary);
  font: 0.625rem var(--font-mono);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.type {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--tone);
  font-size: var(--font-size-caption);
  font-weight: 500;
}
.step {
  color: var(--color-text-tertiary);
  font: 0.625rem var(--font-mono);
  white-space: nowrap;
}
.summary {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-primary);
  font-size: var(--font-size-xs);
}
.summary.is-error { color: var(--color-danger); }

.expander {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--size-3-5);
  color: var(--color-text-tertiary);
  opacity: 0;
  transition: opacity 0.12s ease;
}
.expander-icon {
  width: var(--size-2-5);
  height: var(--size-2-5);
  transition: transform 0.2s ease;
}
.expander-icon.open { transform: rotate(90deg); }
.event-row:hover .expander,
.event-row.expanded .expander { opacity: 0.75; }

.payload {
  margin: var(--space-0-5) var(--space-1) var(--space-2) var(--space-10-5);
  min-width: 0;
  user-select: text;
}

/* Only three hues for types: tools (amber) / model (blue) / everything else (neutral grey and
   green), so one colour per row does not turn the layout into colour noise. */
.tone-run { --tone: var(--color-text-secondary); }
.tone-model { --tone: var(--color-primary); }
.tone-tool { --tone: var(--color-warning-dark); }
.tone-context { --tone: var(--color-success-dark); }
.tone-session { --tone: var(--color-text-secondary); }
.tone-lifecycle { --tone: var(--color-text-tertiary); }
</style>
