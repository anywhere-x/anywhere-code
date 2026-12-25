import assert from "node:assert/strict";
import test from "node:test";
import type { ComponentFactory, ComponentHandle, CodeInfo, RenderContext } from "@anywhere-x/markdown-renderer";
import { cacheComponentLoader, createLazyMarkdownComponent, type MarkdownModuleRecovery } from "../src/components/chat/lazyMarkdownComponent";

const code: CodeInfo = { lang: "mermaid", text: "flowchart LR\nA-->B", raw: "```mermaid\nflowchart LR\nA-->B\n```", complete: true };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
class Target {
  textContent = "";
  type = "";
  children: Target[] = [];
  attributes: Record<string, string> = {};
  click: (() => void) | undefined;
  replaceChildren(...children: Target[]) { this.children = children; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  addEventListener(_event: string, listener: () => void) { this.click = listener; }
}
function context(errors: unknown[] = []): RenderContext {
  return { renderer: { options: { onComponentError: (error: unknown) => errors.push(error) } } } as unknown as RenderContext;
}
function handle(value: ReturnType<ComponentFactory["mount"]>): ComponentHandle {
  assert.ok(value && !(value instanceof Promise));
  return value;
}
function recovery(requestReload: MarkdownModuleRecovery["requestReload"] = async () => "cancelled"): MarkdownModuleRecovery {
  return { message: () => "module failed; save your work", reloadLabel: () => "reload app", failedLabel: () => "confirmation failed", requestReload };
}
function fakeDocument(t: test.TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => new Target() } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "document", previous); else Reflect.deleteProperty(globalThis, "document"); });
}

test("ordinary Markdown does not fetch charts; an unmounted fence never mounts a late dependency", async () => {
  const gate = deferred<ComponentFactory>();
  let loads = 0, mounts = 0;
  const component = createLazyMarkdownComponent(() => { loads++; return gate.promise; }, () => "retry", recovery());
  assert.equal(component.mode, "codeAndPreview");
  assert.equal(component.awaitComplete, true);
  assert.equal(loads, 0);
  const preview = handle(component.mount(new Target() as unknown as HTMLElement, code, context()));
  assert.equal(loads, 1);
  assert.equal(preview.download, undefined, "the renderer can still download source while the chart is loading");
  preview.destroy!();
  gate.resolve({ mount() { mounts++; } });
  await flush();
  assert.equal(mounts, 0);
});

test("renderer clear/tab teardown destroys an asynchronously created chart handle", async () => {
  const gate = deferred<ComponentHandle>();
  let mounts = 0, destroys = 0;
  const component = createLazyMarkdownComponent(async () => ({ mount() { mounts++; return gate.promise; } }), () => "retry", recovery());
  const preview = handle(component.mount(new Target() as unknown as HTMLElement, code, context()));
  await flush();
  assert.equal(mounts, 1);
  preview.destroy!();
  gate.resolve({ destroy() { destroys++; } });
  await flush();
  assert.equal(destroys, 1);
});

test("module failure keeps source/download usable and offers owner-scoped reload rather than a same-URL retry", async (t) => {
  fakeDocument(t);
  let loads = 0;
  const owners: AbortSignal[] = [];
  const component = createLazyMarkdownComponent(async () => { loads++; throw new Error("offline"); }, () => "retry", recovery(async owner => { owners.push(owner); return "cancelled"; }));
  const target = new Target(), errors: unknown[] = [];
  const preview = handle(component.mount(target as unknown as HTMLElement, code, context(errors)));
  await flush();
  assert.equal(errors.length, 1);
  assert.equal(target.children[0]?.textContent, code.text);
  assert.equal(target.children[1]?.attributes.role, "status");
  assert.equal(target.children[2]?.textContent, "reload app");
  assert.equal(preview.download, undefined);
  const action = target.children[2]!.click!;
  action(); await flush();
  assert.equal(loads, 1, "cancelling recovery must not re-import a cached failed ESM URL");
  assert.equal(target.children[0]?.textContent, code.text);
  assert.equal(owners[0]?.aborted, false);
  preview.destroy!();
  assert.equal(owners[0]?.aborted, true);
  action(); await flush();
  assert.equal(owners.length, 1, "a retained action cannot reopen recovery for a destroyed preview");
});

test("unexpected recovery confirmation failure stays visible without discarding source", async (t) => {
  fakeDocument(t);
  const errors: unknown[] = [];
  const failure = new Error("confirmation broke");
  const component = createLazyMarkdownComponent(async () => { throw new Error("offline"); }, () => "retry", recovery(async () => { throw failure; }));
  const target = new Target();
  const preview = handle(component.mount(target as unknown as HTMLElement, code, context(errors)));
  await flush(); target.children[2]!.click!(); await flush();
  assert.equal(target.children[0]?.textContent, code.text);
  assert.equal(target.children[1]?.textContent, "confirmation failed");
  assert.equal(errors.at(-1), failure);
  preview.destroy!();
});

test("rendering failures retry the loaded factory without reload and retain chart export/lifecycle", async (t) => {
  fakeDocument(t);
  let loads = 0, mounts = 0, resizes = 0, downloads = 0, destroys = 0;
  const load = cacheComponentLoader(async () => {
    loads++;
    return { mount() {
      if (++mounts === 1) throw new Error("bad chart option");
      return { resize() { resizes++; }, download() { downloads++; }, destroy() { destroys++; } };
    } };
  });
  const component = createLazyMarkdownComponent(load, () => "retry", recovery(async () => { assert.fail("a chart option error must not reload the app"); }));
  const target = new Target();
  const preview = handle(component.mount(target as unknown as HTMLElement, code, context()));
  await flush();
  assert.equal(target.children[1]?.textContent, "retry");
  target.children[1]!.click!(); await flush();
  assert.equal(loads, 1);
  assert.equal(mounts, 2);
  preview.resize!(); preview.download!();
  assert.ok(resizes > 1);
  assert.equal(downloads, 1);
  const second = handle(component.mount(new Target() as unknown as HTMLElement, code, context()));
  await flush(); assert.equal(loads, 1);
  preview.destroy!(); second.destroy!();
  assert.equal(destroys, 2);
});

test("a sync-handle factory reports later engine errors to the live attempt without affecting siblings", async (t) => {
  fakeDocument(t);
  const reports: Array<(error: unknown) => void> = [];
  let destroys = 0;
  const load = cacheComponentLoader(async () => (report: (error: unknown) => void) => {
    reports.push(report);
    return { mount: () => ({ destroy() { destroys++; } }) };
  });
  const component = createLazyMarkdownComponent(load, () => "retry", recovery());
  const a = new Target(), b = new Target();
  const first = handle(component.mount(a as unknown as HTMLElement, code, context()));
  const sibling = handle(component.mount(b as unknown as HTMLElement, code, context()));
  await flush();
  reports[0]!(new TypeError("Failed to fetch dynamically imported module"));
  assert.equal(a.children[0]?.textContent, code.text);
  assert.equal(a.children[1]?.textContent, "retry", "without a real Vite preload event the error remains unclassified");
  assert.equal(b.children.length, 0);
  assert.equal(destroys, 1);
  a.children[1]!.click!(); await flush();
  reports[0]!(new Error("late previous attempt"));
  assert.equal(a.children.length, 0);
  first.destroy!();
  reports[2]!(new Error("late disposed attempt"));
  assert.equal(a.children.length, 0);
  assert.equal(b.children.length, 0);
  sibling.destroy!();
  assert.equal(destroys, 3);
});
