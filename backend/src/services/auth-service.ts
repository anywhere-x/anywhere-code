/**
  * Forwarding authentication: the inbound credential is forwarded as is to the standard user-info endpoint (eunomia
  * getUserInfo) for the verdict — the product backend does not verify signatures locally; 4A keeps the final say.
 *
  * Credential sources (tried in order, first hit wins):
  *   1. the Cookie `<sessionCookieName>` (may be several)
  *   2. the `Authorization` header (strip the `Bearer ` prefix and treat it as the same credential)
  *   3. the `X-Ls-Token` header
 *
  * Verdict: forward `Cookie: Authorization=<token>` in a GET to `userInfoUrl`; HTTP 200 that parses into a user
  * means authenticated; non-200 / parse failure / timeout → 401.
  * Results are cached per token for `cacheTtlMs` (5 minutes by default) and in-flight requests are merged (the same
  * token hits the remote once even when concurrent).
 */
import type { IncomingHttpHeaders } from "node:http";
import { createHash } from "node:crypto";

import { productConfig, type ProductConfig } from "../config";
import { normalizeAccountNo } from "./account-no";

/** Backup token header for UniAuth / desktop sign-in state. Inbound Node header names are lowercase. */
const LS_TOKEN_HEADER = "x-ls-token";

export interface AuthenticatedUser {
  /** Normalized account (accountNo, uppercased) — the value of the engine JWT sub. */
  userId: string;
  username: string;
  displayName: string;
  createTime: number;
}

/** Response shape of eunomia getUserInfo (userId directly, or under data / resultValue). */
interface RemoteAuthResponse {
  success?: boolean;
  successful?: boolean;
  code?: string;
  message?: string;
  userId?: string | null;
  data?: RemoteUserRecord | { userId?: string | null } | null;
  resultValue?: RemoteUserRecord | { userId?: string | null } | null;
}

interface RemoteUserRecord {
  accountId?: string | null;
  accountNo?: string | null;
  accountName?: string | null;
  accountNickName?: string | null;
  accountTitle?: string | null;
  timestamp?: number | null;
  accountCreatetime?: string | null;
}

export class AuthUnauthorizedError extends Error {
  readonly status = 401;
  /** Error envelope fields (the { error, code, retryable } convention). */
  readonly code = "UNAUTHORIZED";
  readonly retryable = false;
  constructor(message = "Not signed in or the sign-in has expired") {
    super(message);
    this.name = "AuthUnauthorizedError";
  }
}

type SessionCredential =
  | { kind: "cookie"; value: string }
  | { kind: "ls-token"; value: string };

interface CachedUserInfo {
  user: AuthenticatedUser;
  expiresAt: number;
}

function normalizeHeaderValue(value: string | string[] | undefined | null): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  const text = raw?.trim();
  return text ? text : null;
}

function stripBearerPrefix(value: string): string {
  const match = value.match(/^Bearer\s+(.+)$/i);
  return (match?.[1] ?? value).trim() || value;
}

function parseCookieHeaderValues(
  cookieHeader: string | undefined,
  cookieName: string,
): string[] {
  if (!cookieHeader || !cookieName.trim()) return [];
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const separator = part.indexOf("=");
      if (separator < 0) return null;
      const key = part.slice(0, separator).trim();
      if (key !== cookieName) return null;
      const raw = part.slice(separator + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    })
    .filter((value): value is string => Boolean(normalizeHeaderValue(value)));
}

