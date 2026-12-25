import assert from "node:assert/strict";
import test from "node:test";
import { createListCache, createValueCache } from "../src/utils/listCache.ts";

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
test("paged cache exposes the first page while pending and fences old pages after invalidation", async () => {
  const old = deferred<string[]>(), next = deferred<string[]>(); let count = 0;
  const cache = createListCache("paged", async publish => {
    const request = ++count;
    publish([request === 1 ? "first old page" : "first new page"]);
    const page = await (request === 1 ? old.promise : next.promise);
    publish(page);
    return page;
  });
  const first = cache.get(); const rejected = assert.rejects(first, { name: "AbortError" });
  assert.deepEqual(cache.items.value, ["first old page"]); assert.equal(cache.loading.value, true);
  cache.clear(); const second = cache.get();
  next.resolve(["new connection complete"]); await second;
  old.resolve(["late old connection page"]); await rejected;
  assert.deepEqual(cache.items.value, ["new connection complete"]);
});

for (const kind of ["list", "value"] as const) {
  function make(fetch: () => Promise<string[]>) {
    if (kind === "list") { const cache = createListCache("test", fetch); return { ...cache, read: () => cache.items.value }; }
    const cache = createValueCache("test", fetch, [] as string[]); return { ...cache, read: () => cache.value.value };
  }
  test(`${kind}: invalidate废弃旧响应，新请求先完成也不会被旧响应覆盖`, async () => {
    const old = deferred<string[]>(), next = deferred<string[]>(); let count = 0;
    const cache = make(() => (++count === 1 ? old.promise : next.promise));
    const first = cache.get(); const rejected = assert.rejects(first, { name: "AbortError" });
    cache.invalidate(); const second = cache.get();
    next.resolve(["new"]); await second;
    old.resolve(["old"]); await rejected;
    assert.deepEqual(cache.read(), ["new"]);
  });
  test(`${kind}: 旧finally不能清新请求在途状态，第三调用仍共用新请求`, async () => {
    const old = deferred<string[]>(), next = deferred<string[]>(); let count = 0;
    const cache = make(() => (++count === 1 ? old.promise : next.promise));
    const first = cache.get(); const rejected = assert.rejects(first, { name: "AbortError" });
    cache.invalidate(); const second = cache.get();
    old.resolve(["old"]); await rejected;
    assert.equal(cache.loading.value, true);
    const third = cache.get();
    next.resolve(["new"]); await Promise.all([second, third]);
    assert.equal(count, 2); assert.equal(cache.loading.value, false);
    assert.deepEqual(cache.read(), ["new"]);
  });
  for (const action of ["set", "clear"] as const) test(`${kind}: ${action}后的权威快照不被旧load覆写`, async () => {
    const old = deferred<string[]>(); const cache = make(() => old.promise);
    const first = cache.get(); const rejected = assert.rejects(first, { name: "AbortError" });
    if (action === "set") cache.set(["confirmed"]); else cache.clear();
    old.resolve(["old"]); await rejected;
    assert.deepEqual(cache.read(), action === "set" ? ["confirmed"] : []);
    assert.equal(cache.loading.value, false);
  });
}
