/**
 * Product catalog resource cache — shared read-only by the settings page and the chat, not part of Pinia.
 */

import { sideChatTabs } from "../composables/sideChatTabs";
import { loadSessionMetadata } from "./sessionMetadata";
import { onEngineSelectionChange, currentEngineNamespaceKey } from "../services/engineSelection";
import { computed, type ComputedRef } from "vue";
import * as api from "../api";
import { selectedProjectScope, type ProjectScope } from "../services/projectScope";
import { createListCache, type ListCache } from "../utils/listCache";
import { onUserScopeReset, userScopeOwner, userScopeVersion, assertUserScope } from "../utils/userScope";
import { mergeSessionMetadata } from "../utils/sessionStatus";
import { syncServerClock } from "../utils/serverClock";
import { fetchSessionStatusBatches } from "../utils/sessionStatusBatches";
import { t } from "../composables/useLocale";

export const modelsCache = createListCache<api.ModelItem>(
  "models",
  async () => (await api.models.list()).items,
);

export const availableModelsCache = createListCache<api.AvailableModelItem>(
  "availableModels",
  async () => (await api.models.available()).items,
);

export const providersCache = createListCache<api.ProviderItem>(
  "providers",
  async () => (await api.providers.list()).items,
);

/** A confirmed write must not reuse a list request started before that write. */
export function refreshModelListsAfterWrite() {
  modelsCache.invalidate();
  availableModelsCache.invalidate();
  return Promise.all([modelsCache.get(true), availableModelsCache.get(true)]);
}
export function refreshProviderListsAfterWrite() {
  providersCache.invalidate();
  return Promise.all([providersCache.get(true), refreshModelListsAfterWrite()]);
}

export const toolsCache = createListCache<api.ToolItem>(
  "tools",
  async () => (await api.tools.list()).items,
);

export const skillsCache = createListCache<api.SkillItem>(
  "skills",
  async () => (await api.skillsApi.list()).items,
);

export const rulesCache = createListCache<api.RuleItem>(
  "rules",
  async () => (await api.rulesApi.list()).items,
);

export const subagentsCache = createListCache<api.SubagentItem>(
  "subagents",
  async () => (await api.subagentsApi.list()).items,
);

export const agentsCache = createListCache<api.AgentItem>(
  "agents",
  async () => (await api.agents.list()).items,
);

/**Sidebar session index (non-archived). */
export const sessionsCache: ListCache<api.SessionItem> = createListCache<api.SessionItem>(
  "sessions",
  (publish) => loadSessionMetadata(false, sessionsCache.items.value.length ? undefined : publish),
  { expireMs: 30_000, reconcile: mergeSessionMetadata },
);

/**Session status polling cache (a lightweight 5s delta source, independent of the full sessionsCache).
 * The TTL is slightly shorter than the polling interval: it is refetched when it expires each round and the snapshot is reused within the interval;
 * concurrent requests are merged by in-flight dedupe.
 * The full list is fetched only on real list operations (open/archive/delete/initial load/discovering a new session). */
export const sessionStatusCache = createListCache<api.SessionStatusItem>(
  "sessionStatus",
  async () => {
    if (!userScopeOwner()) return [];
    const expectedAgents = new Map(sessionsCache.items.value
      .filter(item => item.binding_state === "bound" && !item.archived)
      .map(item => [item.id, item.agent_id]));
    for (const [id, tab] of sideChatTabs) expectedAgents.set(id, tab.agentId);
    const version = userScopeVersion();
    const assertCurrent = () => assertUserScope(version);
    return fetchSessionStatusBatches([...expectedAgents.keys()], async chunk => {
      const requested = new Set(chunk);
      const res = await api.sessions.status(chunk);
      assertCurrent();
      syncServerClock(res.server_time);
      return res.items.filter(item => requested.has(item.id) && item.session_id === item.id
        && (item.result !== "ok" || item.main_agent_id === expectedAgents.get(item.id)));
    }, assertCurrent);
  },
  { expireMs: 4_000 },
);

const projectCatalogs = new Map<string, ListCache<api.ProjectItem>>();

/** Existing sessions and the home page share the owner's project catalog. */
export function projectCatalogFor(scope: ProjectScope | null): ListCache<api.ProjectItem> | undefined {
  const owner = scope?.owner_user_id;
  if (!owner || owner !== userScopeOwner()) return undefined;
  let catalog = projectCatalogs.get(owner);
  if (!catalog) {
    const version = userScopeVersion();
    catalog = createListCache("projects", async () => {
      // A stale catalog handle must never fetch as a subsequent sign-in, even for the same account.
      assertUserScope(version);
      const { items } = await api.projects.list();
      assertUserScope(version);
      return items.filter(item => item.owner_user_id === owner);
    }, { expireMs: 30_000 });
    projectCatalogs.set(owner, catalog);
  }
  return catalog;
}

