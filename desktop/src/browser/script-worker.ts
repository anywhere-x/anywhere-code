import { parentPort, workerData } from 'node:worker_threads';
import vm from 'node:vm';
import path from 'node:path';
import { URL, URLSearchParams, domainToASCII, domainToUnicode } from 'node:url';
import { inspect } from 'node:util';
import { readFileSync } from 'node:fs';
import { parse } from 'acorn';
import type { createBrowserScriptAPI } from './script-api';
import type { BrowserScriptCommand, BrowserScriptImage, BrowserScriptOutput, BrowserScriptResult } from './script-contract';
import { SCRIPT_LIMITS, scriptError } from './script-shared';

const port = parentPort;
if (!port) throw new Error('Browser script Worker requires a parent');
let active = true;
let nextId = 0;
let bytesWritten = 0;
let blocksWritten = 0;
const pending = new Map<number, { resolve: (value: BrowserScriptResult) => void; reject: (error: Error) => void }>();

function output(block: BrowserScriptOutput['content'][number]): void {
  if (!active) throw new Error('Browser script execution has ended');
  const size = Buffer.byteLength(block.type === 'text' ? block.text : block.data);
  if (++blocksWritten > SCRIPT_LIMITS.outputBlocks || (bytesWritten += size) > SCRIPT_LIMITS.outputBytes) {
    throw new Error('Script output size limit exceeded');
  }
  port!.postMessage({ type: 'output', block });
}

function write(...values: unknown[]): void {
  const text = values.map((value) => typeof value === 'string' ? value : inspect(value, {
    depth: 5, maxArrayLength: 100, maxStringLength: 16_384, customInspect: false, getters: false, breakLength: 120,
  })).join(' ');
  if (Buffer.byteLength(text) > SCRIPT_LIMITS.textBytes) throw new Error('Script text output size limit exceeded');
  output({ type: 'text', text });
}

function emitImage(value: unknown): void {
  const candidate = value && typeof value === 'object' && 'data' in value
    ? value as { data: unknown; mimeType?: unknown } : { data: value, mimeType: undefined };
  let data: string;
  let mimeType = candidate.mimeType;
  if (typeof candidate.data === 'string') {
    if (candidate.data.length > SCRIPT_LIMITS.outputBytes || !candidate.data.length
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(candidate.data)) {
      throw new Error('Image data must be bounded base64 or Uint8Array');
    }
    data = candidate.data;
  } else if (ArrayBuffer.isView(candidate.data) && Object.prototype.toString.call(candidate.data) === '[object Uint8Array]') {
    const view = candidate.data;
    if (!view.byteLength || view.byteLength > SCRIPT_LIMITS.outputBytes * 0.75) throw new Error('Image size limit exceeded');
    const buffer = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
    data = buffer.toString('base64');
    if (mimeType === undefined) {
      if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) mimeType = 'image/png';
      else if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) mimeType = 'image/jpeg';
      else if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') mimeType = 'image/webp';
    }
  } else throw new Error('Image data must be base64 or Uint8Array');
  if (typeof mimeType !== 'string' || !SCRIPT_LIMITS.imageTypes.includes(mimeType)) {
    throw new Error('Image MIME type must be image/png, image/jpeg or image/webp (required for unrecognized bytes)');
  }
  output({ type: 'image', data, mimeType: mimeType as BrowserScriptImage['mimeType'] });
}

async function transport(command: BrowserScriptCommand): Promise<BrowserScriptResult> {
  if (!active) throw new Error('Browser script execution has ended');
  if (pending.size >= SCRIPT_LIMITS.rpcCount || ++nextId > SCRIPT_LIMITS.rpcCount) throw new Error('Script browser command limit exceeded');
  if (Buffer.byteLength(JSON.stringify(command)) > SCRIPT_LIMITS.commandBytes) throw new Error('Browser command exceeds size limit');
  const id = nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    port!.postMessage({ type: 'rpc', id, command });
  });
}

