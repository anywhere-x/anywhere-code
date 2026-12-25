/**
 * Auth store — the current product user and the login-gate state.
 *
 * There is no login yet: the startup decision is a single GET /api/auth/me, which answers the server's
 * local user while authentication is off (authEnabled=false → the route guard passes straight through).
 * `/login` is a reserved entry rendered without any login logic.
 *
 * When a deployment turns authentication on (the credential comes from its gateway), a 401 from /me
 * means "not signed in": authEnabled=true and the guard sends the user to that reserved page.
 *
 * Navigation does not happen here (router is not imported, so node tests can still load this).
 */

import { defineStore } from "pinia";
import { computed, ref } from "vue";

import * as api from "../api";
import { ApiError } from "../api";
import { adoptUserScope, clearUserScope } from "../utils/userScope";

export interface AuthUser {
  userId: string;
  username: string;
  displayName: string;
}

export const useAuthStore = defineStore("auth", () => {
  /**Whether the deployment authenticates requests (decided by /api/auth/me's authEnabled). */
  const authEnabled = ref(false);
  const user = ref<AuthUser | null>(null);
  /**Whether the startup decision has completed (the guard waits before its first navigation). */
  const loaded = ref(false);

  const isLoggedIn = computed(() => user.value !== null);

  let ensurePromise: Promise<void> | null = null;
  let authGeneration = 0;

  /**Startup decision (idempotent, in-flight merged): /me resolves the current user. 401 = the deployment
   * authenticates and this session is not signed in; an unreachable backend counts as off and passes through. */
  async function ensureLoaded(): Promise<void> {
    if (loaded.value) return;
    if (ensurePromise) return ensurePromise;
    const generation = authGeneration;
    ensurePromise = (async () => {
      try {
        const me = await api.userAuth.me();
        if (generation !== authGeneration) return;
        adoptUserScope(me.user.userId);
        authEnabled.value = me.authEnabled;
        user.value = me.user;
      } catch (err) {
        if (generation !== authGeneration) return;
        const unauthorized = err instanceof ApiError && err.status === 401;
        authEnabled.value = unauthorized;
        user.value = null;
        if (unauthorized) onUnauthorized();
      } finally {
        if (generation === authGeneration) loaded.value = true;
      }
    })().finally(() => {
      if (generation === authGeneration) ensurePromise = null;
    });
    return ensurePromise;
  }

  /** A 401 from any API call: drop the identity and scope-bound state. */
  function onUnauthorized(): void {
    authGeneration++;
    ensurePromise = null;
    loaded.value = true;
    authEnabled.value = true;
    user.value = null;
    clearUserScope();
  }

  return {
    authEnabled,
    user,
    loaded,
    isLoggedIn,
    ensureLoaded,
    onUnauthorized,
  };
});
