import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveEngineExecutable } from "./executable";

// Where the product takes the engine executable from, the mirror of the local Device's lookup. No
// environment variable designates a program: there are exactly two places, the desktop app's own
// layout under engine/bin and the installed platform package through the entry package.
describe("resolveEngineExecutable", () => {
  afterEach(() => vi.doUnmock("@anywhere-x/engine"));

  it("takes the engine from the installed platform package, through the entry package", async () => {
    const engine = path.join(os.tmpdir(), `engine-from-the-package-${process.pid}`);
    vi.doMock("@anywhere-x/engine", () => ({ engineExecutable: async () => engine }));
    expect(await resolveEngineExecutable()).toBe(engine);
  });

  it("does not ask the entry package while the desktop app's own layout is present", async () => {
    // The product root is four levels up from this file at run time (backend/src/services/engine →
    // the repository), which is the same root from backend/dist/services/engine inside a packaged App.
    const productRoot = path.resolve(__dirname, "../../../..");
    const packaged = path.join(productRoot, "engine", "bin", process.platform === "win32" ? "anywhere-engine.exe" : "anywhere-engine");
    const asked = vi.fn(async () => path.join(os.tmpdir(), "never-used"));
    vi.doMock("@anywhere-x/engine", () => ({ engineExecutable: asked }));
    const layout = path.join(productRoot, "engine");
    fs.mkdirSync(path.dirname(packaged), { recursive: true });
    fs.writeFileSync(packaged, "", { mode: 0o755 });
    try {
      expect(await resolveEngineExecutable()).toBe(packaged);
      expect(asked).not.toHaveBeenCalled();
    } finally { fs.rmSync(layout, { recursive: true, force: true }); }
  });

  it("reports the entry package's own refusal when no engine is installed for this platform", async () => {
    vi.doMock("@anywhere-x/engine", () => ({
      engineExecutable: async () => { throw Object.assign(new Error("Missing @anywhere-x/engine-linux-arm64."), { code: "ERR_ENGINE_PLATFORM_PACKAGE_MISSING" }); },
    }));
    await expect(resolveEngineExecutable()).rejects.toMatchObject({ code: "ERR_ENGINE_PLATFORM_PACKAGE_MISSING" });
  });
});

// Not a mock: the real entry package resolving the real installed platform package, beside the Device.
// If this fails, the product cannot start an engine in a development checkout at all.
describe("resolveEngineExecutable against the installed packages", () => {
  it("resolves an executable engine of this platform, beside the Device the product starts", async () => {
    const engine = await resolveEngineExecutable();
    expect(engine).toMatch(/@anywhere-x[\\/]engine-[a-z0-9]+-[a-z0-9]+[\\/]bin[\\/]anywhere-engine(\.exe)?$/);
    expect(fs.statSync(engine).isFile()).toBe(true);
    fs.accessSync(engine, fs.constants.X_OK); // throws if not executable
  });
});
