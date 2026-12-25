<template>
  <div v-if="bridge" class="windows-account-controls">
    <div class="windows-account-status">
      <span class="windows-account-label">{{ t('settings.devices.windowsSandboxLabel') }}</span>
      <span role="status">{{ statusText }}</span>
    </div>
    <el-button v-if="account && account.state !== 'ready'" size="small" :loading="working" @click="setup">
      {{ t('settings.devices.windowsAccountSetup') }}
    </el-button>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useLocale } from '../../composables/useLocale';
import type { WindowsSandboxAccountResult } from '../../../../contracts/windows-sandbox-account';

const { t } = useLocale();
const bridge = window.anywhereDesktop?.platform === 'win32' && window.anywhereDesktop?.getWindowsSandboxAccount
  ? window.anywhereDesktop : undefined;
const account = ref<WindowsSandboxAccountResult>();
const working = ref(false);
const statusText = computed(() => {
  const value = account.value;
  if (!value) return t('settings.devices.windowsAccountLoading');
  if (value.state === 'ready') {
    return t(value.verified ? 'settings.devices.windowsAccountVerified' : 'settings.devices.windowsAccountReady');
  }
  if (value.state === 'unprovisioned') return t('settings.devices.windowsAccountUnprovisioned');
  if (value.state === 'cancelled') return t('settings.devices.windowsAccountCancelled');
  return t('settings.devices.windowsAccountError');
});
async function setup() {
  if (working.value || !bridge?.setupWindowsSandboxAccount) return;
  working.value = true;
  try { account.value = await bridge.setupWindowsSandboxAccount(); }
  catch { account.value = { state: 'error' }; }
  finally { working.value = false; }
}
onMounted(async () => {
  if (!bridge?.getWindowsSandboxAccount) return;
  try {
    const result = await bridge.getWindowsSandboxAccount();
    if (!working.value && !account.value) account.value = result;
  } catch {
    if (!working.value && !account.value) account.value = { state: 'error' };
  }
});
</script>

<style scoped>
.windows-account-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding-top: var(--space-3);
  border-top: 1px solid var(--color-border-light);
}
.windows-account-status {
  display: grid;
  gap: var(--space-1);
  min-width: 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  line-height: 1.5;
}
.windows-account-label {
  color: var(--color-text-primary);
  font-weight: 600;
}
</style>
