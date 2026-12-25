import type { RouteLocationNormalized } from "vue-router";

/** A cold deep link has no mounted page to retain; later failures cancel the navigation. */
export function sessionOpenFailureDestination(from: Pick<RouteLocationNormalized, "matched">) {
  return from.matched.length === 0 ? { name: "home", replace: true } as const : false;
}
