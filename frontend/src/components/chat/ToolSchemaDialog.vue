<template>
  <el-dialog :model-value="true" append-to-body destroy-on-close :z-index="zIndex"
    width="min(960px, 94%)" :title="tool.title?.trim() || tool.name" @close="$emit('close')">
    <section class="tool-schema">
      <code v-if="tool.title && tool.name !== tool.title">{{ tool.name }}</code>
      <p v-if="tool.description">{{ tool.description }}</p>
      <div class="schemas">
        <section>
          <h4>Input Schema</h4>
          <CodeView :code="JSON.stringify(tool.input_schema, null, 2)" language="json" max-height="44vh" />
        </section>
        <section v-if="!builtin">
          <h4>Output Schema</h4>
          <CodeView v-if="tool.output_schema" :code="JSON.stringify(tool.output_schema, null, 2)" language="json" max-height="44vh" />
          <p v-else>{{ tool.output_schema === null ? $t('chat.mounts.undeclared') : $t('chat.mounts.uncaptured') }}</p>
        </section>
      </div>
    </section>
  </el-dialog>
</template>
<script setup lang="ts">
import type { MountedTool } from "../../../../contracts/session-mounts";
import CodeView from "../common/CodeView.vue";
defineProps<{ tool: MountedTool; zIndex: number; builtin?: boolean }>();
defineEmits<{ close: [] }>();
</script>
<style scoped>
.tool-schema { overflow:auto; overflow-wrap:anywhere; max-height:66vh; font-size:var(--font-size-xs); }
code,p { color:var(--color-text-secondary); white-space:pre-wrap; line-height:1.55; }
p { margin:var(--space-2) 0; }
.schemas { display:grid; gap:var(--space-3); grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr)); }
.schemas section { min-width:0; }
h4 { margin:var(--space-2) 0; color:var(--color-text-primary); }
</style>
