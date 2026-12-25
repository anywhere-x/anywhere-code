import { userScopeOwner, userScopeVersion } from "./userScope";
import { t } from "../composables/useLocale";

/** UI cleanup follows a confirmed server lifecycle result, never a component unmount. */
export interface SessionResourceNamespace {
  owner_user_id: string;
  connection_id: string;
  product_id: string;
}
export interface SessionResourceClosure {
  owner: string;
  generation: number;
  sessionIds: readonly string[];
  deletedSessionIds: readonly string[];
  namespaces: readonly SessionResourceNamespace[];
}
const listeners = new Set<(closure: SessionResourceClosure) => void>();

export function onSessionResourcesClosed(listener: (closure: SessionResourceClosure) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Run every local disposer even if one canonical storage deletion fails. Report the failure
 * to the mutation caller so a failed durable cleanup is never silently acknowledged. */
export function notifySessionResourcesClosed(
  sessionIds: readonly string[], namespaces: readonly SessionResourceNamespace[] = [], deletedSessionIds: readonly string[] = [],
): void {
  const owner = userScopeOwner();
  if (!owner || (!sessionIds.length && !deletedSessionIds.length)) return;
  const closure: SessionResourceClosure = {
    owner, generation: userScopeVersion(), sessionIds: [...new Set(sessionIds)], deletedSessionIds: [...new Set(deletedSessionIds)],
    namespaces: namespaces.filter(namespace => namespace.owner_user_id === owner),
  };
  const errors: unknown[] = [];
  for (const listener of listeners) {
    try { listener(closure); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, t("chat.sideChat.cleanupFailed"));
}
