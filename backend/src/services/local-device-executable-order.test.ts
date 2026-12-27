import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// The local Device executable is settled once, before anything may name it. The engine's start names it
// synchronously, through `requirePreparedLocalDeviceExecutable`, so the order of the product's startup is
// what makes that call legal: settle first, start the engine after. These are the two facts that hold it
// up — that naming one before it is settled is refused, and that the product's startup does settle it first.
const refusal = "The local Device executable is being named before its lookup settled";
const executable = "/fixture/bin/anywhere-device";

// A module of its own for every test: what is settled is remembered for the whole process, so a test
// that must see the state before the lookup cannot inherit the state after it from an earlier test.
// Which executable is taken, the desktop app's own or the installed package's, is the subject of
// `local-device-executable.test.ts`; here the entry package's answer is what is settled, and what is
// asserted is that one answer is what every later ask names.
async function freshModule(answer?: () => Promise<string>) {
  vi.resetModules();
  vi.doMock("@anywhere-x/device", () => ({ deviceExecutable: answer ?? (async () => executable) }));
  return import("./local-device-runtime");
}

afterEach(() => { vi.doUnmock("@anywhere-x/device"); });

it("naming the executable before its lookup settled is refused, and nothing is looked up in its place", async () => {
  const asked = vi.fn(async () => executable);
  const runtime = await freshModule(asked);
  expect(() => runtime.requirePreparedLocalDeviceExecutable()).toThrow(refusal);
  // The refusal is the same on every ask until the lookup is made: naming one does not start a lookup,
  // so the entry package is never asked on the strength of a name alone.
  expect(() => runtime.requirePreparedLocalDeviceExecutable()).toThrow(refusal);
  expect(asked).not.toHaveBeenCalled();
});

it("once settled the same path is named on every ask, and the entry package is asked once only", async () => {
  const asked = vi.fn(async () => path.join("/fixture/from-the-package", "anywhere-device"));
  const runtime = await freshModule(asked);
  const settled = await runtime.preparedLocalDeviceExecutable();
  // What is named afterwards is exactly what was settled, whichever executable that is.
  expect(settled).toBe(await asked.mock.results[0]!.value);
  expect(runtime.requirePreparedLocalDeviceExecutable()).toBe(settled);
  expect(runtime.requirePreparedLocalDeviceExecutable()).toBe(settled);
  await expect(runtime.preparedLocalDeviceExecutable()).resolves.toBe(settled);
  expect(asked).toHaveBeenCalledOnce();
});

it("a refusal is remembered like a path, and naming the executable reports that refusal each time", async () => {
  const missing = Object.assign(new Error("Missing @anywhere-x/device-darwin-arm64."), { code: "ERR_DEVICE_PLATFORM_PACKAGE_MISSING" });
  const asked = vi.fn(async () => { throw missing; });
  const runtime = await freshModule(asked);
  await expect(runtime.preparedLocalDeviceExecutable()).rejects.toBe(missing);
  // A Device that is not installed is not looked up again on every attempt.
  expect(() => runtime.requirePreparedLocalDeviceExecutable()).toThrow(missing);
  expect(() => runtime.requirePreparedLocalDeviceExecutable()).toThrow(missing);
  await expect(runtime.preparedLocalDeviceExecutable()).rejects.toBe(missing);
  expect(asked).toHaveBeenCalledOnce();
});

it("the product's startup settles the Device executable before it starts the engine", () => {
  // `bootstrap` cannot be run from a test: it listens, exits the process and binds the parent control
  // at the top level. The order of its two calls is a fact about its text, so that is what is read.
  const source = fs.readFileSync(path.resolve(__dirname, "../index.ts"), "utf8");
  const settle = source.indexOf("preparedLocalDeviceExecutable()");
  const startEngine = source.indexOf("startEmbeddedEngine(");
  expect(settle).toBeGreaterThan(-1);
  expect(startEngine).toBeGreaterThan(-1);
  // Each call is spelled out once with its parentheses, which the import lines do not carry, so the two
  // positions compared are the two calls themselves.
  expect(source.split("preparedLocalDeviceExecutable()").length - 1).toBe(1);
  expect(source.split("startEmbeddedEngine(").length - 1).toBe(1);
  // A start that came first would name an executable that is not settled yet, and the engine would
  // not start at all: the engine's own configuration names the Device executable (RT-02).
  expect(settle).toBeLessThan(startEngine);
});
