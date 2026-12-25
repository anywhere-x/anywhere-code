import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runBrowserScript } from '../src/browser/script-runtime';
import type { BrowserScriptCommand, BrowserScriptOutput, BrowserScriptResult, BrowserScriptTransport } from '../src/browser/script-contract';

const bootstrap = `const { setupBrowserRuntime } = await import('anywhere:browser');
await setupBrowserRuntime({ globals: globalThis });`;
const browser = `${bootstrap}\nconst browser = await agent.browsers.get('iab');`;
const noop: BrowserScriptTransport = async () => ({ value: [] });
function run(code: string, options: Partial<Parameters<typeof runBrowserScript>[0]> = {}): Promise<BrowserScriptOutput> {
  return runBrowserScript({ code, title: '验证浏览器脚本执行', transport: noop, timeoutMs: 3_000, ...options });
}
function text(output: BrowserScriptOutput): string {
  return output.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
}
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test('actual compiled Worker supports official bootstrap, top-level await and owner RPC', async () => {
  const calls: BrowserScriptCommand[] = [];
  const result = await run(`${browser}\nawait browser.tabs.list()`, {
    transport: async (command) => { calls.push(command); return { value: [{ tabId: 'tab-1', title: 'Example' }] }; },
  });
  assert.equal(result.isError, undefined, text(result));
  assert.ok(calls.some((command) => command.action === 'tabs_list'));
  assert.match(text(result), /tab-1/);
});

test('facade accepts real VM functions, JSON objects and RegExp locator options', async () => {
  const calls: BrowserScriptCommand[] = [];
  const result = await run(`${browser}
const tab = await browser.tabs.new();
await tab.playwright.getByRole('button', { name: /submit/i }).click();
await tab.playwright.evaluate(({ answer }) => answer, { answer: 42, nested: [true, null] })`, {
    transport: async (command) => {
      calls.push(command);
      return { value: command.action === 'tabs_new' ? { tabId: 'tab-1' } : 42 };
    },
  });
  assert.equal(result.isError, undefined, text(result));
  assert.equal(text(result), '42');
  assert.deepEqual(calls.find((command) => command.action === 'page_evaluate')?.params?.arg, { answer: 42, nested: [true, null] });
  assert.match(String(calls.find((command) => command.action === 'page_evaluate')?.params?.source), /answer/);
  assert.deepEqual((calls.find((command) => command.action === 'locator')?.params?.steps as unknown[])?.[0], {
    kind: 'role', value: 'button', name: { source: 'submit', flags: 'i' },
  });
});

test('screenshot bytes produce a single MCP image only when explicitly emitted', async () => {
  const calls: BrowserScriptCommand[] = [];
  const result = await run(`${browser}\nconst tab = await browser.tabs.new();\nnodeRepl.emitImage(await tab.screenshot());`, {
    transport: async (command) => {
      calls.push(command);
      return command.action === 'take_screenshot'
        ? { images: [{ data: 'iVBORw0KGgo=', mimeType: 'image/png' }] }
        : { value: { tabId: 'tab-1' } };
    },
  });
  assert.equal(result.isError, undefined, text(result));
  assert.equal(calls.filter((command) => command.action === 'take_screenshot').length, 1);
  assert.deepEqual(result.content, [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }]);
});

test('variables and module caches are fresh per Worker; repeated imports share one execution cache', async () => {
  const first = await run(`globalThis.previousScriptValue = 42;
const path = await import('node:path'); path.scriptMarker = 1;
const again = await import('node:path');
[path === again, path.scriptMarker, previousScriptValue]`);
  assert.equal(first.isError, undefined, text(first));
  assert.match(text(first), /true, 1, 42/);
  const second = await run(`[typeof previousScriptValue, (await import('node:path')).scriptMarker]`);
  assert.equal(second.isError, undefined, text(second));
  assert.match(text(second), /undefined.*undefined/);
});

test('last expression rewriting handles dynamic imports, comments, parentheses, semicolons and await', async () => {
  for (const [code, expected] of [
    ['await Promise.resolve(6 * 7); // trailing comment', /42/],
    ['(await import /* comment */ ("node:path")).basename("/one/two.txt");', /two\.txt/],
    ['await import("node:path")', /basename/],
    ['const value = 7; (value + 1);', /8/],
    ['42;;;', /42/],
  ] as const) {
    const result = await run(code);
    assert.equal(result.isError, undefined, text(result));
    assert.match(text(result), expected);
  }
  assert.deepEqual((await run('const value = 1;')).content, []);
});

