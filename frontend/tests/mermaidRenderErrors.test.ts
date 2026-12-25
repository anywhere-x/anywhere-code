import assert from "node:assert/strict";
import test from "node:test";
import type mermaid from "mermaid";
import { withMermaidRenderErrors } from "../src/components/chat/mermaidRenderErrors";
import { isModuleLoadFailure } from "../src/utils/moduleLoadFailures";

test("the per-preview engine facade preserves API, receiver and original asynchronous rejection identity", async () => {
  const failure = new TypeError("diagram import failed"), reports: unknown[] = [];
  const engine = {
    value: 7,
    initialize() { assert.equal(this, engine); },
    custom() { assert.equal(this, engine); return this.value; },
    async render() { assert.equal(this, engine); throw failure; },
  };
  const facade = withMermaidRenderErrors(engine as unknown as typeof mermaid, error => reports.push(error));
  facade.initialize({});
  assert.equal((facade as unknown as typeof engine).custom(), 7);
  await assert.rejects(facade.render("id", "flowchart LR\nA-->B"), error => error === failure);
  assert.deepEqual(reports, [failure]);
  assert.equal(isModuleLoadFailure(failure), false, "an import-looking message alone is not production preload evidence");
  assert.equal(isModuleLoadFailure("Failed to fetch dynamically imported module"), false);
});

test("two preview facades report only to their own callbacks and preserve successful render values", async () => {
  const gates: Array<{ resolve: (value: { svg: string }) => void; reject: (error: unknown) => void }> = [];
  const engine = { render: () => new Promise<{ svg: string }>((resolve, reject) => gates.push({ resolve, reject })) } as unknown as typeof mermaid;
  const a: unknown[] = [], b: unknown[] = [], failure = new Error("syntax error");
  const first = withMermaidRenderErrors(engine, error => a.push(error));
  const second = withMermaidRenderErrors(engine, error => b.push(error));
  const pa = first.render("a", "bad"), pb = second.render("b", "good");
  gates[0]!.reject(failure); gates[1]!.resolve({ svg: "<svg/>" });
  await assert.rejects(pa, error => error === failure);
  assert.deepEqual(await pb, { svg: "<svg/>" });
  assert.deepEqual(a, [failure]); assert.deepEqual(b, []);
});
