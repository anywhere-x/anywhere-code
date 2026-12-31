#!/usr/bin/env node
/**
 * Validate the product's `@anywhere-x/*` dependency pins. The engine and device binaries come from npm
 * platform packages, so this is the gate that keeps the three installable packages on one consistent set:
 *
 *   - every `@anywhere-x/*` dependency is an exact version, locked to that same version in the lock file,
 *     resolved from an http(s) registry and carrying an integrity hash (never a link or a local path);
 *   - a package declared by more than one of backend / frontend / desktop is declared at the same version
 *     in each of them, so no installation can mix two engine releases.
 *
 * Exit code 0 when every check passes, 1 otherwise. The name is kept: it is the pin the Windows release runs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packages = ["backend", "frontend", "desktop"];
const sections = ["dependencies", "devDependencies", "optionalDependencies"];
const failures = [];

for (const dir of packages) {
  let manifest;
  let lock;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(root, dir, "package.json"), "utf8"));
    lock = JSON.parse(fs.readFileSync(path.join(root, dir, "package-lock.json"), "utf8"));
  } catch (error) {
    failures.push(`${dir}: cannot read package.json / package-lock.json (${error.message})`);
    continue;
  }
  for (const section of sections) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
      if (!name.startsWith("@anywhere-x/")) continue;
      const entry = lock.packages?.["node_modules/" + name];
      const where = `${dir}: ${name}`;
      if (!/^\d+\.\d+\.\d+$/.test(spec)) failures.push(`${where} must pin an exact version (found ${JSON.stringify(spec)})`);
      if (!entry) { failures.push(`${where} is not in ${dir}/package-lock.json`); continue; }
      if (name === "@anywhere-x/engine" || name === "@anywhere-x/device") {
        for (const os of ["darwin", "linux", "win32"]) {
          for (const cpu of ["arm64", "x64"]) {
            const platform = `${name}-${os}-${cpu}`;
            const native = lock.packages["node_modules/" + platform];
            if (entry.optionalDependencies?.[platform] !== spec || native?.version !== spec ||
                native.os?.[0] !== os || native.cpu?.[0] !== cpu || native.link ||
                !/^https:\/\//.test(native.resolved ?? "") || !native.integrity?.startsWith("sha512-")) {
              failures.push(`${dir}: missing or inconsistent platform lock for ${platform}@${spec}`);
            }
          }
        }
      }
      if (entry.link) failures.push(`${where} is a link in the lock file; it must come from the registry`);
      if (entry.version !== spec) failures.push(`${where} is locked at ${entry.version} but package.json declares ${spec}`);
      if (!/^https?:\/\//.test(entry.resolved ?? "")) failures.push(`${where} must be resolved from an http(s) registry (found ${JSON.stringify(entry.resolved)})`);
      if (!entry.integrity) failures.push(`${where} has no integrity hash in the lock file`);
    }
  }
}

// One version per package across all three installs.
const declared = new Map();
for (const dir of packages) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, dir, "package.json"), "utf8")); }
  catch { continue; } // already reported above
  for (const section of sections) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
      if (!name.startsWith("@anywhere-x/")) continue;
      if (!declared.has(name)) declared.set(name, []);
      declared.get(name).push({ dir, spec });
    }
  }
}
for (const [name, uses] of declared) {
  const versions = new Set(uses.map(use => use.spec));
  if (versions.size > 1) {
    failures.push(`${name} is declared at different versions: ${uses.map(use => `${use.dir}=${use.spec}`).join(", ")}`);
  }
}

if (failures.length) {
  for (const failure of failures) console.error(`engine pin: ${failure}`);
  process.exit(1);
}
console.log(`engine pin: ${declared.size} @anywhere-x packages are exact, locked, registry-resolved with integrity, and consistent across ${packages.join(", ")}`);
