import type { RouteLocationNormalized } from "vue-router";

/** The slice of the auth store the login gate reads (the real store satisfies it; tests may pass a stub). */
export interface AuthGateStore {
  loaded: boolean;
  authEnabled: boolean;
  isLoggedIn: boolean;
  ensureLoaded(): Promise<void>;
  retryAfterUnauthorized(): void;
}

/**
 * Login gate: on the first navigation, wait for the startup verdict (GET /api/auth/me; with
 * authentication off it returns the server's current local user → enabled=false passes straight
 * through, so the frontend is unaware of the auth switch). Authentication on and not signed in →
 * the reserved login page (no login logic yet); signed in but visiting the login page → home.
 *
 * Leaving the login page is the explicit user action that re-checks an expired session: a session
 * invalidated by a 401 stays signed out until then, so the 401 never schedules its own /me re-check.
 */
export function createLoginGateGuard(auth: () => AuthGateStore) {
  return async (to: RouteLocationNormalized, from: RouteLocationNormalized): Promise<true | { name: "login" | "home" }> => {
    const store = auth();
    if (from.name === "login" && to.name !== "login") store.retryAfterUnauthorized();
    await store.ensureLoaded();
    if (to.name === "login") {
      return store.isLoggedIn ? { name: "home" } : true;
    }
    if (store.authEnabled && !store.isLoggedIn) {
      return { name: "login" };
    }
    return true;
  };
}