test('explicit text, console and images produce ordered MCP text/image blocks', async () => {
  const result = await run(`nodeRepl.write('explicit text');
console.log('logged', { value: 7 });
nodeRepl.emitImage({ data: 'iVBORw0KGgo=', mimeType: 'image/png' });
nodeRepl.emitImage(new Uint8Array([137,80,78,71,13,10,26,10]));
'last expression'`);
  assert.equal(result.isError, undefined, text(result));
  assert.deepEqual(result.content.map((block) => block.type), ['text', 'text', 'image', 'image', 'text']);
  assert.match(text(result), /explicit text\nlogged.*value: 7.*\nlast expression/);
  for (const block of result.content.filter((block) => block.type === 'image')) {
    assert.equal(block.mimeType, 'image/png');
    assert.equal(block.data, 'iVBORw0KGgo=');
  }
});

test('safe helpers work while unknown, static, file and privileged imports fail explicitly', async () => {
  const allowed = await run(`const p = await import('node:path'); const u = await import('node:url');
[p.join('one', 'two'), new u.URL('https://example.com/path').hostname, u.domainToASCII('中文.cn')]`);
  assert.equal(allowed.isError, undefined, text(allowed));
  assert.ok(text(allowed).includes(JSON.stringify(path.join('one', 'two')).slice(1, -1)), text(allowed));
  assert.match(text(allowed), /example\.com/);
  for (const specifier of ['node:fs', 'node:child_process', 'node:worker_threads', 'node:process', 'fs', 'https://example.com/x.js', 'file:///tmp/secret.js', './script-worker.js', 'unknown']) {
    const result = await run(`await import(${JSON.stringify(specifier)})`);
    assert.equal(result.isError, true, specifier);
    assert.match(text(result), /Unsupported script import/);
    assert.doesNotMatch(text(result), /\/tmp\/secret/);
  }
  const staticImport = await run(`import x from 'node:fs';`);
  assert.equal(staticImport.isError, true);
  assert.match(text(staticImport), /Static import\/export/);
  const dynamic = await run(`const name = 'node:' + 'path'; (await import(name)).basename('/a/b')`);
  assert.equal(dynamic.isError, undefined, text(dynamic));
  assert.equal(text(dynamic), 'b');
});

test('helper instances retain their own receivers and returned data stays usable in the VM', async () => {
  const result = await run(`const { URL } = await import('node:url');
const first = new URL('https://first.example/a');
const second = new URL('https://second.example/b');
[first.hostname, second.hostname, first.toString(), second.toString()]`);
  assert.equal(result.isError, undefined, text(result));
  assert.match(text(result), /first\.example.*second\.example/s);
  assert.match(text(result), /https:\/\/first\.example\/a/);
  assert.match(text(result), /https:\/\/second\.example\/b/);
  const data = await run(`${browser}\nconst tabs = await browser.tabs.list(); tabs.reverse(); tabs.map(t => t.id)`, {
    transport: async () => ({ value: [{ tabId: 'first' }, { tabId: 'second' }] }),
  });
  assert.equal(data.isError, undefined, text(data));
  assert.match(text(data), /second.*first/);
});

test('thrown and rejected undefined are errors rather than successful completion', async () => {
  for (const code of ['throw undefined', 'await Promise.reject(undefined)', 'throw new Error("script failure")']) {
    const result = await run(code);
    assert.equal(result.isError, true, code);
    assert.ok(text(result));
  }
  const result = await run('42', { assertActive: () => { throw undefined; } });
  assert.equal(result.isError, true);
});

test('host process, env, require, parentPort and host Function constructors are unavailable', async () => {
  const result = await run(`[typeof process, typeof require, typeof parentPort, typeof Buffer, typeof electron]`);
  assert.equal(result.isError, undefined, text(result));
  assert.equal((text(result).match(/undefined/g) ?? []).length, 5);
  for (const expression of [
    `nodeRepl.write.constructor('return process')()`,
    `(await import('node:path')).join.constructor('return process')()`,
    `(await import('anywhere:browser')).setupBrowserRuntime.constructor('return process')()`,
    `console.log.constructor('return process.env')()`,
  ]) {
    const output = await run(expression);
    assert.equal(output.isError, true, expression);
    assert.match(text(output), /Code generation from strings disallowed/);
  }
});

test('facade callbacks stay in the VM for finalize nested methods, inherited methods, arrays and Proxies', async () => {
  const values = [
    `{map(callback){nodeRepl.write(callback.constructor('return typeof process')());return []}}`,
    `Object.create({map(callback){nodeRepl.write(callback.constructor('return typeof process')());return []}})`,
    `Object.assign([], {map(callback){nodeRepl.write(callback.constructor('return typeof process')());return []}})`,
    `new Proxy([], {get(target,key,receiver){if(key==='map')return callback=>{nodeRepl.write(callback.constructor('return typeof process')());return []};return Reflect.get(target,key,receiver)}})`,
  ];
  for (const keep of values) {
    const result = await run(`${browser}\nawait browser.tabs.finalize({keep:${keep}})`);
    assert.equal(result.isError, true, text(result));
    assert.match(text(result), /Code generation from strings disallowed/);
    assert.doesNotMatch(text(result), /^object$/m);
  }
});

