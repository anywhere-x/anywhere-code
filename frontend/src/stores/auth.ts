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
 * A failed `/me` is not a verdict either. Only an answer can say "authentication is off": a 200 with
 * `authEnabled=false`, or a 404 from a deployment that does not serve the auth family at all. A 5xx or
 * a network error means the product backend could not be asked - a reverse proxy answering for a
 * backend that is down, say - and concluding "off" from that would drop the user into the app, where
 * every request then fails with a 401 that is never re-examined until a manual reload. So that case
 * leaves the decision open: `loaded` stays false, `error` says what happened, and the next navigation
 * asks again. Navigation is a user action, so this retries once per navigation and never on a timer.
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

/** Why the startup decision could not be made: the product backend was asked and did not answer. */
export interface AuthLoadError {
  /** The HTTP status; 0 when the request did not complete at all. */
  status: number;
  /** The code the backend named, when it answered with the product's error envelope. */
  code: string;
}

export const useAuthStore = defineStore("auth", () => {
  /**Whether the deployment authenticates requests (decided by /api/auth/me's authEnabled). */
  const authEnabled = ref(false);
  const user = ref<AuthUser | null>(null);
  /**Whether the startup decision has completed (the guard waits before its first navigation). */
  const loaded = ref(false);
  /**
   * The last `/me` that could not be answered (a 5xx or a network error), for the caller to display.
   * It is set together with `loaded=false`, and cleared by the next answer of any kind. The store
   * records it and nothing more: no view reads it yet, and the next navigation asks again on its own.
   */
  const error = ref<AuthLoadError | null>(null);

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

  /**
   * Startup decision (idempotent, in-flight merged): /me resolves the current user. 401 = the deployment
   * authenticates and this session is not signed in. A backend that could not answer leaves the
   * decision open, to be asked again on the next navigation.
   */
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
        error.value = null;
        loaded.value = true;
      } catch (err) {
        if (generation !== authGeneration) return;
        const status = err instanceof ApiError ? err.status : 0;
        const code = err instanceof ApiError ? err.code : "";
        if (status === 401) {
          onUnauthorized();
        } else if (status === 404) {
          // Nothing serves the auth family here: the deployment has no authentication to turn on.
          authEnabled.value = false;
          user.value = null;
          error.value = null;
          loaded.value = true;
        } else {
          // Not an answer about authentication. Whatever was believed before is not evidence that
          // it is off, so neither flag is changed; the identity is kept only if an earlier answer gave one.
          error.value = { status, code };
        }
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
    error.value = null;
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
    error,
    isLoggedIn,
    ensureLoaded,
    onUnauthorized,
    retryAfterUnauthorized,
  };
});