port.on('message', (message: { type: string; id: number; result?: BrowserScriptResult; error?: string }) => {
  if (!active || message.type !== 'rpc-result') return;
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  if (message.error !== undefined) entry.reject(new Error(message.error));
  else entry.resolve(message.result ?? {});
});

interface ASTNode { type: string; start: number; end: number; [key: string]: unknown }
function transform(code: string, loadName: string): string {
  const tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true }) as unknown as ASTNode;
  const edits: Array<{ start: number; end: number; text: string }> = [];
  function visit(node: ASTNode): void {
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration', 'ExportAllDeclaration'].includes(node.type)) {
      throw new Error('Static import/export is unavailable; use await import() with an allowed module');
    }
    if (node.type === 'MetaProperty' && (node.meta as ASTNode)?.name === 'import') throw new Error('import.meta is unavailable');
    if (node.type === 'ImportExpression') {
      if (node.options) throw new Error('Import options are unavailable');
      edits.push({ start: node.start, end: node.start + 6, text: loadName });
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'start' || key === 'end') continue;
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child === 'object' && typeof child.type === 'string') visit(child as ASTNode);
      } else if (value && typeof value === 'object' && 'type' in value) visit(value as ASTNode);
    }
  }
  visit(tree);
  const body = tree.body as ASTNode[];
  const last = [...body].reverse().find((node) => node.type !== 'EmptyStatement');
  if (last?.type === 'ExpressionStatement') {
    // Expression.start omits grouping parentheses. Enclose the entire statement instead.
    const end = code[last.end - 1] === ';' ? last.end - 1 : last.end;
    edits.push({ start: last.start, end: last.start, text: 'return (' });
    edits.push({ start: end, end, text: ')' });
  }
  // Insertions enclose an expression before replacing any nested import token.
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let result = code;
  for (const edit of edits) result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  return `"use strict"; (async () => {\n${result}\n})()`;
}

