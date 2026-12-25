/**auth config group behavior locks: off by default, per-key defaults, and fallbacks for illegal numeric values. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ENV_KEYS = [
  "ANYWHERE_AUTH_USER_INFO_URL",
  "ANYWHERE_AUTH_SESSION_COOKIE_NAME",
  "ANYWHERE_AUTH_CACHE_TTL_MS",
  "ANYWHERE_AUTH_TIMEOUT_MS",
] as const;

const SAVED: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) SAVED[key] = process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (SAVED[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED[key];
  }
  vi.resetModules();
});

async function loadConfig() {
  const mod = await import("./config");
  return mod.productConfig.auth;
}

describe("auth config group", () => {
  it("authentication is off when userinfo is unset (the default shape)", async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    const auth = await loadConfig();
    expect(auth.authEnabled).toBe(false);
    expect(auth.userInfoUrl).toBeNull();
  });

  it("configuring userinfo turns it on", async () => {
    process.env.ANYWHERE_AUTH_USER_INFO_URL = "http://4a/eunomia-server/desk/workdesk/getUserInfo";
    const auth = await loadConfig();
    expect(auth.authEnabled).toBe(true);
    expect(auth.userInfoUrl).toBe("http://4a/eunomia-server/desk/workdesk/getUserInfo");
  });

  it("per-key defaults: cookie name / TTL / timeout", async () => {
    process.env.ANYWHERE_AUTH_USER_INFO_URL = "http://4a/getUserInfo";
    const auth = await loadConfig();
    expect(auth.sessionCookieName).toBe("Authorization");
    expect(auth.cacheTtlMs).toBe(300_000);
    expect(auth.timeoutMs).toBe(10_000);
  });

  it("illegal TTL/timeout values fall back to the defaults (non-numeric / negative)", async () => {
    process.env.ANYWHERE_AUTH_USER_INFO_URL = "http://4a/getUserInfo";
    process.env.ANYWHERE_AUTH_CACHE_TTL_MS = "-5";
    process.env.ANYWHERE_AUTH_TIMEOUT_MS = "abc";
    const auth = await loadConfig();
    expect(auth.cacheTtlMs).toBe(300_000);
    expect(auth.timeoutMs).toBe(10_000);
  });

  it("legal custom values take effect", async () => {
    process.env.ANYWHERE_AUTH_USER_INFO_URL = "http://4a/getUserInfo";
    process.env.ANYWHERE_AUTH_SESSION_COOKIE_NAME = "X-Session";
    process.env.ANYWHERE_AUTH_CACHE_TTL_MS = "60000";
    process.env.ANYWHERE_AUTH_TIMEOUT_MS = "3000";
    const auth = await loadConfig();
    expect(auth.sessionCookieName).toBe("X-Session");
    expect(auth.cacheTtlMs).toBe(60_000);
    expect(auth.timeoutMs).toBe(3000);
  });
});
