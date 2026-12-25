import type mermaid from "mermaid";

/** One engine facade per preview, so Mermaid's async diagram/parser imports report
 * to that preview's owner even though the upstream factory returns a sync handle.
 * Preserve the complete public API, original receiver and original rejection object.
 */
export function withMermaidRenderErrors(engine: typeof mermaid, report: (error: unknown) => void): typeof mermaid {
  const render: typeof engine.render = async (...args) => {
    try {
      return await engine.render(...args);
    } catch (error) {
      report(error);
      throw error;
    }
  };
  return new Proxy(engine, {
    get(target, key) {
      if (key === "render") return render;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
