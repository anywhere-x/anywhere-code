import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { packLocalProductionPackages, resolveLocalPackageDirectory } from '../scripts/local-package-deps.mjs';
const execute = promisify(execFile);
import { runNpm } from '../scripts/npm-command.mjs';
import { assertSameLocalPairing, assertSameProtocol, protocolContractsPath, protocolIdentityOf, readDeviceProtocolContracts, readPublishedDeviceProtocol, sha256 } from '../scripts/device-artifact-common.mjs';
import { DEVICE_PROTOCOL_VERSION } from '@anywhere-x/device-protocol';
import { nativeEngineManifestName, readNativeEngineArtifacts, readPackagedEngineProtocol, stageMacNativeArtifacts, validateMacNativeArtifacts, validateNativeEngineArtifacts } from '../scripts/remote-device-runtime-engine.mjs';
import macBundleCheck from '../scripts/check-mac-bundle.cjs';
const desktop = path.resolve(import.meta.dirname, '..');
const needsPosixFixture = process.platform === 'win32' && 'requires POSIX shebangs or executable mode bits';

test('cold Electron app root loads the desktop SDK and shared identity, and resolves its staged Rust binary', { timeout: 180000 }, async t => {
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-local-cold-')));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const app = path.join(temporary, 'resources/app'), cache = path.join(temporary, 'cache');
  await fs.mkdir(path.join(app, 'desktop/dist'), { recursive: true });
  const all = new Map();
  const visit = async (name, parent) => {
    if (all.has(name)) return;
    const directory = resolveLocalPackageDirectory(name, parent);
    const manifest = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
    all.set(name, { name, directory, manifest });
    for (const child of Object.keys(manifest.dependencies ?? {})) await visit(child, directory);
  };
  await visit('@anywhere-x/device-protocol', desktop);
  await visit('@anywhere-code/local-engine-identity', desktop);
  const consumer = { name: 'desktop-local-cold', version: '1.0.0', private: true, dependencies: { '@anywhere-x/device-protocol': 'file:../../missing-checkout' } };
  const packed = await packLocalProductionPackages([...all.values()], path.join(temporary, 'tarballs'));
  consumer.dependencies = Object.fromEntries(packed.map(entry => [entry.name, 'file:' + entry.tarball]));
  await fs.writeFile(path.join(app, 'package.json'), JSON.stringify(consumer));
  for (const name of ['desktop-config.js', 'paths.js']) await fs.copyFile(path.join(desktop, 'dist-test/src', name), path.join(app, 'desktop/dist', name));
  // No optional dependency is installed, so there is no platform package: like a packaged App, this root can
  // only name a program from its own engine/bin. Nothing in the environment names one.
  const env = { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', npm_config_cache: cache, npm_config_userconfig: path.join(temporary, 'npmrc') };
  await fs.writeFile(env.npm_config_userconfig, '');
  await runNpm(['install', '--offline', '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: app, env, timeout: 120000 });
  for (const entry of all.values()) assert.equal((await fs.lstat(path.join(app, 'node_modules', entry.name))).isSymbolicLink(), false);
  const device = path.join(app, 'engine', 'bin', process.platform === 'win32' ? 'anywhere-device.exe' : 'anywhere-device');
  await fs.mkdir(path.dirname(device), { recursive: true });
  await fs.writeFile(device, 'path resolution fixture', { mode: 0o700 });
  const probe = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    process.resourcesPath = path.dirname(process.cwd());
    const { writeEngineConfig } = require('./desktop/dist/desktop-config.js');
    const { resolveDeviceExecutable } = require('./desktop/dist/paths.js');
    const profile = path.join(process.cwd(), 'profile');
    const { configPath } = writeEngineConfig(profile, 12345);
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const identity = JSON.parse(fs.readFileSync(path.join(profile, 'engine', 'local-identity.json'), 'utf8'));
    assert.equal(config.server.port, 12345);
    assert.deepEqual(config.server.master_keys.keys, [identity.master_key]);
    resolveDeviceExecutable(true).then(device => console.log(device));
  `;
  const node = await execute(process.execPath, ['-e', probe], { cwd: app, env, timeout: 15000 });
  assert.equal(node.stdout.trim(), device);
});

function machExecutable({ cpu = 0x0100000c, platform = 1 } = {}) {
  const executable = Buffer.alloc(56);
  executable.writeUInt32LE(0xfeedfacf, 0);
  executable.writeUInt32LE(cpu, 4);
  executable.writeUInt32LE(2, 12);
  executable.writeUInt32LE(1, 16);
  executable.writeUInt32LE(24, 20);
  executable.writeUInt32LE(0x32, 32);
  executable.writeUInt32LE(24, 36);
  executable.writeUInt32LE(platform, 40);
  return executable;
}

async function newMacFixture(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-mac-artifacts-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source');
  const app = path.join(directory, 'Resources', 'app');
  await fs.mkdir(path.join(source, 'build output'), { recursive: true });
  await fs.mkdir(app, { recursive: true });
  const contracts = path.join(app, protocolContractsPath);
  // The protocol is identified by two versions, and the contract that changes raises its version (DV-26). The
  // fixture states them in the schema documents that own them, never through a digest of anything: the
  // protocol version this build declares (read from the published package), and a frame version of its own.
  const fixtureIpcVersion = 3;
  const schemas = {
    'device-authorization.schema.json': { type: 'object' },
    'device-operations.schema.json': { $defs: { identity_handshake: { properties: { protocol_version: { const: DEVICE_PROTOCOL_VERSION } } } } },
    'deployment-identity.schema.json': { type: 'object' },
    // The Mac fixture ships the private frame contract, because the App starts this Device locally.
    'device-local-frame.schema.json': { 'x-local-binding': { ipc_version: fixtureIpcVersion, protocol_version: DEVICE_PROTOCOL_VERSION }, $defs: { local_ready: { properties: {} } } },
  };
  await fs.mkdir(contracts, { recursive: true });
  for (const [name, schema] of Object.entries(schemas)) await fs.writeFile(path.join(contracts, name), JSON.stringify(schema));
  // Read from the documents themselves: the manifest is what they state, written out for the published reader.
  const protocol = { protocol_version: DEVICE_PROTOCOL_VERSION, local_ipc_version: fixtureIpcVersion };
  await fs.writeFile(path.join(contracts, 'manifest.json'), JSON.stringify(protocol));
  assert.deepEqual(await readDeviceProtocolContracts(contracts), protocol);
  const device_protocol = { ...protocol };
  const backendContracts = path.join(app, 'backend', protocolContractsPath);
  await fs.mkdir(path.dirname(backendContracts), { recursive: true });
  await fs.cp(contracts, backendContracts, { recursive: true });
  const files = {}, manifest = { schema_version: 1, platform: 'darwin', arch: 'arm64', device_protocol };
  for (const kind of ['engine', 'device']) {
    const relative = `build output/anywhere-${kind}`;
    const file = path.join(source, relative);
    await fs.writeFile(file, machExecutable(), { mode: 0o700 });
    files[kind] = file;
    manifest[kind] = { path: relative, version: '0.1.0', sha256: await sha256(file) };
  }
  const manifestPath = path.join(source, nativeEngineManifestName);
  const writeManifest = (value = manifest) => fs.writeFile(manifestPath, JSON.stringify(value));
  await writeManifest();
  return { app, source, files, manifest, manifestPath, writeManifest, protocol };
}

// Same 128-byte ELF64 layout the engine producer's own fixture uses (scripts/stage-native-artifacts.test.mjs):
// ELF header + one PT_LOAD program header whose flags carry PF_X, so the entry point lands in executable file data.
function elfExecutable({ machine = 62, fileType = 3, osAbi = 0, entry = 0x400078n, flags = 5 } = {}) {
  const bytes = Buffer.alloc(128);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, osAbi]);
  bytes.writeUInt16LE(fileType, 16); // ET_DYN for PIE
  bytes.writeUInt16LE(machine, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(entry, 24);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(1, 56);
  bytes.writeUInt32LE(1, 64); // PT_LOAD
  bytes.writeUInt32LE(flags, 68);
  bytes.writeBigUInt64LE(0x400000n, 80);
  bytes.writeBigUInt64LE(0x400000n, 88);
  bytes.writeBigUInt64LE(128n, 96);
  bytes.writeBigUInt64LE(128n, 104);
  bytes.writeBigUInt64LE(4096n, 112);
  return bytes;
}

async function newLinuxFixture(t, { arch = 'x64', engine = elfExecutable(), device = elfExecutable() } = {}) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-linux-artifacts-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source');
  await fs.mkdir(path.join(source, 'bin'), { recursive: true });
  const files = {}, manifest = { schema_version: 1, platform: 'linux', arch,
    device_protocol: { protocol_version: DEVICE_PROTOCOL_VERSION, local_ipc_version: 3 } };
  for (const [kind, bytes] of [['engine', engine], ['device', device]]) {
    const file = path.join(source, 'bin', `anywhere-${kind}`);
    await fs.writeFile(file, bytes, { mode: 0o755 });
    files[kind] = file;
    manifest[kind] = { path: `bin/anywhere-${kind}`, version: '0.1.0', sha256: await sha256(file) };
  }
  const manifestPath = path.join(source, nativeEngineManifestName);
  const writeManifest = (value = manifest) => fs.writeFile(manifestPath, JSON.stringify(value));
  await writeManifest();
  return { source, files, manifest, manifestPath, writeManifest };
}

test('Linux native artifacts accept x64 and arm64 ELF executables through the platform-neutral entry', async t => {
  for (const [arch, machine] of [['x64', 62], ['arm64', 183]]) {
    const f = await newLinuxFixture(t, { arch, engine: elfExecutable({ machine }), device: elfExecutable({ machine, fileType: 2 }) });
    const native = await validateNativeEngineArtifacts(f.manifestPath, { platform: 'linux', arch });
    assert.equal(native.manifest.platform, 'linux');
    assert.equal(native.manifest.arch, arch);
    // Whatever whole versions the manifest states, and nothing else: the pairing was not required here, so
    // the frame version is present because the manifest states it, not because the reader demanded it.
    assert.deepEqual({ ...native.expectedProtocol }, { protocol_version: DEVICE_PROTOCOL_VERSION, local_ipc_version: 3 });
    assert.deepEqual(native.files, f.files);
    // The same manifest must fail when the caller expects another target: the manifest cannot pick its own platform.
    await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, { platform: 'darwin', arch }), /目标 darwin\/x64|目标 darwin\/arm64/);
    await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, { platform: 'linux', arch: arch === 'x64' ? 'arm64' : 'x64' }), /目标 linux\//);
  }
  await assert.rejects(validateNativeEngineArtifacts('/unused/manifest.json', { platform: 'win32', arch: 'x64' }), /不支持的 Rust 产物目标：win32\/x64/);
});

test('Linux native artifacts reject mislabelled, non-executable and tampered ELF payloads', async t => {
  // A Mach-O payload under a Linux manifest is a platform mismatch. Pad it past the 64-byte ELF header read so the
  // consumer reaches the magic check and refuses the wrong-platform binary rather than reporting a short file.
  const paddedMachO = () => Buffer.concat([machExecutable(), Buffer.alloc(72)]);
  const macPayload = await newLinuxFixture(t, { engine: paddedMachO(), device: paddedMachO() });
  await assert.rejects(validateNativeEngineArtifacts(macPayload.manifestPath, { platform: 'linux', arch: 'x64' }), /x64 Linux ELF 可执行文件/);
  // Wrong machine: arm64 ELF presented as x64.
  const wrongArch = await newLinuxFixture(t, { device: elfExecutable({ machine: 183 }) });
  await assert.rejects(validateNativeEngineArtifacts(wrongArch.manifestPath, { platform: 'linux', arch: 'x64' }), /x64 Linux ELF 可执行文件/);
  // A shared object or a foreign OS ABI is not the executable the producer would have staged.
  for (const device of [elfExecutable({ fileType: 1 }), elfExecutable({ osAbi: 9 }), elfExecutable({ entry: 0n })]) {
    const f = await newLinuxFixture(t, { device });
    await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, { platform: 'linux', arch: 'x64' }), /x64 Linux ELF 可执行文件/);
  }
  // Entry point outside executable file data: the single PT_LOAD is not executable.
  const noExec = await newLinuxFixture(t, { device: elfExecutable({ flags: 4 }) });
  await assert.rejects(validateNativeEngineArtifacts(noExec.manifestPath, { platform: 'linux', arch: 'x64' }), /入口点不在可执行文件数据内/);
  // Truncated header and a shell script are refused: both are shorter than the 64-byte ELF header.
  const truncated = await newLinuxFixture(t, { device: elfExecutable().subarray(0, 24) });
  await assert.rejects(validateNativeEngineArtifacts(truncated.manifestPath, { platform: 'linux', arch: 'x64' }), /ELF 头截断/);
  const script = await newLinuxFixture(t, { device: Buffer.from('#!/bin/sh\nexit 0\n') });
  await assert.rejects(validateNativeEngineArtifacts(script.manifestPath, { platform: 'linux', arch: 'x64' }), /ELF 头截断/);

  // Tampering after staging: the manifest hash no longer matches the real bytes.
  const tampered = await newLinuxFixture(t);
  await fs.appendFile(tampered.files.device, 'tampered');
  await assert.rejects(validateNativeEngineArtifacts(tampered.manifestPath, { platform: 'linux', arch: 'x64' }), /SHA-256/);
  // Restoring valid bytes and re-hashing passes, which proves the hash check is what failed above and not a stale fixture.
  await fs.writeFile(tampered.files.device, elfExecutable());
  await tampered.writeManifest({ ...tampered.manifest, device: { ...tampered.manifest.device, sha256: await sha256(tampered.files.device) } });
  assert.equal((await validateNativeEngineArtifacts(tampered.manifestPath, { platform: 'linux', arch: 'x64' })).manifest.platform, 'linux');
  const validate = () => validateNativeEngineArtifacts(tampered.manifestPath, { platform: 'linux', arch: 'x64' });
  if (process.platform === 'win32') {
    await fs.rename(tampered.files.device, `${tampered.files.device}.original`);
    await fs.mkdir(tampered.files.device);
    await assert.rejects(validate(), /普通目录和文件/);
  } else {
    await fs.chmod(tampered.files.device, 0o644);
    await assert.rejects(validate(), { code: 'EACCES' });
  }
});

test('Linux native artifacts keep the shared manifest, path and protocol guards of the Mac entry', async t => {
  const f = await newLinuxFixture(t);
  const linux = { platform: 'linux', arch: 'x64' };
  await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, { ...linux, arch: 'arm64' }), /目标 linux\/arm64/);
  await f.writeManifest({ ...f.manifest, schema_version: 2 });
  await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, linux), /schema_version 1 和目标 linux\/x64/);
  // The protocol version must be a whole number of 1 or more; a digest identifies nothing.
  for (const bad of [undefined, 0, -1, 1.5, '1', null, Number.NaN]) {
    await f.writeManifest({ ...f.manifest, device_protocol: { ...f.manifest.device_protocol, protocol_version: bad } });
    await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, linux), /缺少有效的 Device 协议版本/);
  }
  await f.writeManifest({ ...f.manifest, device_protocol: { contract_digest: 'a'.repeat(64), local_frame_digest: 'b'.repeat(64) } });
  await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, linux), /缺少有效的 Device 协议版本/);
  // A frame version that is stated but is not a whole number is refused as well, pairing required or not.
  await f.writeManifest({ ...f.manifest, device_protocol: { ...f.manifest.device_protocol, local_ipc_version: 0 } });
  await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, linux), /本机 IPC 版本无效/);
  await f.writeManifest();
  for (const invalid of ['../anywhere-device', '/usr/bin/anywhere-device', 'C:/anywhere-device', 'bin/../anywhere-device']) {
    await f.writeManifest({ ...f.manifest, device: { ...f.manifest.device, path: invalid } });
    await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, linux), /路径无效/);
  }
  await f.writeManifest();
  await fs.symlink(path.join(f.source, 'bin'), path.join(f.source, 'alias'), 'junction');
  await f.writeManifest({ ...f.manifest, device: { ...f.manifest.device, path: 'alias/anywhere-device' } });
  await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, linux), /普通目录和文件/);
  // The Windows-only .exe naming never applies to a Linux manifest.
  await f.writeManifest({ ...f.manifest, device: { ...f.manifest.device, path: 'bin/anywhere-device.exe' } });
  await fs.writeFile(path.join(f.source, 'bin', 'anywhere-device.exe'), elfExecutable(), { mode: 0o755 });
  await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, linux), /路径无效/);
});

test('macOS stages both Rust executables, hashes signed copies and compares both SDK protocol copies', async t => {
  const f = await newMacFixture(t);
  const source = await validateMacNativeArtifacts(f.manifestPath, 'arm64');
  const signedFiles = [];
  const staged = await stageMacNativeArtifacts(source, f.app, async file => {
    signedFiles.push(file);
    await fs.appendFile(file, 'simulated signature bytes');
  });
  assert.deepEqual(Object.values(staged.files), signedFiles);
  assert.deepEqual(await fs.readdir(path.join(f.app, 'engine', 'bin')), ['anywhere-device', 'anywhere-engine']);
  for (const kind of ['engine', 'device']) {
    assert.equal(staged.manifest[kind].path, `bin/anywhere-${kind}`);
    assert.equal(staged.manifest[kind].sha256, await sha256(staged.files[kind]));
    assert.notEqual(staged.manifest[kind].sha256, await sha256(f.files[kind]));
    assert.equal(f.manifest[kind].sha256, await sha256(f.files[kind]));
  }
  assert.deepEqual(await readPackagedEngineProtocol(f.app, staged.expectedProtocol), f.protocol);
  // Another protocol, on either version, does not pair with the SDK copies the App ships.
  await assert.rejects(readPackagedEngineProtocol(f.app, { ...f.protocol, protocol_version: f.protocol.protocol_version + 1 }), /SDK 与内置引擎的设备协议不一致.*protocol_version/);
  await assert.rejects(readPackagedEngineProtocol(f.app, { ...f.protocol, local_ipc_version: f.protocol.local_ipc_version + 1 }), /SDK 与内置引擎的设备协议不一致.*local_ipc_version/);
  await fs.appendFile(staged.files.engine, 'changed after signing');
  const installedManifest = path.join(f.app, 'engine', nativeEngineManifestName);
  await assert.rejects(validateMacNativeArtifacts(installedManifest, 'arm64'), /SHA-256/);
});

test('macOS rejects missing, tampered, aliased and wrongly targeted Rust artifacts before staging', async t => {
  const f = await newMacFixture(t);
  await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'x64'), /目标 darwin\/x64/);
  await f.writeManifest({ ...f.manifest, device_protocol: { contract_digest: 'a'.repeat(64), local_frame_digest: 'b'.repeat(64) } });
  await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'arm64'), /缺少有效的 Device 协议版本/);
  await f.writeManifest();
  for (const invalid of ['../anywhere-device', '/tmp/anywhere-device', 'C:/anywhere-device']) {
    await f.writeManifest({ ...f.manifest, device: { ...f.manifest.device, path: invalid } });
    await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'arm64'), /路径无效/);
  }
  await fs.symlink(path.join(f.source, 'build output'), path.join(f.source, 'alias'), 'junction');
  await f.writeManifest({ ...f.manifest, device: { ...f.manifest.device, path: 'alias/anywhere-device' } });
  await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'arm64'), /普通目录和文件/);
  await f.writeManifest();
  await fs.appendFile(f.files.device, 'changed bytes');
  await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'arm64'), /SHA-256/);
  await fs.writeFile(f.files.device, machExecutable({ cpu: 0x01000007 }));
  await f.writeManifest({ ...f.manifest, device: { ...f.manifest.device, sha256: await sha256(f.files.device) } });
  await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'arm64'), /arm64 Mach-O/);
  await fs.writeFile(f.files.device, machExecutable({ platform: 2 }));
  await f.writeManifest({ ...f.manifest, device: { ...f.manifest.device, sha256: await sha256(f.files.device) } });
  await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'arm64'), /macOS 为目标平台/);
  await fs.unlink(f.files.device);
  await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'arm64'), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(f.app, 'engine')), { code: 'ENOENT' });
});

test('macOS bundle self-test rejects every incomplete Device and closes its IPC connection', async t => {
  const { manifest } = await newMacFixture(t);
  // The published protocol package's manifest, as the self-test resolves it from inside the App: the identity
  // the ready frame is measured against. Pairing is two versions; no digest of any contract takes part.
  const localProtocol = { protocol_version: DEVICE_PROTOCOL_VERSION, local_ipc_version: 5 };
  manifest.device_protocol = { ...localProtocol };
  const ready = {
    type: 'ready', ipc_version: localProtocol.local_ipc_version, protocol_version: localProtocol.protocol_version,
    runtime_instance_id: 'fixture-instance', runtime_version: manifest.device.version,
    os: 'darwin', arch: 'aarch64', file_create_new: true, terminal_follow: true,
    shell: '/bin/sh', shell_syntax: 'POSIX shell syntax',
  };
  let opened = 0, closes = 0;
  const sdk = facts => ({ connectLocalDevice: async ({ deviceId }) => {
    opened++;
    return {
      localCapabilities: async () => ({ ...ready, ...facts, device_id: deviceId }),
      files: { mkdir: async () => assert.fail('The gate must reject an incomplete handshake before running commands') },
      close: async () => { closes++; },
    };
  } });
  let checks = 0;
  const check = (fixtureSdk, pairing = localProtocol) => {
    checks++;
    return macBundleCheck.checkNativeDevice(fixtureSdk, '/bundle/anywhere-device', manifest, '/isolated', pairing);
  };
  await assert.rejects(check({}), /SDK 缺少 Rust Local Device 连接入口/);
  // No published manifest at all: refused for the protocol version first, before any frame pairing.
  await assert.rejects(check(sdk({}), {}), /缺少协议版本/);
  // The protocol version is checked first: a pairing without it is refused for that, whatever else it lacks.
  await assert.rejects(check(sdk({}), { protocol_version: 0, local_ipc_version: 5 }), /缺少协议版本/);
  await assert.rejects(check(sdk({}), { local_ipc_version: 5 }), /缺少协议版本/);
  await assert.rejects(check(sdk({}), { contract_digest: 'a'.repeat(64), local_frame_digest: 'b'.repeat(64) }), /缺少协议版本/);
  // With a protocol version, the frame version must be there too, and whole.
  await assert.rejects(check(sdk({}), { protocol_version: DEVICE_PROTOCOL_VERSION }), /缺少本机 IPC 配对信息/);
  await assert.rejects(check(sdk({}), { protocol_version: DEVICE_PROTOCOL_VERSION, local_ipc_version: 0 }), /缺少本机 IPC 配对信息/);
  await assert.rejects(check(sdk({}), { protocol_version: DEVICE_PROTOCOL_VERSION, local_ipc_version: 1.5 }), /缺少本机 IPC 配对信息/);
  await assert.rejects(check(sdk({ ipc_version: 1 })), /本机 IPC 版本不一致/);
  await assert.rejects(check(sdk({ ipc_version: undefined })), /本机 IPC 版本不一致/);
  await assert.rejects(check(sdk({ protocol_version: localProtocol.protocol_version + 1 })), /协议版本与包内协议清单不一致/);
  await assert.rejects(check(sdk({ protocol_version: undefined })), /协议版本与包内协议清单不一致/);
  // The frame's version must agree with the shipped engine's manifest too, not only with the published package.
  await assert.rejects(check(sdk({}), { ...localProtocol, local_ipc_version: localProtocol.local_ipc_version + 1 }), /本机 IPC 版本不一致/);
  await assert.rejects(check(sdk({ shell: undefined })), /缺少 Shell 路径/);
  await assert.rejects(check(sdk({ shell_syntax: undefined })), /缺少 Shell 语法/);
  await assert.rejects(check(sdk({ file_create_new: false })), /必须支持仅新建文件/);
  for (const terminal_follow of [false, undefined]) {
    await assert.rejects(check(sdk({ terminal_follow })), /必须声明支持 PTY 连续输出/);
  }
  // Every connection the gate opened it also closed, refused or not, and the entry-gate refusal opened none:
  // so exactly as many closes as connects, and one check fewer connects than there were checks.
  assert.equal(closes, opened);
  assert.equal(opened, checks - 1);
});

test('macOS bundle self-test rejects any extra argument', async () => {
  const app = 'unused-fixture.app';
  const check = path.join(desktop, 'scripts/check-mac-bundle.cjs');
  assert.deepEqual(macBundleCheck.parseBundleArguments([app]), { app });
  for (const extra of [['--upgrade-from'], ['--upgrade-from', '1'], ['--upgrade-from', '2'], ['--profile', '/unused']]) {
    await assert.rejects(execute(process.execPath, [check, app, ...extra]), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /check-mac-bundle\.cjs <Anywhere\.app>/);
      assert.equal(error.stdout, '');
      return true;
    });
  }
});

test('macOS bundle PTY self-test requires snapshot bytes, input and resize receipts, and clean exit', async () => {
  const id = 'local-tty';
  const first = Buffer.from('25 82\r\nANYWHERE_');
  const second = Buffer.from('PACKAGE_PTY_OK');
  const calls = [];
  let statusReads = 0;
  const device = {
    async terminalOpen(_command, options) {
      calls.push('open');
      assert.equal(options.cwd, '/isolated');
      return { terminal_id: id };
    },
    async terminalStatus(terminalId) {
      assert.equal(terminalId, id);
      return ++statusReads === 1 ? { state: 'running' } : { state: 'exited', exit_code: 0 };
    },
    async terminalResize(terminalId, cols, rows, options) {
      calls.push('resize');
      return { terminal_id: terminalId, applied: true, resize_seq: options.resizeSeq, cols, rows };
    },
    async terminalInput(terminalId, inputId, bytes) {
      calls.push('input');
      assert.equal(bytes.toString(), 'ANYWHERE_PACKAGE_INPUT\n');
      return { terminal_id: terminalId, input_id: inputId, accepted: true, duplicate: false };
    },
    async *terminalOutput(terminalId, offset, { follow }) {
      calls.push(`snapshot:${offset}`);
      assert.equal(terminalId, id);
      assert.equal(follow, false);
      if (offset === 0) yield { event: 'output', data_base64: first.toString('base64'), next_offset: first.length };
      else {
        assert.equal(offset, first.length);
        yield { event: 'output', data_base64: second.toString('base64'), next_offset: offset + second.length };
        yield { event: 'end', state: 'exited', exit_code: 0 };
      }
    },
    async terminalClose(terminalId) {
      calls.push('close');
      return { terminal_id: terminalId, state: 'exited' };
    },
  };
  await macBundleCheck.checkNativePty(device, '/isolated');
  assert.deepEqual(calls, ['open', 'resize', 'input', 'snapshot:0', `snapshot:${first.length}`, 'close']);
  statusReads = 0;
  const missingOutput = { ...device, async *terminalOutput() { yield { event: 'end', state: 'exited', exit_code: 0 }; } };
  await assert.rejects(macBundleCheck.checkNativePty(missingOutput, '/isolated'), /ANYWHERE_PACKAGE_PTY_OK/);
  assert.equal(calls.at(-1), 'close');
});

test('macOS bundle gates PTY follow on admission, live bytes and independent cancellation', async () => {
  function fixture({ admit = true, supported = true, closeError } = {}) {
    const terminalId = 'fixture-terminal';
    const calls = [];
    const input = Promise.withResolvers();
    let offset = 0;
    const output = (marker) => {
      const bytes = Buffer.from(marker + '\r\n');
      const start = offset;
      offset += bytes.length;
      return { event: 'output', data_base64: bytes.toString('base64'), base_offset: start, next_offset: offset };
    };
    const device = {
      async terminalOpen() { return { terminal_id: terminalId }; },
      async *terminalOutput(id, cursor, { follow, signal, onEstablished }) {
        assert.equal(id, terminalId);
        assert.equal(cursor, 0);
        assert.equal(follow, true);
        if (!supported) throw Object.assign(new Error('Snapshots only'), { code: 'DEVICE_UNSUPPORTED' });
        try {
          if (admit) { calls.push('admit'); onEstablished(); }
          yield output('ANYWHERE_FOLLOW_READY');
          await input.promise;
          yield output('ANYWHERE_FOLLOW_LIVE');
        } finally {
          assert.equal(signal.aborted, true);
          calls.push('cancel');
        }
      },
      async terminalInput(id, inputId, bytes) {
        assert.deepEqual(calls, ['admit']);
        assert.equal(bytes.toString(), 'ANYWHERE_FOLLOW_INPUT\n');
        calls.push('input');
        input.resolve();
        return { terminal_id: id, input_id: inputId, accepted: true, duplicate: false };
      },
      async terminalStatus() { calls.push('status'); return { state: 'running' }; },
      async terminalClose() {
        calls.push('close');
        if (closeError) throw closeError;
        return { state: 'closed' };
      },
    };
    return { calls, check: () => macBundleCheck.checkNativePtyFollow(device, '/isolated') };
  }
  const current = fixture();
  await current.check();
  assert.deepEqual(current.calls, ['admit', 'input', 'cancel', 'status', 'close']);
  const noAdmission = fixture({ admit: false });
  await assert.rejects(noAdmission.check(), /必须在输出前确认已开始观察/);
  assert.deepEqual(noAdmission.calls, ['cancel', 'close']);
  const snapshotOnly = fixture({ supported: false });
  await assert.rejects(snapshotOnly.check(), { code: 'DEVICE_UNSUPPORTED', message: /必须支持 PTY follow:true/ });
  assert.deepEqual(snapshotOnly.calls, ['close']);
  const unconfirmed = Object.assign(new Error('PTY close not confirmed'), { code: 'RESULT_UNKNOWN' });
  const failedCleanup = fixture({ supported: false, closeError: unconfirmed });
  await assert.rejects(failedCleanup.check(), error => error instanceof AggregateError
    && error.errors[0].code === 'DEVICE_UNSUPPORTED' && error.errors[1] === unconfirmed);
});

test('macOS bundle self-test requires the owned backend to announce its current launch and port', async () => {
  const fact = { phase: 'backend_ready', status: 'completed', launch_id: 'current-launch', pid: 1234, host: '127.0.0.1', port: 43210 };
  const earlyExit = () => new Promise(() => {});
  const stdout = new PassThrough();
  const backend = { proc: { stdout, pid: fact.pid } };
  const send = (stream, fields) => stream.write(`[startup] ${JSON.stringify({ ...fact, ...fields })}\n`);
  const ready = macBundleCheck.waitForOwnedBackend(backend, fact.port, fact.launch_id, earlyExit);
  for (const stale of [{ launch_id: 'old' }, { pid: 4321 }, { port: 43211 }, { status: 'failed' }]) send(stdout, stale);
  stdout.end();
  await assert.rejects(ready, /当前进程和端口的就绪事实/);
  const nextStdout = new PassThrough();
  const nextReady = macBundleCheck.waitForOwnedBackend({ proc: { ...backend.proc, stdout: nextStdout } }, fact.port, fact.launch_id, earlyExit);
  send(nextStdout, {});
  await nextReady;
  nextStdout.end();
});

// ---- local pairing is required where the App starts the Device, and nowhere else ------------

/** Write a contracts tree whose schema documents declare the given versions: the operations schema states the
 * protocol version, the frame schema both. `frame` null writes no frame schema (an HTTP-only tree). */
async function writeContractTree(directory, { protocolVersion, ipcVersion, frame = true, manifest } = {}) {
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'device-authorization.schema.json'), JSON.stringify({ type: 'object' }));
  await fs.writeFile(path.join(directory, 'deployment-identity.schema.json'), JSON.stringify({ type: 'object' }));
  await fs.writeFile(path.join(directory, 'device-operations.schema.json'),
    JSON.stringify({ $defs: { identity_handshake: { properties: { protocol_version: { const: protocolVersion } } } } }));
  if (frame) {
    await fs.writeFile(path.join(directory, 'device-local-frame.schema.json'), JSON.stringify({ 'x-local-binding': { ipc_version: ipcVersion, protocol_version: protocolVersion },
      $defs: { local_ready: { properties: { ipc_version: { const: ipcVersion } } } } }));
  }
  if (manifest !== undefined) await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
}
/** The identity this build declares, with the fixture's frame version: two versions, as every manifest names them. */
const identity = { protocol_version: DEVICE_PROTOCOL_VERSION, local_ipc_version: 3 };
/** Another protocol: the same frame version, another protocol version. */
const nextProtocol = { ...identity, protocol_version: identity.protocol_version + 1 };

test('a contracts tree yields the two versions its schema documents declare; the manifest must state the same', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'version-pairing-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  // The identity stated by the schema documents. No manifest yet: nothing has been read so far.
  const sdk = path.join(directory, 'sdk');
  await writeContractTree(sdk, { protocolVersion: DEVICE_PROTOCOL_VERSION, ipcVersion: 3 });
  // A manifest is required: without it there is nothing to cross-check the documents against.
  await assert.rejects(readDeviceProtocolContracts(sdk), /设备协议 JSON 缺失或不是大小有效的普通文件：.*manifest\.json/);
  const published = { protocol_version: DEVICE_PROTOCOL_VERSION, local_ipc_version: 3 };
  await fs.writeFile(path.join(sdk, 'manifest.json'), JSON.stringify(published));
  // The published reader returns exactly the two versions, and nothing else.
  assert.deepEqual(await readPublishedDeviceProtocol(sdk), published);
  assert.deepEqual(Object.keys(await readDeviceProtocolContracts(sdk)).sort(), ['local_ipc_version', 'protocol_version']);
  // The contracts package's own manifest counts the operations. That is the package checking itself: the count
  // must be real when stated, and is left out of the identity either way.
  const counted = path.join(directory, 'case-counted');
  await fs.cp(sdk, counted, { recursive: true });
  await fs.writeFile(path.join(counted, 'manifest.json'), JSON.stringify({ ...published, operation_count: 25 }));
  assert.deepEqual(await readPublishedDeviceProtocol(counted), published);
  for (const operation_count of [0, -1, 1.5, '25', null]) {
    await fs.writeFile(path.join(counted, 'manifest.json'), JSON.stringify({ ...published, operation_count }));
    await assert.rejects(readPublishedDeviceProtocol(counted), /operation_count 无效/);
  }

  // The manifest summarizes the documents; each document is the authority for its own version.
  const copy = async name => { const target = path.join(directory, name); await fs.cp(sdk, target, { recursive: true }); return target; };
  // ... the manifest states another protocol version than its operations schema does.
  const otherProtocol = await copy('case-protocol-version');
  await fs.writeFile(path.join(otherProtocol, 'manifest.json'), JSON.stringify({ ...published, protocol_version: DEVICE_PROTOCOL_VERSION + 1 }));
  await assert.rejects(readPublishedDeviceProtocol(otherProtocol), /设备协议契约声明的协议版本（\d+）与 manifest（\d+）不一致/);
  // ... another frame version than its frame schema does.
  const otherFrame = await copy('case-frame-version');
  await fs.writeFile(path.join(otherFrame, 'manifest.json'), JSON.stringify({ ...published, local_ipc_version: 4 }));
  await assert.rejects(readPublishedDeviceProtocol(otherFrame), /设备帧契约声明的版本（协议 \d+，IPC \d+）与 manifest（协议 \d+，IPC \d+）不一致/);
  // ... the frame schema declares another protocol version.
  const otherFrameProtocol = await copy('case-frame-protocol');
  await writeContractTree(otherFrameProtocol, { protocolVersion: DEVICE_PROTOCOL_VERSION + 1, ipcVersion: 3, manifest: published });
  await assert.rejects(readPublishedDeviceProtocol(otherFrameProtocol), /设备协议契约声明的协议版本/);
  // ... a version is missing or is not a whole number of 1 or more: named, never skipped or coerced.
  for (const [field, values] of [['protocol_version', [undefined, 0, -1, 1.5, '1', null]], ['local_ipc_version', [undefined, 0, -1, 1.5, '3', null]]]) {
    for (const value of values) {
      const partial = await copy(`case-${field}-${String(value)}`);
      await fs.writeFile(path.join(partial, 'manifest.json'), JSON.stringify({ ...published, [field]: value }));
      await assert.rejects(readPublishedDeviceProtocol(partial), new RegExp(`协议清单缺少有效的 ${field}`));
    }
  }
  // A manifest that offers only digests was written before pairing was by version. It is refused as the
  // old package it is, and the refusal names the digests rather than the versions it never had.
  const digestsOnly = await copy('case-digests-only');
  await fs.writeFile(path.join(digestsOnly, 'manifest.json'), JSON.stringify({ contract_digest: 'a'.repeat(64), local_frame_digest: 'b'.repeat(64) }));
  await assert.rejects(readPublishedDeviceProtocol(digestsOnly), /协议清单仍带有 contract_digest、local_frame_digest/);
  // A frame schema that is present must itself state both versions.
  const bindingIncomplete = await copy('case-binding-incomplete');
  await fs.writeFile(path.join(bindingIncomplete, 'device-local-frame.schema.json'), JSON.stringify({ 'x-local-binding': { ipc_version: 3 }, $defs: {} }));
  await assert.rejects(readPublishedDeviceProtocol(bindingIncomplete), /设备帧契约缺少有效的 x-local-binding 版本/);
  const bindingAbsent = await copy('case-binding-absent');
  await fs.writeFile(path.join(bindingAbsent, 'device-local-frame.schema.json'), JSON.stringify({ $defs: {} }));
  await assert.rejects(readPublishedDeviceProtocol(bindingAbsent), /设备帧契约缺少有效的 x-local-binding 版本/);
  // Negative control: the untouched tree still reads, so every refusal above was about what was changed.
  assert.deepEqual(await readPublishedDeviceProtocol(sdk), published);
});

test('the identity comparison is two versions, named as every manifest names them, and a missing one is refused', () => {
  assertSameProtocol(identity, identity, 'same');
  assertSameLocalPairing(identity, identity, 'same');
  // Another value on either version, with both sides named.
  assert.throws(() => assertSameProtocol(nextProtocol, identity, '本机'), /本机（协议不一致：protocol_version 实际 \d+ 预期 \d+）/);
  assert.throws(() => assertSameProtocol({ ...identity, local_ipc_version: identity.local_ipc_version + 1 }, identity, '本机'), /本机（协议不一致：local_ipc_version 实际 \d+ 预期 \d+）/);
  // A missing version on either side is refused as incomplete, on whichever side it is missing.
  assert.throws(() => assertSameProtocol({ protocol_version: identity.protocol_version }, identity, '本机'), /本机（协议身份不完整：实际缺 local_ipc_version；/);
  assert.throws(() => assertSameProtocol(identity, { local_ipc_version: identity.local_ipc_version }, '本机'), /本机（协议身份不完整：预期缺 protocol_version；/);
  assert.throws(() => assertSameProtocol(undefined, undefined, '本机'), /协议身份不完整：实际缺 protocol_version，实际缺 local_ipc_version，预期缺 protocol_version，预期缺 local_ipc_version/);
  // A zero is not a version, even where both sides agree on it.
  assert.throws(() => assertSameProtocol({ ...identity, local_ipc_version: 0 }, { ...identity, local_ipc_version: 0 }, '本机'), /协议身份不完整：实际缺 local_ipc_version，预期缺 local_ipc_version/);
  // The comparison reads the names a manifest uses. A digest states no version, and the camel-case spelling an
  // older reader used is not understood either: both are an identity without its versions, never a match.
  assert.throws(() => assertSameProtocol({ contract_digest: 'a'.repeat(64), local_frame_digest: 'b'.repeat(64) }, identity, '本机'), /协议身份不完整：实际缺 protocol_version，实际缺 local_ipc_version/);
  assert.throws(() => assertSameProtocol({ protocolVersion: identity.protocol_version, localIpcVersion: identity.local_ipc_version }, identity, '本机'), /协议身份不完整：实际缺 protocol_version，实际缺 local_ipc_version/);
});

test('protocolIdentityOf reads the identity from either manifest shape, and refuses an incomplete one', () => {
  // A native platform package states it under device_protocol, beside the digests of its executables.
  assert.deepEqual(protocolIdentityOf({ schema_version: 1, platform: 'darwin', arch: 'arm64', engine: { sha256: 'a'.repeat(64) }, device_protocol: { ...identity } }), identity);
  // The contracts package states it at the top level, and may count its operations beside it.
  assert.deepEqual(protocolIdentityOf({ ...identity, operation_count: 25 }), identity);
  // A digest field is what a build made before pairing was by version wrote instead. A manifest that still
  // carries one is refused outright, whatever versions it also states — the same rule the packer and the
  // engine apply — so an old package can never be read as if it were current.
  assert.throws(() => protocolIdentityOf({ device_protocol: { ...identity, contract_digest: 'a'.repeat(64) } }), /协议清单仍带有 contract_digest/);
  assert.throws(() => protocolIdentityOf({ ...identity, local_frame_digest: 'b'.repeat(64) }), /协议清单仍带有 local_frame_digest/);
  // Incomplete: named.
  assert.throws(() => protocolIdentityOf({ device_protocol: { protocol_version: identity.protocol_version } }), /协议清单缺少有效的 local_ipc_version/);
  // Digests and no versions at all: it is an old package first, and that is what the refusal names.
  assert.throws(() => protocolIdentityOf({ device_protocol: { contract_digest: 'a'.repeat(64) } }), /协议清单仍带有 contract_digest/);
  assert.throws(() => protocolIdentityOf(undefined), /协议清单缺少有效的 protocol_version、local_ipc_version/);
});

test('a contract directory without the frame schema keeps working: remote archives never start a local Device', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-contract-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const published = { protocol_version: DEVICE_PROTOCOL_VERSION, local_ipc_version: 3 };
  await writeContractTree(directory, { protocolVersion: DEVICE_PROTOCOL_VERSION, ipcVersion: 3, frame: false, manifest: published });
  // With no frame schema to cross-check, the manifest is read as it is: both versions, since it states both.
  assert.deepEqual(await readDeviceProtocolContracts(directory), published);
  assertSameProtocol(await readDeviceProtocolContracts(directory), published, 'http-only');
  // The frame schema is what is checked, when it is there to be checked: a manifest that disagrees with a frame
  // schema it does not ship cannot be caught by that schema, so the manifest must be whole on its own.
  const noFrameVersion = path.join(directory, 'no-frame-version');
  await writeContractTree(noFrameVersion, { protocolVersion: DEVICE_PROTOCOL_VERSION, ipcVersion: 3, frame: false, manifest: { protocol_version: DEVICE_PROTOCOL_VERSION } });
  await assert.rejects(readDeviceProtocolContracts(noFrameVersion), /协议清单缺少有效的 local_ipc_version/);
});

test('the App Device manifest must state the frame pairing; a manifest without it is refused at packaging', async t => {
  const f = await newMacFixture(t);
  // A manifest that states the protocol version alone is what an HTTP-only archive would ship: the App entry,
  // which starts this Device as a local child, requires the frame version and refuses it by name.
  for (const without of [{ protocol_version: f.protocol.protocol_version }, { ...f.protocol, local_ipc_version: undefined }]) {
    await f.writeManifest({ ...f.manifest, device_protocol: without });
    await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'arm64'), /缺少有效的本机 IPC 版本/);
  }
  // Whole, but another frame version than the one this build declares: read, and refused by the comparison,
  // with both sides named. That is where it belongs: the reader states what the manifest says, the packaging
  // entry compares it with what this build ships.
  await f.writeManifest({ ...f.manifest, device_protocol: { ...f.protocol, local_ipc_version: 4 } });
  const native = await validateMacNativeArtifacts(f.manifestPath, 'arm64');
  assert.deepEqual({ ...native.expectedProtocol }, { ...f.protocol, local_ipc_version: 4 });
  assert.throws(() => assertSameLocalPairing(native.expectedProtocol, f.protocol, '本机'), /local_ipc_version 实际 4 预期 \d+/);
  // Negative control: the manifest as the fixture wrote it pairs.
  await f.writeManifest();
  assertSameLocalPairing((await validateMacNativeArtifacts(f.manifestPath, 'arm64')).expectedProtocol, f.protocol, '本机');
});

test('the HTTP-only validation entry accepts a manifest that states no frame version, and the App entry refuses it', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-artifacts-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  await fs.mkdir(bin);
  const bytes = elfExecutable();
  const file = path.join(bin, 'anywhere-device');
  await fs.writeFile(file, bytes, { mode: 0o755 });
  const httpOnly = { protocol_version: DEVICE_PROTOCOL_VERSION };
  const manifest = { schema_version: 1, platform: 'linux', arch: 'x64',
    device: { path: 'bin/anywhere-device', version: '0.1.0', sha256: await sha256(file) },
    device_protocol: { ...httpOnly } };
  await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
  const manifestPath = path.join(directory, 'manifest.json');
  // A remote archive never starts a local `local-ipc` child, so its manifest need not state the frame version.
  const result = await validateNativeEngineArtifacts(manifestPath, { platform: 'linux', arch: 'x64', kinds: ['device'] });
  assert.deepEqual({ ...result.expectedProtocol }, httpOnly);
  assert.equal(Object.hasOwn(result.expectedProtocol, 'local_ipc_version'), false);
  // The comparison requires a whole identity on both sides, so an identity without the frame version pairs
  // with nothing, not even with itself: an HTTP-only artifact is never passed off as a local one.
  assert.throws(() => assertSameProtocol(result.expectedProtocol, httpOnly, 'http-only'),
    /协议身份不完整：实际缺 local_ipc_version，预期缺 local_ipc_version/);
  assert.throws(() => assertSameLocalPairing(result.expectedProtocol, identity, '本机'), /协议身份不完整：实际缺 local_ipc_version/);
  // The App entry requires the pairing: the same manifest, read as a local device, is refused.
  await assert.rejects(readNativeEngineArtifacts(manifestPath,
    { platform: 'linux', arch: 'x64', kinds: ['device'], requireLocalPairing: true }), /缺少有效的本机 IPC 版本/);
  // Stating the frame version makes it acceptable to the App entry, and yields the whole identity.
  const paired = { ...httpOnly, local_ipc_version: 3 };
  await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, device_protocol: paired }));
  assert.deepEqual({ ...(await readNativeEngineArtifacts(manifestPath,
    { platform: 'linux', arch: 'x64', kinds: ['device'], requireLocalPairing: true })).expectedProtocol }, paired);
});
