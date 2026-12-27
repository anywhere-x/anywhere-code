/**
  * /api/auth/me route tests — the only route of the auth family.
  *
  * Product credential management (register / status / rotate-key) is retired and no longer mounted; the
  * authentication-exempt surface for this family is exactly this path (locked in middleware/auth.test.ts).
  * What is asserted here is the two answer shapes behind the real Route → AuthService path:
  *
  * 1. authentication off: the configured local user, `authEnabled:false`, with no credential exchange;
  * 2. authentication on: the forwarded verdict decides — a valid credential answers its user, and a missing
  *    or rejected credential is the plain 401 envelope. An X-User-Id header is never an identity source here.
  */

import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({
  authEnabled: false,
  defaultUserId: "configured-owner",
}));

vi.mock("../config", () => ({
  productConfig: {
    get auth() {
      return {
        authEnabled: config.authEnabled,
        defaultUserId: config.defaultUserId,
        userInfoUrl: "http://gateway.example/getUserInfo",
        loginBase: null,
        sessionCookieName: "Authorization",
        cacheTtlMs: 0,
        timeoutMs: 10_000,
      };
    },
  },
}));

import authRouter from "./auth";
import { authMiddleware } from "../middleware/auth";

const fetchMock = vi.fn();

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  // Same wiring as index.ts: the authenticator is mounted at the application root (it must see the full
  // request path), and the family is mounted under /api/auth behind it.
  app.use(authMiddleware());
  app.use("/api/auth", authRouter);
  return app;
}

const unauthorized = { error: "Not signed in or the sign-in has expired", code: "UNAUTHORIZED", retryable: false };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  // Stub the gateway verdict: goodA → userA, anything else is rejected with 401.
  fetchMock.mockImplementation((_url: unknown, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined;
    const token = decodeURIComponent(String(headers?.Cookie ?? "").replace(/^Authorization=/, ""));
    const accountNo = token === "goodA" ? "userA" : null;
    if (!accountNo) return Promise.resolve(new Response(JSON.stringify({ success: false }), { status: 401 }));
    return Promise.resolve(new Response(JSON.stringify({ success: true, resultValue: { accountNo } }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

describe("GET /api/auth/me", () => {
  it("authentication off: answers the configured local user without a credential exchange", async () => {
    config.authEnabled = false;
    const res = await request(makeApp()).get("/api/auth/me");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      authEnabled: false,
      user: { userId: "configured-owner", username: "configured-owner", displayName: "configured-owner" },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("authentication on, signed in: the forwarded identity is the answer", async () => {
    config.authEnabled = true;
    const res = await request(makeApp()).get("/api/auth/me").set("Cookie", "Authorization=goodA");
    expect(res.status).toBe(200);
    expect(res.body.authEnabled).toBe(true);
    expect(res.body.user.userId).toBe("USERA");
  });

  it("authentication on, not signed in: the plain 401 envelope", async () => {
    config.authEnabled = true;
    const res = await request(makeApp()).get("/api/auth/me");
    expect(res.status).toBe(401);
    expect(res.body).toEqual(unauthorized);
  });

  it("authentication on: X-User-Id never establishes an identity on the exempt path", async () => {
    config.authEnabled = true;
    const res = await request(makeApp()).get("/api/auth/me").set("X-User-Id", "attacker");
    expect(res.status).toBe(401);
  });

  it("the retired product-credential routes are no longer mounted and stay behind the authenticator", async () => {
    config.authEnabled = true;
    const app = request(makeApp());
    // Without credentials the authenticator answers first (the family is no longer exempt as a whole).
    for (const probe of [
      () => app.post("/api/auth/register").send({ engine_url: "http://attacker.example:9000" }),
      () => app.post("/api/auth/rotate-key"),
      () => app.get("/api/auth/status"),
    ]) {
      const res = await probe();
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHORIZED");
    }
    // With valid credentials there is nothing behind them.
    for (const probe of [
      () => app.post("/api/auth/register").set("Cookie", "Authorization=goodA").send({ engine_url: "http://attacker.example:9000" }),
      () => app.post("/api/auth/rotate-key").set("Cookie", "Authorization=goodA"),
      () => app.get("/api/auth/status").set("Cookie", "Authorization=goodA"),
    ]) {
      const res = await probe();
      expect(res.status).toBe(404);
    }
  });
});
