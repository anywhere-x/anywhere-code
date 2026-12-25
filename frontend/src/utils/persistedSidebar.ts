import type { ProjectSelectionScope } from "../services/projectScope";
import { builtinEngine } from "../services/engineSelection";
import { appStorage } from "./appStorage";
import { engineNamespaceKey } from "./engineConnections";

/**
 * Local persistence of sidebar layout state (appStorage: desktop userData / browser localStorage).
 *
 * Semantics: records "the user's manual layout preference for the left menu" and restores it after
 * a page refresh.
 * - expandedGroups: the expand/collapse state of project groups (keys are project ids / the
 *   ungrouped constant).
 *   Stale keys left behind after a project is removed are harmless (they have no effect while the
 *   corresponding group does not exist).
 */

const KEYS = {
  expandedGroups: "anywhere.sidebar.expandedGroups",
} as const;

/** Safe read: silently falls back to an empty set when localStorage is unavailable (private mode and so on) or parsing fails. */
export function loadExpandedGroups(scope: ProjectSelectionScope | null): Set<string> {
  if (!scope) return new Set();
  try {
    const legacy = builtinEngine.value;
    const raw = appStorage.getItem(`${KEYS.expandedGroups}:${JSON.stringify(scope.owner_user_id)}`)
      ?? (legacy?.owner_user_id === scope.owner_user_id ? appStorage.getItem(`${KEYS.expandedGroups}:${engineNamespaceKey(legacy)}`) : null);
    if (!raw) return new Set();
    const arr: unknown = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/** Safe write: failures stay silent (functionality is unaffected, only persistence is lost). */
export function saveExpandedGroups(scope: ProjectSelectionScope, value: Set<string>): void {
  try {
    appStorage.setItem(`${KEYS.expandedGroups}:${JSON.stringify(scope.owner_user_id)}`, JSON.stringify([...value]));
  } catch {
    /* ignore */
  }
}