const selectedProjectCatalog = computed(() => projectCatalogFor(selectedProjectScope.value));
export const projectsCache = {
  items: computed(() => selectedProjectCatalog.value?.items.value ?? []),
  loading: computed(() => selectedProjectCatalog.value?.loading.value ?? false),
  get: (force = false) => selectedProjectCatalog.value?.get(force) ?? Promise.resolve([]),
  set: (items: api.ProjectItem[]) => selectedProjectCatalog.value?.set(items),
};

/**Slash skill candidates fetched per device and workspace (keyed cache, short TTL). */
const skillCandidatesByWs = new Map<string, ListCache<api.SkillCandidateItem>>();

export function skillCandidatesCache(workspace: string, deviceId = "local") {
  const path = workspace || "";
  const key = JSON.stringify([currentEngineNamespaceKey(), deviceId, path]);
  let cache = skillCandidatesByWs.get(key);
  if (!cache) {
    cache = createListCache(
      `skillCandidates:${key}`,
      async () => (await api.skillsApi.listForProject(path, deviceId)).items,
      { expireMs: 15_000 },
    );
    skillCandidatesByWs.set(key, cache);
  }
  return cache;
}

/**Skill entries for the slash panel (the label carries the /skill prefix). */
export function skillSlashItemsFor(workspace: string, deviceId = "local") {
  const items = skillCandidatesCache(workspace, deviceId).items.value;
  return items
    .filter((s) => s.name)
    .map((s) => ({
      type: "skill" as const,
      id: s.name,
      label: `/skill ${s.name}`,
      description: s.description || t("caches.resources.skillUseFallback"),
    }));
}

/**Refresh skill candidates: clear first and force a fetch, so the previous directory's data does not flash. */
export async function fetchSkillCandidates(workspace: string, deviceId = "local"): Promise<boolean> {
  const cache = skillCandidatesCache(workspace, deviceId);
  cache.clear();
  try {
    await cache.get(true);
    return true;
  } catch {
    return false;
  }
}

export const UNGROUPED_KEY = "__ungrouped__";

/**Sidebar grouping: project entities + ungrouped sessions. Depends on the reactive items of caches. */
export function useSidebarProjectGroups(): ComputedRef<Array<{
  key: string;
  project: api.ProjectItem | null;
  title: string;
  sessions: api.SessionItem[];
}>> {
  return computed(() => {
    const sessions = sessionsCache.items.value;
    const projects = projectsCache.items.value;
    const byProject: Record<string, api.SessionItem[]> = {};
    for (const s of sessions) {
      const key = s.project_id || UNGROUPED_KEY;
      if (!byProject[key]) byProject[key] = [];
      byProject[key].push(s);
    }
    const groups: Array<{
      key: string;
      project: api.ProjectItem | null;
      title: string;
      sessions: api.SessionItem[];
    }> = [];
    for (const p of projects) {
      groups.push({
        key: p.id,
        project: p,
        title: p.title,
        sessions: byProject[p.id] || [],
      });
    }
    const registeredIds = new Set(projects.map(project => project.id));
    const ungrouped = sessions.filter(item => !item.project_id || !registeredIds.has(item.project_id));
    if (ungrouped.length) {
      groups.push({
        key: UNGROUPED_KEY,
        project: null,
        title: t("caches.resources.ungrouped"),
        sessions: ungrouped,
      });
    }
    return groups;
  });
}

/** Skill candidate requests still use the execution context; owner catalogs do not. */
onEngineSelectionChange(() => {
  for (const cache of skillCandidatesByWs.values()) cache.clear();
  skillCandidatesByWs.clear();
});

/** Every directory belongs to the current account; an identity boundary discards the snapshot and the old requests together. */
onUserScopeReset(() => {
  for (const cache of [modelsCache, availableModelsCache, providersCache, toolsCache, skillsCache,
    rulesCache, subagentsCache, agentsCache, sessionsCache, sessionStatusCache]) cache.clear();
  for (const catalog of projectCatalogs.values()) catalog.clear();
  projectCatalogs.clear();
  for (const cache of skillCandidatesByWs.values()) cache.clear();
  skillCandidatesByWs.clear();
});
