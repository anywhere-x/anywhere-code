// Private in-memory production fixture for genuine Vite dynamic-import/preload failures.
// It builds only real product components and never reads/writes the shared frontend/dist.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, createLogger, loadConfigFromFile } from 'vite';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const entryId = 'virtual:lazy-rendering-production';

export async function startLazyRenderingProductionServer() {
  const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(frontend, 'vite.config.ts'));
  assert.ok(loaded, 'production Vite config must be available');
  const product = name => JSON.stringify(path.join(frontend, 'src', name));
  const output = loaded.config.build?.rollupOptions?.output || {};
  assert.ok(!Array.isArray(output) && typeof output.manualChunks === 'function', 'fixture retains the production manual chunk function');
  const buildWarnings = [];
  const logger = createLogger('warn');
  const warn = logger.warn.bind(logger);
  logger.warn = (message, options) => { buildWarnings.push(message); warn(message, options); };
  const result = await build({
    ...loaded.config,
    configFile: false,
    root: frontend,
    logLevel: 'warn',
    customLogger: logger,
    plugins: [...(loaded.config.plugins || []), {
      name: 'lazy-rendering-production-fixture',
      resolveId(id) { if (id === entryId) return `\0${entryId}`; },
      load(id) {
        if (id !== `\0${entryId}`) return;
        return `
          import { createApp, h, reactive } from 'vue';
          import { createPinia } from 'pinia';
          import { setAppContext, setRenderPinia } from ${product('view/vueRender.ts')};
          import { setModuleRecoveryAppContext } from ${product('utils/moduleRecoveryDialog.ts')};
          import { installElementPlus } from ${product('elementPlus.ts')};
          import MarkdownRenderer from ${product('components/chat/MarkdownRenderer.vue')};
          import { i18n } from ${product('i18n/index.ts')};
          import { setLocale } from ${product('composables/useLocale.ts')};
          import 'element-plus/dist/index.css';
          import 'element-plus/theme-chalk/dark/css-vars.css';
          import ${product('styles/common.css')};
          import ${product('styles/theme/light.css')};
          import ${product('styles/theme/dark.css')};
          import ${product('styles/appearance.css')};
          setLocale('en');
          const state = reactive({ content: 'Production fixture ready.' });
          const app = createApp({ render: () => h(MarkdownRenderer, { content: state.content }) });
          const pinia = createPinia();
          app.use(pinia);
          app.use(i18n);
          setAppContext(app._context);
          setModuleRecoveryAppContext(app._context);
          setRenderPinia(pinia);
          installElementPlus(app);
          app.mount('#app');
          window.lazyProductionFixture = { app, documentId: crypto.randomUUID(), setContent(content) { state.content = content; } };
        `;
      },
    }],
    build: {
      ...loaded.config.build,
      write: false,
      emptyOutDir: false,
      rollupOptions: {
        ...loaded.config.build?.rollupOptions,
        input: entryId,
        output: {
          ...output,
          manualChunks(id, meta) {
            // In this minimal fixture Vite otherwise puts its preload helper in the synthetic entry,
            // creating entry -> markdown-renderer -> entry. Give only that generated runtime its own
            // leaf chunk; keep every product/library boundary and real preload error mechanism intact.
            if (id === '\0vite/preload-helper.js') return 'lazy-fixture-preload-runtime';
            return output.manualChunks.call(this, id, meta);
          },
        },
      },
    },
  });
  assert.deepEqual(buildWarnings, [], 'in-memory production fixture build must emit no warnings');
  assert.ok(!Array.isArray(result) && 'output' in result, 'fixture must produce one non-watch build');
  const assets = new Map(result.output.map(output => [
    `/${output.fileName}`,
    output.type === 'chunk' ? output.code : output.source,
  ]));
  const entry = result.output.find(output => output.type === 'chunk' && output.isEntry);
  assert.ok(entry, 'production fixture entry must exist');
  const styles = result.output.filter(output => output.type === 'asset' && output.fileName.endsWith('.css'));
  const html = `<!doctype html><html lang="en"><head>${styles.map(style => `<link rel="stylesheet" href="/${style.fileName}">`).join('')}</head><body><main id="app" style="width:900px;margin:24px"></main><script type="module" src="/${entry.fileName}"></script></body></html>`;
  const unexpected = [];
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, 'http://fixture.invalid').pathname;
    response.setHeader('Cache-Control', 'no-store');
    if (pathname === '/lazy-rendering-production') {
      response.setHeader('Content-Type', 'text/html');
      response.end(html);
      return;
    }
    if (pathname === '/favicon.ico') { response.writeHead(204); response.end(); return; }
    const asset = assets.get(pathname);
    if (asset !== undefined) {
      const type = pathname.endsWith('.js') ? 'text/javascript'
        : pathname.endsWith('.css') ? 'text/css'
          : pathname.endsWith('.svg') ? 'image/svg+xml'
            : pathname.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream';
      response.setHeader('Content-Type', type);
      response.end(asset);
      return;
    }
    unexpected.push(`${request.method} ${pathname}`);
    response.writeHead(501, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ code: 'UNEXPECTED_LAZY_PRODUCTION_FIXTURE_REQUEST' }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    assertNoUnexpectedRequests() { assert.deepEqual(unexpected, [], 'production fixture owns every HTTP request'); },
    async close() { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); },
  };
}
