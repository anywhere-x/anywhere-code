import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";

const { transformSync } = createRequire(import.meta.url)("esbuild") as typeof import("esbuild");
const compiled = transformSync(readFileSync(new URL("../src/utils/moduleLoadFailures.ts", import.meta.url), "utf8"), { loader: "ts", format: "cjs" }).code;
function evaluate(windowValue?: unknown) {
  const module = { exports: {} as typeof import("../src/utils/moduleLoadFailures") };
  // Evaluate the actual module bootstrap in a fresh realm, including its import-time side effect.
  runInNewContext(compiled, { module, exports: module.exports, window: windowValue });
  return module.exports;
}

test("module evaluation is safe without a browser and does not register on a partial window", () => {
  let registered = 0;
  for (const target of [undefined, {}, { location: { origin: "http://fixture.invalid" } },
    { addEventListener: 7, removeEventListener() {} },
    { addEventListener() { registered++; } },
    { removeEventListener() {} },
  ]) {
    const observer = evaluate(target);
    assert.equal(observer.isModuleLoadFailure(new Error("not observed")), false);
  }
  assert.equal(registered, 0);
});

test("EventTarget listener records only the original preload error identity without cancelling propagation", async () => {
  const target = new EventTarget(), observer = evaluate(target);
  const original = new TypeError("failed module"), other = new TypeError("failed module");
  assert.equal(observer.isModuleLoadFailure(original), false);
  const event = new Event("vite:preloadError", { cancelable: true });
  Object.defineProperty(event, "payload", { value: original });
  assert.equal(target.dispatchEvent(event), true);
  assert.equal(event.defaultPrevented, false);
  assert.equal(observer.isModuleLoadFailure(original), true);
  assert.equal(observer.isModuleLoadFailure(other), false);
  assert.equal(observer.isModuleLoadFailure("failed module"), false);
  const unrelated = new Error("unrelated event");
  const next = new Event("error"); Object.defineProperty(next, "payload", { value: unrelated }); target.dispatchEvent(next);
  assert.equal(observer.isModuleLoadFailure(unrelated), false);
  let caught: unknown;
  await Promise.reject(original).catch(error => { caught = error; });
  assert.equal(caught, original);
});

test("a real registration failure is propagated rather than swallowed as a non-browser environment", () => {
  const failure = new Error("listener registration failed");
  assert.throws(() => evaluate({ addEventListener() { throw failure; }, removeEventListener() {} }), error => error === failure);
});
