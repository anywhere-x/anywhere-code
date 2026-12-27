import assert from 'node:assert/strict';
import { appendFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer as createHttpServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, loadConfigFromFile, normalizePath } from 'vite';

const frontend = fileURLToPath(new URL('../', import.meta.url));

/** The port the fixture server listens on when started as a command without `--port`. */
function configuredPort() {
  return 19002;
}

/** Source-only browser fixtures own every business API. This server never proxies to a product backend. */
export async function startBrowserSourceServer({ port = configuredPort(), onUnexpectedRequest } = {}) {
  assert.ok(Number.isInteger(port) && port >= 0 && port <= 65535, 'port must be an integer from 0 to 65535');
  const productRoot = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
  const packageRoots = await Promise.all(['engine-sdk', 'conversation-data', 'conversation-skeleton'].map(name =>
    realpath(path.join(frontend, 'node_modules/@anywhere-x', name))));
  const temporary = await realpath(await mkdtemp(path.join(tmpdir(), 'anywhere-browser-vite-')));
  const cacheDir = path.join(temporary, 'vite-cache');
  const unexpectedRequests = [];
  const httpServer = createHttpServer();
  // `close()` waits for every connection to end, and a keep-alive connection that nobody closes
  // would hold it open for ever. Drop them first.
  const closeHttp = () => httpServer.listening ? new Promise((resolve, reject) => {
    httpServer.close(error => error ? reject(error) : resolve());
    httpServer.closeAllConnections?.();
  }) : Promise.resolve();
  let server;
  try {
    // A snapshot prevents an unrelated build-config edit from restarting this isolated test server.
    const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' }, path.join(frontend, 'vite.config.ts'));
    assert.ok(loaded, 'frontend Vite configuration must be available');
    const config = loaded.config;
    // Bind first: a strict-port failure must not start a dependency writer that outlives cleanup.
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(port, '127.0.0.1', resolve);
    });
    server = await createServer({
      ...config,
      configFile: false,
      root: frontend,
      cacheDir,
      optimizeDeps: {
        ...config.optimizeDeps,
        // Component fixtures intentionally install ElementPlus independently of the production named UI installer.
        // Every dependency any browser suite imports, so that Vite prebundles them all before the first
        // suite runs: a dependency Vite discovers later makes it re-optimize the whole deps directory, and a
        // suite fetching a module at that moment fails to import it.
        include: [...new Set([...(config.optimizeDeps?.include || []), 'vue', 'pinia', 'vue-router', 'element-plus', 'element-plus/es/components/index.mjs'])],
      },
      server: {
        ...config.server,
        host: '127.0.0.1', port, strictPort: true, proxy: undefined,
        // Own HTTP/signals explicitly: Vite's standalone SIGTERM handler can exit before private-cache cleanup.
        middlewareMode: true,
        // Fixture inputs stay fixed. Avoid native file watchers in the test process.
        watch: null,
        hmr: { ...(typeof config.server?.hmr === 'object' ? config.server.hmr : {}), server: httpServer },
        fs: { strict: true, allow: [productRoot, ...packageRoots, cacheDir] },
      },
      plugins: [...(config.plugins || []), {
        name: 'browser-source-fixture-boundary',
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            const pathname = (request.url || '').split('?')[0];
            if (pathname.startsWith('/api/')) {
              const record = { method: request.method, pathname };
              unexpectedRequests.push(record);
              response.writeHead(501, { 'Content-Type': 'application/json' });
              response.end(JSON.stringify({ code: 'UNEXPECTED_FIXTURE_API', error: 'The browser fixture must intercept this API' }));
              onUnexpectedRequest?.(record);
              return;
            }
            // Existing module fixtures use the canonical optimizer URL; serve only this process's private cache.
            const prefix = '/node_modules/.vite/deps/';
            if (pathname.startsWith(prefix)) {
              let filename;
              try { filename = decodeURIComponent(pathname.slice(prefix.length)); }
              catch { /* Invalid percent-encoding is rejected with the other invalid optimizer names below. */ }
              const depsRoot = path.resolve(cacheDir, 'deps');
              const singleFile = typeof filename === 'string' && /^[A-Za-z0-9_@-]+(?:\.[A-Za-z0-9_-]+)+$/.test(filename);
              if (!singleFile || path.dirname(path.resolve(depsRoot, filename)) !== depsRoot) {
                response.writeHead(400, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ code: 'INVALID_OPTIMIZER_PATH' }));
                return;
              }
              const query = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : '';
              request.url = `/@fs/${normalizePath(depsRoot)}/${filename}${query}`;
            }
            next();
          });
        },
      }],
    });
    httpServer.on('request', server.middlewares);
    const listening = httpServer.address();
    assert.ok(listening && typeof listening !== 'string');
    // Finish the declared prebundle before announcing readiness; an early SIGTERM must not race a writer recreating the cache.
    const warmed = await fetch(`http://127.0.0.1:${listening.port}/node_modules/.vite/deps/vue.js`);
    assert.equal(warmed.status, 200, 'the browser fixture dependency prebundle must be ready');
    await warmed.arrayBuffer();
  } catch (error) {
    await server?.close();
    await closeHttp();
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
  const address = httpServer.address();
  assert.ok(address && typeof address !== 'string');
  let closing;
  const assertNoUnexpectedRequests = () => assert.deepEqual(unexpectedRequests, [], 'all business API traffic must be intercepted by the owning browser fixture');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    cacheDir,
    get unexpectedRequests() { return unexpectedRequests.map(record => ({ ...record })); },
    assertNoUnexpectedRequests,
    close() {
      closing ??= (async () => {
        try { await server.close(); await closeHttp(); }
        finally { await rm(temporary, { recursive: true, force: true }); }
        assertNoUnexpectedRequests();
      })();
      return closing;
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  assert.ok(args.length === 0 || args.length === 2 && args[0] === '--port', 'usage: node tests/browserSourceServer.mjs [--port PORT]');
  const port = args.length ? Number(args[1]) : configuredPort();
  // A test runner that starts this server as a child process cannot see its exit code, so an API request
  // that no fixture intercepted is recorded in a file the runner reads after the run; the file exists only
  // when at least one such request happened. Cleared on every clean shutdown so a stale record never fails a
  // later run.
  const leakFile = process.env.ANYWHERE_FIXTURE_API_LEAK_FILE;
  if (leakFile) await rm(leakFile, { force: true });
  let starting, shuttingDown;
  const shutdown = () => {
    shuttingDown ??= (async () => {
      try { await (await starting).close(); }
      catch (error) { console.error(error); process.exitCode = 1; }
      finally { if (process.connected) process.disconnect(); }
    })();
    return shuttingDown;
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Windows does not deliver POSIX SIGTERM to JS. An inherited IPC channel is owned only by its launcher.
  process.on('message', message => {
    if (message && typeof message === 'object' && message.type === 'shutdown') void shutdown();
  });
  starting = startBrowserSourceServer({ port, onUnexpectedRequest(record) {
    console.error('UNEXPECTED_FIXTURE_API', record);
    process.exitCode = 1;
    if (leakFile) void appendFile(leakFile, `${JSON.stringify(record)}\n`);
    void shutdown();
  } });
  const fixture = await starting;
  if (!shuttingDown) console.log(`Browser fixture source server ready: ${fixture.origin}`);
}
