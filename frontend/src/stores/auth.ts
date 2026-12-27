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
 * An expired session is not a verdict forever: `onUnauthorized()` drops the identity and invalidates
 * the startup decision, so the next `ensureLoaded()` asks /me again — after the user signs in at the
 * gateway and returns, the guard re-checks instead of bouncing them back to the login page. The
 * re-check is only armed by an explicit user action (`retryAfterUnauthorized()`); a bare 401 never
 * re-arms itself, so there is no /me → 401 → /me loop.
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
  /**
   * After `onUnauthorized()` the store holds "not signed in" and `loaded` stays true: `ensureLoaded()`
   * answers from that state without a request. Only an explicit user action (re-entering the app from
   * the login page) calls `retryAfterUnauthorized()`, which discards the verdict so the next
   * `ensureLoaded()` asks /me again. The verdict is re-armed by that action alone — never by the 401
   * itself.
   */
  let unauthorizedVerdict = false;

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
        if (unauthorized) {
          onUnauthorized();
        } else {
          authEnabled.value = false;
          user.value = null;
        }
      } finally {
        if (generation === authGeneration) loaded.value = true;
      }
    })().finally(() => {
      if (generation === authGeneration) ensurePromise = null;
    });
    return ensurePromise;
  }

  /**
   * A 401 from any API call: drop the identity and scope-bound state and record "not signed in" as the
   * current verdict. The verdict stays until `retryAfterUnauthorized()`; it is not cleared here,
   * because a 401 must not schedule its own re-check.
   */
  function onUnauthorized(): void {
    authGeneration++;
    ensurePromise = null;
    loaded.value = true;
    authEnabled.value = true;
    user.value = null;
    unauthorizedVerdict = true;
    clearUserScope();
  }

  /**
   * An explicit user action after a signed-out verdict (the login page's "back to app" navigation
   * guard): allow the next `ensureLoaded()` to ask /me again. No request is issued here.
   */
  function retryAfterUnauthorized(): void {
    if (!unauthorizedVerdict) return;
    unauthorizedVerdict = false;
    loaded.value = false;
  }

  return {
    authEnabled,
    user,
    loaded,
    isLoggedIn,
    ensureLoaded,
    onUnauthorized,
    retryAfterUnauthorized,
  };
});
