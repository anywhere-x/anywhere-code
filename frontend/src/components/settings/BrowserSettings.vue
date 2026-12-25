<template>
  <div class="browser-settings">
    <!-- Built-in browser master switch -->
    <section class="browser-block">
      <header class="browser-block-head">
        <h3>{{ t('settings.browser.builtinTitle') }}</h3>
        <p>{{ t('settings.browser.builtinDesc') }}</p>
      </header>
      <div class="browser-setting-row">
        <div>
          <div class="browser-setting-label">{{ t('settings.browser.enableLabel') }}</div>
          <div class="browser-setting-desc">
            {{ t('settings.browser.enableDesc') }}
          </div>
        </div>
        <el-switch v-model="enabled" :loading="togglingEnabled" @change="onToggleEnabled" />
      </div>
      <p v-if="enabled && browserMcps.length" class="browser-block-note">
        {{ t('settings.browser.mcpLockedNote', { names: browserMcps.map((m) => m.name).join(t('settings.browser.mcpNameSeparator')) }) }}
      </p>
    </section>

    <section class="browser-block browser-credentials-block">
      <header class="browser-block-head browser-credentials-head">
        <div>
          <h3>{{ t('settings.browser.credentialsTitle') }}</h3>
          <p>{{ t('settings.browser.credentialsDesc') }}</p>
        </div>
        <div class="browser-credentials-actions">
          <el-button :loading="importing" :title="t('settings.browser.importHint')" @click="onImportChrome">
            {{ t('settings.browser.importButton') }}
          </el-button>
          <el-button type="primary" :icon="Plus" @click="openCreate">{{ t('settings.browser.addCredential') }}</el-button>
        </div>
      </header>
      <el-table :data="credentials" size="small" :empty-text="t('settings.browser.emptyCredentials')">
        <el-table-column prop="label" :label="t('settings.browser.colLabel')" min-width="120" show-overflow-tooltip />
        <el-table-column prop="urlPattern" :label="t('settings.browser.colUrlPattern')" min-width="160" show-overflow-tooltip />
        <el-table-column prop="username" :label="t('settings.browser.colUsername')" min-width="120" show-overflow-tooltip />
        <el-table-column :label="t('settings.browser.colUpdatedAt')" width="150">
          <template #default="{ row }">{{ formatTime(row.updatedAt) }}</template>
        </el-table-column>
        <el-table-column :label="t('settings.browser.colActions')" width="130" align="right">
          <template #default="{ row }">
            <el-button link type="primary" size="small" @click="openEdit(row)">{{ t('settings.browser.edit') }}</el-button>
            <el-button link type="danger" size="small" @click="onRemove(row)">{{ t('settings.browser.delete') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
      <p class="browser-hint">
        {{ t('settings.browser.vaultHint') }}
      </p>
    </section>

    <!-- Credential edit dialog -->
    <el-dialog
      v-model="dialogVisible"
      :title="form.id ? t('settings.browser.editCredential') : t('settings.browser.addCredential')"
      width="var(--size-105)"
      :close-on-click-modal="false"
    >
      <el-form label-width="88px" @submit.prevent>
        <el-form-item :label="t('settings.browser.colLabel')" required>
          <el-input v-model="form.label" :placeholder="t('settings.browser.labelPlaceholder')" maxlength="60" />
        </el-form-item>
        <el-form-item :label="t('settings.browser.colUrlPattern')" required>
          <el-input v-model="form.urlPattern" :placeholder="t('settings.browser.urlPatternPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('settings.browser.colUsername')" required>
          <el-input v-model="form.username" :placeholder="t('settings.browser.usernamePlaceholder')" autocomplete="off" />
        </el-form-item>
        <el-form-item :label="t('settings.browser.fieldPassword')" :required="!form.id">
          <el-input
            v-model="form.password"
            type="password"
            show-password
            autocomplete="new-password"
            :placeholder="form.id ? t('settings.common.keepUnchanged') : ''"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="savingCredential" @click="saveCredential">{{ t('settings.common.save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
/**
 * Browser settings (this page is registered in desktop mode only; the web deployment hides the menu entry).
 *
 * Login credentials use the Electron safeStorage vault (IPC; the password is only passed in when saving).
 */
import { computed, onMounted, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus/es/components/index.mjs";
import { Plus } from "../../icons/element";
import { toolsCache } from "../../caches/resources";
import { applyBrowserEnabled, browserEnabled } from "../../caches/browserSettings";
import type { BrowserCredentialView } from "../../types/embeddedBrowser";
import {
  listBrowserCredentials,
  removeBrowserCredential,
  upsertBrowserCredential,
} from "../../composables/useEmbeddedBrowser";
import { useLocale } from "../../composables/useLocale";

const { t } = useLocale();

// -- Built-in browser master switch (product-level settings KV). It controls whether the built-in "anywhere-browser"
// MCP service is added to a session's services at all: off means the service is never assembled into the chat
// request config, so its tools simply do not exist for the engine. No per-tool masking is involved. --
const enabled = ref(browserEnabled.value);
const togglingEnabled = ref(false);

async function onToggleEnabled(value: string | number | boolean): Promise<void> {
  const next = Boolean(value);
  togglingEnabled.value = true;
  try {
    await applyBrowserEnabled(next);
    ElMessage.success(next ? t("settings.browser.enabledToast") : t("settings.browser.disabledToast"));
  } catch (err) {
    // Roll the switch display back on failure
    enabled.value = !next;
    ElMessage.error(err instanceof Error ? err.message : t("settings.common.saveFailed"));
  } finally {
    togglingEnabled.value = false;
  }
}

/**Browser-class MCPs (mutual exclusion list; projected as disabled on the backend while enabled). */
const browserMcps = computed(() =>
  toolsCache.items.value.filter((t) => t.browser_locked).map((t) => ({ name: t.name })));

// -- Login credentials (safeStorage vault, through IPC) --
const credentials = ref<BrowserCredentialView[]>([]);
const dialogVisible = ref(false);
const savingCredential = ref(false);
const form = ref({ id: "", label: "", urlPattern: "", username: "", password: "" });

async function loadCredentials(): Promise<void> {
  credentials.value = await listBrowserCredentials();
}

// -- Chrome import (macOS only; returns counts, passwords never pass through the renderer) --
const importing = ref(false);

async function onImportChrome(): Promise<void> {
  try {
    await ElMessageBox.confirm(
      t("settings.browser.importConfirm"),
      t("settings.browser.importTitle"),
      {
        confirmButtonText: t("settings.browser.importStart"),
        cancelButtonText: t("common.cancel"),
        type: "info",
      },
    );
  } catch {
    return;
  }
  const bridge = window.anywhereDesktop;
  if (!bridge) {
    ElMessage.warning(t("settings.browser.importDesktopOnly"));
    return;
  }
  importing.value = true;
  try {
    const r = await bridge.browser.credentialImportChrome();
    ElMessage.success(
      t("settings.browser.importResult", { imported: r.imported, skipped: r.skipped }),
    );
    await loadCredentials();
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t("settings.browser.importFailed"));
  } finally {
    importing.value = false;
  }
}

function openCreate(): void {
  form.value = { id: "", label: "", urlPattern: "", username: "", password: "" };
  dialogVisible.value = true;
}

function openEdit(row: BrowserCredentialView): void {
  form.value = {
    id: row.id,
    label: row.label,
    urlPattern: row.urlPattern,
    username: row.username,
    password: "",
  };
  dialogVisible.value = true;
}

async function saveCredential(): Promise<void> {
  const f = form.value;
  if (!f.label.trim() || !f.urlPattern.trim() || !f.username.trim()) {
    ElMessage.warning(t("settings.browser.errRequired"));
    return;
  }
  if (!f.id && !f.password) {
    ElMessage.warning(t("settings.browser.errPassword"));
    return;
  }
  savingCredential.value = true;
  const ok = await upsertBrowserCredential({
    id: f.id || undefined,
    label: f.label.trim(),
    urlPattern: f.urlPattern.trim().toLowerCase(),
    username: f.username.trim(),
    password: f.password,
  });
  savingCredential.value = false;
  if (ok) {
    dialogVisible.value = false;
    ElMessage.success(f.id ? t("settings.browser.credentialUpdated") : t("settings.browser.credentialAdded"));
    await loadCredentials();
  }
}

async function onRemove(row: BrowserCredentialView): Promise<void> {
  try {
    await ElMessageBox.confirm(
      t("settings.browser.deleteConfirm", { label: row.label }),
      t("settings.browser.deleteTitle"),
      {
        confirmButtonText: t("settings.browser.delete"),
        cancelButtonText: t("common.cancel"),
        type: "warning",
      },
    );
  } catch {
    return;
  }
  if (await removeBrowserCredential(row.id)) {
    ElMessage.success(t("settings.browser.credentialDeleted"));
    await loadCredentials();
  }
}

function formatTime(ts: number): string {
  if (!ts) return "-";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

onMounted(() => {
  // toolsCache is fetched on demand (for the mutual exclusion list; refreshed once when the settings page opens).
  void toolsCache.get(true).catch(() => {});
  void loadCredentials();
});
</script>

<style scoped>
.browser-settings {
  display: flex;
  flex-direction: column;
  gap: var(--space-4-5);
  max-width: var(--size-190);
}
.browser-block {
  padding: var(--space-3-5);
  border: 1px solid var(--color-border-light, #e8e2d8);
  border-radius: var(--radius-medium);
  background: var(--color-bg-secondary, #f7f4ee);
}
.browser-block-head {
  margin-bottom: var(--space-3);
}
.browser-block-head h3 {
  margin: 0 0 var(--space-1);
  color: var(--color-text-primary);
  font-size: var(--font-size-sm);
  font-weight: 650;
  line-height: 1.3;
}
.browser-block-head p,
.browser-block-note,
.browser-hint {
  margin: 0;
  color: var(--color-text-tertiary, #9e978d);
  font-size: var(--font-size-xs);
  line-height: 1.5;
}
.browser-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  padding: var(--space-2-5) var(--space-3);
  border: 1px solid var(--color-border-lighter, #f0ebe2);
  border-radius: var(--radius-sm);
  background: var(--color-bg-primary, #faf8f4);
}
.browser-setting-row > div {
  min-width: 0;
}
.browser-setting-label {
  color: var(--color-text-primary);
  font-size: var(--font-size-sm);
  font-weight: 500;
}
.browser-setting-desc {
  margin-top: var(--space-0-5);
  color: var(--color-text-tertiary, #9e978d);
  font-size: var(--font-size-xs);
  line-height: 1.5;
}
.browser-setting-row :deep(.el-switch) {
  flex-shrink: 0;
}
.browser-block-note {
  margin-top: var(--space-2-5);
}
.browser-block-actions {
  display: flex;
  justify-content: flex-start;
}
.browser-credentials-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}
.browser-credentials-actions {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: var(--space-2);
}
.browser-credentials-block :deep(.el-table) {
  overflow: hidden;
  border: 1px solid var(--color-border-lighter, #f0ebe2);
  border-radius: var(--radius-sm);
  --el-table-border-color: var(--color-border-lighter, #f0ebe2);
  --el-table-header-bg-color: var(--color-bg-primary, #faf8f4);
  --el-table-tr-bg-color: var(--color-bg-primary, #faf8f4);
  --el-table-row-hover-bg-color: var(--color-bg-tertiary, #f3efe8);
}
.browser-hint {
  margin-top: var(--space-2-5);
}
@media (max-width: 640px) {
  .browser-credentials-head {
    flex-direction: column;
  }
  .browser-credentials-actions {
    width: 100%;
  }
}
</style>
