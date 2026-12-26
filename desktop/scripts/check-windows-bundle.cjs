// Run with the packaged Electron's Node runtime, using only fresh temporary data and loopback services.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { verifyFirstConversation } = require('./check-first-conversation.cjs');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const { verifyWindowsSandbox } = require('./check-windows-sandbox.cjs');

async function verifyWindowsTerminal({ session, post, productUrl }) {
  const terminal = await post('/api/terminals/open', { session_id: session.id, device_id: 'local', cols: 80, rows: 24 });
  assert.equal(terminal.state, 'running');
  try {
    const input = await post('/api/terminals/input', { terminal_id: terminal.terminal_id, input_id: randomUUID(),
      data_base64: Buffer.from("Write-Output ('AW_PACKAGED_' + 'PTY_OK')\r").toString('base64') });
    assert.equal(input.accepted, true);
    const response = await fetch(`${productUrl}/api/terminals/output`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ terminal_id: terminal.terminal_id, offset: 0, follow: true }),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200, 'The product must establish a native terminal stream');
    const decoder = new TextDecoder();
    let pending = '', output = '';
    for await (const chunk of response.body) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) if (line.startsWith('data: ')) {
        const event = JSON.parse(line.slice(6));
        if (event.event === 'output') output += Buffer.from(event.data_base64, 'base64').toString('utf8');
      }
      if (output.includes('AW_PACKAGED_PTY_OK')) break;
    }
    assert.match(output, /AW_PACKAGED_PTY_OK/, 'The product must stream the login shell response');
  } finally {
    await post('/api/terminals/close', { terminal_id: terminal.terminal_id });
  }
  console.log('PASS: packaged product opens an ordinary Windows PTY and streams its output');
}

