// Run with the packaged Electron's Node runtime, using only fresh temporary data and loopback services.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { verifyFirstConversation } = require('./check-first-conversation.cjs');
const { execFileSync, spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { createHash, createPublicKey, randomBytes, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');

async function checkBundledHttpsDevice(data, backendPort, connection, executablePath) {
  const workspace = path.join(data, 'https-workspace');
  const storageName = '.anywhere-device-runtime';
  await fs.mkdir(workspace, { mode: 0o700 });
  await fs.mkdir(path.join(workspace, storageName), { mode: 0o700 });
  const filename = 'bundled-https-device.txt';
  await fs.writeFile(path.join(workspace, filename), 'Anywhere package directory check\n');
  const tlsConfig = path.join(data, 'fixture-tls.cnf');
  await fs.writeFile(tlsConfig, `[req]
distinguished_name=dn
[dn]
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
[leaf]
subjectAltName=IP:127.0.0.1
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
`);
  const openssl = (...args) => execFileSync('openssl', args, { cwd: data, stdio: 'ignore', timeout: 10000 });
  openssl('req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1', '-subj', '/CN=Anywhere fixture CA',
    '-config', tlsConfig, '-extensions', 'ca', '-keyout', 'fixture-ca.key', '-out', 'fixture-ca.pem');
  openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=Anywhere fixture leaf',
    '-config', tlsConfig, '-keyout', 'fixture-leaf.key', '-out', 'fixture-leaf.csr');
  openssl('x509', '-req', '-sha256', '-days', '1', '-in', 'fixture-leaf.csr', '-CA', 'fixture-ca.pem', '-CAkey', 'fixture-ca.key',
    '-CAcreateserial', '-extfile', tlsConfig, '-extensions', 'leaf', '-out', 'fixture-leaf.pem');
  const [ca, key, cert] = await Promise.all(['fixture-ca.pem', 'fixture-leaf.key', 'fixture-leaf.pem'].map(name => fs.readFile(path.join(data, name), 'utf8')));
  const deviceId = 'package-check-https';
  const token = `dc1_${randomBytes(32).toString('base64url')}`;
  const bundle = path.join(data, 'fixture-bundle.pem');
  const digest = path.join(data, 'fixture-credential.sha256');
  await fs.writeFile(bundle, cert + key, { flag: 'wx', mode: 0o600 });
  await fs.writeFile(digest, createHash('sha256').update(token).digest('hex') + '\n', { flag: 'wx', mode: 0o600 });
  const runtime = spawn(executablePath, ['http', '--listen', '127.0.0.1:0', '--device-id', deviceId,
    '--credential-sha256-file', digest, '--tls-bundle-file', bundle], { cwd: data, stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = new Promise(resolve => {
    runtime.once('error', error => resolve({ error }));
    runtime.once('close', (code, signal) => resolve({ code, signal }));
  });
  const ready = createInterface({ input: runtime.stdout, crlfDelay: Infinity });
  const readyDeadline = new AbortController();
  let httpsChecked = false;
  const post = async (pathname, input) => {
    const response = await fetch(`http://127.0.0.1:${backendPort}${pathname}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
      redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    const body = await response.json();
    assert.equal(response.status, 200, `${pathname}: ${body.code ?? 'request failed'}`);
    return body;
  };
  try {
    const line = await Promise.race([
      ready[Symbol.asyncIterator]().next(),
      exit.then(({ code, signal, error }) => {
        throw new Error(`随包 Rust Device 在 HTTPS 就绪前退出（${code ?? signal ?? error?.code ?? 'unknown'}）`, { cause: error });
      }),
      delay(10_000, undefined, { signal: readyDeadline.signal }).then(() => {
        throw new Error('随包 Rust Device 等待 HTTPS 就绪超时');
      }),
    ]).finally(() => readyDeadline.abort());
    assert.equal(line.done, false, '随包 Rust Device 在报告 HTTPS 就绪前关闭了输出');
    const { type, address } = JSON.parse(line.value);
    assert.equal(type, 'listening');
    assert.match(address, /^127\.0\.0\.1:[1-9]\d{0,4}$/);
    const base_url = `https://${address}`;
    const seed = await post('/api/devices/create', { type: 'http', device_id: deviceId, name: 'HTTPS package check', base_url,
      tls_ca_pem: ca, device_token: token, config: { root_path: workspace } });
    const { devices: catalogue } = await post('/api/devices/list', {});
    const entry = catalogue.find(item => item.id === seed.id);
    assert.ok(entry?.updated_at);
    const configuration = await post('/api/devices/share/export', { id: seed.id, expected_updated_at: entry.updated_at });
    assert.ok(configuration.type === 'http' && configuration.base_url === base_url && configuration.device_token === token);
    await post('/api/devices/delete', { id: seed.id });
    const input = { connection_id: connection.connection_id, expected_connection_revision: connection.connection_revision,
      request_id: randomUUID(), configuration };
    const imported = await post('/api/devices/share/import', input);
    assert.equal(imported.created, true);
    assert.deepEqual(await post('/api/devices/share/import', input), { ...imported, created: false });
    const { devices } = await post('/api/devices/status', { connection_id: connection.connection_id });
    const verdict = devices.find(item => item.device_id === imported.device_id);
    assert.equal(verdict?.online, true, `随包 HTTPS Runtime 探测失败：${verdict?.error_code ?? 'missing status'}`);
    const { entries } = await post('/api/files/list', { deviceId: imported.device_id, path: workspace });
    assert.ok(entries.some(item => item.name === filename && item.type === 'file'), '粘贴添加后的设备应列出随包 HTTPS Runtime 的文件');
    // DV-34: browsing uses the Runtime's OS account, which owns this fixture directory.
    assert.ok(entries.some(item => item.name === storageName && item.type === 'directory'),
      '随包 Runtime 应按当前系统账户权限列出目录');
    assert.equal((await fs.stat(path.join(workspace, storageName))).mode & 0o777, 0o700,
      '随包 HTTPS 导入和浏览保留安装目录的私有模式');
    httpsChecked = true;
  } finally {
    ready.close();
    if (runtime.pid !== undefined && runtime.exitCode === null && runtime.signalCode === null) runtime.kill('SIGTERM');
    const deadline = new AbortController();
    try {
      const stopped = await Promise.race([exit, delay(10_000, undefined, { signal: deadline.signal })]);
      if (!stopped) {
        runtime.kill('SIGKILL');
        await exit;
        if (httpsChecked) throw new Error('随包 Rust Device 未能正常停止 HTTPS 服务');
        console.error('随包 Rust Device 因 HTTPS 自检失败被强制停止');
      } else if (httpsChecked) {
        assert.deepEqual([stopped.code, stopped.signal], [0, null], '随包 Rust Device 应正常停止 HTTPS 服务');
      }
    } finally { deadline.abort(); }
  }
}

// `localProtocol` is the published protocol package's own manifest as resolved from inside the App: the
// authority the ready frame is measured against. Pairing is stated by two versions, the private stdio
// frame's and the HTTP protocol's; no digest of any contract takes part.
function assertNativeDeviceReady(ready, manifest, localProtocol, deviceId) {
  assert.ok(Number.isInteger(localProtocol?.protocol_version) && localProtocol.protocol_version > 0,
    '包内 Device 协议清单缺少协议版本');
  assert.ok(Number.isInteger(localProtocol?.local_ipc_version) && localProtocol.local_ipc_version > 0,
    '包内 Device 协议清单缺少本机 IPC 配对信息');
  assert.equal(ready?.type, 'ready', '随包 Rust Device 未发布私有 IPC 就绪事实');
  assert.equal(ready.ipc_version, localProtocol.local_ipc_version, '随包 Rust Device 的本机 IPC 版本不一致');
  assert.equal(ready.device_id, deviceId);
  assert.ok(typeof ready.runtime_instance_id === 'string' && ready.runtime_instance_id.length > 0);
  assert.equal(ready.runtime_version, manifest.device.version);
  assert.equal(ready.os, manifest.platform);
  assert.equal(ready.arch, manifest.arch === 'arm64' ? 'aarch64' : 'x86_64');
  assert.equal(ready.protocol_version, localProtocol.protocol_version, '随包 Rust Device 的协议版本与包内协议清单不一致');
  assert.equal(ready.protocol_version, manifest.device_protocol.protocol_version, '随包 Rust Device 的协议版本与随包引擎清单不一致');
  assert.ok(typeof ready.shell === 'string' && ready.shell.length > 0, '随包 Rust Device 缺少 Shell 路径');
  assert.ok(typeof ready.shell_syntax === 'string' && ready.shell_syntax.length > 0, '随包 Rust Device 缺少 Shell 语法');
}

async function checkNativeDevice(sdk, executablePath, manifest, root, localProtocol) {
  assert.equal(typeof sdk.connectLocalDevice, 'function', '包内 SDK 缺少 Rust Local Device 连接入口');
  const deviceId = `package-check-${randomUUID()}`;
  const device = await sdk.connectLocalDevice({
    executablePath, deviceId, root, readyTimeoutMs: 5000, timeoutMs: 5000,
    authContext: { kind: 'direct_device', authorization_context_id: 'package-check-device' },
  });
  try {
    const ready = await device.localCapabilities();
    assertNativeDeviceReady(ready, manifest, localProtocol, deviceId);
    assert.equal(ready.file_create_new, true, '随包 Rust Device 必须支持仅新建文件');
    assert.equal(ready.terminal_follow, true, '随包 Rust Device 必须声明支持 PTY 连续输出');
    await checkNativeFiles(device);
    const shell = await device.exec('printf ANYWHERE_PACKAGE_EXEC_OK', { cwd: root, apply_sandbox: false, timeoutMs: 5000 });
    assert.deepEqual(shell, { exit_code: 0, output: 'ANYWHERE_PACKAGE_EXEC_OK', truncated: false, timed_out: false });
    await checkNativePty(device, root);
    await checkNativePtyFollow(device, root);
  } finally { await device.close(); }
}

async function checkNativeFiles(device) {
  const directory = 'rust-device-probe';
  const file = `${directory}/new.txt`;
  const moved = `${directory}/moved.txt`;
  const stat = name => device.files.stat(name, { withHash: false });
  const original = Buffer.from('Anywhere Rust package check\n');
  const replacement = Buffer.from('Anywhere Rust overwrite check\n');
  assert.deepEqual(await device.files.mkdir(directory), { ok: true });
  await device.files.write(file, original, { createNew: true });
  await assert.rejects(device.files.write(file, replacement, { createNew: true }), { code: 'FILE_CONFLICT' });
  assert.deepEqual(Buffer.from((await device.files.read(file)).bytes), original);
  await device.files.write(file, replacement);
  const details = await stat(file);
  assert.equal(details.type, 'file');
  assert.equal(details.size, replacement.length);
  assert.deepEqual(Buffer.from((await device.files.read(file)).bytes), replacement);
  assert.deepEqual(await device.files.move(file, moved), { ok: true });
  assert.equal((await stat(file)).exists, false);
  const files = await device.files.list(directory);
  assert.ok(files.entries.some(entry => entry.name === 'moved.txt' && entry.type === 'file'));
  assert.deepEqual(await device.files.delete(moved), { deleted: true });
  assert.equal((await stat(moved)).exists, false);
}

async function checkNativePty(device, root) {
  const command = 'stty -echo || exit 1; IFS= read -r line || exit 2; ' +
    'test "$line" = ANYWHERE_PACKAGE_INPUT || exit 3; stty size || exit 4; printf ANYWHERE_PACKAGE_PTY_OK';
  const { terminal_id: id } = await device.terminalOpen(command, { cwd: root, cols: 80, rows: 24, apply_sandbox: false });
  const signal = AbortSignal.timeout(10_000);
  try {
    assert.equal((await device.terminalStatus(id)).state, 'running');
    assert.deepEqual(await device.terminalResize(id, 82, 25, { resizeSeq: '1' }), {
      terminal_id: id, applied: true, resize_seq: '1', cols: 82, rows: 25,
    });
    const inputId = randomUUID();
    assert.deepEqual(await device.terminalInput(id, inputId, Buffer.from('ANYWHERE_PACKAGE_INPUT\n')), {
      terminal_id: id, input_id: inputId, accepted: true, duplicate: false,
    });
    // Local IPC exposes bounded snapshots. Interactive continuous output is a separate feature.
    let offset = 0, end;
    const output = [];
    while (!end) {
      signal.throwIfAborted();
      for await (const event of device.terminalOutput(id, offset, { follow: false, signal })) {
        if (event.event === 'output') {
          output.push(Buffer.from(event.data_base64, 'base64'));
          offset = event.next_offset;
        } else if (event.event === 'end') end = event;
        else assert.fail(`PTY 自检收到非预期事件 ${event.event}`);
      }
      if (!end) await delay(50, undefined, { signal });
    }
    assert.equal(end.state, 'exited');
    assert.equal(end.exit_code, 0);
    assert.match(Buffer.concat(output).toString('utf8'), /25 82\r?\nANYWHERE_PACKAGE_PTY_OK$/);
    const result = await device.terminalStatus(id);
    assert.equal(result.state, 'exited');
    assert.equal(result.exit_code, 0);
  } finally {
    const closed = await device.terminalClose(id);
    assert.equal(closed.terminal_id, id);
    assert.ok(closed.state === 'closed' || closed.state === 'exited');
  }
}

async function checkNativePtyFollow(device, root) {
  const command = "printf 'ANYWHERE_FOLLOW_READY\\n'; IFS= read -r line || exit 2; " +
    "test \"$line\" = ANYWHERE_FOLLOW_INPUT || exit 3; printf 'ANYWHERE_FOLLOW_LIVE\\n'; IFS= read -r finish";
  const { terminal_id: id } = await device.terminalOpen(command, { cwd: root, cols: 80, rows: 24, apply_sandbox: false });
  const observation = new AbortController();
  const signal = AbortSignal.any([observation.signal, AbortSignal.timeout(10_000)]);
  let established = false, offset = 0, stream;
  async function readMarker(marker) {
    let captured = Buffer.alloc(0);
    while (!captured.includes(marker)) {
      signal.throwIfAborted();
      const { done, value } = await stream.next();
      signal.throwIfAborted();
      assert.equal(done, false, `PTY follow 在收到 ${marker} 前结束`);
      assert.ok(established, 'PTY follow 必须在输出前确认已开始观察');
      assert.equal(value.event, 'output');
      const bytes = Buffer.from(value.data_base64, 'base64');
      assert.ok(bytes.length > 0, 'PTY follow 回环夹具不应产生 gap');
      assert.equal(value.base_offset, offset);
      assert.equal(value.next_offset, offset + bytes.length);
      offset = value.next_offset;
      captured = Buffer.concat([captured, bytes]);
      assert.ok(captured.length <= 4096, 'PTY follow 夹具输出超限');
    }
  }
  async function close() {
    observation.abort();
    try { await stream?.return(); }
    finally { assert.equal((await device.terminalClose(id)).state, 'closed'); }
  }
  try {
    stream = device.terminalOutput(id, 0, { follow: true, signal, onEstablished() {
      assert.equal(established, false, 'PTY follow 重复确认观察');
      established = true;
    } });
    await readMarker('ANYWHERE_FOLLOW_READY');
    const inputId = randomUUID();
    const [receipt] = await Promise.all([
      device.terminalInput(id, inputId, Buffer.from('ANYWHERE_FOLLOW_INPUT\n'), { signal }),
      readMarker('ANYWHERE_FOLLOW_LIVE'),
    ]);
    assert.deepEqual(receipt, { terminal_id: id, input_id: inputId, accepted: true, duplicate: false });
    observation.abort();
    await stream.return();
    stream = undefined;
    assert.equal((await device.terminalStatus(id)).state, 'running', '取消 follow 观察不能关闭真实终端');
  } catch (error) {
    const failure = error?.code === 'DEVICE_UNSUPPORTED'
      ? Object.assign(new Error('随包 Rust Device 和 SDK 必须支持 PTY follow:true 连续输出'), { code: error.code, cause: error })
      : error;
    try { await close(); }
    catch (cleanup) {
      throw new AggregateError([failure, cleanup], `${failure.message}\nPTY 收尾失败：${cleanup.code ?? cleanup.message}`, { cause: failure });
    }
    throw failure;
  }
  await close();
}

async function waitForOwnedBackend(backend, port, launchId, rejectOnEarlyExit) {
  const lines = createInterface({ input: backend.proc.stdout, crlfDelay: Infinity, signal: AbortSignal.timeout(30_000) });
  try {
    const announcement = async () => {
      for await (const line of lines) {
        if (!line.startsWith('[startup] ')) continue;
        let fact;
        try { fact = JSON.parse(line.slice('[startup] '.length)); } catch { continue; }
        if (fact?.phase === 'backend_ready' && fact.status === 'completed' && fact.launch_id === launchId
          && fact.pid === backend.proc.pid && fact.host === '127.0.0.1' && fact.port === port) return;
      }
      throw new Error('内置产品后端未发布当前进程和端口的就绪事实');
    };
    await Promise.race([announcement(), rejectOnEarlyExit(backend, '内置产品后端')]);
  } finally { lines.close(); }
}

function parseBundleArguments([app, ...options]) {
  if (!app || app.startsWith('-') || options.length !== 0) {
    throw new Error('用法：ELECTRON_RUN_AS_NODE=1 <包内 Electron> check-mac-bundle.cjs <Anywhere.app>');
  }
  return { app };
}

async function checkPosixBundle(appPath) {
  const app = await fs.realpath(path.resolve(appPath));
  const linux = process.platform === 'linux';
  const resources = path.join(app, linux ? 'resources' : 'Contents/Resources');
  const executable = await fs.realpath(process.execPath);
  if (linux) {
    assert.equal(executable, path.join(app, 'anywhere-code'));
  } else {
    assert.equal(path.dirname(executable), path.join(app, 'Contents/MacOS'), '必须用待验证应用自身的 Electron 运行包内自检');
    const infoPlist = path.join(app, 'Contents/Info.plist');
    for (const key of ['CFBundleDisplayName', 'CFBundleName', 'CFBundleExecutable']) {
      const value = execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, infoPlist], { encoding: 'utf8' }).trim();
      assert.equal(value, 'Anywhere', key);
    }
    assert.equal(path.basename(app), 'Anywhere.app');
  }
  process.resourcesPath = resources;
  const root = path.join(resources, 'app');
  async function checkLinks(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const destination = await fs.realpath(file);
        assert.ok(destination.startsWith(app + path.sep), `应用链接必须位于包内：${file}`);
      } else if (entry.isDirectory()) await checkLinks(file);
    }
  }
  await checkLinks(app);
  for (const asset of ['script-worker.js', 'script-runtime.js', 'script-api.js', 'script-api-manifest.json']) {
    await fs.access(path.join(root, 'desktop/dist/browser', asset));
  }
  const browserReferences = path.join(root, 'backend/builtin-skills/browser-guide/references');
  await fs.access(path.join(browserReferences, 'api.md'));
  const browserCapabilities = JSON.parse(await fs.readFile(path.join(browserReferences, 'capabilities.json'), 'utf8'));
  assert.equal(browserCapabilities.tool.name, 'use');
  assert.equal(browserCapabilities.backend.id, 'iab');
  const { nativeEngineManifestName, readPackagedEngineProtocol, validateMacNativeArtifacts, validateNativeEngineArtifacts } = await import('./remote-device-runtime-engine.mjs');
  const manifestPath = path.join(root, 'engine', nativeEngineManifestName);
  const native = linux
    ? await validateNativeEngineArtifacts(manifestPath, { platform: 'linux', arch: process.arch })
    : await validateMacNativeArtifacts(manifestPath, process.arch);
  await readPackagedEngineProtocol(root, native.expectedProtocol);
  // A released App that carries the Rust Device package must carry a package that verifies against the
  // engine beside it. Presence alone is not evidence: its archive digest, executable SHA-256 and protocol
  // are re-checked from the shipped bytes, so a resource that was dropped in incomplete cannot pass here.
  const { readStagedRustDeviceArtifact, resourceDirectory: rustResourceDirectory } = await import('./rust-device-runtime-artifact.mjs');
  const rustResource = path.join(resources, rustResourceDirectory);
  if ((await fs.lstat(rustResource).catch(error => error.code === 'ENOENT' ? undefined : Promise.reject(error))) !== undefined) {
    const staged = await readStagedRustDeviceArtifact(resources, { verify: true, expectedProtocol: native.expectedProtocol });
    assert.match(staged.deviceSha256, /^[a-f0-9]{64}$/);
    assert.match(staged.digest, /^[a-f0-9]{64}$/);
    // `readStagedRustDeviceArtifact` was given the engine's identity and already refused a package that
    // does not pair with it, so what comes back is the engine's own identity; this states that fact.
    const { assertSameProtocol } = await import('./device-artifact-common.mjs');
    assertSameProtocol(staged.protocol, native.expectedProtocol, '随包 Rust Device 资源与随包引擎的设备协议不一致');
  }
  await Promise.all([
    path.join(root, 'runtime'),
    path.join(root, 'backend/node_modules/@anywhere-x/engine-runtime/engine'),
  ].map(directory => assert.rejects(fs.lstat(directory), { code: 'ENOENT' })));
  // The shell starts no engine and resolves none: the backend starts the engine under engine/bin itself.
  // What the shell still names is the Device for its Windows sandbox commands, from that same directory.
  assert.equal(native.files.engine, path.join(root, 'engine', 'bin', process.platform === 'win32' ? 'anywhere-engine.exe' : 'anywhere-engine'));
  assert.equal(native.files.device, path.join(root, 'engine', 'bin', process.platform === 'win32' ? 'anywhere-device.exe' : 'anywhere-device'));
  const { resolveDeviceExecutable } = require(path.join(root, 'desktop/dist/paths.js'));
  assert.equal(await resolveDeviceExecutable(true), native.files.device);
  const { spawnBackend, waitBackend, rejectOnEarlyExit, terminate } = require(path.join(root, 'desktop/dist/lifecycle.js'));
  const { randomFreePort } = require(path.join(root, 'desktop/dist/ports.js'));
  const { configureDesktopProfile } = require(path.join(root, 'desktop/dist/profile.js'));
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-package-check-')));
  let backend;
  let validationComplete = false;
  try {
    const isolatedHome = path.join(data, 'home');
    await fs.mkdir(isolatedHome, { mode: 0o700 });
    process.env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: isolatedHome, TMPDIR: data, NO_PROXY: '127.0.0.1' };
    const profilePaths = new Map();
    const nativeNames = [];
    configureDesktopProfile({
      isPackaged: true,
      getPath: () => isolatedHome,
      setName: name => nativeNames.push(name),
      setPath: (key, value) => profilePaths.set(key, value),
    }, { env: {} });
    assert.deepEqual(nativeNames, ['Anywhere'], '包内必须保留系统加密存储的应用身份');
    const profile = profilePaths.get('userData');
    assert.equal(profile, path.join(isolatedHome, '.anywhere-code'));
    assert.equal(profilePaths.get('sessionData'), profile);
    const packagedRequire = createRequire(path.join(root, 'backend/package.json'));
    const installed = async name => {
      const entry = await fs.realpath(packagedRequire.resolve(name));
      assert.ok(entry.startsWith(root + path.sep), `包内依赖未安装：${name}`);
      return entry;
    };
    const sdkEntry = await installed('@anywhere-x/engine-sdk');
    const sdk = await import(pathToFileURL(sdkEntry).href);
    assert.equal(sdk.DEVICE_PROTOCOL_VERSION, native.expectedProtocol.protocol_version, '随包 SDK 声明的协议版本与随包引擎不一致');
    const sdkRequire = createRequire(sdkEntry);
    const localProtocolPath = await fs.realpath(sdkRequire.resolve('@anywhere-x/device-protocol/contracts/manifest.json'));
    assert.ok(localProtocolPath.startsWith(root + path.sep), '本机 IPC 契约必须从包内 SDK 的依赖解析');
    // Read through the shared reader, so the manifest is cross-checked against the schema documents beside
    // it and the published SDK is proven to pair with the engine this App ships on both versions.
    const { assertSameLocalPairing, readPublishedDeviceProtocol } = await import('./device-artifact-common.mjs');
    const localProtocol = await readPublishedDeviceProtocol(path.dirname(localProtocolPath));
    assertSameLocalPairing(localProtocol, native.expectedProtocol, '已发布的 SDK 与内置引擎的设备协议不一致');
    const backendPort = await randomFreePort();
    const productConfig = path.join(profile, 'product.yaml');
    // Nothing to configure: the product always starts its own engine.
    await fs.writeFile(productConfig, '{}\n');
    const launchId = randomUUID();
    backend = spawnBackend(backendPort, {
      ANYWHERE_PRODUCT_CONFIG: productConfig,
      ANYWHERE_PRODUCT_DATA_ROOT: profile,
      ANYWHERE_LOCAL_DATA_ROOT: path.join(profile, 'devices/local'),
      ANYWHERE_GLOBAL_HOME: isolatedHome,
      ANYWHERE_DEV_LAUNCH_ID: launchId,
      ANYWHERE_AUTH_USER_INFO_URL: '',
      ANYWHERE_AUTH_LOGIN_BASE: '',
      ANYWHERE_DEFAULT_USER_ID: 'package-check',
    });
    await waitForOwnedBackend(backend, backendPort, launchId, rejectOnEarlyExit);
    await waitBackend(backendPort);
    const get = async resource => {
      const response = await fetch(`http://127.0.0.1:${backendPort}${resource}`, { redirect: 'error', signal: AbortSignal.timeout(10000) });
      assert.equal(response.status, 200, resource);
      return response;
    };
    assert.match(await (await get('/')).text(), /<html/);
    assert.deepEqual((await (await get('/api/models')).json()).items, []);
    assert.deepEqual((await (await get('/api/providers')).json()).items, []);
    const connections = (await (await get('/api/engine-connections')).json()).connections;
    assert.equal(connections.length, 1, '全新桌面配置必须登记一个本地引擎连接');
    assert.equal(connections[0].kind, 'builtin_local');
    assert.equal(connections[0].state, 'active');
    assert.equal(connections[0].credential_configured, true);
    // The engine is the one the backend started from this package, and it runs on the identity the
    // package owns: the backend reports it running, its process is the bundled executable, and the
    // transport key the SDK reads from it is the one of the profile's own identity.
    const health = await (await get('/api/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.engine.state, 'healthy');
    assert.equal(health.engine.restarts, 0);
    assert.ok(Number.isInteger(health.engine.pid) && health.engine.pid > 0, '后端必须报告它自己启动的引擎进程');
    // On macOS the executable behind a pid is read from the process table, not from a procfs.
    assert.equal(linux ? await fs.realpath(`/proc/${health.engine.pid}/exe`) : execFileSync('/bin/ps', ['-o', 'comm=', '-p', String(health.engine.pid)], { encoding: 'utf8' }).trim(),
      await fs.realpath(native.files.engine), '后端启动的必须是包内 engine/bin 里的引擎');
    const baseUrl = connections[0].endpoint;
    const engineAddress = new URL(baseUrl);
    assert.ok(engineAddress.protocol === 'http:' && engineAddress.hostname === '127.0.0.1' && Number(engineAddress.port) > 0,
      `内置连接必须指向回环引擎：${baseUrl}`);
    const { ensureLocalEngineIdentity } = packagedRequire(await installed('@anywhere-code/local-engine-identity'));
    const identity = ensureLocalEngineIdentity(profile, { initializeNewProfile: false, hasHistoricalData: true });
    assert.equal(identity.master_key.kid, 'product');
    const discovery = await sdk.fetchTransportKey({ baseUrl, timeoutMs: 5000 });
    const fingerprint = key => createPublicKey(key).export({ type: 'spki', format: 'der' });
    assert.ok(fingerprint(discovery.public_key_pem).equals(fingerprint(identity.transport_private_key_pem)), 'SDK 读到的引擎 transport key 不匹配');
    const deadline = Date.now() + 10_000;
    let readiness;
    do {
      const response = await fetch(`${baseUrl}/readyz`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
      readiness = await response.json();
      if (response.ok && readiness.ok === true) break;
      if (Date.now() >= deadline) throw new Error(`包内 Rust 引擎未通过 /readyz：${(readiness.diagnostics?.missing ?? []).join(', ') || response.status}`);
      await delay(100);
    } while (true);
    const skills = await fs.readdir(path.join(profile, 'builtin-skills'));
    assert.ok(skills.includes('anywhere-usage-guide'));
    await fs.access(path.join(profile, 'product.db'));
    await fs.access(path.join(profile, 'engine/engine.db'));
    await assert.rejects(fs.access(path.join(profile, 'product')), { code: 'ENOENT' });
    console.log('PASS: 包内 Electron 原生依赖、Rust 引擎、SDK 身份、产品注册、前端静态文件和内置资源。');
    const localWorkspace = path.join(data, 'local-device-workspace');
    await fs.mkdir(localWorkspace, { mode: 0o700 });
    await checkNativeDevice(sdk, native.files.device, native.manifest, localWorkspace, localProtocol);
    const overwriteDevice = await sdk.connectLocalDevice({ executablePath: native.files.device, root: localWorkspace,
      deviceId: 'package-check-private-overwrite', authContext: { kind: 'direct_device', authorization_context_id: 'package-check-private-overwrite' } });
    try {
      const name = 'rust-device-overwrite-permissions.txt';
      const target = path.join(localWorkspace, name);
      await overwriteDevice.files.write(name, Buffer.from('before'), { createNew: true });
      await fs.chmod(target, 0o640);
      await overwriteDevice.files.write(name, Buffer.from('after'));
      assert.equal(Buffer.from((await overwriteDevice.files.read(name)).bytes).toString(), 'after');
      assert.equal((await fs.stat(target)).mode & 0o777, 0o640, 'Rust Device 覆盖必须保留目的文件权限');
    } finally { await overwriteDevice.close(); }
    const listing = await fetch(`http://127.0.0.1:${backendPort}/api/files/list`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'local', path: localWorkspace }),
      redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    assert.equal(listing.status, 200, '打包后的产品文件浏览必须能调用随包 Rust Device');
    const { entries } = await listing.json();
    assert.ok(entries.some(entry => entry.name === 'rust-device-probe' && entry.type === 'directory'));
    console.log('PASS: 随包 Rust Device 文件操作、Shell、PTY 快照和产品本地文件浏览。');
    const deviceCatalog = (await (await get('/api/devices')).json());
    assert.equal(deviceCatalog.ssh_devices_available, true);
    const sshDraft = await fetch(`http://127.0.0.1:${backendPort}/api/devices/create`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_id: 'package-check-ssh', name: 'SSH package check', type: 'ssh',
        ssh: { host: 'package-check.invalid', port: 22, username: 'fixture' }, config: { root_path: data } }),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    const rejected = await sshDraft.json();
    assert.equal(sshDraft.status, 400, '设备目录必须拒绝新建旧式 SSH 记录');
    assert.equal(rejected.code, 'DEVICE_TYPE_UNKNOWN');
    const statusResponse = await fetch(`http://127.0.0.1:${backendPort}/api/devices/status`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connection_id: connections[0].connection_id }),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    const status = await statusResponse.json();
    assert.equal(statusResponse.status, 200, `设备状态应接受已授权的引擎连接：${status.code ?? 'unknown'}`);
    assert.equal(status.engine_reachable, true);
    assert.ok(!status.devices.some(device => device.device_id === 'package-check-ssh'), '拒绝创建的旧式 SSH 记录不得进入设备状态');
    assert.equal(status.local_devices?.state, 'enabled',
      `内置引擎未声明可用的本地设备能力（${status.local_devices?.error_code ?? status.local_devices?.state ?? '缺少声明'}）`);
    assert.equal(status.local_devices?.product_available, true);
    await verifyFirstConversation(backendPort, connections[0].connection_id);
    await checkBundledHttpsDevice(data, backendPort, connections[0], native.files.device);
    validationComplete = true;
  } finally {
    // Stopping the backend stops the engine it started; the script owns no engine of its own.
    try { await terminate(backend?.proc); }
    finally { await fs.rm(data, { recursive: true, force: true }); }
  }
  console.log('PASS: 随包 Rust Device 的 HTTPS 连接可复制、导入和重复验证，内置引擎探测与产品文件浏览均通过。');
  console.log('PASS: 应用内 SDK、Rust 引擎与 Device、Electron 原生依赖、产品注册、前端静态文件和内置资源。');
}

async function main() {
  const { app } = parseBundleArguments(process.argv.slice(2));
  return checkPosixBundle(app);
}

module.exports = { checkNativeDevice, checkNativePty, checkNativePtyFollow, waitForOwnedBackend, parseBundleArguments };
if (require.main === module) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
