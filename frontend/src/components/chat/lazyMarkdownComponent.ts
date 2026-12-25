import type { ComponentFactory, ComponentHandle } from "@anywhere-x/markdown-renderer";
import { isModuleLoadFailure } from "../../utils/moduleLoadFailures";

export interface MarkdownModuleRecovery {
  message: () => string;
  reloadLabel: () => string;
  failedLabel: () => string;
  requestReload: (owner: AbortSignal) => Promise<unknown>;
}
export type LazyMarkdownFactory = ComponentFactory | ((report: (error: unknown) => void) => ComponentFactory);

/** The renderer owns this handle immediately. An optional per-mount factory builder
 * reports asynchronous engine errors to this owner even when mount returns a sync handle.
 */
export function createLazyMarkdownComponent(
  load: () => Promise<LazyMarkdownFactory>,
  retryLabel: () => string,
  recovery: MarkdownModuleRecovery,
): ComponentFactory {
  return {
    mode: "codeAndPreview",
    awaitComplete: true,
    mount(target, code, ctx) {
      const owner = new AbortController();
      let disposed = false;
      let attempt = 0;
      let failedAttempt = -1;
      let child: ComponentHandle | void;
      const showFailure = (error: unknown, moduleFailed: boolean, current: number, notify = true) => {
        if (disposed || current !== attempt || failedAttempt === current) return;
        failedAttempt = current;
        if (notify) ctx.renderer.options.onComponentError?.(error, code);
        child?.destroy?.();
        child = undefined;
        const source = document.createElement("pre");
        source.textContent = code.text;
        const action = document.createElement("button");
        action.type = "button";
        if (moduleFailed) {
          const status = document.createElement("p");
          status.setAttribute("role", "status");
          status.textContent = recovery.message();
          action.textContent = recovery.reloadLabel();
          action.addEventListener("click", () => {
            if (disposed) return;
            action.disabled = true;
            void Promise.resolve().then(() => recovery.requestReload(owner.signal)).catch((failure) => {
              if (disposed) return;
              ctx.renderer.options.onComponentError?.(failure, code);
              status.textContent = recovery.failedLabel();
            }).finally(() => { if (!disposed) action.disabled = false; });
          });
          target.replaceChildren(source, status, action);
        } else {
          action.textContent = retryLabel();
          action.addEventListener("click", () => { void start(); }, { once: true });
          target.replaceChildren(source, action);
        }
      };
      const start = async () => {
        if (disposed) return;
        const current = ++attempt;
        let loading = true;
        target.replaceChildren();
        try {
          const loaded = await load();
          if (disposed || current !== attempt) return;
          loading = false;
          const factory = typeof loaded === "function"
            ? loaded(error => showFailure(error, isModuleLoadFailure(error), current, false))
            : loaded;
          const handle = await factory.mount(target, code, ctx);
          if (disposed || current !== attempt || failedAttempt === current) handle?.destroy?.();
          else {
            child = handle;
            child?.resize?.();
          }
        } catch (error) {
          showFailure(error, loading || isModuleLoadFailure(error), current);
        }
      };
      void start();
      return {
        resize: () => child?.resize?.(),
        // Let the renderer download source while no chart export is available.
        get download() { return child?.download?.bind(child); },
        destroy() {
          disposed = true;
          owner.abort();
          attempt++;
          child?.destroy?.();
          child = undefined;
        },
      };
    },
  };
}

/** Local eviction does not pretend to clear the browser's failed ESM module map. */
export function cacheComponentLoader<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => pending ??= load().catch((error) => {
    pending = undefined;
    throw error;
  });
}
