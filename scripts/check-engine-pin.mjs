#!/usr/bin/env node
/** Validate that local engine dependencies come from the clean checkout pinned by engine/REVISION. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { declaredEngineRoot } from "../desktop/scripts/remote-device-runtime-engine.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const expected = fs.readFileSync(path.join(root, "engine/REVISION"), "utf8").trim();
if (!/^[0-9a-f]{40}$/u.test(expected)) {
  console.error("engine/REVISION must contain one full commit SHA");
  process.exit(1);
}

const engine = await declaredEngineRoot(root);
for (const dir of ['backend', 'frontend', 'desktop']) {
  const read = name => JSON.parse(fs.readFileSync(path.join(root, dir, name), 'utf8'));
  const manifest = read('package.json');
  const lock = read('package-lock.json');
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
      if (!name.startsWith('@anywhere-x/')) continue;
      const entry = lock.packages?.['node_modules/' + name];
      if (!/^\d+\.\d+\.\d+$/.test(spec) || entry?.version !== spec || entry.link ||
          !/^https?:\/\//.test(entry.resolved ?? '') || !entry.integrity) {
        throw new Error(`${dir}: ${name} must use a locked registry version`);
      }
    }
  }
}
const head = execFileSync("git", ["-C", engine, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const dirty = execFileSync("git", ["-C", engine, "status", "--porcelain"], { encoding: "utf8" }).trim();
if (head !== expected || dirty) {
  console.error("Resolved Anywhere Harness checkout must be clean and equal engine/REVISION");
  process.exit(1);
}
console.log(`engine pin ${expected} matches the resolved checkout`);
