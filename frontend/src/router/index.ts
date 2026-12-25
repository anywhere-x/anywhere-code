/**
 * vue-router configuration — nested routes, where the top-level routes split the two main areas: "chat" and "settings".
 *
 * Route structure:
 *   /                       → chat root layout (global session sidebar + session content router-view)
 *     /                     → home page (hero composer)
 *     /chat/:sessionId      → session detail
 *   /settings               → settings root layout (settings left menu + settings content router-view)
 *     /settings/models      → models
 *     /settings/tools       → tools (MCP)
 *     /settings/skills      → skills
 *     /settings/rules       → rules
 *     /settings/subagents   → subagents
 *     /settings/archived    → archived sessions
 *     /settings/model-rules → redirect to model settings
 *     /settings/agent       → runtime configuration
 *
 * App.vue renders only <router-view />, and layouts are entirely owned by the top-level route components:
 * the chat area renders the global Sidebar, the settings area renders its own left column — independent and uncoupled.
 * Hash mode is used (no backend SPA fallback needed).
 */

import { createRouter, createWebHashHistory, type RouteRecordRaw } from "vue-router";

import { useAuthStore } from "../stores/auth";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { t } from "../composables/useLocale";
import { installEngineNavigationGuards } from "./engineNavigation";
import { userScopeVersion } from "../utils/userScope";
import * as engineRuntime from "../services/engineSelection";

const routes: RouteRecordRaw[] = [
  {
    path: "/",
    component: () => import("../layouts/ChatLayout.vue"),
    children: [
      { path: "", name: "home", component: () => import("../views/HomeView.vue") },
      {
        path: "chat/:sessionId",
        name: "chat",
        component: () => import("../views/ChatView.vue"),
        props: true,
      },
    ],
  },
  {
    path: "/settings",
    component: () => import("../components/settings/SettingsLayout.vue"),
    children: [
      { path: "models", name: "settings-models", component: { render: () => null } },
      { path: "tools", name: "settings-tools", component: { render: () => null } },
      { path: "skills", name: "settings-skills", component: { render: () => null } },
      { path: "rules", name: "settings-rules", component: { render: () => null } },
      { path: "subagents", name: "settings-subagents", component: { render: () => null } },
      { path: "devices", name: "settings-devices", component: { render: () => null } },
      { path: "environment", name: "settings-environment", component: { render: () => null } },
      { path: "archived", name: "settings-archived", component: { render: () => null } },
      { path: "model-rules", redirect: "/settings/models" },
      { path: "thinking", redirect: "/settings/models" },
      { path: "sandbox", redirect: "/settings/devices" },
      { path: "browser", name: "settings-browser", component: { render: () => null } },
      { path: "agent", name: "settings-agent", component: { render: () => null } },
      { path: "appearance", name: "settings-appearance", component: { render: () => null } },
      { path: "engines", name: "settings-engines", component: { render: () => null } },
    ],
  },
  // /settings redirects to the default sub-page.
  { path: "/settings", redirect: "/settings/models" },
  // /archived keeps old links working by redirecting to the settings sub-page.
  { path: "/archived", redirect: "/settings/archived" },
  // Login page (the guard's destination when auth is enabled and the user is not signed in; unreachable when auth is off).
  { path: "/login", name: "login", component: () => import("../views/LoginView.vue") },
];

// The acceptance page is registered on the dev server only; production builds do not bundle its component or sample data.
if (import.meta.env.DEV) {
  routes.push({
    path: "/spec/tool-cards",
    name: "spec-tool-cards",
    component: () => import("../views/ToolCardSpecView.vue"),
  });
}

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
});

// Register the navigation fence before the auth guard's first await.
installEngineNavigationGuards(router, {
  loadRuntime: () => Promise.resolve(engineRuntime),
  scopeVersion: userScopeVersion,
  notifySessionOpenFailed: () => ElMessage.error({ message: t("chat.sessionOpenFailed"), grouping: true }),
});

// Login-gate guard: on the first navigation, wait for the startup verdict (GET /api/auth/me; with
// authentication off it returns the server's current local user → enabled=false passes straight through,
// so the frontend is unaware of the auth switch). Authentication on and not signed in → the reserved login
// page (no login logic yet); signed in but visiting the login page → home.
router.beforeEach(async (to) => {
  const auth = useAuthStore();
  await auth.ensureLoaded();
  if (to.name === "login") {
    return auth.isLoggedIn ? { name: "home" } : true;
  }
  if (auth.authEnabled && !auth.isLoggedIn) {
    return { name: "login" };
  }
  return true;
});

/**Settings sub-page identifier (menu key). */
export type SettingsTab =
  | "models" | "tools" | "skills" | "rules" | "subagents"
  | "archived" | "agent" | "devices" | "environment" | "browser"
  | "appearance" | "engines";

/**Derive the settings sub-page identifier from the current route. */
export function currentSettingsTab(): SettingsTab | "" {
  const name = router.currentRoute.value.name?.toString() || "";
  if (name === "settings-models") return "models";
  if (name === "settings-tools") return "tools";
  if (name === "settings-skills") return "skills";
  if (name === "settings-rules") return "rules";
  if (name === "settings-subagents") return "subagents";
  if (name === "settings-archived") return "archived";
  if (name === "settings-agent") return "agent";
  if (name === "settings-devices") return "devices";
  if (name === "settings-environment") return "environment";
  if (name === "settings-browser") return "browser";
  if (name === "settings-appearance") return "appearance";
  if (name === "settings-engines") return "engines";
  return "";
}

/**Navigate to a settings sub-page (route-driven, replacing the former store.setSettingsTab). */
export function navigateSettingsTab(tab: SettingsTab) {
  void router.push({ name: `settings-${tab}` as "settings-models" });
}