/** Copy host values into the context's realm; never expose a host Function constructor. */
function createMembrane(context: vm.Context): {
  copy: (value: unknown, receiver?: unknown, safeCallbacks?: boolean) => unknown;
  observe: (promise: unknown, success: (value: unknown) => void, failure: (error: unknown) => void) => void;
} {
  const realm = vm.runInContext(`(() => {
    'use strict';
    const PromiseCtor = Promise, ErrorCtor = Error, BytesCtor = Uint8Array;
    const apply = Reflect.apply, then = Promise.prototype.then;
    const local = Object.prototype.isPrototypeOf.bind(Object.prototype);
    return {
      object: () => ({}), array: () => [], bytes: value => new BytesCtor(value), local,
      error: message => new ErrorCtor(message),
      promise: executor => new PromiseCtor(executor),
      observe: (promise, success, failure) => {
        apply(then, promise, [value => { success(value); }, error => { failure(error); }]);
      },
      fn: invoke => function(...args) {
        const result = invoke(args, !!new.target);
        if (result.error !== undefined) throw new ErrorCtor(result.error);
        return result.value;
      }
    };
  })()`, context) as {
    object(): Record<string, unknown>; array(): unknown[]; bytes(value: unknown): Uint8Array; local(value: object): boolean;
    error(message: string): Error; promise(executor: (resolve: (value: unknown) => void, reject: (error: unknown) => void) => void): Promise<unknown>;
    observe(promise: unknown, success: (value: unknown) => void, failure: (error: unknown) => void): void;
    fn(invoke: (args: unknown[], construct: boolean) => { value?: unknown; error?: string }): (...args: unknown[]) => unknown;
  };
  const seen = new WeakMap<object, unknown>();
  const realmValues = new WeakSet<object>();
  function remember(original: object, wrapped: object): void {
    seen.set(original, wrapped);
    realmValues.add(wrapped);
  }
  function copy(value: unknown, receiver?: unknown, safeCallbacks = false): unknown {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
    if (realmValues.has(value) || realm.local(value)) return value;
    if (seen.has(value) && (typeof value !== 'function' || receiver === undefined)) return seen.get(value);
    if (typeof value === 'function') {
      const wrapped = realm.fn((args, construct) => {
        try {
          const callArgs = safeCallbacks ? Array.from(args, (arg) => {
            if (typeof arg !== 'function') return arg;
            // Native helpers may pass their own host instance to a user callback.
            return function(this: unknown, ...values: unknown[]) {
              return Reflect.apply(arg, copy(this, undefined, true), values.map((entry) => copy(entry, undefined, true)));
            };
          }) : args;
          const result = construct ? Reflect.construct(value, callArgs) : Reflect.apply(value, receiver, callArgs);
          return { value: copy(result, undefined, safeCallbacks) };
        } catch (error) { return { error: scriptError(error) }; }
      });
      // A shared prototype method/getter must remain bound to its own instance.
      if (receiver === undefined) remember(value, wrapped);
      else realmValues.add(wrapped);
      return wrapped;
    }
    if (value instanceof Promise) {
      const promise = realm.promise((resolve, reject) => {
        value.then((result) => {
          try { resolve(copy(result, undefined, safeCallbacks)); } catch (error) { reject(realm.error(scriptError(error))); }
        }, (error) => reject(realm.error(scriptError(error))));
      });
      remember(value, promise);
      return promise;
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = realm.bytes(Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)));
      remember(value, bytes);
      return bytes;
    }
    const result = Array.isArray(value) ? realm.array() : realm.object();
    remember(value, result);
    // Facade locators and URL helpers can carry methods on their prototype.
    let current: object | null = value;
    const names = new Set<string>();
    while (current && current !== Object.prototype && current !== Array.prototype) {
      for (const name of Object.getOwnPropertyNames(current)) {
        if (['constructor', '__proto__', 'prototype', 'caller', 'callee', 'arguments'].includes(name) || names.has(name)) continue;
        names.add(name);
        const descriptor = Object.getOwnPropertyDescriptor(current, name)!;
        if (descriptor.get || descriptor.set) {
          Object.defineProperty(result, name, {
            enumerable: descriptor.enumerable, configurable: false,
            get: descriptor.get ? copy(descriptor.get, value, safeCallbacks) as () => unknown : undefined,
            set: descriptor.set ? copy(descriptor.set, value, safeCallbacks) as (v: unknown) => void : undefined,
          });
        } else Object.defineProperty(result, name, {
          value: copy(descriptor.value, value, safeCallbacks), enumerable: descriptor.enumerable,
          writable: true, configurable: name !== 'length',
        });
      }
      current = Object.getPrototypeOf(current);
    }
    return result;
  }
  return { copy, observe: realm.observe };
}

/** All facade callbacks and object traversal execute in the script's realm. */
function loadContextFacade(context: vm.Context, rpc: unknown): ReturnType<typeof createBrowserScriptAPI> {
  // Fixed packaged sibling only. Script input cannot choose source files or a module loader.
  const source = readFileSync(path.join(__dirname, 'script-api.js'), 'utf8');
  if (Buffer.byteLength(source) > 1024 * 1024) throw new Error('Browser script API source exceeds size limit');
  const initialize = new vm.Script(`(() => {
    'use strict';
    const exports = {}, module = { exports };
    ((exports, module) => {\n${source}\n})(exports, module);
    const stringify = JSON.stringify;
    return rpc => module.exports.createBrowserScriptAPI(command => rpc(stringify(command)));
  })()`, { filename: 'browser-script-api.js' }).runInContext(context) as
    (rpc: unknown) => ReturnType<typeof createBrowserScriptAPI>;
  // rpc is already a context-owned function. No host module, require or CJS object enters the VM.
  return initialize(rpc);
}

