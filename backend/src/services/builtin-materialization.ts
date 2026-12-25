import fs from "fs";
import path from "path";

type SeedEntry =
  | { kind: "file"; content: Buffer; mode: number }
  | { kind: "directory"; children: Map<string, SeedEntry> };

function statIfPresent(target: string): fs.Stats | undefined {
  try { return fs.lstatSync(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Snapshot before mutating the destination; packaged links/special files are never followed. */
function readSeed(target: string): SeedEntry {
  const stat = fs.lstatSync(target);
  if (stat.isFile()) return { kind: "file", content: fs.readFileSync(target), mode: stat.mode & 0o777 };
  if (stat.isDirectory()) {
    return {
      kind: "directory",
      children: new Map(fs.readdirSync(target).map((name) => [name, readSeed(path.join(target, name))])),
    };
  }
  throw new Error(`Unsupported built-in seed entry (expected a regular file or directory): ${target}`);
}

function ensureDirectory(target: string): boolean {
  const stat = statIfPresent(target);
  if (stat?.isDirectory()) return false;
  if (stat) fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  return true;
}

function syncEntry(seed: SeedEntry, target: string): boolean {
  if (seed.kind === "directory") {
    let changed = ensureDirectory(target);
    for (const [name, child] of seed.children) {
      if (syncEntry(child, path.join(target, name))) changed = true;
    }
    for (const name of fs.readdirSync(target)) {
      if (seed.children.has(name)) continue;
      // rmSync removes a symlink itself, including dangling links; it never walks its target.
      fs.rmSync(path.join(target, name), { recursive: true, force: true });
      changed = true;
    }
    return changed;
  }

  const stat = statIfPresent(target);
  if (stat?.isFile() && stat.nlink === 1 && stat.size === seed.content.length && fs.readFileSync(target).equals(seed.content)) {
    if ((stat.mode & 0o777) === seed.mode) return false;
    fs.chmodSync(target, seed.mode);
    return true;
  }
  // Unlink rather than write through destination links (including hard links) or type conflicts.
  if (stat) fs.rmSync(target, { recursive: true, force: true });
  fs.writeFileSync(target, seed.content, { mode: seed.mode });
  fs.chmodSync(target, seed.mode);
  return true;
}

/**
 * Reconcile one exclusively product-owned builtin directory against its package seeds.
 * Reads actual bytes on every invocation: no mtime shortcut or persistent cache can hide local edits.
 * Only the dedicated destination tree is traversed; ancestors and sibling business data are untouched.
 * The configured data-root parent is trusted, but links at/below the destination root are replaced.
 */
export function materializeBuiltinResources(
  seedRoot: string,
  destRoot: string,
  include: (name: string, stat: fs.Stats) => boolean,
): { synced: string[]; pruned: string[] } {
  if (!fs.lstatSync(seedRoot).isDirectory()) throw new Error(`Invalid built-in seed directory: ${seedRoot}`);
  const seeds = new Map<string, SeedEntry>();
  for (const name of fs.readdirSync(seedRoot)) {
    const source = path.join(seedRoot, name);
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink()) throw new Error(`Unsupported built-in seed symlink: ${source}`);
    if (include(name, stat)) seeds.set(name, readSeed(source));
  }

  ensureDirectory(destRoot);
  const synced: string[] = [];
  for (const [name, seed] of seeds) {
    if (syncEntry(seed, path.join(destRoot, name))) synced.push(name);
  }
  const pruned: string[] = [];
  for (const name of fs.readdirSync(destRoot)) {
    if (seeds.has(name)) continue;
    fs.rmSync(path.join(destRoot, name), { recursive: true, force: true });
    pruned.push(name);
  }
  return { synced, pruned };
}
