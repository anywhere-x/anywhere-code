<template>
  <span class="legacy-session-notice" role="status" data-binding-state="legacy_unresolved" :title="t('engines.error.legacy')">
    {{ locale === 'en' ? 'Unresolved history · execution unavailable' : '未归属历史 · 不可执行' }}
  </span>
</template>
<script setup lang="ts">
import { locale, t } from "../../composables/useLocale";
</script>
<style scoped>
.legacy-session-notice { display: inline-block; color: var(--color-text-secondary); font-size: var(--font-size-xs); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
