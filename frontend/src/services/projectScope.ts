import { computed, shallowRef } from "vue";
import { activeEngineSession } from "./engineSelection";
import { onUserScopeChange, userScopeOwner, userScopeVersion } from "../utils/userScope";

export type ProjectScope = Readonly<{ owner_user_id: string }>;
export type ProjectSelectionScope = ProjectScope;

const projectOwner = shallowRef(userScopeOwner());
onUserScopeChange(() => { projectOwner.value = userScopeOwner(); });

export const selectedProjectScope = computed<ProjectScope | null>(() => {
  const owner_user_id = projectOwner.value;
  return owner_user_id ? Object.freeze({ owner_user_id }) : null;
});
export const selectedProjectScopeKey = computed(() => projectOwner.value);

/** The registry belongs to the signed-in account, independently of the page's Engine. */
export function captureProjectScope() {
  const scope = selectedProjectScope.value;
  if (!scope || scope.owner_user_id !== userScopeOwner()) return null;
  const version = userScopeVersion();
  const current = () => version === userScopeVersion() && scope.owner_user_id === userScopeOwner();
  return {
    scope,
    current,
    assert() { if (!current()) throw new DOMException("Project scope changed", "AbortError"); },
  };
}
export type ProjectScopeCapture = NonNullable<ReturnType<typeof captureProjectScope>>;

/** Only a session resolved by the route may look up its project in the shared account registry. */
export function sessionProjectScope(sessionId: string | null): ProjectScope | null {
  const item = activeEngineSession.value;
  if (!sessionId || item?.id !== sessionId || item.archived) return null;
  const scope = selectedProjectScope.value;
  return scope?.owner_user_id === userScopeOwner() ? scope : null;
}
