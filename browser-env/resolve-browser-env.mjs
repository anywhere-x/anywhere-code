#!/usr/bin/env node
/* Resolves the browser environment for frontend browser regressions and prints
 * the PLAYWRIGHT_MODULE value to use. Selection order (see AGENTS.md):
 *   1. Declared pair: the frontend tree's own playwright (repo npm install)
 *      when its required Chromium build exists in the machine cache.
 *   2. Pinned fallback: browser-env's playwright 1.61.0 + cached Chromium 1228.
 * Exits non-zero with a message when neither works; never downloads anything. */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const cacheDir = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), "Library", "Caches", "ms-playwright");
const chromiumReady = (revision) => {
  const marker = join(cacheDir, `chromium-${revision}`, "INSTALLATION_COMPLETE");
  const shellMarker = join(cacheDir, `chromium_headless_shell-${revision}`, "INSTALLATION_COMPLETE");
  return existsSync(marker) || existsSync(shellMarker);
};

const probe = (modulePath) => {
  try {
    const require = createRequire(import.meta.url);
    const { chromium } = require(modulePath);
    return Boolean(chromium && chromium.launch);
  } catch {
    return false;
  }
};

// 1. Frontend's own playwright (declared pair) with its Chromium present.
const candidates = [
  { label: "frontend-declared", path: join(root, "frontend", "node_modules", "playwright") },
  { label: "repo-declared", path: join(root, "node_modules", "playwright") },
  { label: "browser-env-pinned", path: join(dirname(fileURLToPath(import.meta.url)), "node_modules", "playwright") },
];

for (const candidate of candidates) {
  if (!probe(candidate.path)) continue;
  let revision = null;
  try {
    const require = createRequire(import.meta.url);
    const registry = JSON.parse(readFileSync(require.resolve("playwright-core/browsers.json", { paths: [candidate.path] }), "utf8"));
    revision = String(registry.browsers.find((b) => b.name === "chromium")?.revision ?? "");
  } catch { revision = null; }
  const ready = revision ? chromiumReady(revision) : true;
  if (ready) {
    console.log(candidate.path);
    process.exit(0);
  }
  process.stderr.write(`[browser-env] ${candidate.label} needs Chromium ${revision}, not in ${cacheDir}\n`);
}

// 2. Nothing resolved: print how to build the pinned fallback, then fail.
process.stderr.write(
  `[browser-env] no usable playwright/browser pair. Build the pinned fallback:\n` +
  `  cd browser-env && npm install\n` +
  `Chromium must already exist in the machine cache; this tool never downloads.\n`
);
process.exit(1);
