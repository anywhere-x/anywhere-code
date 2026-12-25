import { builtinEngine } from "../services/engineSelection";
import type { ProjectScope } from "../services/projectScope";
import { appStorage } from "./appStorage";
import { engineNamespaceKey } from "./engineConnections";

const PROJECT_KEY = "anywhere.selection.projectId";
const WORKSPACE_KEY = "anywhere:project-workspace";

function preferenceKey(key: string, scope: ProjectScope, ...parts: string[]): string {
  return `${key}:${JSON.stringify([scope.owner_user_id, ...parts])}`;
}

function read(key: string, scope: ProjectScope, ...parts: string[]): string {
  try {
    const saved = appStorage.getItem(preferenceKey(key, scope, ...parts));
    if (saved !== null) return saved;
    // The former built-in preference includes this account's ID. Unscoped keys do not.
    const builtin = builtinEngine.value;
    return builtin && builtin.owner_user_id === scope.owner_user_id
      ? appStorage.getItem(`${key}:${engineNamespaceKey(builtin, ...parts)}`) ?? "" : "";
  } catch { return ""; }
}

function remember(key: string, value: string): void {
  try { appStorage.setItem(key, value); }
  catch { /* Optional preference storage. */ }
}

export function readLastHomeProject(scope: ProjectScope): string {
  return read(PROJECT_KEY, scope);
}

export function rememberHomeProject(scope: ProjectScope, projectId: string): void {
  remember(preferenceKey(PROJECT_KEY, scope), projectId);
}

export function readRememberedWorkspace(scope: ProjectScope, projectId: string): string {
  return read(WORKSPACE_KEY, scope, projectId);
}

export function rememberWorkspace(scope: ProjectScope, projectId: string, workspaceId: string): void {
  remember(preferenceKey(WORKSPACE_KEY, scope, projectId), workspaceId);
}
