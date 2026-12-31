import { defineConfig, type Plugin } from "vite";
import vue from "@vitejs/plugin-vue";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "path";
import { fileURLToPath } from "url";

const rootDir = fileURLToPath(new URL(".", import.meta.url));

function fileTypeIcons(): Plugin {
  const sourceDir = resolve(rootDir, "src/assets/icons/file-types");
  const urlPrefix = "/assets/icons/file-types/";
  const names = readdirSync(sourceDir).filter((name) => /^[-A-Za-z0-9_]+\.svg$/.test(name));
  const allowedNames = new Set(names);

  return {
    name: "file-type-icons",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const pathname = (request.url ?? "").split("?")[0];
        if (!pathname.startsWith("/assets/icons/file-types")) return next();
        const name = pathname.slice(urlPrefix.length);
        if (!pathname.startsWith(urlPrefix) || !allowedNames.has(name)) {
          response.statusCode = 404;
          response.end();
          return;
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          response.statusCode = 405;
          response.end();
          return;
        }
        try {
          const source = readFileSync(resolve(sourceDir, name));
          response.setHeader("Content-Type", "image/svg+xml");
          response.end(request.method === "HEAD" ? undefined : source);
        } catch (error) {
          next(error);
        }
      });
    },
    generateBundle() {
      for (const name of names) {
        this.emitFile({
          type: "asset",
          fileName: `assets/icons/file-types/${name}`,
          source: readFileSync(resolve(sourceDir, name)),
        });
      }
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [
    fileTypeIcons(),
    vue({
      template: {
        compilerOptions: {
          // Electron 的 <webview> 是宿主提供的 DOM custom element，不交给 Vue 解析。
          isCustomElement: (tag) => tag === "webview",
        },
      },
    }),
  ],
  resolve: {
    alias: { "@": resolve(rootDir, "src") },
  },
  build: {
    rollupOptions: {
      output: {
        // Do not pull dependencies into a manual chunk implicitly: doing so can make
        // shared UI code eagerly load a chart engine, or merge Mermaid's lazy diagrams.
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          // Stable shared runtime boundaries, not size-based buckets. They avoid
          // duplicating parsers/renderers between chat, file previews and settings.
          if (/\/node_modules\/(?:vue|@vue\/[^/]+|vue-router|pinia)\//.test(id)) return "app-framework";
          if (/\/node_modules\/(?:vue-i18n|@intlify\/[^/]+)\//.test(id)
            || id.includes("/src/i18n/locales/")) return "i18n";
          if (/\/node_modules\/(?:element-plus|@element-plus\/[^/]+|@vueuse\/[^/]+)\//.test(id)) return "element-plus";
          if (/\/node_modules\/@codemirror\/(?:state|view|language|commands|search|autocomplete|lint)\//.test(id)
            || /\/node_modules\/@lezer\/(?:common|lr|highlight)\//.test(id)) return "editor-runtime";
          // Markdown's nested HTML parser already requires JS/CSS in the composer.
          if (/\/node_modules\/@codemirror\/lang-(?:markdown|html|javascript|css)\//.test(id)
            || /\/node_modules\/@lezer\/(?:markdown|html|javascript|css)\//.test(id)) return "editor-web-languages";
          if (id.includes("/node_modules/katex/")) return "math";
          if (id.includes("/node_modules/@anywhere-x/markdown-renderer/")) return "markdown-renderer";
          if (id.includes("/node_modules/highlight.js/")) return "code-highlighter";
          if (/\/node_modules\/(?:ajv|fast-uri|json-schema-traverse|fast-deep-equal)\//.test(id)) return "json-schema";
          if (/\/node_modules\/(?:d3(?:-[^/]+)?|dompurify|roughjs|khroma|stylis|es-toolkit)\//.test(id)) return "diagram-drawing";
          if (id.includes("/node_modules/zrender/")) return "chart-renderer";
          // Mermaid diagrams, ECharts' public entries and other editor languages
          // retain their native dynamic boundaries; do not merge them by package.
        },
      },
    },
  },
  server: {
    port: 9002,
    // Pre-transform the chat entry graph at server start so the first session open does not
    // pay every on-demand Vue/TS transform while the browser waits on its module waterfall.
    warmup: mode === "development" ? {
      clientFiles: ["./src/main.ts", "./src/App.vue", "./src/views/ChatView.vue"],
    } : undefined,
    proxy: {
      "/api": {
        // 代理目标可经 VITE_BACKEND_URL 覆盖（集群等多后端形态）；
        // 缺省开发栈后端 9001。
        target: process.env.VITE_BACKEND_URL || "http://localhost:9001",
        changeOrigin: true,
      },
    },
  },
}));
