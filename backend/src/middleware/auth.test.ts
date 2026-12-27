/**auth module unit tests: both shapes of resolveRequestUserId, the authMiddleware exempt surface / 401 envelope / identity pre-computation, plus the export surface lock. */

import type { Request } from "express";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

// The authentication-on shape — authMiddleware and resolveRequestUserId read the same config group,
// and the authService singleton is constructed with that config.
vi.mock("../config", () => ({
  productConfig: {
    auth: {
      authEnabled: true,
      defaultUserId: "configured-owner",
      userInfoUrl: "http://4a/eunomia-server/desk/workdesk/getUserInfo",
      loginBase: null,
      sessionCookieName: "Authorization",
      cacheTtlMs: 300_000,
      timeoutMs: 10_000,
    },
  },
}));

import * as authModule from "./auth";
import { authMiddleware, resolveRequestUserId } from "./auth";

function reqWithHeader(value?: string): Pick<Request, "get"> {
  return { get: () => value } as unknown as Pick<Request, "get">;
}

// Stub eunomia getUserInfo: token goodA→userA, goodB→userB, everything else 401.
beforeEach(() => {
  fetchMock.mockImplementation((_url: unknown, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined;
    const token = decodeURIComponent(
      String(headers?.Cookie ?? "").replace(/^Authorization=/, ""),
    );
    const accountNo = token === "goodA" ? "userA" : token === "goodB" ? "userB" : null;
    if (!accountNo) {
      return Promise.resolve(
        new Response(JSON.stringify({ success: false }), { status: 401 }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ success: true, resultValue: { accountNo } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  });
});

function makeApp(): express.Express {
  const app = express();
  app.use(authMiddleware());
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  app.get("/api/auth/me", (_req, res) => res.json({ ok: true }));
  // The retired product-registration / key-rotation family: nothing is mounted, but a probe must still
  // be answered by the authenticator (401), never by an unauthenticated 404 that leaks route existence.
  for (const retired of ["/api/auth/register", "/api/auth/rotate-key", "/api/auth/status"]) {
    app.all(retired, (_req, res) => res.status(404).json({ error: "not found" }));
  }
  app.post("/api/hooks/engine", (_req, res) => res.json({ ok: true }));
  app.get("/assets/app.js", (_req, res) => res.json({ ok: true }));
  app.get("/api/whoami", (req, res) => res.json({ userId: resolveRequestUserId(req) }));
  return app;
}

describe("resolveRequestUserId", () => {
  it("falls back to the explicitly configured user without X-User-Id", () => {
    expect(resolveRequestUserId(reqWithHeader(undefined))).toBe("configured-owner");
  });

  it("a legal X-User-Id is returned trimmed", () => {
    expect(resolveRequestUserId(reqWithHeader("  user-42  "))).toBe("user-42");
  });

  it("a blank or over-long (>256) header falls back to the explicitly configured user", () => {
    expect(resolveRequestUserId(reqWithHeader("   "))).toBe("configured-owner");
    expect(resolveRequestUserId(reqWithHeader("x".repeat(257)))).toBe("configured-owner");
  });

  it("with authentication on, the pre-computed identity wins and X-User-Id is ignored", () => {
    const req = {
      get: () => "attacker",
      authUserId: "USERA",
    } as unknown as Parameters<typeof resolveRequestUserId>[0];
    expect(resolveRequestUserId(req)).toBe("USERA");
  });
});

describe("authMiddleware (authentication on)", () => {
  it("an ordinary /api route without credentials is 401 with the { error, code, retryable } envelope", async () => {
    const res = await request(makeApp()).get("/api/whoami");
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("UNAUTHORIZED");
    expect(res.body.retryable).toBe(false);
    expect(typeof res.body.error).toBe("string");
  });

  it("invalid credentials are 401", async () => {
    const res = await request(makeApp())
      .get("/api/whoami")
      .set("Cookie", "Authorization=bad-token");
    expect(res.status).toBe(401);
  });

  it("a valid Cookie passes the verdict and the identity is propagated (accountNo uppercased)", async () => {
    const res = await request(makeApp())
      .get("/api/whoami")
      .set("Cookie", "Authorization=goodA");
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe("USERA");
  });

  it("the X-User-Id header is not an identity source", async () => {
    const res = await request(makeApp())
      .get("/api/whoami")
      .set("Cookie", "Authorization=goodB")
      .set("X-User-Id", "attacker");
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe("USERB");
  });

  it("the exempt surface is reachable without credentials: health and exactly /api/auth/me; retired callbacks are protected", async () => {
    const app = request(makeApp());
    expect((await app.get("/api/health")).status).toBe(200);
    expect((await app.get("/api/auth/me")).status).toBe(200);
    expect((await app.post("/api/hooks/engine")).status).toBe(401);
  });

  it("only /api/auth/me is exempt, not the whole /api/auth/ family: the retired registration routes need credentials", async () => {
    const app = request(makeApp());
    for (const probe of [
      () => app.post("/api/auth/register"),
      () => app.post("/api/auth/register").send({ engine_url: "http://attacker.example:9000" }),
      () => app.post("/api/auth/rotate-key"),
      () => app.get("/api/auth/status"),
      () => app.get("/api/auth/me/extra"),
      () => app.get("/api/auth/"),
    ]) {
      const res = await probe();
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHORIZED");
    }
  });

  it("non-/api paths (static assets / SPA shell) are unprotected", async () => {
    const res = await request(makeApp()).get("/assets/app.js");
    expect(res.status).toBe(200);
  });
});

describe("auth module export surface", () => {
  it("the export surface is resolveRequestUserId + authMiddleware (the authentication wiring contract)", () => {
    expect(Object.keys(authModule).sort()).toEqual(["authMiddleware", "resolveRequestUserId"]);
  });
});
