#!/usr/bin/env node
/**
 * Put a locally built engine and device into the product's installed platform packages.
 *
 * The product starts its engine and its local device from the platform packages under
 * `backend/node_modules/@anywhere-x/` (`services/engine/executable.ts`). That is the release
 * path and it does not change. This script only replaces the two executables inside those
 * packages — and the version and digest recorded for each executable — with a pair
 * built from the sibling `../anywhere-harness` checkout, so a development start runs the engine
 * currently being developed without a publish. The product's own launch logic is untouched: it
 * still resolves the program from the installed package, and cannot tell that the file changed.
 *
 * The pair is copied together or not at all: the engine and the device speak a protocol that is
 * versioned per build, so a new engine beside an old device is refused rather than started.
 * `npm install` restores the published files; so does `--restore` from the backup taken here.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROGRAMS = [
  { name: "anywhere-engine", entry: "engine", manifestKey: "engine" },
  { name: "anywhere-device", entry: "device", manifestKey: "device" },
];
const BACKUP_DIRECTORY = ".local-engine-backup";

/** The same id the harness test driver derives for a checkout (`scripts/rust-target-cache.mjs`). */
export function workspaceId(harnessRoot) {
  return createHash("sha256").update(harnessRoot).digest("hex").slice(0, 24);
}

