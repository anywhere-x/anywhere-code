import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({ getDb: () => { throw new Error("Browser lifecycle must not access the product database"); } }));
vi.mock("./resource-service", () => ({ listMcp: () => [] }));

import { destroyDesktopBrowser, restoreDesktopBrowser, suspendDesktopBrowser } from "./browser-settings";

const operations = [
  { name: "suspend", run: suspendDesktopBrowser, method: "POST", suffix: "/suspend", confirmation: "suspended", code: "BROWSER_SUSPEND_FAILED" },
  { name: "restore", run: restoreDesktopBrowser, method: "POST", suffix: "/restore", confirmation: "restored", code: "BROWSER_RESTORE_FAILED" },
  { name: "destroy", run: destroyDesktopBrowser, method: "DELETE", suffix: "", confirmation: "destroyed", code: "BROWSER_CLEANUP_FAILED" },
] as const;
const servers = new Set<http.Server>();

async function bridge(handler: http.RequestListener): Promise<void> {
  const server = http.createServer(handler);
  servers.add(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture bridge did not acquire a port");
  vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", `http://127.0.0.1:${address.port}///`);
  vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "archive-lifecycle-fixture-secret");
}

afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  servers.clear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("desktop browser archive lifecycle helpers", () => {
  it("sends distinct authenticated suspend, restore and permanent-delete requests with affirmative receipts", async () => {
    const requests: Array<{ method?: string; path?: string; authorization?: string }> = [];
    await bridge((req, res) => {
      requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization });
      const action = operations.find(operation => req.url === `/internal/session/product-s1/browser${operation.suffix}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(action ? { [action.confirmation]: true } : {}));
    });
    for (const operation of operations) await operation.run("product-s1", { required: true });
    expect(requests).toEqual(operations.map(operation => ({
      method: operation.method,
      path: `/internal/session/product-s1/browser${operation.suffix}`,
      authorization: "Bearer archive-lifecycle-fixture-secret",
    })));
  });

  it.each(operations)("propagates $name rejections and missing confirmations as retryable failures", async operation => {
    let status = 409;
    let receipt = JSON.stringify({ error: "Product session is permanently deleted" });
    await bridge((_req, res) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(receipt);
    });
    const expected = { status: 502, code: operation.code, retryable: true };
    await expect(operation.run("product-s1", { required: true })).rejects.toMatchObject(expected);
    status = 200;
    for (const invalid of ["{}", "null", "{invalid", JSON.stringify({ [operation.confirmation]: false })]) {
      receipt = invalid;
      await expect(operation.run("product-s1", { required: true })).rejects.toMatchObject(expected);
    }
    receipt = JSON.stringify({ [operation.confirmation]: true });
    await expect(operation.run("product-s1", { required: true })).resolves.toBeUndefined();
  });

  it("does not claim desktop success for missing credentials or invalid session IDs", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:1");
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "");
    for (const operation of operations) {
      await expect(operation.run("product-s1", { required: true })).rejects.toMatchObject({ code: operation.code, status: 502 });
    }
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "fixture-secret");
    for (const sessionId of ["", "../other-owner", "s1?restore=true", "a".repeat(129)]) {
      for (const operation of operations) {
        await expect(operation.run(sessionId, { required: true })).rejects.toMatchObject({ code: operation.code, status: 502 });
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves failures and the request timeout while retaining explicit best-effort callers", async () => {
    const failure = new Error("Fixture bridge connection failed");
    const fetch = vi.fn().mockRejectedValue(failure);
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:1");
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "fixture-secret");
    for (const operation of operations) {
      await expect(operation.run("product-s1", { required: true })).rejects.toMatchObject({
        code: operation.code, status: 502, retryable: true, cause: failure,
      });
      await expect(operation.run("product-s1")).resolves.toBeUndefined();
    }
    for (const [, request] of fetch.mock.calls) expect(request.signal).toBeInstanceOf(AbortSignal);
  });

  it("has no desktop lifecycle side effects in a web deployment", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "");
    for (const operation of operations) await operation.run("product-s1", { required: true });
    expect(fetch).not.toHaveBeenCalled();
  });
});