(async () => {
  const app = await fs.realpath(path.resolve(process.argv[2]));
  process.resourcesPath = path.join(app, 'resources');
  const root = path.join(process.resourcesPath, 'app');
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
  // Enforce a native helper in both installed copies. Existing Windows source tests
  // exercise the PowerShell implementation when the helper has not been built.
  const aclFixture = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-packaged-acl-'));
  try {
    const file = path.join(aclFixture, '中文 key');
    await fs.writeFile(file, 'fixture');
    const alias = path.join(aclFixture, 'directory alias');
    const realDirectory = path.join(aclFixture, 'real directory');
    await fs.mkdir(realDirectory);
    await fs.symlink(realDirectory, alias, 'junction');
    for (const installation of [root, path.join(root, 'backend')]) {
      const identity = path.join(installation, 'node_modules/@anywhere-code/local-engine-identity');
      await fs.access(path.join(identity, 'windows-private.exe'));
      const { secureWindowsStorage } = require(identity);
      secureWindowsStorage(aclFixture, file);
      assert.throws(() => secureWindowsStorage(alias), 'Native ACL helper must refuse directory junctions');
    }
    assert.equal(await fs.readFile(file, 'utf8'), 'fixture');
  } finally {
    await fs.rm(aclFixture, { recursive: true, force: true });
  }
  for (const asset of ['script-worker.js', 'script-runtime.js', 'script-api.js', 'script-api-manifest.json']) {
    await fs.access(path.join(root, 'desktop/dist/browser', asset));
  }
  const browserReferences = path.join(root, 'backend/builtin-skills/browser-guide/references');
  await fs.access(path.join(browserReferences, 'api.md'));
  const browserCapabilities = JSON.parse(await fs.readFile(path.join(browserReferences, 'capabilities.json'), 'utf8'));
  assert.equal(browserCapabilities.tool.name, 'use');
  assert.equal(browserCapabilities.backend.id, 'iab');
  await fs.access(path.join(root, 'frontend/public/branding/app-icon.ico'));
  const { nativeEngineManifestName, readNativeEngineArtifacts } = await import('./remote-device-runtime-engine.mjs');
  const native = await readNativeEngineArtifacts(path.join(root, 'engine', nativeEngineManifestName), {
    platform: 'win32', arch: 'x64', requireLocalPairing: true,
  });
  // The shell starts no engine and resolves none: the backend starts the engine under engine/bin itself.
  // What the shell still names is the Device for its Windows sandbox commands, from that same directory.
  assert.equal(native.files.engine, path.join(root, 'engine/bin/anywhere-engine.exe'));
  assert.equal(native.files.device, path.join(root, 'engine/bin/anywhere-device.exe'));
  const { resolveDeviceExecutable } = require(path.join(root, 'desktop/dist/paths.js'));
  assert.equal(await resolveDeviceExecutable(true), native.files.device);
  const { spawnBackend, waitBackend, rejectOnEarlyExit, terminate } = require(path.join(root, 'desktop/dist/lifecycle.js'));
  const { randomFreePort } = require(path.join(root, 'desktop/dist/ports.js'));
  const { configureDesktopProfile } = require(path.join(root, 'desktop/dist/profile.js'));
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-package-check-'));
  const profileParent = path.join(data, 'profile-parent');
  let backend;
  try {
    await fs.mkdir(profileParent);
    const icacls = path.join(process.env.SystemRoot, 'System32/icacls.exe');
    const aclOptions = { windowsHide: true, timeout: 10000 };
    execFileSync(icacls, [profileParent, '/inheritance:r', '/grant:r', '*S-1-3-4:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'], aclOptions);
    const account = JSON.parse(execFileSync(native.files.device, ['sandbox-account', 'status'], { ...aclOptions, encoding: 'utf8' }));
    const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const captureParentAcl = () => JSON.parse(execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $acl = Get-Acl -LiteralPath $env:ANYWHERE_PACKAGE_CHECK_PARENT
      $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
      $worker = $null
      if ($env:ANYWHERE_PACKAGE_CHECK_WORKER) {
        $worker = ([Security.Principal.NTAccount]::new($env:COMPUTERNAME, $env:ANYWHERE_PACKAGE_CHECK_WORKER)).Translate([Security.Principal.SecurityIdentifier]).Value
      }
      $entries = @($descriptor.DiscretionaryAcl | ForEach-Object {
        $bytes = New-Object byte[] $_.BinaryLength
        $_.GetBinaryForm($bytes, 0)
        $isNavigation = $worker -and $_.AceType -eq 'AccessAllowed' -and $_.AceFlags -eq 'None' -and
          $_.AccessMask -eq 0x1000A1 -and $_.SecurityIdentifier.Value -eq $worker
        @{ data = [Convert]::ToBase64String($bytes); navigation = [bool] $isNavigation }
      })
      @{ owner = $descriptor.Owner.Value; group = $descriptor.Group.Value; protected = $acl.AreAccessRulesProtected; entries = $entries } | ConvertTo-Json -Depth 4 -Compress
    `], { ...aclOptions, encoding: 'utf8', env: { ...process.env,
      ANYWHERE_PACKAGE_CHECK_PARENT: profileParent,
      ANYWHERE_PACKAGE_CHECK_WORKER: account.status === 'ready' ? account.account : '',
    } }));
    const parentAcl = captureParentAcl();
    const profilePaths = new Map();
    configureDesktopProfile({ isPackaged: true, getPath: () => profileParent, setName: () => {},
      setPath: (key, value) => profilePaths.set(key, value) }, { env: {} });
    const profile = profilePaths.get('userData');
    assert.equal(profile, path.join(profileParent, '.anywhere-code'));
    const packagedRequire = createRequire(path.join(root, 'backend/package.json'));
    const sdk = await import(pathToFileURL(packagedRequire.resolve('@anywhere-x/engine-sdk')).href);
    await import(pathToFileURL(packagedRequire.resolve('@anywhere-x/device-protocol')).href);
    const { assertSameLocalPairing, readPublishedDeviceProtocol } = await import('./device-artifact-common.mjs');
    // The protocol package the packaged SDK resolves: the authority the ready frame is measured against.
    const sdkRequire = createRequire(packagedRequire.resolve('@anywhere-x/engine-sdk'));
    const localProtocol = await readPublishedDeviceProtocol(path.dirname(await fs.realpath(
      sdkRequire.resolve('@anywhere-x/device-protocol/contracts/manifest.json'))));
    // It must be the protocol this App ships, on both versions, or nothing below proves anything.
    assertSameLocalPairing(localProtocol, native.expectedProtocol, '已发布的 SDK 与内置引擎的设备协议不一致');
    const device = await sdk.connectLocalDevice({ executablePath: native.files.device,
      deviceId: 'package-check', root: data, authContext: {
        kind: 'direct_device', authorization_context_id: 'package-check-pty',
      },
    });
    try {
      const ready = await device.localCapabilities();
      assert.equal(ready.runtime_version, native.manifest.device.version);
      assert.equal(ready.os, 'windows');
      assert.equal(sdk.DEVICE_PROTOCOL_VERSION, native.expectedProtocol.protocol_version, '随包 SDK 声明的协议版本与随包引擎不一致');
      assert.equal(ready.protocol_version, native.expectedProtocol.protocol_version, '随包 Rust Device 的协议版本与随包引擎不一致');
      assert.equal(ready.ipc_version, native.expectedProtocol.local_ipc_version, '随包 Rust Device 的本机 IPC 版本不一致');
      const sample = 'package-check-device.txt';
      const bytes = Buffer.from('Anywhere Windows Device');
      await device.files.write(sample, bytes, { createNew: true });
      const replacement = Buffer.from('Windows atomic file replacement');
      await assert.rejects(device.files.write(sample, replacement, { createNew: true }), { code: 'FILE_CONFLICT' });
      assert.deepEqual(Buffer.from((await device.files.read(sample)).bytes), bytes);
      await device.files.write(sample, replacement);
      assert.deepEqual(Buffer.from((await device.files.read(sample)).bytes), replacement);
      await verifyWindowsSandbox(device, native.files.device, data);
      console.log('PASS: packaged Windows write sandbox probes, grants, narrows and refuses write exclusions');
      assert.equal(ready.terminal_follow, true, '随包 Rust Device 必须支持 PTY 连续输出');
      const terminal = await device.terminalOpen("$line = Read-Host; if ($line -ne 'ANYWHERE_PTY_INPUT') { exit 2 }; Write-Output ('ANYWHERE_PTY_' + 'OK')",
        { cwd: data, cols: 80, rows: 24, apply_sandbox: false });
      const id = terminal.terminal_id;
      try {
        const resize = await device.terminalResize(id, 82, 25, { resizeSeq: '1' });
        assert.deepEqual([resize.applied, resize.cols, resize.rows], [true, 82, 25]);
        const input = await device.terminalInput(id, randomUUID(), Buffer.from('ANYWHERE_PTY_INPUT\r'));
        assert.equal(input.accepted, true);
        const chunks = [];
        let end;
        for await (const event of device.terminalOutput(id, 0, { follow: true, signal: AbortSignal.timeout(10000) })) {
          if (event.event === 'output') chunks.push(Buffer.from(event.data_base64, 'base64'));
          else if (event.event === 'end') end = event;
        }
        assert.equal(end?.exit_code, 0, '随包 Windows PTY 未正常退出');
        assert.match(Buffer.concat(chunks).toString('utf8'), /ANYWHERE_PTY_OK/);
      } finally { await device.terminalClose(id); }
    } finally { await device.close(); }
    const backendPort = await randomFreePort();
    const productConfig = path.join(profile, 'product.yaml');
    // Nothing to configure: the product always starts its own engine.
    await fs.writeFile(productConfig, '{}\n');
    backend = spawnBackend(backendPort, {
      ANYWHERE_PRODUCT_CONFIG: productConfig,
      ANYWHERE_PRODUCT_DATA_ROOT: profile,
      ANYWHERE_LOCAL_DATA_ROOT: path.join(profile, 'devices/local'),
      ANYWHERE_GLOBAL_HOME: path.join(data, 'home'),
      ANYWHERE_AUTH_USER_INFO_URL: '',
      ANYWHERE_AUTH_LOGIN_BASE: '',
      ANYWHERE_DEFAULT_USER_ID: 'package-check',
    });
    const backendReadiness = new AbortController();
    try { await Promise.race([waitBackend(backendPort, backendReadiness.signal), rejectOnEarlyExit(backend, '内置产品后端')]); }
    finally { backendReadiness.abort(); }
    const get = async resource => {
      const response = await fetch(`http://127.0.0.1:${backendPort}${resource}`, { signal: AbortSignal.timeout(10000) });
      assert.equal(response.status, 200, resource);
      return response;
    };
    assert.match(await (await get('/')).text(), /<html/);
    // The engine is the one the backend started from this package, on the identity the profile owns.
    const health = await (await get('/api/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.engine.state, 'healthy');
    assert.equal(health.engine.restarts, 0);
    assert.ok(Number.isInteger(health.engine.pid) && health.engine.pid > 0, 'the backend must report the engine it started');
    const [connection] = (await (await get('/api/engine-connections')).json()).connections;
    assert.equal(connection.kind, 'builtin_local');
    assert.equal(connection.state, 'active');
    const engineAddress = new URL(connection.endpoint);
    assert.ok(engineAddress.protocol === 'http:' && engineAddress.hostname === '127.0.0.1' && Number(engineAddress.port) > 0,
      `built-in connection must name a loopback engine: ${connection.endpoint}`);
    const { ensureLocalEngineIdentity } = packagedRequire('@anywhere-code/local-engine-identity');
    assert.equal(ensureLocalEngineIdentity(profile, { initializeNewProfile: false, hasHistoricalData: true }).master_key.kid, 'product');
    let readiness;
    const readyDeadline = Date.now() + 30000;
    do {
      const response = await fetch(connection.endpoint + '/readyz', { signal: AbortSignal.timeout(5000) });
      assert.ok(response.status === 200 || response.status === 503);
      readiness = await response.json();
      if (readiness.ok) break;
      await delay(50);
    } while (Date.now() < readyDeadline);
    assert.equal(readiness.ok, true, 'Packaged Engine must be operational, not merely listening');
    assert.deepEqual(readiness.diagnostics.missing, []);
    assert.equal(readiness.checks.recovery, true);
    assert.equal(readiness.checks.patrol, true);
    assert.deepEqual((await (await get('/api/models')).json()).items, []);
    assert.deepEqual((await (await get('/api/providers')).json()).items, []);
    const connections = (await (await get('/api/engine-connections')).json()).connections;
    assert.equal(connections.length, 1, '全新桌面配置必须登记一个本地引擎连接');
    assert.equal(connections[0].kind, 'builtin_local');
    assert.equal(connections[0].state, 'active');
    assert.equal(connections[0].credential_configured, true);
    const deviceCatalog = (await (await get('/api/devices')).json());
    assert.equal(deviceCatalog.ssh_devices_available, true);
    const sandboxResponse = await fetch(`http://127.0.0.1:${backendPort}/api/devices/test`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'builtin:local' }), signal: AbortSignal.timeout(15000),
    });
    const sandboxReport = await sandboxResponse.json();
    assert.equal(sandboxResponse.status, 200, 'Packaged product must connect to the bundled Local Device');
    assert.equal(sandboxReport.ok, true);
    assert.equal(sandboxReport.capabilities.sandbox, 'windows-acl-write');
    assert.deepEqual(sandboxReport.capabilities.sandbox_features, {
      read_deny: false, write_deny: false, multiple_write_roots: true, enforcement: 'partial',
    });
    console.log('PASS: packaged product explicit Local sandbox probe');
    const sshDraft = await fetch(`http://127.0.0.1:${backendPort}/api/devices/create`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_id: 'package-check-ssh', name: 'SSH package check', type: 'ssh',
        ssh: { host: 'package-check.invalid', port: 22, username: 'fixture' }, config: { root_path: '~/.anywhere' } }),
      signal: AbortSignal.timeout(10000),
    });
    const rejected = await sshDraft.json();
    assert.equal(sshDraft.status, 400, '设备目录必须拒绝新建旧式 SSH 记录');
    assert.equal(rejected.code, 'DEVICE_TYPE_UNKNOWN');
    const statusResponse = await fetch(`http://127.0.0.1:${backendPort}/api/devices/status`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connection_id: connections[0].connection_id }), signal: AbortSignal.timeout(10000),
    });
    const status = await statusResponse.json();
    assert.equal(statusResponse.status, 200, `设备状态应接受已授权的引擎连接：${status.code ?? 'unknown'}`);
    assert.equal(status.engine_reachable, true);
    assert.equal(status.local_devices?.state, 'enabled');
    assert.equal(status.local_devices?.product_available, true);
    assert.ok(!status.devices.some(device => device.device_id === 'package-check-ssh'), '拒绝创建的旧式 SSH 记录不得进入设备状态');
    const listing = await fetch(`http://127.0.0.1:${backendPort}/api/files/list`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'local', path: data }), signal: AbortSignal.timeout(15000),
    });
    assert.equal(listing.status, 200, '打包后的产品文件浏览必须能调用统一设备Runtime');
    assert.ok(Array.isArray((await listing.json()).entries));
    const skills = await fs.readdir(path.join(profile, 'builtin-skills'));
    assert.ok(skills.includes('anywhere-usage-guide'));
    const conversation = await verifyFirstConversation(backendPort, connections[0].connection_id, async workspace => {
      const workspacePath = workspace.path;
      const workspaceRoot = path.join(profile, 'devices/local/workspaces');
      assert.equal(path.dirname(path.normalize(workspacePath)), workspaceRoot);
      const fixture = await sdk.connectLocalDevice({ executablePath: native.files.device, deviceId: 'package-check-workspace',
        root: workspacePath, authContext: { kind: 'direct_device', authorization_context_id: 'package-check-workspace' } });
      try {
        await fixture.files.write('workspace-proof.txt', Buffer.from('packaged-sandbox-workspace'));
        const facts = await fixture.localCapabilities();
        const read = await fixture.exec('Get-Content -LiteralPath workspace-proof.txt -ErrorAction Stop', {
          cwd: workspacePath, apply_sandbox: true, sandbox_paths: { writable: [facts.directories.tmp] },
        });
        assert.equal(read.exit_code, 0, read.output);
        assert.match(read.output, /packaged-sandbox-workspace/);
      } finally { await fixture.close(); }
    });
    await verifyWindowsTerminal(conversation);
    const afterParentAcl = captureParentAcl();
    // The parent may acquire one direct list/traverse grant for this account.
    // No inherited rights, file access grant, owner, or existing ACE may change.
    const navigation = afterParentAcl.entries.filter(entry => entry.navigation);
    assert.ok(navigation.length <= 1);
    assert.deepEqual({ ...afterParentAcl, entries: afterParentAcl.entries.filter(entry => !entry.navigation) }, parentAcl);
    console.log('PASS: packaged standalone workspace is readable by restricted PowerShell beneath an OWNER RIGHTS profile parent');
    await fs.access(path.join(profile, 'product.db'));
    await fs.access(path.join(profile, 'engine/engine.db'));
    await assert.rejects(fs.access(path.join(profile, 'product')), 'product data uses the canonical profile root');
    console.log('PASS: 随包 Rust Device 的本机文件与 PTY、Rust Engine、Electron SQLite、产品注册、首轮对话和内置资源。');
  } finally {
    // Stopping the backend stops the engine it started; the script owns no engine of its own.
    await terminate(backend?.proc);
    await fs.rm(data, { recursive: true, force: true });
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