export function platformSuffix(platform = process.platform, arch = process.arch) {
  const os = { darwin: "darwin", linux: "linux", win32: "win32" }[platform];
  const cpu = { arm64: "arm64", x64: "x64" }[arch];
  if (!os || !cpu) throw new Error(`unsupported platform for a local engine build: ${platform}/${arch}`);
  return `${os}-${cpu}`;
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function isExecutableFile(file) {
  try {
    return statSync(file).isFile() && (accessSync(file, constants.X_OK), true);
  } catch {
    return false;
  }
}

function builtAt(file) {
  return statSync(file).mtime.toISOString().slice(11, 19);
}

/**
 * @param root {string} the product repository root (holds `backend/` and `start.sh`)
 * @param harnessRoot {string} the sibling engine checkout
 * @param cacheRoot {string} the harness build cache; defaults to the machine cache
 */
export function resolveLocations(root, harnessRoot, cacheRoot = path.join(homedir(), ".cache/anywhere-harness/rust-target")) {
  const build = path.join(cacheRoot, "workspaces", workspaceId(harnessRoot), "target", "release");
  const packages = path.join(root, "backend", "node_modules", "@anywhere-x");
  return {
    build,
    workspaceManifest: path.join(harnessRoot, "packages", "engine", "Cargo.toml"),
    backup: path.join(packages, BACKUP_DIRECTORY),
    packages: PROGRAMS.map(program => ({
      ...program,
      source: path.join(build, program.name + (process.platform === "win32" ? ".exe" : "")),
      package: path.join(packages, `${program.entry}-${platformSuffix()}`),
    })),
  };
}

function manifestPath(entry) {
  return path.join(entry.package, "manifest.json");
}

function executablePath(entry) {
  return path.join(entry.package, "bin", entry.name);
}

/** The sources must be one complete pair before anything in the product is touched. */
function assertPair(sources) {
  const missing = sources.filter(entry => !isExecutableFile(entry.source));
  if (missing.length === 0) return;
  const names = missing.map(entry => entry.name).join(", ");
  throw new Error(
    `no local build for ${names} in ${path.dirname(missing[0].source)}; build the harness first (npm run cargo -- build --release in the harness), or start without --engine`,
  );
}

// Both binaries inherit the Cargo workspace version. The npm package hosting
// the local override may be older and keeps its original package.json.
function localVersion(file) {
  const section = readFileSync(file, "utf8").split(/^\s*\[workspace\.package\]\s*$/m)[1]?.split(/^\s*\[/m, 1)[0];
  const version = section?.match(/^\s*version\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?)"\s*(?:#.*)?$/m)?.[1];
  if (!version) throw new Error(`Missing or invalid workspace.package version in ${file}`);
  return version;
}

function writeManifest(entry, version) {
  const file = manifestPath(entry);
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest[entry.manifestKey].version = version;
  manifest[entry.manifestKey].sha256 = sha256(executablePath(entry));
  writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
}

function replace(from, to) {
  // Copy beside the target, then rename over it: a reader never sees a half-written program.
  const staging = `${to}.local-engine-tmp`;
  copyFileSync(from, staging);
  utimesSync(staging, statSync(from).atime, statSync(from).mtime);
  renameSync(staging, to);
}

/** Copy the locally built pair into the installed platform packages. */
export function installLocalBuild(locations) {
  assertPair(locations.packages);
  for (const entry of locations.packages) {
    if (!existsSync(manifestPath(entry))) {
      throw new Error(`${path.basename(entry.package)} is not installed under backend/node_modules/@anywhere-x; run npm install in backend first`);
    }
  }
  const version = localVersion(locations.workspaceManifest);
  mkdirSync(locations.backup, { recursive: true });
  const installed = [];
  for (const entry of locations.packages) {
    const backup = path.join(locations.backup, entry.name);
    const manifestBackup = path.join(locations.backup, `${entry.name}.manifest.json`);
    // The backup holds the published files: it is taken once, and a second local start keeps it.
    if (!existsSync(backup)) {
      copyFileSync(executablePath(entry), backup);
      copyFileSync(manifestPath(entry), manifestBackup);
    }
    replace(entry.source, executablePath(entry));
    writeManifest(entry, version);
    installed.push({ name: entry.name, builtAt: builtAt(entry.source), sha256: sha256(executablePath(entry)) });
  }
  writeFileSync(path.join(locations.backup, "local-build.json"), JSON.stringify({ harness_build: locations.build, installed }, null, 2) + "\n");
  return installed;
}

/** The harness's documented build entry: it adds --locked --offline and its own target directory. */
const HARNESS_BUILD = ["run", "cargo", "--", "build", "--release", "-p", "anywhere-engine-server", "-p", "anywhere-device-executor", "--bin", "anywhere-engine", "--bin", "anywhere-device"];

/**
 * Build the pair in the sibling engine checkout through its own test driver, so the result lands in the
 * build cache this script reads. cargo is only on PATH inside the rustup toolchain directory, so the
 * newest toolchain is put first; the exit status is the build's own.
 */
export function buildLocalPair(harnessRoot) {
  if (!existsSync(path.join(harnessRoot, "package.json"))) {
    throw new Error(`no engine checkout at ${harnessRoot}; --engine local build needs the sibling ../anywhere-harness`);
  }
  const toolchains = path.join(homedir(), ".rustup", "toolchains");
  const newest = existsSync(toolchains)
    ? readdirSync(toolchains).filter(name => !name.startsWith(".")).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]
    : undefined;
  // Only the rustup toolchain goes first: it holds cargo and nothing else. The user's own PATH keeps
  // its order after it, so the npm and node they installed are the ones that run.
  const pathValue = [newest && path.join(toolchains, newest, "bin"), process.env.PATH].filter(Boolean).join(path.delimiter);
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  console.log(`[engine] building the engine and device in ${harnessRoot}`);
  const result = spawnSync(npm, ["--prefix", harnessRoot, ...HARNESS_BUILD], { stdio: "inherit", env: { ...process.env, PATH: pathValue } });
  if (result.error) throw new Error(`could not start npm to build the engine: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`the harness build exited with status ${result.status}; the installed engine and device were not replaced`);
}

/** Put the published executables and manifests back. */
export function restorePublished(locations) {
  const marker = path.join(locations.backup, "local-build.json");
  if (!existsSync(marker)) return false;
  for (const entry of locations.packages) {
    replace(path.join(locations.backup, entry.name), executablePath(entry));
    copyFileSync(path.join(locations.backup, `${entry.name}.manifest.json`), manifestPath(entry));
  }
  rmSync(locations.backup, { recursive: true, force: true });
  return true;
}

/** What the installed packages hold right now, for the one line the launcher prints. */
export function describeInstalled(locations) {
  const local = path.join(locations.backup, "local-build.json");
  if (existsSync(local)) {
    const record = JSON.parse(readFileSync(local, "utf8"));
    const times = record.installed.map(item => `${item.name.replace("anywhere-", "")} ${item.builtAt}`).join(", ");
    return { source: "local build", detail: `from the sibling harness (built ${times})` };
  }
  // A package that is not installed yet is reported, not thrown: the launcher prints this line
  // before the application starts, and a missing install is the application's own refusal to make.
  const read = entry => {
    try {
      return JSON.parse(readFileSync(manifestPath(entry), "utf8"))[entry.manifestKey].version;
    } catch (error) {
      if (process.env.ANYWHERE_LOCAL_ENGINE_TRACE) console.error("TRACE read failed:", manifestPath(entry), error.code ?? error.name, error.message);
      return "not installed";
    }
  };
  return { source: "npm package", detail: locations.packages.map(entry => `${entry.name.replace("anywhere-", "")} ${read(entry)}`).join(", ") };
}

/**
 * argv: `<command> [build] [--harness <dir>] [--cache <dir>]`. The commands are `install`, `restore` and
 * `status`; `build` after `install` builds the pair in the harness first. The two roots default to the
 * sibling checkout and the machine cache.
 */
export async function main(argv, root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))) {
  let mode;
  let build = false;
  const options = { harness: path.resolve(root, "..", "anywhere-harness"), cache: path.join(homedir(), ".cache/anywhere-harness/rust-target") };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "build" && mode === "install") { build = true; continue; }
    if (argument === "--harness" || argument === "--cache") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${argument} needs a directory`);
      options[argument.slice(2)] = path.resolve(value);
      index += 1;
    } else if (mode === undefined) {
      mode = argument;
    } else {
      throw new Error(`unexpected argument: ${argument}`);
    }
  }
  if (!["install", "restore", "status"].includes(mode)) throw new Error(`unknown command: ${mode ?? "(none)"}`);
  if (mode === "restore") {
    const restored = restorePublished(resolveLocations(root, options.harness, options.cache));
    console.log(restored ? "[engine] restored the published engine and device from the npm packages" : "[engine] nothing to restore: the published engine and device are installed");
    return 0;
  }
  if (mode === "status") {
    const state = describeInstalled(resolveLocations(root, options.harness, options.cache));
    console.log(`[engine] ${state.source} (${state.detail})`);
    return 0;
  }
  if (mode !== "install") {
    console.error(`[engine] unknown command: ${mode ?? "(none)"}`);
    return 2;
  }
  try {
    if (build) buildLocalPair(options.harness);
    installLocalBuild(resolveLocations(root, options.harness, options.cache));
  } catch (error) {
    console.error(`[engine] ${error.message}`);
    return 1;
  }
  const state = describeInstalled(resolveLocations(root, options.harness, options.cache));
  console.log(`[engine] ${state.source} (${state.detail})`);
  return 0;
}

/** Whether this module is the program being run, not something that imported it. */
function invokedDirectly() {
  if (!process.argv[1]) return false;
  // Compare real paths: on macOS a checkout under /tmp is reached as /private/tmp, and a symlinked
  // repository would otherwise make the launcher silently do nothing.
  const real = file => { try { return realpathSync(file); } catch { return path.resolve(file); } };
  return real(process.argv[1]) === real(fileURLToPath(import.meta.url));
}

if (invokedDirectly()) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    console.error(`[engine] ${error.message}`);
    process.exit(2);
  }
}
