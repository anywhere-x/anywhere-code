import { defineConfig } from "@playwright/test";

/**
 * Where the fixture server records an `/api/*` request that no test intercepted. The server is a child
 * process whose exit code the runner never sees, so this file is how a leaked API call fails the run:
 * `tests/fixtureApiLeakTeardown.mjs` reads it after the last test. The path is fixed here once and handed to
 * both the server (through its environment) and the teardown (through the runner's own).
 */
const FIXTURE_API_LEAK_FILE = "test-results/fixture-api-leaks.jsonl";

/**
 * The browser suites run against a Vite dev server of their own, not against a product dev server that
 * happens to be running: `tests/browserSourceServer.mjs` starts one on a fixed loopback port, answers every
 * `/api/*` with 501 unless the test intercepts it, and is closed when the run ends. Nothing here reads
 * CHAT_TEST_URL; a developer's own server on 9002 is never contacted.
 */
export default defineConfig({
  testDir: "./tests",
  testMatch: /.*\.spec\.mjs$/,
  outputDir: "test-results",
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: [["list"]],
  globalTeardown: "./tests/fixtureApiLeakTeardown.mjs",
  webServer: {
    command: "node tests/browserSourceServer.mjs --port 19002",
    env: { ANYWHERE_FIXTURE_API_LEAK_FILE: FIXTURE_API_LEAK_FILE },
    // `port`, not `url`: the HTTP probe in Playwright 1.61 never returns against this server (an outside GET
    // answers 200 while the probe hangs), so availability is a TCP connect.
    port: 19002,
    reuseExistingServer: false,
    // Without this the runner kills the server outright and its temporary directory stays behind.
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    stdout: "ignore",
    stderr: "pipe",
    timeout: 120_000,
  },
  use: {
    baseURL: "http://127.0.0.1:19002",
    headless: true,
    trace: "off",
    video: "off",
    screenshot: "off",
  },
});
