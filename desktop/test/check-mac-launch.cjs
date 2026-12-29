// Exercise an installed copy of the production App in its own profile.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

async function waitFor(read, signal) {
  while (true) {
    signal.throwIfAborted();
    const result = await read();
    if (result !== undefined) return result;
    await delay(50, undefined, { signal });
  }
}

async function attachInspector(endpoint) {
  const socket = new WebSocket(endpoint);
  try {
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  } catch (error) {
    socket.close();
    throw error;
  }
  let nextId = 0;
  const evaluate = (expression) => new Promise((resolve, reject) => {
    const id = ++nextId;
    function finish(error, value) {
      clearTimeout(timer);
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      if (error) reject(error);
      else resolve(value);
    }
    function onMessage(event) {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      if (message.error || message.result.exceptionDetails) finish(new Error('Electron main process inspector evaluation failed'));
      else finish(null, message.result.result.value);
    }
    function onClose() { finish(new Error('Electron main process closed the inspector')); }
    const timer = setTimeout(() => finish(new Error('Electron main process did not answer the inspector')), 5000);
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    try { socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } })); }
    catch (error) { finish(error); }
  });
  return { evaluate, close: () => socket.close() };
}

function watchLaunch(child) {
  const facts = { ports: new Set(), tail: [] };
  function observe(line, stderr) {
    if (stderr) {
      const inspector = /^Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]+)$/.exec(line);
      if (inspector) { facts.inspector = inspector[1]; return; }
    }
    facts.tail.push(line.slice(-1024));
    if (facts.tail.length > 12) facts.tail.shift();
    // The shell logs its own two loopback services only. The engine is the backend's child: its address
    // is read from the product, not from this log.
    const listener = /^(?:\[desktop\] 浏览器桥: |\[desktop\] 窗口已加载 )http:\/\/127\.0\.0\.1:(\d+)/.exec(line);
    if (listener) facts.ports.add(Number(listener[1]));
    if (listener && line.startsWith('[desktop] 窗口已加载 ')) facts.windowOrigin = `http://127.0.0.1:${listener[1]}`;
    const startup = /^(?:\[backend\] )?\[startup\] (.+)$/.exec(line);
    if (!startup) return;
    let fact;
    try { fact = JSON.parse(startup[1]); } catch { return; }
    if (fact.phase === 'backend_ready' && fact.status === 'completed' && fact.host === '127.0.0.1'
      && Number.isInteger(fact.port) && fact.port > 0 && fact.port <= 65535 && Number.isInteger(fact.pid) && fact.pid > 0) {
      facts.backend = { pid: fact.pid, origin: `http://127.0.0.1:${fact.port}` };
    }
  }
  createInterface({ input: child.stdout }).on('line', line => observe(line, false));
  createInterface({ input: child.stderr }).on('line', line => observe(line, true));
  child.on('error', error => { facts.error = error; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    facts.exit = { code, signal };
    resolve(facts.exit);
  }));
  return { facts, closed };
}

function forceOwnAppTree(child, executable, resourceApp, profile) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  // The backend owns a detached group and is a direct child of this launch. The engine is no longer a
  // child of the shell: the backend starts it, in the backend's own group. Recovery therefore matches
  // each by what it runs, and only within this launch's temporary app, so an engine of another
  // installation on the same machine is never touched.
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8' });
  const backendCommand = `${executable} ${path.join(resourceApp, 'backend/dist/index.js')}`;
  const engineCommand = path.join(resourceApp, 'engine/bin/anywhere-engine');
  for (const row of rows.split('\n')) {
    const parsed = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(row);
    if (!parsed) continue;
    const command = parsed[4];
    const backend = command === backendCommand;
    const engine = command.startsWith(engineCommand) && command.includes(profile);
    if (!backend && !engine) continue;
    if (backend && Number(parsed[2]) !== child.pid) continue;
    // A process group leader is signalled as a group; a follower, as the one process it is.
    if (parsed[1] === parsed[3]) killGroup(Number(parsed[1])); else killProcess(Number(parsed[1]));
  }
  killGroup(child.pid);
}

