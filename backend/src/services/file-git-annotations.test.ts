/**file-git-annotations — parsing, directory folding and annotation projection.
 *
 * Locks three things:
 *   1. porcelain entries are projected verbatim (untracked/modified flags, C-quoted names decoded);
 *   2. directories collapse their descendants' changes and untracked `dir/` entries match their children;
 *   3. unreadable output (timeout/truncation) is unavailable, never clean.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { annotateEntries, GIT_ANNOTATIONS_COMMAND_FOR_TEST, parseGitSnapshot } from "../services/file-git-annotations";

function execResult(overrides: Record<string, unknown> = {}) {
  return { exit_code: 0, output: "", truncated: false, timed_out: false, ...overrides };
}

const OUTPUT = [
  "ROOT\t/work/repo",
  " M modified.txt",
  "M  staged.txt",
  "MM both.txt",
  "?? untracked.txt",
  "?? wholly/",
  "?? \"tab\\tt.txt\"",
].join("\n");

describe("parseGitSnapshot", () => {
  it("projects porcelain entries verbatim and decodes C-quoted names", () => {
    const answer = parseGitSnapshot(execResult({ output: OUTPUT }));
    expect(answer).toEqual({ state: "repo", snapshot: { repo_root: "/work/repo", changed: expect.any(Map) } });
    if (answer.state !== "repo") return;
    expect([...answer.snapshot.changed.entries()]).toEqual([
      ["modified.txt", { modified: true, untracked: false }],
      ["staged.txt", { modified: true, untracked: false }],
      ["both.txt", { modified: true, untracked: false }],
      ["untracked.txt", { modified: false, untracked: true }],
      ["wholly/", { modified: false, untracked: true }],
      ["tab\tt.txt", { modified: false, untracked: true }],
    ]);
  });

  it("keeps a Git bell escape distinct from the literal letter a", () => {
    const answer = parseGitSnapshot(execResult({ output: 'ROOT\t/work/repo\n?? "x\\a.txt"\n M xa.txt\n' }));
    expect(answer.state).toBe("repo");
    if (answer.state !== "repo") return;
    expect([...answer.snapshot.changed.keys()]).toEqual(["x\x07.txt", "xa.txt"]);
  });

  it("a clean repository yields an empty map, not unavailable", () => {
    const answer = parseGitSnapshot(execResult({ output: "ROOT\t/work/repo\n" }));
    expect(answer.state).toBe("repo");
    if (answer.state !== "repo") return;
    expect(answer.snapshot.changed.size).toBe(0);
  });

  it("markers map to not_repo; timeouts and truncations are unavailable, never clean", () => {
    expect(parseGitSnapshot(execResult({ output: "__GIT_NOT_REPO__\n" })).state).toBe("not_repo");
    expect(parseGitSnapshot(execResult({ output: "__GIT_MISSING__\n" })).state).toBe("not_repo");
    expect(parseGitSnapshot(execResult({ timed_out: true, exit_code: null, output: OUTPUT })).state).toBe("unavailable");
    expect(parseGitSnapshot(execResult({ truncated: true, output: OUTPUT })).state).toBe("unavailable");
    expect(parseGitSnapshot(execResult({ exit_code: 128, output: "" })).state).toBe("unavailable");
  });
});

describe("annotateEntries", () => {
  const snapshot = parseGitSnapshot(execResult({ output: OUTPUT }));

  it("annotates the repository root: files by exact path, directories by collapse", () => {
    const view = annotateEntries((snapshot as { snapshot: import("../services/file-git-annotations").GitSnapshot }).snapshot, "/work/repo", [
      { name: "modified.txt", type: "file" },
      { name: "untracked.txt", type: "file" },
      { name: "wholly", type: "directory" },
      { name: "clean.txt", type: "file" },
      { name: "cleandir", type: "directory" },
    ]);
    expect(view).toEqual({
      state: "repo", repo_root: "/work/repo",
      entries: [
        { name: "modified.txt", modified: true, untracked: false },
        { name: "untracked.txt", modified: false, untracked: true },
        { name: "wholly", modified: false, untracked: true },
      ],
    });
  });

  it("annotates nested directories through repo-relative prefixes", () => {
    const nested = annotateEntries((snapshot as { snapshot: import("../services/file-git-annotations").GitSnapshot }).snapshot, "/work/repo/wholly", [
      { name: "inner.txt", type: "file" },
      { name: "sub", type: "directory" },
    ]);
    // wholly/ is collapsed in the porcelain output; its children are not enumerated and stay clean.
    expect(nested.entries).toEqual([]);
  });

  it("directories outside the repository root get no annotations", () => {
    const outside = annotateEntries((snapshot as { snapshot: import("../services/file-git-annotations").GitSnapshot }).snapshot, "/elsewhere", [
      { name: "modified.txt", type: "file" },
    ]);
    expect(outside.entries).toEqual([]);
  });
});

describe("the fixed program against real repositories", () => {
  it("reads changed and untracked files with cwd discovery", () => {
    const temporary = mkdtempSync(join(tmpdir(), "anywhere-file-git-annotations-"));
    try {
      const base = realpathSync(temporary);
      const repo = join(base, "repo");
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
      env.GIT_CONFIG_NOSYSTEM = "1";
      env.GIT_CONFIG_GLOBAL = join(base, "fixture-gitconfig");
      mkdirSync(join(repo, "nested"), { recursive: true });
      execFileSync("git", ["init", "--quiet", "--initial-branch=main", "--template="], { cwd: repo, env });
      writeFileSync(join(repo, "committed.txt"), "one\n");
      execFileSync("git", ["add", "committed.txt"], { cwd: repo, env });
      execFileSync("git", ["-c", "user.email=f@example.com", "-c", "user.name=f", "commit", "--quiet", "-m", "init"], { cwd: repo, env });
      writeFileSync(join(repo, "committed.txt"), "two\n");
      writeFileSync(join(repo, "nested", "untracked.txt"), "new\n");

      const run = spawnSync("/bin/sh", ["-c", GIT_ANNOTATIONS_COMMAND_FOR_TEST], { cwd: join(repo, "nested"), env, encoding: "utf8" });
      expect(run.status).toBe(0);
      const answer = parseGitSnapshot(execResult({ exit_code: run.status, output: run.stdout + run.stderr }));
      expect(answer.state).toBe("repo");
      if (answer.state !== "repo") return;
      expect(answer.snapshot.repo_root).toBe(repo);
      expect([...answer.snapshot.changed.entries()]).toEqual([
        ["committed.txt", { modified: true, untracked: false }],
        ["nested/", { modified: false, untracked: true }],
      ]);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
});
