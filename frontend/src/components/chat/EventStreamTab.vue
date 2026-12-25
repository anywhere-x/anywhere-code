<template>
  <div class="event-stream">
    <div class="event-toolbar">
      <span class="count">{{ $t('chat.eventLog.count', { n: rows.length, head }) }}</span>
      <button type="button" class="load-older" :disabled="loading" @click="reload">{{ $t('chat.eventLog.refresh') }}</button>
    </div>
    <div v-if="error" class="error" role="alert">
      <span>{{ error }}</span><button type="button" class="load-older" :disabled="loading" @click="reload">{{ $t('common.retry') }}</button>
    </div>
    <div v-if="loading && !rows.length" class="empty">{{ $t('chat.context.loading') }}</div>
    <div v-else-if="!rows.length && !error" class="empty">{{ $t('chat.eventLog.empty') }}</div>
    <div v-if="rows.length">
      <div v-if="nextBefore !== null" class="list-top">
        <button type="button" class="load-older" :disabled="olderLoading || loading" @click="loadOlder">
          {{ olderLoading ? $t('chat.eventLog.loading') : $t('chat.eventLog.loadOlder') }}
        </button>
        <span v-if="olderError" class="older-error" role="alert">{{ olderError }}</span>
      </div>
      <EventStreamRow v-for="row in ordered" :key="row.seq" :row="row" :expanded="expanded.has(row.seq)" @toggle="toggle(row.seq)" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { sessions as sessionApi, type EventJournalRow } from "../../api";
import EventStreamRow from "./EventStreamRow.vue";
import { mergeEventRows } from "./eventStreamView";
import { t } from "../../composables/useLocale";

const props = defineProps<{ sessionId: string | null; agentId?: string }>();
const rows = ref<EventJournalRow[]>([]), expanded = ref(new Set<number>());
const head = ref(0), nextBefore = ref<number | null>(null);
const loading = ref(false), olderLoading = ref(false), error = ref(""), olderError = ref("");
let generation = 0;
const ordered = computed(() => [...rows.value].sort((a, b) => a.seq - b.seq));
const identity = () => `${props.sessionId ?? ""}\u0000${props.agentId ?? ""}`;
function toggle(seq: number) {
  const next = new Set(expanded.value);
  if (next.has(seq)) next.delete(seq); else next.add(seq);
  expanded.value = next;
}
async function reload() {
  const session = props.sessionId;
  if (!session) return;
  const version = ++generation, target = identity();
  loading.value = true; olderLoading.value = false; error.value = ""; olderError.value = "";
  try {
    const data = await sessionApi.eventJournal(session, { limit: 100 }, props.agentId);
    if (version !== generation || target !== identity()) return;
    rows.value = data.items; head.value = data.items[0]?.seq ?? 0;
    nextBefore.value = data.page.next_before_seq;
    expanded.value = new Set([...expanded.value].filter(seq => data.items.some(row => row.seq === seq)));
  } catch (cause) {
    if (version === generation && target === identity()) error.value = cause instanceof Error ? cause.message : t("chat.context.loadFailed");
  } finally { if (version === generation && target === identity()) loading.value = false; }
}
async function loadOlder() {
  const session = props.sessionId, cursor = nextBefore.value;
  if (!session || cursor === null || olderLoading.value || loading.value) return;
  const version = generation, target = identity();
  olderLoading.value = true; olderError.value = "";
  try {
    const data = await sessionApi.eventJournal(session, { limit: 100, before_seq: cursor }, props.agentId);
    if (version !== generation || target !== identity()) return;
    rows.value = mergeEventRows(rows.value, data.items);
    nextBefore.value = data.page.next_before_seq;
  } catch (cause) {
    if (version === generation && target === identity()) olderError.value = cause instanceof Error ? cause.message : t("chat.eventLog.loadOlderFailedShort");
  } finally { if (version === generation && target === identity()) olderLoading.value = false; }
}
watch(() => [props.sessionId, props.agentId], () => {
  generation++; rows.value = []; expanded.value = new Set(); head.value = 0; nextBefore.value = null;
  loading.value = false; olderLoading.value = false; error.value = ""; olderError.value = "";
  void reload();
}, { immediate: true });
onBeforeUnmount(() => { generation++; });
defineExpose({ reload });
</script>

<style scoped>
.event-stream {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: 0 var(--space-0-5) var(--space-3);
}

/* ===== Toolbar ===== */
.event-toolbar {
  display: flex;
  align-items: baseline;
  gap: var(--space-2-5);
  padding: 0 var(--space-0-5) var(--space-0-5);
  border-bottom: 1px solid var(--color-border-light);
}
.count {
  color: var(--color-text-secondary);
  font: 0.625rem var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.hint {
  margin-left: auto;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-caption);
}

.list-top {
  display: flex;
  justify-content: center;
  padding: var(--space-1) 0;
}
.load-older {
  padding: var(--space-0-5) var(--space-2-5);
  border: 0;
  border-radius: var(--radius-subtle);
  background: transparent;
  color: var(--color-text-tertiary);
  font: inherit;
  font-size: var(--font-size-caption);
  cursor: pointer;
}
.load-older:hover { background: var(--color-bg-hover); color: var(--color-text-secondary); }
.load-older:disabled { cursor: default; opacity: 0.6; }
.older-error {
  align-self: center;
  margin-left: var(--space-2);
  color: var(--color-danger);
  font-size: var(--font-size-caption);
}

.empty {
  padding: var(--space-6) 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  text-align: center;
}
.error {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  padding: var(--space-3);
  color: var(--color-danger);
  font-size: var(--font-size-xs);
}
</style>