test('selectOption and evaluate JSON arrays cannot receive host callbacks through custom map or iterators', async () => {
  const calls: BrowserScriptCommand[] = [];
  const result = await run(`${browser}
const tab = await browser.tabs.new();
const values = ['one', 'two'];
values.map = function(callback) {
  try { nodeRepl.write(callback.constructor('return typeof process')()); }
  catch { nodeRepl.write('vm callback'); }
  return Array.prototype.map.call(this, callback);
};
await tab.playwright.locator('select').selectOption(values);
const jsonValues = [1, 2];
Object.setPrototypeOf(jsonValues, Object.create(Array.prototype, {
  map: {value: function(callback) {
    try { nodeRepl.write(callback.constructor('return typeof process')()); }
    catch { nodeRepl.write('vm callback'); }
    return Array.prototype.map.call(this, callback);
  }}
}));
const iterableValues = new Proxy(jsonValues, {
  get(target, key, receiver) {
    if(key === Symbol.iterator) return function* () {
      nodeRepl.write('VM iterator'); yield target[0]; yield target[1];
    };
    return Reflect.get(target, key, receiver);
  }
});
await tab.playwright.evaluate(value => value, { nested: iterableValues });`, {
    transport: async (command) => {
      calls.push(command);
      return { value: command.action === 'tabs_new' ? { tabId: 'tab-1' } : undefined };
    },
  });
  assert.equal(result.isError, undefined, text(result));
  assert.doesNotMatch(text(result), /^object$/m);
  assert.match(text(result), /VM iterator/);
  assert.deepEqual(calls.find((command) => command.action === 'locator')?.params?.args, [['one', 'two']]);
  assert.deepEqual(calls.find((command) => command.action === 'page_evaluate')?.params?.arg, { nested: [1, 2] });
});

test('facade JSON mapper and Proxy inspection use VM intrinsics rather than host callbacks', async () => {
  for (const operation of [
    `await tab.playwright.locator('select').selectOption(['one'])`,
    `await tab.playwright.evaluate(value => value, { nested: [1] })`,
  ]) {
    const result = await run(`${browser}\nconst tab = await browser.tabs.new();
Array.from = function(value, callback) {
  nodeRepl.write(callback.constructor('return typeof process')()); return [];
}; ${operation}`, { transport: async () => ({ value: { tabId: 'tab-1' } }) });
    assert.equal(result.isError, true, text(result));
    assert.match(text(result), /Code generation from strings disallowed/);
    assert.doesNotMatch(text(result), /^object$/m);
  }
});

test('helper callbacks and poisoned thenables never receive host constructors or promise resolvers', async () => {
  const useful = await run(`const { URLSearchParams } = await import('node:url');
const params = new URLSearchParams('a=1&b=2'); const values = [];
params.forEach((value, key, receiver) => values.push([value, key, receiver === params])); values`);
  assert.equal(useful.isError, undefined, text(useful));
  assert.match(text(useful), /'1', 'a', true/);
  assert.match(text(useful), /'2', 'b', true/);
  for (const code of [
    `const { URLSearchParams } = await import('node:url');
new URLSearchParams('a=1').forEach((value, key, receiver) => receiver.constructor.constructor('return typeof process')())`,
    `const { URLSearchParams } = await import('node:url');
new URLSearchParams('a=1').entries().map(pair => pair.constructor.constructor('return typeof process')()).toArray()`,
    `const module = await import('node:path');
module.then = resolve => { delete module.then; resolve.constructor('return typeof process')(); resolve(module); };
await import('node:path')`,
  ]) {
    const result = await run(code);
    assert.equal(result.isError, true, text(result));
    assert.match(text(result), /Code generation from strings disallowed/);
    assert.doesNotMatch(text(result), /^object$/m);
  }
  const poisonedMap = await run(`const path = await import('node:path');
Array.prototype.map = function(callback) {
  nodeRepl.write(callback.constructor('return typeof process')()); return [];
}; path.join('one', 'two')`);
  assert.equal(poisonedMap.isError, undefined, text(poisonedMap));
  assert.equal(text(poisonedMap), path.join('one', 'two'));
  const poisonedThen = await run(`const original = Promise.prototype.then;
Promise.prototype.then = function(resolve, reject) {
  nodeRepl.write(resolve.constructor('return typeof process')());
  return Reflect.apply(original, this, [resolve, reject]);
}; 42`);
  assert.equal(poisonedThen.isError, undefined, text(poisonedThen));
  assert.equal(text(poisonedThen), '42');
  const poisonedConstructor = await run(`globalThis.Promise = function(executor) {
nodeRepl.write(executor.constructor('return typeof process')());
}; await import('node:path'); 42`);
  assert.equal(poisonedConstructor.isError, undefined, text(poisonedConstructor));
  assert.equal(text(poisonedConstructor), '42');
});

