/** Default user remains a product request owner; engine JWT identifies only the product tenant. */

import { generateKeyPairSync } from "crypto";
import type { Request } from "express";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";

vi.mock("../config", () => ({
  productConfig: {
    auth: {
      authEnabled: false,
      defaultUserId: "configured-owner",
      userInfoUrl: null,
      sessionCookieName: "Authorization",
      cacheTtlMs: 300_000,
      timeoutMs: 10_000,
    },
  },
}));

import { resolveRequestUserId } from "../middleware/auth";
import { defaultUserId } from "./default-user";
import { signJwt } from "@anywhere-x/engine-sdk";

describe("default user", () => {
  it("takes the configured defaultUserId", () => {
    expect(defaultUserId()).toBe("configured-owner");
  });

  it("a request without X-User-Id falls back to the default user", () => {
    const req = { get: () => undefined } as unknown as Pick<Request, "get">;
    expect(resolveRequestUserId(req)).toBe("configured-owner");
  });

  it("keeps the product user in the product while JWT identifies only the product tenant", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const token = signJwt(
      privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      "anywhere",
      { productAuthVersion: '7', productKeyVersion: '11' },
    );
    expect(jwt.decode(token)).toMatchObject({ iss: 'anywhere', aud: 'anywhere-engine', product_auth_version: '7', product_key_version: '11' });
    expect(jwt.decode(token)).not.toHaveProperty('sub');
    expect(resolveRequestUserId({ get: () => undefined } as unknown as Pick<Request, 'get'>)).toBe('configured-owner');
  });
});