async function run(): Promise<void> {
  const context = vm.createContext(Object.create(null), {
    name: 'anywhere-browser-script', codeGeneration: { strings: false, wasm: false },
  });
  const { copy, observe } = createMembrane(context);
  Object.assign(context, { URL: copy(URL, undefined, true), URLSearchParams: copy(URLSearchParams, undefined, true) });
  const facade = loadContextFacade(context, copy((serialized: unknown) => {
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > SCRIPT_LIMITS.commandBytes) {
      throw new Error('Browser command must be bounded JSON');
    }
    // User methods/Proxies/iterators are consumed in the VM; host transport only sees parsed data.
    return transport(JSON.parse(serialized) as BrowserScriptCommand);
  }));
  const moduleCache = new Map<string, unknown>();
  // This name cannot collide with source declarations, and is not a credential or capability token.
  let loadName = '__anywhereControlledImport';
  while (workerData.code.includes(loadName)) loadName += '_';
  const setupBrowserRuntime = async (options: { globals?: unknown } = {}): Promise<void> => {
    if (!active) throw new Error('Browser script execution has ended');
    const globals = vm.runInContext('globalThis', context);
    if (options.globals !== undefined && options.globals !== globals) throw new Error('setupBrowserRuntime requires globals: globalThis');
    Object.defineProperty(globals, 'agent', { value: copy(facade.agent), writable: false, configurable: false, enumerable: true });
  };
  const pathAPI = (implementation: typeof path): Record<string, unknown> => ({
    basename: implementation.basename, dirname: implementation.dirname, extname: implementation.extname,
    join: implementation.join, normalize: implementation.normalize, isAbsolute: implementation.isAbsolute,
    parse: implementation.parse, format: implementation.format, sep: implementation.sep, delimiter: implementation.delimiter,
  });
  const modules: Record<string, unknown> = {
    'anywhere:browser': { setupBrowserRuntime },
    'node:path': { ...pathAPI(path), posix: pathAPI(path.posix), win32: pathAPI(path.win32) },
    'node:url': { URL, URLSearchParams, domainToASCII, domainToUnicode },
  };
  const load = async (name: unknown): Promise<unknown> => {
    if (!active) throw new Error('Browser script execution has ended');
    if (name === 'anywhere:browser') name = 'anywhere:browser';
    if (typeof name !== 'string' || !Object.hasOwn(modules, name)) {
      throw new Error('Unsupported script import. Allowed modules: anywhere:browser, node:path, node:url');
    }
    if (!moduleCache.has(name)) {
      const module = modules[name];
      copy(module, undefined, name !== 'anywhere:browser');
      // Host promises must resolve host objects, never context-owned thenables.
      moduleCache.set(name, module);
    }
    return moduleCache.get(name);
  };
  Object.assign(context, {
    [loadName]: copy(load), nodeRepl: copy({ write, emitImage }),
    console: copy({ log: write, info: write, warn: write, error: write, debug: write }),
    setTimeout: copy((callback: unknown, delay = 0, ...args: unknown[]) => {
      if (typeof callback !== 'function') throw new Error('setTimeout requires a function');
      if (!Number.isFinite(delay) || delay < 0 || delay > 120_000) throw new Error('Invalid timer delay');
      const id = ++timerId;
      timers.set(id, setTimeout(() => {
        timers.delete(id);
        if (!active) return;
        try { callback(...args); } catch (error) { complete(error); }
      }, delay));
      return id;
    }),
    clearTimeout: copy((id: number) => { const timer = timers.get(id); if (timer) clearTimeout(timer); timers.delete(id); }),
  });
  const code = transform(workerData.code, loadName);
  const promise: unknown = new vm.Script(code, { filename: 'browser-script.js' }).runInContext(context);
  // Never await a context-owned thenable in the host realm: it would receive host resolvers.
  await new Promise<void>((resolve, reject) => {
    observe(promise, (value) => {
      try { if (value !== undefined) write(value); resolve(); }
      catch (error) { reject(error); }
    }, reject);
  });
}

let timerId = 0;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
function complete(...errors: [] | [unknown]): void {
  if (!active) return;
  active = false;
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  for (const entry of pending.values()) entry.reject(new Error('Browser script execution has ended'));
  pending.clear();
  port!.postMessage({ type: 'done', ...(errors.length ? { error: scriptError(errors[0]) } : {}) });
}
process.on('unhandledRejection', (error) => complete(error));
void run().then(() => complete(), (error) => complete(error));
