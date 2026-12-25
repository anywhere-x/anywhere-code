/**
  * AuthService verdict surface locks: the three response shapes, the three 401 sources (non-200/network error/timeout),
  * cache hits and TTL expiry, in-flight merging, the three credential sources and the two-credential order.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProductConfig } from "../config";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

import { AuthService, AuthUnauthorizedError } from "./auth-service";

function makeConfig(overrides: Partial<ProductConfig["auth"]> = {}): ProductConfig["auth"] {
  return {
    authEnabled: true,
    userInfoUrl: "http://auth.local/getUserInfo",
    sessionCookieName: "Authorization",
    cacheTtlMs: 5 * 60 * 1000,
    timeoutMs: 10_000,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  fetchMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("reverse host login revocation", () => {
  it("rejects a locally revoked credential immediately despite a cached user and a late in-flight response", async () => {
    const service = new AuthService(makeConfig());
    fetchMock.mockResolvedValueOnce(jsonResponse({ userId: "alice" }));
    const headers = { authorization: "Bearer cached-login" };
    await service.requireUser(headers);
    service.revokeCredentials(headers);
    await expect(service.requireUser(headers)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const otherHeaders = { authorization: "Bearer pending-login" };
    const pending = service.requireUser(otherHeaders);
    service.revokeCredentials(otherHeaders);
    finish(jsonResponse({ userId: "alice" }));
    await expect(pending).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(service.requireUser(otherHeaders)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    fetchMock.mockResolvedValueOnce(jsonResponse({ userId: "bob" }));
    expect((await service.requireUser({ authorization: "Bearer another-account" })).userId).toBe("BOB");
  });
});

describe("AuthService.requireUser response shapes", () => {
  it("resultValue shape (4A): accountNo cascade plus nickname", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        successful: true,
        resultValue: {
          accountNo: " userA ",
          accountNickName: "Zhang San",
          timestamp: 1700000000000,
        },
      }),
    );
    const user = await new AuthService(makeConfig()).requireUser({
      cookie: "Authorization=tokA",
    });
    expect(user).toEqual({
      userId: "USERA",
      username: "USERA",
      displayName: "Zhang San",
      createTime: 1700000000000,
    });
  });

  it("data shape: falls back to accountName when accountNo is absent", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: true, data: { accountName: "fallback-id", accountId: "x" } }),
    );
    const user = await new AuthService(makeConfig()).requireUser({
      authorization: "Bearer tokA",
    });
    expect(user.userId).toBe("FALLBACK-ID");
  });

  it("direct userId shape (without the success check)", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ userId: "userC" }));
    const user = await new AuthService(makeConfig()).requireUser({
      "x-ls-token": "tokC",
    });
    expect(user.userId).toBe("USERC");
  });

  it("resultValue sentinel account rejection → 401", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ successful: true, resultValue: { accountNo: "_default_" } }),
    );
    await expect(
      new AuthService(makeConfig()).requireUser({ cookie: "Authorization=tokA" }),
    ).rejects.toBeInstanceOf(AuthUnauthorizedError);
  });

  it("success=false → 401", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: false, data: { accountNo: "u" } }));
    await expect(
      new AuthService(makeConfig()).requireUser({ cookie: "Authorization=tokA" }),
    ).rejects.toBeInstanceOf(AuthUnauthorizedError);
  });
});

describe("the three 401 sources", () => {
  it("non-200 → 401", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 502));
    await expect(
      new AuthService(makeConfig()).requireUser({ cookie: "Authorization=tokA" }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("network error → 401 (authentication-service unreachable message)", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(
      new AuthService(makeConfig()).requireUser({ cookie: "Authorization=tokA" }),
    ).rejects.toMatchObject({ status: 401, message: expect.stringContaining("unreachable") });
  });

  it("timeout (AbortError) → 401", async () => {
    fetchMock.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    );
    const service = new AuthService(makeConfig({ timeoutMs: 5 }));
    await expect(
      service.requireUser({ cookie: "Authorization=tokA" }),
    ).rejects.toBeInstanceOf(AuthUnauthorizedError);
  });

  it("no credentials at all → 401 (no remote call)", async () => {
    await expect(new AuthService(makeConfig()).requireUser({})).rejects.toBeInstanceOf(
      AuthUnauthorizedError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("cache and concurrency", () => {
  it("a second request with the same token hits the remote once (cache hit)", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ userId: "userA" }));
    const service = new AuthService(makeConfig());
    await service.requireUser({ cookie: "Authorization=tokA" });
    await service.requireUser({ cookie: "Authorization=tokA" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refetches the remote after the TTL expires", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ userId: "userA" })));
    const service = new AuthService(makeConfig({ cacheTtlMs: 1000 }));
    await service.requireUser({ cookie: "Authorization=tokA" });
    vi.advanceTimersByTime(1500);
    await service.requireUser({ cookie: "Authorization=tokA" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("in-flight merging: concurrent requests with the same token hit the remote once", async () => {
    let release!: (value: Response) => void;
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (release = resolve)),
    );
    const service = new AuthService(makeConfig());
    const first = service.requireUser({ cookie: "Authorization=tokA" });
    const second = service.requireUser({ cookie: "Authorization=tokA" });
    release(jsonResponse({ userId: "userA" }));
    const [a, b] = await Promise.all([first, second]);
    expect(a.userId).toBe("USERA");
    expect(b.userId).toBe("USERA");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("different tokens do not share the cache", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ userId: "userA" })));
    const service = new AuthService(makeConfig());
    await service.requireUser({ cookie: "Authorization=tokA" });
    await service.requireUser({ cookie: "Authorization=tokB" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("credential order", () => {
  it("Cookie before the Authorization header: the second credential is only tried when the first fails", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
    fetchMock.mockResolvedValueOnce(jsonResponse({ userId: "userB" }));
    const user = await new AuthService(makeConfig()).requireUser({
      cookie: "Authorization=tokA",
      authorization: "tokB",
    });
    expect(user.userId).toBe("USERB");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("forwards as Cookie: Authorization=<token> (Bearer stripped)", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ userId: "userA" }));
    await new AuthService(makeConfig()).requireUser({ authorization: "Bearer tokA" });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({ Cookie: "Authorization=tokA" });
  });
});