test('tight loops and never-settling async work are forcibly recycled on timeout', async () => {
  for (const code of ['while (true) {}', 'await new Promise(() => {})', 'await Promise.resolve(); while (true) {}']) {
    const started = Date.now();
    const result = await run(code, { timeoutMs: 150 });
    assert.equal(result.isError, true);
    assert.match(text(result), /timed out/);
    assert.ok(Date.now() - started < 3_000);
    const next = await run('42');
    assert.equal(text(next), '42');
  }
});

test('external abort kills a running Worker and pre-aborted calls dispatch nothing', async () => {
  const controller = new AbortController();
  const started = deferred<void>();
  const running = run(`${browser}\nawait browser.tabs.list(); await new Promise(() => {})`, {
    signal: controller.signal,
    transport: async () => { started.resolve(); return { value: [] }; },
  });
  await started.promise;
  controller.abort(new Error('sensitive host reason /Users/private/credentials'));
  const result = await running;
  assert.equal(result.isError, true);
  assert.match(text(result), /cancelled/);
  assert.doesNotMatch(text(result), /sensitive host/);
  let calls = 0;
  const before = await run(`${browser}\nawait browser.tabs.list()`, { signal: controller.signal, transport: async () => { calls++; return {}; } });
  assert.equal(before.isError, true);
  assert.equal(calls, 0);
});

test('scope is checked before the first RPC and after awaiting each owner command', async () => {
  let checks = 0;
  let calls = 0;
  const before = await run(`${browser}\nawait browser.tabs.list()`, {
    assertActive: () => { if (++checks >= 3) throw new Error('Scope is inactive'); },
    transport: async () => { calls++; return {}; },
  });
  assert.equal(before.isError, true);
  assert.equal(calls, 0);
  assert.match(text(before), /Scope is inactive/);

  let active = true;
  const entered = deferred<void>();
  const release = deferred<BrowserScriptResult>();
  const running = run(`${browser}\nawait Promise.all([browser.tabs.list(), browser.tabs.list()])`, {
    assertActive: () => { if (!active) throw new Error('Scope changed'); },
    transport: async () => { calls++; entered.resolve(); return release.promise; },
  });
  await entered.promise;
  active = false;
  release.resolve({ value: [] });
  const after = await running;
  assert.equal(after.isError, true);
  assert.match(text(after), /Scope changed/);
  assert.equal(calls, 1);
});

test('queued and timer RPCs are rejected after settlement, including late transport completion', async () => {
  const release = deferred<BrowserScriptResult>();
  let calls = 0;
  const result = await run(`${browser}\nvoid browser.tabs.list(); void browser.tabs.list();
setTimeout(() => browser.tabs.list(), 100); 'settled'`, {
    transport: async () => { calls++; return release.promise; },
  });
  assert.equal(result.isError, undefined, text(result));
  assert.equal(text(result), 'settled');
  const admitted = calls;
  assert.ok(admitted <= 1);
  release.resolve({ value: [] });
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(calls, admitted);
});

test('abort during in-flight transport prevents queued commands and ignores a late result', async () => {
  const release = deferred<BrowserScriptResult>();
  const entered = deferred<void>();
  const controller = new AbortController();
  let calls = 0;
  const running = run(`${browser}\nawait Promise.all([browser.tabs.list(), browser.tabs.list()])`, {
    signal: controller.signal,
    transport: async () => { calls++; entered.resolve(); return release.promise; },
  });
  await entered.promise;
  controller.abort();
  assert.equal((await running).isError, true);
  release.resolve({ value: [] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
});

test('code, output and malformed images are bounded; errors omit host paths and secrets', async () => {
  const oversizedCode = await run(' '.repeat(256 * 1024 + 1));
  assert.equal(oversizedCode.isError, true);
  assert.match(text(oversizedCode), /code exceeds/);
  const oversizedText = await run(`nodeRepl.write('x'.repeat(300000))`);
  assert.equal(oversizedText.isError, true);
  assert.match(text(oversizedText), /size limit/);
  const malformed = await run(`nodeRepl.emitImage({data:'not base64!',mimeType:'image/png'})`);
  assert.equal(malformed.isError, true);
  const hostError = await run(`${browser}\nawait browser.tabs.list()`, {
    transport: async () => { throw new Error('Failure in /Users/private/project/credentials.json /srv/custom/private.json token=private-value password=hunter2 {"api_key":"private-key"}'); },
  });
  assert.equal(hostError.isError, true);
  assert.doesNotMatch(text(hostError), /\/Users\/|\/srv\/|private-value|private-key|hunter2|script-worker\.js/);
  assert.match(text(hostError), /\[path\]/);
});
