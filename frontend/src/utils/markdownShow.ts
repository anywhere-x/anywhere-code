import {
  Renderer,
  createFileRefComponent,
  type ComponentFactory,
  type ComponentHandle,
  type FileRefCallbacks,
} from "@anywhere-x/markdown-renderer";
import type { FileLocation } from "../api";
import { extractFileLinks, parseFileHref } from "./markdownLinks";
import { hardenMarkdownRenderer } from "./markdownSanitize";

/** Reuse normal file-link semantics; embeddings require an explicitly declared device. */
export function parseEmbeddedFileLocation(source: string): FileLocation | null {
  const text = source.trim();
  const links = extractFileLinks(text);
  if (links.length === 1 && links[0]!.raw === text) {
    const link = links[0]!;
    return link.deviceId && !link.isDir ? { deviceId: link.deviceId, path: link.path } : null;
  }
  if (text.startsWith("file://")) {
    const file = parseFileHref(text);
    return file?.deviceId && !file.isDir ? { deviceId: file.deviceId, path: file.path } : null;
  }
  // Read compatibility for historical messages; new output uses Markdown file links.
  const legacy = text.match(/^\[([^\]\r\n/?#\\]+)\]::(\/[^\r\n]+)$/);
  if (!legacy) return null;
  const path = legacy[2]!.trim();
  return path ? { deviceId: legacy[1]!, path } : null;
}

/** Each embedding owns its nested resource bucket, so parent disposal cascades. */
export function createEmbeddedFileComponent(callbacks: FileRefCallbacks): ComponentFactory {
  const file = createFileRefComponent(callbacks);
  return {
    ...file,
    mount(target, code, context) {
      const nested = new Renderer(target, {
        ...context.renderer.options,
        components: Object.fromEntries(context.renderer.registry.getAll()),
      });
      hardenMarkdownRenderer(nested);
      let destroyed = false;
      let fileHandle: ComponentHandle | undefined;
      const dispose = () => {
        if (destroyed) return;
        destroyed = true;
        try { fileHandle?.destroy?.(); }
        finally { nested.destroy(); }
      };
      try {
        const mounted = file.mount(nested.completeDom, code, { ...context, renderer: nested });
        if (mounted instanceof Promise) {
          void mounted.then(handle => {
            if (destroyed) handle?.destroy?.();
            else fileHandle = handle || undefined;
          }).catch(dispose);
        } else fileHandle = mounted || undefined;
      } catch (error) {
        dispose();
        throw error;
      }
      return {
        resize: () => { if (!destroyed) nested.mounter.resizeAll(); },
        destroy: dispose,
      };
    },
  };
}