function extractSessionCredentials(
  headers: IncomingHttpHeaders,
  sessionCookieName: string,
): SessionCredential[] {
  const credentials: SessionCredential[] = [];
  const seen = new Set<string>();
  const add = (kind: SessionCredential["kind"], raw: string | null) => {
    if (!raw) return;
    const value = stripBearerPrefix(raw);
    if (!value.trim()) return;
    const key = `${kind}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    credentials.push({ kind, value });
  };

  for (const value of parseCookieHeaderValues(headers.cookie, sessionCookieName)) {
    add("cookie", value);
  }
  add("cookie", normalizeHeaderValue(headers.authorization));
  add("ls-token", normalizeHeaderValue(headers[LS_TOKEN_HEADER]));
  return credentials;
}

function toAuthenticatedUser(payload: RemoteAuthResponse): AuthenticatedUser {
  const record = payload as Record<string, unknown>;
  if (hasRemoteUserId(record)) {
    return mapUserInfoShape(record as { userId?: string | null });
  }
  const data = (record.data ?? record.resultValue) as Record<string, unknown> | null | undefined;
  if (hasRemoteUserId(data)) {
    return mapUserInfoShape(data as { userId?: string | null });
  }
  const isSuccessful = record.success ?? record.successful;
  if (!isSuccessful || !data) {
    throw new AuthUnauthorizedError();
  }
  return mapUserRecord(data as RemoteUserRecord);
}

function hasRemoteUserId(value: unknown): boolean {
  return Boolean(
    value && typeof value === "object" && !Array.isArray(value) && "userId" in value,
  );
}

function mapUserInfoShape(data: { userId?: string | null }): AuthenticatedUser {
  const userId = normalizeAccountNo(data.userId);
  if (!userId) throw new AuthUnauthorizedError();
  return { userId, username: userId, displayName: userId, createTime: Date.now() };
}

function mapUserRecord(data: RemoteUserRecord): AuthenticatedUser {
  const rawUserId =
    normalizeHeaderValue(data.accountNo)
    ?? normalizeHeaderValue(data.accountName)
    ?? normalizeHeaderValue(data.accountId);
  const userId = normalizeAccountNo(rawUserId);
  if (!userId) throw new AuthUnauthorizedError();
  const displayName =
    normalizeHeaderValue(data.accountNickName)
    ?? normalizeHeaderValue(data.accountTitle)
    ?? userId;
  return {
    userId,
    username: userId,
    displayName,
    createTime: parseRemoteCreateTime(data),
  };
}

function parseRemoteCreateTime(data: RemoteUserRecord): number {
  if (typeof data.timestamp === "number" && Number.isFinite(data.timestamp)) {
    return data.timestamp;
  }
  const text = normalizeHeaderValue(data.accountCreatetime);
  if (!text) return Date.now();
  const timestamp = Date.parse(text.replace(" ", "T"));
  return Number.isFinite(timestamp) ? timestamp : Date.now();
}

export class AuthService {
  private readonly cache = new Map<string, CachedUserInfo>();
  private readonly pending = new Map<string, Promise<AuthenticatedUser>>();
  private readonly revoked = new Set<string>();

  /** Product logout revokes the captured login immediately, independent of upstream availability/cache TTL. */
  revokeCredentials(headers: IncomingHttpHeaders): void {
    for (const credential of extractSessionCredentials(headers, this.config.sessionCookieName)) {
      this.revoked.add(createHash("sha256").update(credential.value).digest("hex"));
      this.cache.delete(credential.kind === "cookie" ? `sid:${credential.value}` : `lst:${credential.value}`);
    }
  }
  private assertNotRevoked(credential: SessionCredential): void {
    if (this.revoked.has(createHash("sha256").update(credential.value).digest("hex"))) throw new AuthUnauthorizedError();
  }

    /** Full-sweep threshold on top of lazy expiry of individual entries: dead keys produced by token rotation
      *  only accumulate over the process lifetime, so once the threshold is crossed expired entries are swept along
      *  (no timer; the sweep rides on authentication requests). */
  private static readonly CACHE_SWEEP_THRESHOLD = 512;

  constructor(private readonly config: ProductConfig["auth"]) {}

  async requireUser(headers: IncomingHttpHeaders): Promise<AuthenticatedUser> {
    const credentials = extractSessionCredentials(headers, this.config.sessionCookieName);
    if (!credentials.length) {
      throw new AuthUnauthorizedError();
    }

    let lastError: unknown = null;
    for (const credential of credentials) {
      try {
        return await this.requireSessionUser(credential);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof AuthUnauthorizedError ? lastError : new AuthUnauthorizedError();
  }

  private sweepExpiredCache(): void {
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt <= now) {
        this.cache.delete(key);
      }
    }
  }

  private async requireSessionUser(credential: SessionCredential): Promise<AuthenticatedUser> {
    this.assertNotRevoked(credential);
    if (this.cache.size > AuthService.CACHE_SWEEP_THRESHOLD) {
      this.sweepExpiredCache();
    }
    const cacheKey = credential.kind === "cookie" ? `sid:${credential.value}` : `lst:${credential.value}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.user;
    }
    if (cached) {
      this.cache.delete(cacheKey);
    }

    const inFlight = this.pending.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const request = this.fetchUser(credential, cacheKey);
    this.pending.set(cacheKey, request);
    void request
      .finally(() => {
        if (this.pending.get(cacheKey) === request) {
          this.pending.delete(cacheKey);
        }
      })
      .catch(() => {});
    return request;
  }

  private async fetchUser(
    credential: SessionCredential,
    cacheKey: string,
  ): Promise<AuthenticatedUser> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await fetch(this.config.userInfoUrl as string, {
        method: "GET",
        headers: {
          Cookie: `${this.config.sessionCookieName}=${encodeURIComponent(credential.value)}`,
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AuthUnauthorizedError();
      }
      const payload = (await response.json()) as RemoteAuthResponse;
      const user = toAuthenticatedUser(payload);
      this.assertNotRevoked(credential);
      this.cache.set(cacheKey, {
        user,
        expiresAt: Date.now() + this.config.cacheTtlMs,
      });
      return user;
    } catch (error) {
      if (error instanceof AuthUnauthorizedError) throw error;
      throw new AuthUnauthorizedError("Authentication service unreachable or returned an unexpected response");
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** Process-level singleton (constructed once with productConfig). */
export const authService = new AuthService(productConfig.auth);
