import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { startBrowserSourceServer } from './browserSourceServer.mjs';

const helper = fileURLToPath(new URL('./browserSourceServer.mjs', import.meta.url));

test('source fixture serves real modules and canonical private optimizer URLs; close is idempotent and cleans its cache/port', async () => {
  const fixture = await startBrowserSourceServer({ port: 0 });
  try {
    const main = await fetch(`${fixture.origin}/src/main.ts`);
    assert.equal(main.status, 200);
    assert.match(await main.text(), /createApp/);
    for (const module of ['vue', 'pinia', 'element-plus']) {
      const response = await fetch(`${fixture.origin}/node_modules/.vite/deps/${module}.js`);
      assert.equal(response.status, 200, module);
      assert.match(response.headers.get('content-type'), /javascript/);
      assert.ok((await response.text()).length > 0);
    }
    fixture.assertNoUnexpectedRequests();
    assert.ok(existsSync(fixture.cacheDir));
  } finally {
    const closing = fixture.close();
    assert.equal(fixture.close(), closing);
    await closing;
  }
  assert.equal(existsSync(fixture.cacheDir), false);
  await assert.rejects(fetch(fixture.origin));
});

test('unintercepted business API is a fixed JSON failure, sanitized ledger and failing final assertion without any proxy', async () => {
  const observed = [];
  const fixture = await startBrowserSourceServer({ port: 0, onUnexpectedRequest: record => observed.push(record) });
  const privateMarker = 'FIXTURE_PRIVATE_QUERY_AND_HEADER';
  const response = await fetch(`${fixture.origin}/api/sessions/status?token=${privateMarker}`, { headers: { Authorization: `Bearer ${privateMarker}` } });
  assert.equal(response.status, 501);
  assert.deepEqual(await response.json(), { code: 'UNEXPECTED_FIXTURE_API', error: 'The browser fixture must intercept this API' });
  assert.deepEqual(observed, [{ method: 'GET', pathname: '/api/sessions/status' }]);
  assert.deepEqual(fixture.unexpectedRequests, observed);
  assert.equal(JSON.stringify(fixture.unexpectedRequests).includes(privateMarker), false);
  fixture.unexpectedRequests.length = 0;
  assert.equal(fixture.unexpectedRequests.length, 1, 'callers cannot erase the internal ledger');
  assert.throws(() => fixture.assertNoUnexpectedRequests(), /owning browser fixture/);
  const closing = fixture.close();
  assert.equal(fixture.close(), closing);
  await assert.rejects(closing, /owning browser fixture/);
  assert.equal(existsSync(fixture.cacheDir), false);
  await assert.rejects(fetch(fixture.origin));
});

test('strictPort rejects an occupied port and preserves its existing server', async () => {
  const occupied = createServer((_request, response) => response.end('existing test service'));
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  const port = occupied.address().port;
  try {
    await assert.rejects(startBrowserSourceServer({ port }), /already in use|EADDRINUSE/);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'existing test service');
  } finally { await new Promise(resolve => occupied.close(resolve)); }
});

test('raw HTTP optimizer traversal, encoded separators and absolute paths cannot leave the private deps directory', async () => {
  const fixture = await startBrowserSourceServer({ port: 0 });
  const prefix = '/node_modules/.vite/deps/';
  const packageFile = fileURLToPath(new URL('../package.json', import.meta.url));
  const sdkRoot = realpathSync(new URL('../node_modules/@anywhere-x/engine-sdk', import.meta.url));
  const traversal = path.relative(path.join(fixture.cacheDir, 'deps'), packageFile).split(path.sep).join('/');
  const rawGet = rawPath => new Promise((resolve, reject) => {
    const origin = new URL(fixture.origin);
    // Pass the raw request target separately: URL/fetch would normalize dot segments before testing the server.
    const request = httpRequest({ hostname: origin.hostname, port: origin.port, method: 'GET', path: rawPath }, response => {
      let body = '';
      response.setEncoding('utf8'); response.on('data', chunk => { body += chunk; });
      response.once('end', () => resolve({ status: response.statusCode, body }));
    });
    request.once('error', reject); request.end();
  });
  try {
    assert.equal((await rawGet(`/@fs/${packageFile.split(path.sep).join('/')}`)).status, 200, 'the target exists within the legitimate product allow root');
    assert.equal((await rawGet(`${prefix}vue.js?v=fixture`)).status, 200);
    const invalid = [
      traversal, traversal.replaceAll('../', '%2e%2e/'),
      'vue.js/../pinia.js', '../package.json', '..\\package.json',
      '..%2fpackage.json', '..%5cpackage.json', '%252e%252e%252fpackage.json',
      `/absolute.js`, '%2fabsolute.js', 'C:%5ctmp%5cmodule.js', '%E0%A4%A.js',
    ];
    for (const suffix of invalid) {
      const response = await rawGet(prefix + suffix);
      assert.equal(response.status, 400, `raw optimizer suffix must be rejected: ${suffix}`);
      assert.deepEqual(JSON.parse(response.body), { code: 'INVALID_OPTIMIZER_PATH' });
    }
    assert.equal((await rawGet(`/@fs/${path.join(sdkRoot, 'package.json').split(path.sep).join('/')}`)).status, 200, 'the current SDK real root remains available');
    fixture.assertNoUnexpectedRequests();
  } finally { await fixture.close(); }
});

test('CLI owned shutdown releases only its own cache and listener', async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'anywhere-browser-server-test-'));
  const child = spawn(process.execPath, [helper, '--port', '0'], { env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const exited = once(child, 'exit');
  try {
    const origin = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`source server readiness timeout: ${stderr}`)), 10000);
      const read = () => {
        const match = /Browser fixture source server ready: (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
        if (match) { clearTimeout(deadline); child.stdout.off('data', read); resolve(match[1]); }
      };
      child.stdout.on('data', read);
      child.once('exit', () => { clearTimeout(deadline); reject(new Error(`source server exited before readiness: ${stderr}`)); });
      read();
    });
    assert.ok((await readdir(temporary)).some(name => name.startsWith('anywhere-browser-vite-')));
    if (process.platform === 'win32') child.send({ type: 'shutdown' });
    else child.kill('SIGTERM');
    const [code, signal] = await exited;
    assert.equal(code, 0, stderr);
    assert.equal(signal, null);
    assert.deepEqual(await readdir(temporary), [], JSON.stringify({ stdout, stderr, remaining: await readdir(temporary, { recursive: true }) }));
    await assert.rejects(fetch(origin));
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    await rm(temporary, { recursive: true, force: true });
  }
});
