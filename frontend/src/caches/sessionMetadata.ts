import { computed } from "vue";
import * as api from "../api";
import { t } from "../composables/useLocale";
import { engineDirectory, activeEngineSession, applySessionArchiveState } from "../services/engineSelection";
import { engineDisplayName } from "../utils/engineDisplay";
import { assertUserScope, onUserScopeReset, userScopeOwner, userScopeVersion } from "../utils/userScope";

const snapshots = new Map<boolean, { version: string; items: api.SessionItem[] }>();
onUserScopeReset(() => { snapshots.clear(); });

function belongsToOwner(item: api.SessionItem, owner: string): boolean {
  const explicitOwner = (item as api.SessionItem & { owner_user_id?: string }).owner_user_id;
  return explicitOwner === undefined || explicitOwner === owner;
}

/** The read endpoint authorizes product IDs. The engine directory is display-only, even for removed engines. */
export function filterSessionMetadata(items: readonly api.SessionItem[], owner: string): api.SessionItem[] {
  return items.filter(item => {
    if (!belongsToOwner(item, owner)) return false;
    if (item.binding_state === "legacy_unresolved") {
      return item.connection_id === null && item.product_id === null && item.engine_session_id === null;
    }
    return item.binding_state === "bound" && !!item.connection_id && !!item.product_id && !!item.engine_session_id;
  });
}

const displayConnections = computed(() => new Map(
  (engineDirectory.value?.items.value ?? [])
    .filter(connection => connection.owner_user_id === userScopeOwner())
    .map(connection => [connection.connection_id, connection]),
));

export function sessionEngineConnection(item: api.SessionItem) {
  const owner = userScopeOwner();
  if (!owner || item.binding_state !== "bound" || !item.connection_id || !belongsToOwner(item, owner)) return undefined;
  const connection = displayConnections.value.get(item.connection_id);
  return connection?.owner_user_id === owner && connection.product_id === item.product_id ? connection : undefined;
}

export function sessionEngineLabel(item: api.SessionItem): string {
  if (item.binding_state === "legacy_unresolved") return ""; // The dedicated unresolved-history notice supplies the label.
  if (!item.connection_id) return t("sidebar.engineUnknown");
  const connection = sessionEngineConnection(item);
  if (connection?.state === "active" && connection.name) return engineDisplayName(connection);
  return t("sidebar.engineUnavailable", { id: item.connection_id });
}

/** Only a view's displayed rows are filtered. The same owner-wide catalog drives status and notifications. */
export function sessionEngineFilterOptions(items: readonly api.SessionItem[]): Array<{ id: string; label: string }> {
  const options = new Map<string, string>();
  for (const item of items) {
    if (item.connection_id && !options.has(item.connection_id)) options.set(item.connection_id, sessionEngineLabel(item));
  }
  return [...options].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label));
}

/** A cheap owner version probe avoids retransferring unchanged history. First loads publish the first
 * page immediately and then commit one full snapshot. A version change mid-scan restarts pagination. */
export async function loadSessionMetadata(archived: boolean, publish?: (items: api.SessionItem[]) => void): Promise<api.SessionItem[]> {
  const owner = userScopeOwner();
  if (!owner) return [];
  const version = userScopeVersion();
  const assertCurrent = () => assertUserScope(version);
  async function reconcileActive(items: api.SessionItem[]) {
    const active = activeEngineSession.value;
    if (archived || !active || active.archived || items.some(item => item.id === active.id)) return;
    // Absence from the normal catalog is not proof of archival. Confirm through owner metadata.
    try {
      const { item } = await api.sessions.metadata(active.id);
      assertCurrent();
      if (activeEngineSession.value !== active || !belongsToOwner(item, owner!) || item.id !== active.id
        || item.connection_id !== active.connection_id || item.product_id !== active.product_id
        || item.engine_session_id !== active.engine_session_id) return;
      if (item.archived) applySessionArchiveState([item.id], true);
    } catch (error) {
      assertCurrent();
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      // A failed metadata lookup cannot authorize closing the current conversation.
    }
  }
  const known = snapshots.get(archived);
  if (known) {
    const probe = await api.sessions.catalogVersion();
    assertCurrent();
    if (probe.catalog_version === known.version) {
      await reconcileActive(known.items);
      assertCurrent();
      return known.items;
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const all: api.SessionItem[] = [];
    const seenCursors = new Set<string>();
    let catalogVersion: string | undefined;
    let cursor: string | undefined;
    let changed = false;
    while (true) {
      assertCurrent();
      const page = await api.sessions.listCursor({ limit: 200, ...(cursor !== undefined ? { cursor } : {}), archived });
      assertCurrent();
      if (catalogVersion !== undefined && catalogVersion !== page.catalog_version) { changed = true; break; }
      catalogVersion = page.catalog_version;
      all.push(...filterSessionMetadata(page.items, owner));
      if (attempt === 0 && cursor === undefined) publish?.([...all]);
      if (!page.has_more) break;
      if (!page.items.length || !page.next_cursor || seenCursors.has(page.next_cursor)) throw new Error("Incomplete session catalog cursor page");
      cursor = page.next_cursor;
      seenCursors.add(cursor);
    }
    if (changed) continue;
    assertCurrent();
    if (catalogVersion !== undefined) snapshots.set(archived, { version: catalogVersion, items: all });
    await reconcileActive(all);
    assertCurrent();
    return all;
  }
  throw new Error("Session catalog changed during pagination; retry");
}
