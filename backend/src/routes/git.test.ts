/**`/api/git/status` — device-side git facts.
 *
  * Locks four things:
  *   1. the directory goes through exec's `cwd`, and no caller path appears in the command body (zero injection surface);
  *   2. truthful shapes are distinguished by `state` — not a repository / git not installed / not one line read —
  *      all 200 return values, never 5xx, and none masquerades as another;
  *   3. on a timeout with only partial output the branch is still given and `changed` is null (never calling "unreadable" clean);
  *   4. the three boundary branches: argument validation, unknown device, and a device without shell capability.
 *
  * The catalogue and Device client use fixtures. The execution case also runs the dispatched program against temporary repositories.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { EngineError } from "@anywhere-x/engine-sdk";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ workspace: Record<string, unknown>; request: Record<string, unknown> }>,
  os: 'darwin',
  exec: null as null | ((device: unknown, payload: unknown) => Promise<unknown>),
}));

vi.mock("../services/device-resolver", () => ({
  requireDeviceForEngine: (deviceId: string) => {
    if (deviceId !== 'local' && deviceId !== 'remote') throw Object.assign(new Error('unknown device'), { code: 'INVALID_ARGUMENT', status: 400 });
    return { device_id: deviceId, type: deviceId === 'local' ? 'local' : 'http' };
  },
}));
vi.mock("../services/device-runtime-client", () => ({
  connectProductDevice: (deviceId: string, _owner: string, root: string) => {
    return {
      capabilities: async () => ({ os: state.os, kind: 'run' }),
      exec: (command: string, options: Record<string, unknown>) => {
        const workspace = { device: { id: deviceId, type: 'local', root }, path: root };
        const payload = { command, ...options, timeout_ms: options.timeoutMs };
        state.calls.push({ workspace, request: payload });
        if (!state.exec) throw new Error('missing exec fixture');
        return state.exec(workspace, payload);
      },
    };
  },
}));
vi.mock("../services/engine/connection", () => ({
  getClient: () => { throw new Error('device operation must not use engine'); },
  EngineNotRegisteredError: class extends Error {},
}));

import gitRouter from "./git";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/git", gitRouter);
  return app;
}

function execResult(overrides: Record<string, unknown> = {}) {
  return { exit_code: 0, output: "", truncated: false, timed_out: false, ...overrides };
}

const REPO_OUTPUT = [
  "ROOT\t/Users/me/work/repo",
  "BRANCH\tfeature/git-badge",
  "COMMIT\t9f2c1ab",
  "DETACHED\t0",
  "UPSTREAM\torigin/feature/git-badge",
  "AHEADBEHIND\t2\t3",
  "CHANGED\t4",
].join("\n");

beforeEach(() => {
  state.os = 'darwin';
  state.calls = [];
  state.exec = () => Promise.resolve(execResult());
});

describe("GET /api/git/status parsing", () => {
  it("selects the program from the device OS and uses the same Windows program for drive and UNC paths", async () => {
    const app = makeApp();
    state.os = "win32";
    const paths = ["C:\\Users\\me\\repo", "\\\\host\\share\\repo"];
    for (const path of paths) {
      await request(app).get("/api/git/status").query({ device_id: "remote", path }).expect(200);
    }
    expect(state.calls.map(call => call.request.cwd)).toEqual(paths);
    expect(state.calls[0].request.command).toBe(state.calls[1].request.command);

    state.os = "darwin";
    await request(app).get("/api/git/status").query({ device_id: "remote", path: "/repo" }).expect(200);
    expect(state.calls[2].request.command).not.toBe(state.calls[0].request.command);
  });
  it("a normal repository: branch/commit/upstream/ahead-behind/change count all filled in", async () => {
    state.exec = () => Promise.resolve(execResult({ output: REPO_OUTPUT }));

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "local", path: "/Users/me/work/repo" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      device_id: "local",
      path: "/Users/me/work/repo",
      state: "repo",
      repo_root: "/Users/me/work/repo",
      branch: "feature/git-badge",
      commit: "9f2c1ab",
      detached: false,
      upstream: "origin/feature/git-badge",
      ahead: 3,
      behind: 2,
      changed: 4,
      reason: "",
    });
  });

  it("treats a marker-like branch name as repository data", async () => {
    state.exec = () => Promise.resolve(execResult({ output: REPO_OUTPUT.replace("feature/git-badge", "__GIT_NOT_REPO__") }));

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "local", path: "/repo" }).expect(200);
    expect(res.body).toMatchObject({ state: "repo", branch: "__GIT_NOT_REPO__" });
  });

  it("detached HEAD: detached is true and the branch name is empty so the frontend reads the commit", async () => {
    state.exec = () =>
      Promise.resolve(
        execResult({
          output: ["ROOT\t/repo", "BRANCH\t", "COMMIT\t1a2b3c4", "DETACHED\t1", "CHANGED\t0"].join("\n"),
        }),
      );

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "local", path: "/repo" });

    expect(res.status).toBe(200);
    expect(res.body.state).toBe("repo");
    expect(res.body.detached).toBe(true);
    expect(res.body.branch).toBe("");
    expect(res.body.commit).toBe("1a2b3c4");
    expect(res.body.changed).toBe(0);
  });

  it("an empty repository with no commits yet: commit is an empty string but it is still a repo", async () => {
    state.exec = () =>
      Promise.resolve(execResult({ output: ["ROOT\t/repo", "BRANCH\tmain", "COMMIT\t", "CHANGED\t0"].join("\n") }));

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "local", path: "/repo" });

    expect(res.body.state).toBe("repo");
    expect(res.body.branch).toBe("main");
    expect(res.body.commit).toBe("");
  });
});

describe("GET /api/git/status truthful shapes", () => {
  it("not a repository: state=not_repo, not a 5xx", async () => {
    state.exec = () => Promise.resolve(execResult({ output: "__GIT_NOT_REPO__\n" }));

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "local", path: "/tmp" });

    expect(res.status).toBe(200);
    expect(res.body.state).toBe("not_repo");
    expect(res.body.reason).toBe("the current directory is not a git repository");
    expect(res.body.branch).toBe("");
    expect(res.body.changed).toBeNull();
  });

  it("git not installed: state=unavailable, and the reason says git is missing rather than not-a-repository", async () => {
    state.exec = () => Promise.resolve(execResult({ output: "__GIT_MISSING__\n" }));

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "local", path: "/repo" });

    expect(res.status).toBe(200);
    expect(res.body.state).toBe("unavailable");
    expect(res.body.reason).toContain("git");
  });

  it("timeout with partial output only: the branch is still given and changed is null (never passing for 0)", async () => {
    state.exec = () =>
      Promise.resolve(
        execResult({
          timed_out: true,
          exit_code: null,
          output: ["ROOT\t/repo", "BRANCH\tmain", "COMMIT\tabc1234", "DETACHED\t0", "UPSTREAM\t"].join("\n"),
        }),
      );

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "local", path: "/repo" });

    expect(res.status).toBe(200);
    expect(res.body.state).toBe("repo");
    expect(res.body.branch).toBe("main");
    expect(res.body.changed).toBeNull();
  });

  it("not a single line read: state=unavailable, and not guessed as not_repo", async () => {
    state.exec = () => Promise.resolve(execResult({ exit_code: 128, output: "" }));

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "local", path: "/repo" });

    expect(res.status).toBe(200);
    expect(res.body.state).toBe("unavailable");
    expect(res.body.reason).toContain("128");
  });

  it("preserves the Runtime's exec authorization error", async () => {
    // Device producer codes travel through EngineError even outside the SDK catalogue.
    const code = "PERMISSION_DENIED";
    state.exec = () => Promise.reject(new EngineError(code as EngineError["code"], "Unsandboxed execution is outside device scope", 403));

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "remote", path: "/repo" }).expect(403);
    expect(res.body).toMatchObject({ code, retryable: false });
    expect(state.calls).toHaveLength(1);
  });

  it("the device has no shell capability (DEVICE_UNSUPPORTED): reported truthfully as unavailable", async () => {
    state.exec = () =>
      Promise.reject(new EngineError("DEVICE_UNSUPPORTED", "device remote reported no shell capability", 400));

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "local", path: "/repo" });

    expect(res.status).toBe(200);
    expect(res.body.state).toBe("unavailable");
    expect(res.body.reason).toBe("this device does not support command execution");
  });
});

describe("GET /api/git/status command execution", () => {
  it("reads the selected Git worktree despite inherited overrides and distinguishes discovery failures", async () => {
    const temporary = mkdtempSync(join(tmpdir(), "anywhere-git-status-"));
    try {
      const base = realpathSync(temporary);
      const repo = join(base, "selected 'git' ; $dir");
      const elsewhere = join(base, "other repo");
      const plain = join(base, "plain directory");
      const broken = join(base, "broken gitfile");
      const cwd = join(repo, "nested");
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
      env.GIT_CONFIG_NOSYSTEM = "1";
      env.GIT_CONFIG_GLOBAL = join(base, "fixture-gitconfig");
      for (const [directory, branch] of [[repo, "selected"], [elsewhere, "other"]]) {
        mkdirSync(directory);
        execFileSync("git", ["init", "--quiet", `--initial-branch=${branch}`, "--template="], { cwd: directory, env });
      }
      mkdirSync(cwd);
      mkdirSync(plain);
      mkdirSync(broken);
      writeFileSync(join(repo, "untracked.txt"), "fixture\n");
      // Git reports this broken gitfile as a fatal error beginning with "not a git repository".
      writeFileSync(join(broken, ".git"), "gitdir: missing-target\n");
      const inherited = {
        ...env,
        GIT_DIR: join(elsewhere, ".git"),
        GIT_WORK_TREE: elsewhere,
        GIT_COMMON_DIR: join(elsewhere, ".git"),
        GIT_CEILING_DIRECTORIES: repo,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.worktree",
        GIT_CONFIG_VALUE_0: elsewhere,
      };
      const windows = process.platform === "win32";
      state.os = windows ? "win32" : "posix";
      state.exec = async (_device, payload) => {
        const { command, cwd, timeoutMs } = payload as { command: string; cwd: string; timeoutMs: number };
        const args = windows
          ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
            "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); " +
            "Set-Location -LiteralPath ([Environment]::CurrentDirectory) -ErrorAction Stop; " + command + "; exit $LASTEXITCODE"]
          // An outer-shell Git function must not intercept the fixed child program.
          : ["-c", `git() { return 97; }\n${command}`];
        const run = spawnSync(windows ? "powershell.exe" : "/bin/sh", args, {
          cwd, env: inherited, timeout: timeoutMs, encoding: "utf8", windowsHide: true,
        });
        if (run.error) throw run.error;
        return execResult({ exit_code: run.status, output: run.stdout + run.stderr });
      };

      const app = makeApp();
      const status = async (path: string) => (await request(app).get("/api/git/status")
        .query({ device_id: "remote", path }).expect(200)).body;
      expect(await status(cwd)).toMatchObject({
        state: "repo", repo_root: windows ? repo.replaceAll("\\", "/") : repo, branch: "selected", changed: 1,
      });
      expect(await status(plain)).toMatchObject({ state: "not_repo", changed: null });
      expect(await status(join(repo, ".git"))).toMatchObject({ state: "not_repo", changed: null });
      expect(await status(broken)).toMatchObject({ state: "unavailable", changed: null });
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
});

describe("GET /api/git/status outbound shape and parameters", () => {
  it("the directory goes through cwd and the command body contains no caller path", async () => {
    const path = "/tmp/a b;rm -rf ~/x/";

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "local", path });

    expect(res.status).toBe(200);
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0].request.cwd).toBe(path);
    expect(state.calls[0].request.command).not.toContain(path);
    expect(state.calls[0].request.command).not.toContain("rm -rf");
    expect(state.calls[0].workspace).toMatchObject({
      path,
      device: { id: "local", type: "local" },
    });
    expect(state.calls[0].request).toMatchObject({ timeout_ms: 8000, apply_sandbox: false });
  });

  it("rejects Windows paths without a drive or share before dispatching exec", async () => {
    state.os = "windows";
    const app = makeApp();
    for (const path of ["/foo", "\\foo", "C:foo", "\\\\host"]) {
      const res = await request(app).get("/api/git/status").query({ device_id: "remote", path }).expect(400);
      expect(res.body.code).toBe("VALIDATION_FAILED");
    }
    expect(state.calls).toHaveLength(0);
  });

  it("rejects a drive path on a POSIX device", async () => {
    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "remote", path: "C:/repo" }).expect(400);
    expect(res.body.code).toBe("VALIDATION_FAILED");
    expect(state.calls).toHaveLength(0);
  });

  it("a missing device_id / path or a relative path is always 400", async () => {
    const app = makeApp();
    for (const query of [{ path: "/repo" }, { device_id: "local" }, { device_id: "local", path: "repo" }]) {
      const res = await request(app).get("/api/git/status").query(query);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_FAILED");
    }
    expect(state.calls).toHaveLength(0);
  });

  it("unknown device: 400 with no exec sent", async () => {
    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "ghost", path: "/repo" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_ARGUMENT");
    expect(state.calls).toHaveLength(0);
  });

  it("engine unreachable: the error surface passes through as usual (not 200)", async () => {
    const { TransportError } = await import("@anywhere-x/engine-sdk");
    state.exec = () => Promise.reject(new TransportError("connect ECONNREFUSED"));

    const res = await request(makeApp()).get("/api/git/status").query({ device_id: "local", path: "/repo" });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe("ENGINE_UNAVAILABLE");
    expect(res.body.retryable).toBe(true);
  });
});