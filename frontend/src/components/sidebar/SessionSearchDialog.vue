<template>
  <el-dialog :model-value="true" :title="t('sidebar.searchSessions')" width="min(600px, 92vw)"
    append-to-body @opened="input?.focus()" @close="emit('close')">
    <el-input ref="input" v-model="query" clearable maxlength="128" :prefix-icon="Search"
      :placeholder="t('sidebar.searchPlaceholder')" :aria-label="t('sidebar.searchSessions')" />
    <div class="results" aria-live="polite" :aria-busy="loading">
      <p v-if="!query.trim()">{{ t('sidebar.searchHint') }}</p>
      <p v-if="failed" role="alert">{{ t('sidebar.searchFailed') }} <button type="button" @click="search">{{ t('common.retry') }}</button></p>
      <p v-if="unavailable">{{ t('sidebar.searchPartial', { count: unavailable }) }}</p>
      <section v-for="item in items" :key="item.session_id">
        <button class="title" type="button" @click="open(item)">{{ item.title || item.session_id }}</button>
        <button v-for="hit in item.matches" :key="hit.item_id" class="match" type="button" @click="open(item, hit)">
          <span>{{ t(hit.kind === 'input' ? 'sidebar.searchYou' : 'sidebar.searchAssistant') }}</span>
          <span><template v-for="(part, index) in excerpt(hit)" :key="index"><mark v-if="index === 1">{{ part }}</mark><template v-else>{{ part }}</template></template></span>
        </button>
      </section>
      <p v-if="loading">{{ t('sidebar.searching') }}</p>
      <p v-else-if="query.trim() && !failed && !items.length && !unavailable">{{ t('sidebar.searchEmpty') }}</p>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { Search } from "../../icons/element";
import { sessions } from "../../api";
import { t } from "../../composables/useLocale";
import { router } from "../../router";
import type { SessionSearchItem, SessionSearchMatch } from "../../../../contracts/session-search";

const emit = defineEmits<{ close: [] }>();
const input = ref<{ focus(): void }>();
const query = ref("");
const items = ref<SessionSearchItem[]>([]);
const loading = ref(false);
const failed = ref(false);
const unavailable = ref(0);
let pending: AbortController | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
function cancel() { clearTimeout(timer); pending?.abort(); }
onBeforeUnmount(cancel);
watch(query, () => {
  cancel();
  items.value = [];
  unavailable.value = 0;
  failed.value = false;
  loading.value = !!query.value.trim();
  if (loading.value) timer = setTimeout(search, 220);
});
async function search() {
  cancel();
  pending = new AbortController();
  const { signal } = pending;
  const text = query.value.trim();
  items.value = [];
  loading.value = true;
  failed.value = false;
  unavailable.value = 0;
  const results = new Map<string, SessionSearchItem>();
  try {
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await sessions.search(text, offset, signal);
      if (signal.aborted) return;
      for (const item of page.items) results.set(item.session_id, item);
      items.value = [...results.values()];
      unavailable.value += page.unavailable;
      offset = page.next_offset;
    }
  } catch { if (!signal.aborted) failed.value = true; }
  finally { if (!signal.aborted) loading.value = false; }
}
function excerpt(hit: SessionSearchMatch) {
  const chars = [...hit.snippet];
  const start = hit.snippet_offset;
  return [chars.slice(0, start).join(""), chars.slice(start, start + hit.length).join(""), chars.slice(start + hit.length).join("")];
}
function open(item: SessionSearchItem, hit?: SessionSearchMatch) {
  emit("close");
  void router.push({ name: "chat", params: { sessionId: item.session_id },
    query: hit ? { run: hit.run_id, item: hit.item_id, offset: hit.offset, length: hit.length, visit: crypto.randomUUID() } : {} });
}
</script>

<style scoped>
.results { max-height: 52vh; min-height: 96px; overflow-y: auto; margin-top: 12px; }
p { color: var(--color-text-secondary); padding: 12px; text-align: center; }
section + section { margin-top: 8px; }
button { cursor: pointer; font: inherit; color: inherit; background: transparent; border: 0; border-radius: 8px; padding: 8px 12px; }
button:hover, button:focus-visible { background: var(--color-bg-hover); }
.title, .match { display: flex; width: 100%; text-align: left; overflow-wrap: anywhere; }
.title { color: var(--color-text-primary); font-weight: 600; }
.match { gap: 12px; line-height: 1.55; white-space: pre-wrap; }
.match span:first-child { flex: none; color: var(--color-text-secondary); }
mark { background: color-mix(in srgb, #ffbd36 38%, transparent); color: inherit; border-radius: 3px; }
</style>