function killProcess(pid) {
  try { process.kill(pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

function killGroup(pid) {
  try { process.kill(-pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

async function requireReleased(port) {
  const listener = net.createServer();
  try {
    listener.listen({ port, host: '127.0.0.1' });
    await once(listener, 'listening');
  } finally {
    if (listener.listening) await new Promise(resolve => listener.close(resolve));
  }
}

async function checkMacLaunch(appPath, electronVersion) {
  assert.equal(process.platform, 'darwin');
  assert.ok(electronVersion, 'Specify the locked Electron version');
  const temporary = await fs.realpath(os.tmpdir());
  const installedApp = await fs.realpath(appPath);
  assert.ok(installedApp.startsWith(temporary + path.sep), 'Use a temporary installed app');
  const executable = path.join(installedApp, 'Contents/MacOS/Anywhere');
  const resourceApp = path.join(installedApp, 'Contents/Resources/app');
  const data = await fs.mkdtemp(path.join(temporary, 'anywhere-installed-check-'));
  let child, inspector, launch;
  const profile = path.join(data, 'profile');
  const launchId = randomUUID();
  const electron = `process.getBuiltinModule('module').createRequire(${JSON.stringify(path.join(resourceApp, 'package.json'))})('electron')`;
  let ownsInspector = false;
  const waitForClose = (ms) => waitFor(() => launch.facts.exit, AbortSignal.timeout(ms));
  try {
    const home = path.join(data, 'home');
    const config = path.join(data, 'product.yaml');
    await fs.mkdir(home, { mode: 0o700 });
    await fs.writeFile(config, '{}\n', { mode: 0o600 });
    child = spawn(executable, [
      '--inspect=127.0.0.1:0', `--user-data-dir=${profile}`,
      '--use-mock-keychain', '--disable-background-networking', '--disable-component-update', '--no-proxy-server',
    ], {
      detached: true, cwd: data, stdio: ['ignore', 'pipe', 'pipe'], env: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, ZDOTDIR: home, TMPDIR: data, NO_PROXY: '127.0.0.1',
        ANYWHERE_PRODUCT_DATA_ROOT: profile, ANYWHERE_PRODUCT_CONFIG: config, ANYWHERE_GLOBAL_HOME: home,
        ANYWHERE_AUTH_USER_INFO_URL: '', ANYWHERE_AUTH_LOGIN_BASE: '', ANYWHERE_DEFAULT_USER_ID: 'installed-check',
        ANYWHERE_DEV_LAUNCH_ID: launchId,
      },
    });
    launch = watchLaunch(child);
    const currentFact = (key) => {
      if (launch.facts.error) throw launch.facts.error;
      if (launch.facts.exit) throw new Error(`Installed App exited early (${JSON.stringify(launch.facts.exit)})`);
      return launch.facts[key];
    };
    inspector = await attachInspector(await waitFor(() => currentFact('inspector'), AbortSignal.timeout(10_000)));
    const identity = await inspector.evaluate(`({ pid: process.pid, launchId: process.env.ANYWHERE_DEV_LAUNCH_ID, electron: process.versions.electron })`);
    assert.deepEqual(identity, { pid: child.pid, launchId, electron: electronVersion });
    ownsInspector = true;
    const startup = AbortSignal.timeout(60_000);
    const origin = await waitFor(() => currentFact('windowOrigin'), startup);
    const backend = await waitFor(() => currentFact('backend'), startup);
    assert.equal(backend.origin, origin);
    const parent = execFileSync('/bin/ps', ['-p', String(backend.pid), '-o', 'ppid='], { encoding: 'utf8' });
    assert.equal(Number(parent.trim()), child.pid, 'Expected the loopback backend to belong to this App');
    const window = await waitFor(async () => {
      const fact = await inspector.evaluate(`(async () => {
        const { app, BrowserWindow } = ${electron};
        const windows = BrowserWindow.getAllWindows();
        const win = windows[0];
        return { packaged: app.isPackaged, profile: app.getPath('userData'), app: app.getAppPath(), count: windows.length,
          href: win?.webContents.getURL(), visible: win?.isVisible(), bridge: await win?.webContents.executeJavaScript('typeof window.anywhereDesktop') };
      })()`);
      return fact.visible ? fact : undefined;
    }, startup);
    assert.equal(new URL(window.href).origin, origin);
    delete window.href;
    assert.deepEqual(window, { packaged: true, profile, app: resourceApp, count: 1, visible: true, bridge: 'object' });
    const health = await fetch(`${origin}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(health.status, 200);
    // The backend reports the engine it owns (backend/src/index.ts, /api/health): the packaged app must have
    // started it, not be waiting to. `pid` differs per launch, so each field is read on its own.
    const healthBody = await health.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.engine?.state, 'healthy', 'the packaged app starts its engine and it is ready');
    assert.equal(healthBody.engine?.restarts, 0, 'a fresh launch has not had to restart the engine');
    assert.equal(typeof healthBody.engine?.pid, 'number', 'the engine is a live process');
    // Like an unsaved editor, keep the unload guard installed until the user saves, not just its first invocation.
    const page = `${electron}.BrowserWindow.getAllWindows()[0].webContents`;
    await inspector.evaluate(`(async () => {
      const win = ${electron}.BrowserWindow.getAllWindows()[0];
      win.focus(); win.webContents.focus();
      await win.webContents.executeJavaScript("window.onbeforeunload = e => { e.preventDefault(); e.returnValue = ''; }; void 0");
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
    })()`);
    await waitFor(async () => (await inspector.evaluate(`${page}.executeJavaScript('navigator.userActivation.hasBeenActive')`)) || undefined, AbortSignal.timeout(5000));
    await inspector.evaluate(`(async () => {
      const vetoed = new Promise(resolve => ${page}.once('will-prevent-unload', () => resolve(true)));
      ${electron}.app.quit();
      return vetoed;
    })()`);
    assert.equal(await inspector.evaluate(`${electron}.BrowserWindow.getAllWindows()[0].isVisible()`), true);
    await inspector.evaluate(`${page}.executeJavaScript('window.onbeforeunload = null; void 0')`);
    const afterVeto = await fetch(`${origin}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(afterVeto.status, 200, 'Cancelled quit must leave the product backend running');
    await inspector.evaluate(`void setTimeout(() => ${electron}.app.quit(), 50)`);
    inspector.close();
    inspector = undefined;
    assert.deepEqual(await waitForClose(12_000), { code: 0, signal: null });
    // The shell knows its backend and browser bridge; the engine is the backend's own, read from the product.
    const connections = (await (await fetch(`${origin}/api/engine-connections`, { redirect: 'error', signal: AbortSignal.timeout(5000) })).json()).connections;
    const engineAddress = new URL(connections[0].endpoint);
    assert.ok(engineAddress.hostname === '127.0.0.1' && Number(engineAddress.port) > 0, `built-in connection must name a loopback engine: ${engineAddress}`);
    launch.facts.ports.add(Number(engineAddress.port));
    assert.equal(launch.facts.ports.size, 3, 'Expected separate backend, engine and browser bridge ports');
    for (const port of launch.facts.ports) await requireReleased(port);
    console.log('PASS: 临时安装的真实 Electron 窗口、预加载桥、产品后端和正常退出。');
  } catch (error) {
    if (launch?.facts.tail.length) console.error(launch.facts.tail.join('\n'));
    throw error;
  } finally {
    try {
      if (launch && !launch.facts.exit) {
        if (ownsInspector && inspector) {
          try { await inspector.evaluate(`void setTimeout(() => ${electron}.app.quit(), 50)`); }
          catch { /* The confined process-group fallback handles a broken inspector. */ }
        }
        inspector?.close();
        try { await waitForClose(12_000); }
        catch { forceOwnAppTree(child, executable, resourceApp, profile); await launch.closed; }
      } else inspector?.close();
    } finally { await fs.rm(data, { recursive: true, force: true }); }
  }
}

if (require.main === module) {
  checkMacLaunch(process.argv[2], process.argv[3]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
