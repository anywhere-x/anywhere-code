/**
 * Built-in browser master switch (product-level settings KV `browser_settings.enabled`, on by default).
 *
 * A module-level ref singleton: ChatView's browser tab registration, the switch in BrowserSettings and
 * the MCP mutual-exclusion hint in ToolsSettings all read it here. It is fetched once when App starts;
 * after a change on the settings page it is updated locally right away (and toolsCache is refreshed so the MCP menu projection follows).
 * In a web deployment `enabled` is always true, but isDesktop=false still hides the browser tab.
 */
import { ref } from "vue";
import { settings as settingsApi } from "../api";
import { onUserScopeReset, userScopeVersion, assertUserScope } from "../utils/userScope";
import { toolsCache } from "./resources";

export const browserEnabled = ref(true);

/** Fetch once from the backend (App startup + whenever a correction is needed). */
export async function refreshBrowserEnabled(): Promise<void> {
  const version = userScopeVersion();
  try {
    const resp = (await settingsApi.get()) as {
      browser_settings?: { enabled?: boolean };
    };
    assertUserScope(version);
    browserEnabled.value = resp?.browser_settings?.enabled !== false;
  } catch {
    /* A failed fetch is treated as default-on */
  }
}

/**
 * Called after the master switch is toggled on the settings page: write the DB (settingsApi) → update the local ref →
 * refresh toolsCache (the MCP menu's mutual-exclusion projection changes with it).
 */
export async function applyBrowserEnabled(next: boolean): Promise<void> {
  const version = userScopeVersion();
  await settingsApi.update({ browser_settings: { enabled: next } });
  assertUserScope(version);
  browserEnabled.value = next;
  // The mutual-exclusion projection lives in the backend's GET /api/tools (the browser_locked field); refreshing applies it to the MCP menu immediately.
  void toolsCache.get(true).catch(() => {});
}

onUserScopeReset(() => { browserEnabled.value = true; });
