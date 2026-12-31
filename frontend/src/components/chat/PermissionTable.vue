<template>
  <el-dialog :model-value="true" append-to-body destroy-on-close width="min(780px, 94%)" :z-index="zIndex"
    :title="$t('chat.mounts.table')" @close="$emit('close')">
    <section class="policy-table">
      <header><strong>{{ label }}</strong><code v-if="policy.preset">{{ policy.preset }}</code>
        <span v-if="policy.presence">{{ axis(policy.presence) }}</span>
        <span v-if="policy.attitude">{{ axis(policy.attitude) }}</span>
      </header>
      <p v-if="policy.description">{{ policy.description }}</p>
      <h4>{{ $t('chat.mounts.paths') }}</h4>
      <table v-if="groups.length">
        <thead><tr><th>{{ $t('chat.mounts.device') }}</th><th>{{ $t('chat.mounts.writeAllow') }}</th><th>{{ $t('chat.mounts.writeDeny') }}</th><th>{{ $t('chat.mounts.readDeny') }}</th></tr></thead>
        <tbody>
          <tr v-for="group in groups" :key="group.id">
            <td>{{ group.label }}</td>
            <td v-for="(paths, i) in group.lists" :key="i">
              <code v-for="(path, j) in paths" :key="j">{{ path }}</code>
              <span v-if="!paths.length">—</span>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else>{{ $t('chat.context.notProvidedShort') }}</p>
      <h4>{{ $t('chat.mounts.toolRules') }}</h4>
      <table v-if="policy.rules?.length">
        <thead><tr><th>{{ $t('chat.mounts.tool') }}</th><th>{{ $t('chat.mounts.agent') }}</th><th>{{ $t('chat.mounts.condition') }}</th><th>{{ $t('chat.mounts.decision') }}</th></tr></thead>
        <tbody>
          <tr v-for="(rule, i) in policy.rules" :key="i">
            <td><code>{{ rule.tools }}</code></td><td>{{ rule.agents || '*' }}</td>
            <td>
              <code v-for="(value, key) in rule.match" :key="key">{{ key }} = {{ value }}</code>
              <span v-if="!Object.keys(rule.match ?? {}).length">{{ $t('chat.mounts.any') }}</span>
              <small v-if="rule.reason">{{ rule.reason }}</small>
            </td>
            <td :class="rule.decision">{{ axis(rule.decision) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else>{{ policy.rules ? $t('chat.mounts.emptyRules') : $t('chat.context.notProvidedShort') }}</p>
    </section>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { EffectivePaths, EffectivePolicy } from "../../../../contracts/session-mounts";
import { hasMessage, t } from "../../composables/useLocale";
const props = defineProps<{ policy: EffectivePolicy; label: string; zIndex: number }>();
defineEmits<{ close: [] }>();
function axis(value: string) {
  const key = "chat.mounts." + value;
  return hasMessage(key) ? t(key) : value;
}
function group(device: string | null, paths: EffectivePaths) {
  return { id: device === null ? "default" : "device:" + device, label: device ?? t("chat.mounts.defaultPaths"), lists: [paths.write.allow, paths.write.deny, paths.read.deny] };
}
const groups = computed(() => [
  ...(props.policy.paths ? [group(null, props.policy.paths)] : []),
  ...Object.entries(props.policy.device_paths ?? {}).map(([device, paths]) => group(device, paths)),
]);
</script>

<style scoped>
.policy-table { max-height:65vh; overflow:auto; font-size:var(--font-size-xs); color:var(--color-text-primary); line-height:1.6; overflow-wrap:anywhere; }
header { display:flex; align-items:center; flex-wrap:wrap; gap:var(--space-2); }
header span,p,small { color:var(--color-text-secondary); }
small,code { display:block; font-size:var(--font-size-caption); white-space:pre-wrap; }
small { margin-top:var(--space-1); }
h4 { margin:var(--space-4) 0 var(--space-2); }
table { width:100%; table-layout:fixed; border-collapse:collapse; }
th,td { padding:var(--space-2); border-bottom:1px solid var(--color-border-lighter); vertical-align:top; text-align:left; }
th { background:var(--color-bg-secondary); font-weight:500; }
th:first-child { width:20%; }
th:nth-child(2),th:last-child { width:21%; }
.allow { color:var(--color-success-dark); }
.ask { color:var(--color-warning-dark); }
.deny { color:var(--color-danger); }
@media(max-width:520px){th,td{padding:var(--space-1)}}
</style>
