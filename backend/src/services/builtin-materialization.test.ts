import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { materializeBuiltinResources } from "./builtin-materialization";

describe("builtin content reconciliation", () => {
  let root: string;
  let seed: string;
  let dest: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "builtin-content-sync-"));
    seed = path.join(root, "seeds");
    dest = path.join(root, "product", "builtin");
    fs.mkdirSync(seed);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const includeAll = () => true;
  function write(base: string, name: string, content: string | Buffer): string {
    const target = path.join(base, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return target;
  }
  function sync() { return materializeBuiltinResources(seed, dest, includeAll); }
  function directoryLink(target: string, link: string): void {
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  }

  it("does no writes, copies, removals or chmods for an unchanged nested tree", () => {
    write(seed, "guide/SKILL.md", "guide");
    write(seed, "guide/references/deep/example.bin", Buffer.from([0, 255, 1, 128]));
    fs.mkdirSync(path.join(seed, "guide/empty"));
    expect(sync()).toEqual({ synced: ["guide"], pruned: [] });
    const file = path.join(dest, "guide/references/deep/example.bin");
    const past = new Date("2001-01-01T00:00:00Z");
    fs.utimesSync(file, past, past);
    const before = fs.statSync(file);
    const writes = vi.spyOn(fs, "writeFileSync");
    const copies = vi.spyOn(fs, "copyFileSync");
    const removes = vi.spyOn(fs, "rmSync");
    const chmods = vi.spyOn(fs, "chmodSync");
    expect(sync()).toEqual({ synced: [], pruned: [] });
    expect(fs.statSync(file).ino).toBe(before.ino);
    expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
    expect(writes).not.toHaveBeenCalled();
    expect(copies).not.toHaveBeenCalled();
    expect(removes).not.toHaveBeenCalled();
    expect(chmods).not.toHaveBeenCalled();
  });

  it("detects equal-size seed updates and local edits even when mtimes match", () => {
    const source = write(seed, "guide/SKILL.md", "AAAA");
    sync();
    const target = path.join(dest, "guide/SKILL.md");
    const fixed = new Date("2001-01-01T00:00:00Z");
    fs.writeFileSync(source, "BBBB");
    fs.utimesSync(source, fixed, fixed);
    fs.utimesSync(target, fixed, fixed);
    expect(sync().synced).toEqual(["guide"]);
    expect(fs.readFileSync(target, "utf8")).toBe("BBBB");
    fs.writeFileSync(target, "CCCC");
    fs.utimesSync(source, fixed, fixed);
    fs.utimesSync(target, fixed, fixed);
    expect(sync().synced).toEqual(["guide"]);
    expect(fs.readFileSync(target, "utf8")).toBe("BBBB");
  });

  it("repairs missing files, adds nested assets and prunes withdrawn assets and whole resources", () => {
    write(seed, "guide/SKILL.md", "guide");
    write(seed, "guide/old/deep.txt", "old");
    write(seed, "retired/SKILL.md", "retired");
    sync();
    fs.rmSync(path.join(seed, "guide/old"), { recursive: true });
    fs.rmSync(path.join(seed, "retired"), { recursive: true });
    write(seed, "guide/new/deep.txt", "new");
    fs.rmSync(path.join(dest, "guide/SKILL.md"));
    write(dest, "guide/local-only.txt", "local");
    write(dest, "stale-file", "stale");
    expect(sync()).toEqual({ synced: ["guide"], pruned: ["retired", "stale-file"] });
    expect(fs.readFileSync(path.join(dest, "guide/SKILL.md"), "utf8")).toBe("guide");
    expect(fs.readdirSync(path.join(dest, "guide")).sort()).toEqual(["SKILL.md", "new"]);
    expect(fs.readFileSync(path.join(dest, "guide/new/deep.txt"), "utf8")).toBe("new");
    expect(sync()).toEqual({ synced: [], pruned: [] });
  });

  it("repairs file/directory conflicts in both directions", () => {
    write(seed, "guide/asset", "file");
    write(seed, "guide/folder/child", "child");
    write(dest, "guide/asset/old", "old");
    write(dest, "guide/folder", "wrong type");
    sync();
    expect(fs.readFileSync(path.join(dest, "guide/asset"), "utf8")).toBe("file");
    expect(fs.readFileSync(path.join(dest, "guide/folder/child"), "utf8")).toBe("child");
  });

  it("replaces destination file and dangling file links without touching their targets", () => {
    write(seed, "guide/SKILL.md", "guide");
    write(seed, "guide/missing", "restored");
    const outside = path.join(root, "outside");
    const outsideFile = write(outside, "protected", "untouched");
    fs.mkdirSync(path.join(dest, "guide"), { recursive: true });
    fs.symlinkSync(outsideFile, path.join(dest, "guide/SKILL.md"));
    fs.symlinkSync(path.join(outside, "absent"), path.join(dest, "guide/missing"));
    fs.symlinkSync(path.join(outside, "absent"), path.join(dest, "dangling"));
    sync();
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("untouched");
    expect(fs.readdirSync(outside)).toEqual(["protected"]);
    expect(fs.lstatSync(path.join(dest, "guide/SKILL.md")).isFile()).toBe(true);
    expect(fs.lstatSync(path.join(dest, "guide/missing")).isFile()).toBe(true);
    expect(fs.readdirSync(dest)).toEqual(["guide"]);
  });

  it("replaces linked and dangling destination directories without following their targets", () => {
    write(seed, "guide/references/asset", "asset");
    const outside = path.join(root, "outside");
    const protectedFile = write(outside, "protected", "untouched");
    fs.mkdirSync(path.join(dest, "guide"), { recursive: true });
    directoryLink(outside, path.join(dest, "guide/references"));
    directoryLink(outside, path.join(dest, "retired"));
    directoryLink(path.join(outside, "absent"), path.join(dest, "dangling"));
    sync();
    expect(fs.readFileSync(protectedFile, "utf8")).toBe("untouched");
    expect(fs.readdirSync(outside)).toEqual(["protected"]);
    const references = path.join(dest, "guide/references");
    expect(fs.lstatSync(references).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(references, "asset"), "utf8")).toBe("asset");
    expect(fs.readdirSync(dest)).toEqual(["guide"]);
  });

  it("breaks destination hard links before repairing seed permissions", () => {
    const source = write(seed, "guide/SKILL.md", "guide");
    // Windows exposes the read-only bit through chmod/stat. POSIX retains
    // coverage of distinct owner and group modes.
    const sourceMode = process.platform === "win32" ? 0o444 : 0o644;
    const outsideMode = process.platform === "win32" ? 0o666 : 0o600;
    fs.chmodSync(source, sourceMode);
    const outside = write(root, "outside/protected", "guide");
    fs.chmodSync(outside, outsideMode);
    fs.mkdirSync(path.join(dest, "guide"), { recursive: true });
    const target = path.join(dest, "guide/SKILL.md");
    fs.linkSync(outside, target);
    expect(sync().synced).toEqual(["guide"]);
    expect(fs.statSync(target).ino).not.toBe(fs.statSync(outside).ino);
    expect(fs.statSync(outside).mode & 0o777).toBe(outsideMode);
    expect(fs.statSync(target).mode & 0o777).toBe(sourceMode);
  });

  it("replaces a linked builtin root and does not enumerate sibling business data", () => {
    write(seed, "agent.md", "agent");
    const outside = path.join(root, "outside");
    write(outside, "protected", "untouched");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    directoryLink(outside, dest);
    const sibling = write(path.dirname(dest), "sessions/history/event.json", "business data");
    const reads = vi.spyOn(fs, "readdirSync");
    sync();
    expect(fs.lstatSync(dest).isDirectory()).toBe(true);
    expect(fs.readdirSync(outside)).toEqual(["protected"]);
    expect(fs.readFileSync(sibling, "utf8")).toBe("business data");
    expect(reads.mock.calls.map(([target]) => String(target))).not.toContain(path.dirname(dest));
    expect(reads.mock.calls.map(([target]) => String(target)).some((target) => target.includes("sessions"))).toBe(false);
  });

  it.each(["file", "directory", "dangling"])("rejects a packaged %s symlink before any destination changes", (kind) => {
    write(seed, "guide/SKILL.md", "updated");
    const existing = write(dest, "guide/SKILL.md", "previous");
    const outside = path.join(root, "outside");
    const outsideFile = write(outside, "secret", "secret");
    const target = kind === "file" ? outsideFile : kind === "directory" ? outside : path.join(outside, "missing");
    if (kind === "directory") directoryLink(target, path.join(seed, "guide/link"));
    else fs.symlinkSync(target, path.join(seed, "guide/link"), "file");
    expect(sync).toThrow(/Unsupported built-in seed entry/);
    expect(fs.readFileSync(existing, "utf8")).toBe("previous");
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("secret");
  });

  it("rejects a linked package root or top-level directory seed", () => {
    const packageLink = path.join(root, "package-link");
    directoryLink(seed, packageLink);
    expect(() => materializeBuiltinResources(packageLink, dest, includeAll)).toThrow(/Invalid built-in seed directory/);
    directoryLink(path.join(root, "missing"), path.join(seed, "dangling"));
    expect(sync).toThrow(/Unsupported built-in seed symlink/);
    expect(fs.existsSync(dest)).toBe(false);
  });

  it("rejects a dangling top-level file seed", () => {
    fs.symlinkSync(path.join(root, "missing"), path.join(seed, "dangling"), "file");
    expect(sync).toThrow(/Unsupported built-in seed symlink/);
    expect(fs.existsSync(dest)).toBe(false);
  });

  it("prunes every destination entry for an empty authoritative package", () => {
    write(dest, "old/assets/file", "old");
    expect(sync()).toEqual({ synced: [], pruned: ["old"] });
    expect(fs.readdirSync(dest)).toEqual([]);
  });
});
