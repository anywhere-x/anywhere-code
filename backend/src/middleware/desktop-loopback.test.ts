import express from "express";
import request from "supertest";
import { expect, test } from "vitest";
import { createDesktopLoopbackGuard } from "./desktop-loopback";

const token = "1".repeat(64);
const header = "x-anywhere-desktop-loopback";

function fixture(secret?: string) {
  const app = express();
  app.use("/api", createDesktopLoopbackGuard(secret, "127.0.0.1"));
  app.get("/api/health", (_req, res) => res.sendStatus(200));
  app.get("/api/sessions", (_req, res) => res.sendStatus(200));
  app.post("/api/terminals/open", (_req, res) => res.sendStatus(200));
  return request(app);
}

test("a desktop listener rejects unauthenticated and other instance requests", async () => {
  const app = fixture(token);
  await app.get("/api/health").expect(401);
  await app.get("/api/sessions").set(header, "2".repeat(64)).expect(401);
  await app.post("/api/terminals/open").set(header, "short").expect(401);
  await app.get("/api/health").set(header, token).expect(200);
  await app.post("/api/terminals/open").set(header, token).expect(200);
});

test("an invalid desktop configuration fails startup and standalone keeps its own auth", async () => {
  expect(() => createDesktopLoopbackGuard("", "127.0.0.1")).toThrow();
  expect(() => createDesktopLoopbackGuard(token, "0.0.0.0")).toThrow();
  await fixture().get("/api/health").expect(200);
});
