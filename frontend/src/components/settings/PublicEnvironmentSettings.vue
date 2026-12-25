<template>
  <section class="settings-section public-environment-settings">
    <AgentEnvironmentDialog :model-value="true" scope="public" inline />
  </section>
</template>

<script setup lang="ts">
import AgentEnvironmentDialog from './AgentEnvironmentDialog.vue'
</script>

<style scoped>
.public-environment-settings { max-width: 960px; }
</style>
