import type { Router, RouteLocationNormalized } from "vue-router";
import { sessionOpenFailureDestination } from "./sessionOpenFailure";

type EngineRuntime = typeof import("../services/engineSelection");

const attemptVersions = new WeakMap<Router, () => number>();
/** Read the earliest navigation fence, including attempts still waiting for auth, lazy loading or metadata. */
export function currentEngineNavigationAttemptVersion(router: Router): number {
  return attemptVersions.get(router)?.() ?? 0;
}

/** Install before the async auth guard, so even navigation waiting on auth/lazy imports invalidates old work. */
export function installEngineNavigationGuards(router: Router, options: {
  loadRuntime: () => Promise<EngineRuntime>;
  scopeVersion: () => number;
  notifySessionOpenFailed: () => void;
}) {
  let generation = 0;
  attemptVersions.set(router, () => generation);
  const attempts = new WeakMap<RouteLocationNormalized, { generation: number; scope?: number }>();
  let runtime: EngineRuntime | null = null;
  router.beforeEach(to => {
    attempts.set(to, { generation: ++generation });
    return true;
  });
  const isCurrent = (to: RouteLocationNormalized) => {
    const attempt = attempts.get(to);
    return !!attempt && attempt.generation === generation
      && (attempt.scope === undefined || attempt.scope === options.scopeVersion());
  };
  router.beforeResolve(async (to, from) => {
    if (!isCurrent(to)) return false;
    const attempt = attempts.get(to)!;
    attempt.scope = options.scopeVersion();
    if (to.name === "login" || String(to.name ?? "").startsWith("spec-")) return true;
    try {
      const engines = await options.loadRuntime();
      if (!isCurrent(to)) return false;
      runtime = engines;
      const state = engines.ensureEngineDirectory();
      if (state.status.value !== "ready") await engines.loadEngineDirectory();
      if (!isCurrent(to)) return false;
      if (to.name === "chat") {
        const resolved = await engines.resolveEngineSession(String(to.params.sessionId));
        if (!isCurrent(to)) return false;
        const host = resolved.item?.side_chat_host_id;
        if (host) {
          if (host === resolved.item.id || to.query.side_chat) throw new Error("Invalid side chat host");
          return { name: "chat", params: { sessionId: host }, query: { side_chat: resolved.item.id, visit: crypto.randomUUID() } };
        }
        if (to.query.side_chat !== undefined) {
          const id = to.query.side_chat;
          if (typeof id !== "string" || !id) throw new Error("Missing side chat identity");
          const side = await engines.resolveEngineSession(id);
          if (!isCurrent(to)) return false;
          if (side.item.side_chat_host_id !== resolved.item.id || side.item.connection_id !== resolved.item.connection_id
            || side.item.product_id !== resolved.item.product_id || !side.item.agent_id) throw new Error("Side chat binding mismatch");
          to.meta.sideChatBinding = { sessionId: side.item.id, agentId: side.item.agent_id, hostId: resolved.item.id };
        }
        to.meta.resolvedEngineSession = resolved;
      }
      return true;
    } catch {
      if (!isCurrent(to)) return false;
      if (to.name === "chat") {
        options.notifySessionOpenFailed();
        return sessionOpenFailureDestination(from);
      }
      return false;
    }
  });
  router.afterEach((to, _from, failure) => {
    if (failure || !runtime || !isCurrent(to)) return;
    if (to.name === "chat" && to.meta.resolvedEngineSession) {
      runtime.openResolvedEngineSession(to.meta.resolvedEngineSession as Awaited<ReturnType<EngineRuntime["resolveEngineSession"]>>);
    } else {
      runtime.leaveEngineSession(to.name === "home");
    }
  });
}
