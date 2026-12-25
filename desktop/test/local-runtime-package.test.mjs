import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { packLocalProductionPackages, resolveLocalPackageDirectory } from '../scripts/local-package-deps.mjs';
const execute = promisify(execFile);
import { runNpm } from '../scripts/npm-command.mjs';
import { assertSameLocalPairing, assertSameProtocol, protocolContractsPath, readDeviceProtocolContracts, readPublishedDeviceProtocol, sha256 } from '../scripts/device-artifact-common.mjs';
import { nativeEngineManifestName, readNativeEngineArtifacts, readPackagedEngineProtocol, stageMacNativeArtifacts, validateMacNativeArtifacts, validateNativeEngineArtifacts } from '../scripts/remote-device-runtime-engine.mjs';
import { deviceFromPlatformPackage, installDevicePlatformPackage, npmCliPath, verifyInstalledDevicePackage } from '../scripts/build-mac-native-artifacts.mjs';
import { pathToFileURL } from 'node:url';
import macBundleCheck from '../scripts/check-mac-bundle.cjs';
const desktop = path.resolve(import.meta.dirname, '..');
const needsPosixFixture = process.platform === 'win32' && 'requires POSIX shebangs or executable mode bits';

test('the platform package resolves the actual npm CLI', async () => {
  const cli = npmCliPath();
  assert.ok(path.isAbsolute(cli));
  const producer = JSON.parse(await fs.readFile(path.join(path.dirname(cli), '..', 'package.json'), 'utf8'));
  assert.equal(producer.name, 'npm');
  assert.equal(path.resolve(path.dirname(cli), '..', producer.bin.npm), cli);
});

test('macOS default packaging builds both selected Rust binaries and stages their current manifest', { skip: needsPosixFixture }, async t => {
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'package-native-default-')));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const engine = path.join(temporary, 'engine'), commands = path.join(temporary, 'commands');
  const output = path.join(temporary, 'package');
  await fs.mkdir(path.join(engine, 'packages/engine'), { recursive: true });
  await fs.mkdir(path.join(engine, 'packages/device-protocol/contracts'), { recursive: true });
  await fs.mkdir(path.join(engine, 'scripts'));
  await fs.mkdir(commands);
  await fs.mkdir(output);
  const source = path.resolve(desktop, '../../anywhere-harness');
  await fs.copyFile(path.join(source, 'scripts/stage-native-artifacts.mjs'), path.join(engine, 'scripts/stage-native-artifacts.mjs'));
  // The packaging contract that ships beside an App-device build carries the private frame identity.
  const protocol = { protocol_version: 11, contract_digest: 'a'.repeat(64),
    local_ipc_version: 3, local_frame_digest: 'b'.repeat(64) };
  await fs.writeFile(path.join(engine, 'packages/device-protocol/contracts/manifest.json'), JSON.stringify(protocol));
  const cargo = path.join(commands, 'cargo');
  await fs.writeFile(cargo, `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const args=process.argv.slice(2);
if(args[0]==='--version'){
 assert.deepEqual(args,['--version']);
 assert.equal(process.env.RUSTUP_AUTO_INSTALL,'0');
 console.log('cargo 1.99.0');
}else if(args[0]==='metadata'){
 // The real stager already holds the input descriptors when it calls cargo metadata.
 // Exercise Cargo's hard-link fallback from the intermediate build directory.
 const shared=path.join(process.env.CARGO_BUILD_BUILD_DIR,'aarch64-apple-darwin/release');
 fs.utimesSync(path.join(shared,'anywhere-device'), 1, 1);
 const cached=path.join(shared,'deps','anywhere-device');
 fs.linkSync(cached, path.join(shared,'other-build-device'));
 fs.utimesSync(cached, 1, 1);
 console.log(JSON.stringify({workspace_members:['engine','device'],packages:['engine','device'].map(role=>({id:role,version:'0.1.0',targets:[{name:'anywhere-'+role,kind:['bin']}]}))}));
}else{
 assert.deepEqual(args,['build','--release','--locked','--offline','--target','aarch64-apple-darwin','--bin','anywhere-engine','--bin','anywhere-device','--message-format=json-render-diagnostics']);
 const shared=path.join(process.env.CARGO_BUILD_BUILD_DIR,'aarch64-apple-darwin/release');
 fs.mkdirSync(path.join(shared,'deps'),{recursive:true});
 const oldOutput=path.join(shared,'anywhere-device');
 fs.writeFileSync(oldOutput,'shared output',{mode:0o755});
 const dir=path.join(process.env.CARGO_TARGET_DIR,'aarch64-apple-darwin/release');fs.mkdirSync(dir,{recursive:true});
 for(const role of ['engine','device']){
  const bytes=Buffer.alloc(56);bytes.writeUInt32LE(0xfeedfacf,0);bytes.writeUInt32LE(0x0100000c,4);bytes.writeUInt32LE(2,12);bytes.writeUInt32LE(1,16);bytes.writeUInt32LE(24,20);bytes.writeUInt32LE(0x32,32);bytes.writeUInt32LE(24,36);bytes.writeUInt32LE(1,40);
  const executable=path.join(dir,'anywhere-'+role);
  if(role==='device' && executable!==oldOutput){
   const cached=path.join(shared,'deps','anywhere-device');
   fs.writeFileSync(cached,bytes,{mode:0o755});
   fs.linkSync(cached,executable);
  }else fs.writeFileSync(executable,bytes,{mode:0o755});
  console.log(JSON.stringify({reason:'compiler-artifact',target:{name:'anywhere-'+role,kind:['bin']},executable}));
 }
}
`, { mode: 0o755 });
  const helper = pathToFileURL(path.join(desktop, 'scripts/build-mac-native-artifacts.mjs')).href;
  const probe = `const {prepareMacNativeArtifacts}=await import(${JSON.stringify(helper)}); console.log(await prepareMacNativeArtifacts(${JSON.stringify({ engine, arch: 'arm64', temporary: output })}));`;
  const result = await execute(process.execPath, ['--input-type=module', '-e', probe], {
    env: { ...process.env, PATH: [commands, process.env.PATH].filter(Boolean).join(path.delimiter) }, timeout: 15000,
  });
  const manifest = path.join(output, 'native-input/manifest.json');
  assert.ok(result.stdout.includes(manifest));
  const native = await validateMacNativeArtifacts(manifest, 'arm64');
  assert.deepEqual(native.manifest.device_protocol, protocol);
  for (const role of ['engine', 'device']) assert.equal(native.manifest[role].sha256, await sha256(native.files[role]));
});

test('macOS default packaging takes the Device from the platform package the real packer builds from the same staging', { timeout: 120000, skip: needsPosixFixture }, async t => {
  // Same mock-engine shape as the default-packaging test above, but the engine also carries the engine
  // repo's REAL pack-device-platform.mjs next to its REAL stage-native-artifacts.mjs. That is exactly what
  // package-mac.mjs runs in its default (no --engine-artifacts) path, with only `cargo` standing in.
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'package-native-platform-')));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const engine = path.join(temporary, 'engine'), commands = path.join(temporary, 'commands');
  const output = path.join(temporary, 'package');
  await fs.mkdir(path.join(engine, 'packages/engine'), { recursive: true });
  await fs.mkdir(path.join(engine, 'packages/device-protocol/contracts'), { recursive: true });
  await fs.mkdir(path.join(engine, 'scripts'));
  await fs.mkdir(commands);
  await fs.mkdir(output);
  const source = path.resolve(desktop, '../../anywhere-harness');
  for (const name of ['stage-native-artifacts.mjs', 'pack-device-platform.mjs']) {
    await fs.copyFile(path.join(source, 'scripts', name), path.join(engine, 'scripts', name));
  }
  // The packaging contract that ships beside an App-device build carries the private frame identity.
  const protocol = { protocol_version: 11, contract_digest: 'a'.repeat(64),
    local_ipc_version: 3, local_frame_digest: 'b'.repeat(64) };
  await fs.writeFile(path.join(engine, 'packages/device-protocol/contracts/manifest.json'), JSON.stringify(protocol));
  const cargo = path.join(commands, 'cargo');
  await fs.writeFile(cargo, `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const args=process.argv.slice(2);
if(args[0]==='--version'){
 assert.deepEqual(args,['--version']);
 assert.equal(process.env.RUSTUP_AUTO_INSTALL,'0');
 console.log('cargo 1.99.0');
}else if(args[0]==='metadata'){
 console.log(JSON.stringify({workspace_members:['engine','device'],packages:['engine','device'].map(role=>({id:role,version:'0.1.0',targets:[{name:'anywhere-'+role,kind:['bin']}]}))}));
}else{
 assert.deepEqual(args,['build','--release','--locked','--offline','--target','aarch64-apple-darwin','--bin','anywhere-engine','--bin','anywhere-device','--message-format=json-render-diagnostics']);
 assert.equal(process.env.CARGO_BUILD_BUILD_DIR,path.join(${JSON.stringify(output)},'cargo-build/aarch64-apple-darwin'));
 assert.equal(process.env.CARGO_TARGET_DIR,path.join(${JSON.stringify(output)},'cargo-output/aarch64-apple-darwin'));
 const dir=path.join(process.env.CARGO_TARGET_DIR,'aarch64-apple-darwin/release');fs.mkdirSync(dir,{recursive:true});
 for(const role of ['engine','device']){
  const bytes=Buffer.alloc(56);bytes.writeUInt32LE(0xfeedfacf,0);bytes.writeUInt32LE(0x0100000c,4);bytes.writeUInt32LE(2,12);bytes.writeUInt32LE(1,16);bytes.writeUInt32LE(24,20);bytes.writeUInt32LE(0x32,32);bytes.writeUInt32LE(24,36);bytes.writeUInt32LE(1,40);
  bytes[bytes.length-1]=role==='device'?0x5a:0x11;
  const executable=path.join(dir,'anywhere-'+role);fs.writeFileSync(executable,bytes,{mode:0o755});
  console.log(JSON.stringify({reason:'compiler-artifact',target:{name:'anywhere-'+role,kind:['bin']},executable}));
 }
}
`, { mode: 0o755 });
  const helper = pathToFileURL(path.join(desktop, 'scripts/build-mac-native-artifacts.mjs')).href;
  const env = { ...process.env, PATH: [commands, process.env.PATH].filter(Boolean).join(path.delimiter) };
  const probe = `
    const assert = await import('node:assert/strict');
    const { prepareMacNativeArtifacts, deviceFromPlatformPackage } = await import(${JSON.stringify(helper)});
    const { validateMacNativeArtifacts, stageMacNativeArtifacts } = await import(${JSON.stringify(pathToFileURL(path.join(desktop, 'scripts/remote-device-runtime-engine.mjs')).href)});
    const staging = await prepareMacNativeArtifacts(${JSON.stringify({ engine, arch: 'arm64', temporary: output })});
    const native = await validateMacNativeArtifacts(staging, 'arm64');
    // The default packaging path: the Device comes from the platform package built from the SAME staging directory.
    const device = await deviceFromPlatformPackage({ engine: ${JSON.stringify(engine)}, arch: 'arm64', staging, temporary: ${JSON.stringify(output)}, env: process.env });
    assert.equal(device.sha256, native.manifest.device.sha256, 'the Device is the same build as the staged Engine');
    assert.deepEqual(device.expectedProtocol, native.expectedProtocol);
    // Stage with the Device from the platform package and sign; the App ends with the single agreed copy.
    const fsp = await import('node:fs/promises');
    const app = path.join(${JSON.stringify(output)}, 'app');
    await fsp.mkdir(app); // stageMacNativeArtifacts creates <app>/engine itself, so the App directory must exist
    const signed = [];
    const staged = await stageMacNativeArtifacts(native, app, async f => { signed.push(f); await fsp.appendFile(f, 'sig'); }, { device });
    assert.deepEqual((await fsp.readdir(path.join(app, 'engine/bin'))).sort(), ['anywhere-device', 'anywhere-engine']);
    assert.equal(signed.length, 2);
    for (const kind of ['engine', 'device']) assert.equal(staged.manifest[kind].sha256, await (await import('node:crypto')).createHash('sha256').update(await fsp.readFile(staged.files[kind])).digest('hex'));
    assert.notEqual(staged.manifest.device.sha256, device.sha256, 'the signature changed the Device hash');
    console.log(JSON.stringify({ device: device.sha256, signed: staged.manifest.device.sha256 }));
  `;
  const result = await execute(process.execPath, ['--input-type=module', '-e', probe], { env, timeout: 110000, maxBuffer: 16 * 1024 * 1024 });
  const outcome = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.match(outcome.device, /^[a-f0-9]{64}$/);
  assert.match(outcome.signed, /^[a-f0-9]{64}$/);
  assert.notEqual(outcome.device, outcome.signed);
});

test('macOS explicit native manifest bypasses default Cargo preparation', async () => {
  const { prepareMacNativeArtifacts } = await import('../scripts/build-mac-native-artifacts.mjs');
  const manifestPath = '/explicit/current/manifest.json';
  const result = await prepareMacNativeArtifacts({ manifestPath, run() { throw new Error('Cargo must not run'); } });
  assert.equal(result, manifestPath);
});

test('macOS failed Rust preparation stops before publishing a native manifest', async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'package-native-failed-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const helper = pathToFileURL(path.join(desktop, 'scripts/build-mac-native-artifacts.mjs')).href;
  const probe = `
    import assert from 'node:assert/strict';
    const {prepareMacNativeArtifacts}=await import(${JSON.stringify(helper)});
    const calls=[];
    await assert.rejects(prepareMacNativeArtifacts({engine:${JSON.stringify(temporary)},arch:'x64',temporary:${JSON.stringify(temporary)},
      run(command,args,{env}){
        assert.equal(command,'cargo');
        assert.equal(env.RUSTUP_AUTO_INSTALL,'0');
        calls.push(args[0]);
        if (args[0]==='--version') return {status:0,stdout:'cargo 1.99.0'};
        assert.equal(args[args.indexOf('--target')+1],'x86_64-apple-darwin');
        return {status:101,stdout:''};
      }
    }),/Rust 构建失败.*101/);
    assert.deepEqual(calls,['--version','build']);
  `;
  await execute(process.execPath, ['--input-type=module', '-e', probe], { timeout: 15000 });
  await assert.rejects(fs.access(path.join(temporary, 'native-input/manifest.json')), { code: 'ENOENT' });
});

test('macOS packaging refuses unavailable Cargo even with old binaries in its cache', async t => {
  const engine = await fs.mkdtemp(path.join(os.tmpdir(), 'package-native-no-cargo-'));
  t.after(() => fs.rm(engine, { recursive: true, force: true }));
  const cache = path.join(engine, '.harness/package-mac-target/x64/x86_64-apple-darwin/release');
  await fs.mkdir(cache, { recursive: true });
  const binaries = ['anywhere-engine', 'anywhere-device'];
  for (const binary of binaries) await fs.writeFile(path.join(cache, binary), `old ${binary}`, { mode: 0o755 });
  const { prepareMacNativeArtifacts } = await import('../scripts/build-mac-native-artifacts.mjs');
  const calls = [];
  await assert.rejects(prepareMacNativeArtifacts({ engine, arch: 'x64', temporary: engine, run(command, args) {
    calls.push([command, args]);
    return { status: 1, stdout: '', stderr: 'rustup proxy is unavailable' };
  } }), /Rust.*Cargo.*请安装.*PATH/);
  assert.deepEqual(calls, [['cargo', ['--version']]]);
  await assert.rejects(fs.access(path.join(engine, 'native-input')), { code: 'ENOENT' });
  for (const binary of binaries) assert.equal(await fs.readFile(path.join(cache, binary), 'utf8'), `old ${binary}`);
});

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
  const env = { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', ANYWHERE_ENGINE_BIN: process.execPath, npm_config_cache: cache, npm_config_userconfig: path.join(temporary, 'npmrc') };
  await fs.writeFile(env.npm_config_userconfig, '');
  await runNpm(['install', '--offline', '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: app, env, timeout: 120000 });
  for (const entry of all.values()) assert.equal((await fs.lstat(path.join(app, 'node_modules', entry.name))).isSymbolicLink(), false);
  const engine = path.join(app, 'engine', 'bin', process.platform === 'win32' ? 'anywhere-engine.exe' : 'anywhere-engine');
  await fs.mkdir(path.dirname(engine), { recursive: true });
  await fs.writeFile(engine, 'path resolution fixture', { mode: 0o700 });
  const probe = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    process.resourcesPath = path.dirname(process.cwd());
    const { writeEngineConfig } = require('./desktop/dist/desktop-config.js');
    const { resolveEngineExecutable } = require('./desktop/dist/paths.js');
    const profile = path.join(process.cwd(), 'profile');
    const { configPath } = writeEngineConfig(profile, 12345);
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const identity = JSON.parse(fs.readFileSync(path.join(profile, 'engine', 'local-identity.json'), 'utf8'));
    assert.equal(config.server.port, 12345);
    assert.deepEqual(config.server.master_keys.keys, [identity.master_key]);
    console.log(resolveEngineExecutable(true));
  `;
  const node = await execute(process.execPath, ['-e', probe], { cwd: app, env, timeout: 15000 });
  assert.equal(node.stdout.trim(), engine);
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
  const schemas = {
    'device-authorization.schema.json': { type: 'object' },
    'device-operations.schema.json': { $defs: { identity_handshake: { properties: { protocol_version: { const: 11 } } } } },
    'deployment-identity.schema.json': { type: 'object' },
    // The Mac fixture ships the private frame contract, because the App starts this Device locally.
    'device-local-frame.schema.json': { 'x-local-binding': { ipc_version: 3 }, $defs: { local_ready: { properties: {} } } },
  };
  await fs.mkdir(contracts, { recursive: true });
  for (const [name, schema] of Object.entries(schemas)) await fs.writeFile(path.join(contracts, name), JSON.stringify(schema));
  const protocol = await readDeviceProtocolContracts(contracts);
  const device_protocol = { protocol_version: protocol.protocolVersion, contract_digest: protocol.contractDigest,
    local_ipc_version: protocol.localIpcVersion, local_frame_digest: protocol.localFrameDigest };
  await fs.writeFile(path.join(contracts, 'manifest.json'), JSON.stringify(device_protocol));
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
    device_protocol: { protocol_version: 11, contract_digest: 'a'.repeat(64) } };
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
    assert.deepEqual(native.expectedProtocol, { protocolVersion: 11, contractDigest: 'a'.repeat(64) });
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
  await f.writeManifest({ ...f.manifest, device_protocol: { protocol_version: 11, contract_digest: 'not-a-sha' } });
  await assert.rejects(validateNativeEngineArtifacts(f.manifestPath, linux), /设备|Device v11/);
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

// ---- Device platform package consumed by the macOS packaging entry ----
//
// A platform package is produced by the engine's pack-device-platform.mjs from a verified staging
// directory and carries only the Device. These tests build a real tarball with `npm pack` (not a
// hand-written tar) so the execute bit and `files` selection are npm's real behaviour, then consume
// it exactly the way package-mac.mjs does: out-of-repo install, verify against the staging manifest
// the Engine came from, and hand the Device to stageMacNativeArtifacts for signing.

function machExecutableFor(arch) {
  return machExecutable({ cpu: arch === 'arm64' ? 0x0100000c : 0x01000007 });
}

/** A Mac staging fixture for `arch` whose Engine and Device are distinct files (so mixing sources is observable). */
async function newMacStagingWithDistinctDevice(t, { arch = 'arm64' } = {}) {
  const f = await newMacFixture(t);
  // Both binaries must really be `arch`: the existing Mac entry checks the Engine's Mach-O header too.
  const engineBytes = machExecutableFor(arch);
  await fs.writeFile(f.files.engine, engineBytes, { mode: 0o700 });
  f.manifest.engine.sha256 = await sha256(f.files.engine);
  // The Device is different-but-valid bytes, so a Device taken from the wrong source is detectable.
  const deviceBytes = machExecutableFor(arch);
  deviceBytes[deviceBytes.length - 1] = 0x5a;
  await fs.writeFile(f.files.device, deviceBytes, { mode: 0o700 });
  f.manifest.device.sha256 = await sha256(f.files.device);
  f.manifest.arch = arch;
  await f.writeManifest();
  f.deviceBytes = deviceBytes;
  return f;
}

/** Build a real platform-package tarball for `arch` from the given Device bytes using npm pack. */
async function packDeviceTarball(t, directory, { arch, deviceBytes, deviceManifest, deviceProtocol }) {
  const pkgDir = path.join(directory, `pack-${arch}`);
  await fs.mkdir(path.join(pkgDir, 'bin'), { recursive: true });
  await fs.writeFile(path.join(pkgDir, 'bin', 'anywhere-device'), deviceBytes, { mode: 0o755 });
  const name = `@anywhere-x/device-darwin-${arch}`;
  await fs.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({
    name, version: deviceManifest.version, os: ['darwin'], cpu: [arch], files: ['bin', 'manifest.json', 'package.json'],
  }, null, 2) + '\n');
  // Same manifest shape the engine's pack-device-platform.mjs writes: the staging Device subset plus its protocol.
  await fs.writeFile(path.join(pkgDir, 'manifest.json'), JSON.stringify({
    schema_version: 1, platform: 'darwin', arch, device: deviceManifest, device_protocol: deviceProtocol,
  }, null, 2) + '\n');
  const out = path.join(directory, `tarball-${arch}-${deviceManifest.sha256.slice(0, 8)}`);
  await fs.mkdir(out, { recursive: true });
  const { stdout } = await runNpm(['pack', pkgDir, '--ignore-scripts', '--json', '--pack-destination', out], { cwd: out, maxBuffer: 16 * 1024 * 1024 });
  const [entry] = Object.values(JSON.parse(stdout));
  return path.join(out, entry.filename);
}

test('macOS consumes a Device platform package: out-of-repo install, same-build check, sign, post-signature hash', { timeout: 120000, skip: needsPosixFixture }, async t => {
  const f = await newMacStagingWithDistinctDevice(t);
  const native = await validateMacNativeArtifacts(f.manifestPath, 'arm64');
  const tarball = await packDeviceTarball(t, f.source, { arch: 'arm64', deviceBytes: f.deviceBytes,
    deviceManifest: { ...f.manifest.device, path: 'bin/anywhere-device' }, deviceProtocol: f.manifest.device_protocol });
  // The project lives outside every repository: the fixture is under the OS temp dir.
  const project = path.join(f.source, 'platform-install');
  const installedDir = await installDevicePlatformPackage(tarball, { platform: 'darwin', arch: 'arm64', project });
  // npm wrote a private manifest of our own and recorded exactly one dependency on the tarball.
  const consumer = JSON.parse(await fs.readFile(path.join(project, 'package.json'), 'utf8'));
  assert.equal(consumer.private, true);
  assert.deepEqual(Object.keys(consumer.dependencies), ['@anywhere-x/device-darwin-arm64']);
  assert.match(consumer.dependencies['@anywhere-x/device-darwin-arm64'], /^file:/);
  assert.deepEqual((await fs.readdir(path.join(project, 'node_modules'))).filter(n => n !== '.package-lock.json'), ['@anywhere-x']);
  // Three SHA-256 values agree: installed bytes == package manifest == staging manifest (same build as the Engine).
  const verified = await verifyInstalledDevicePackage(installedDir, { platform: 'darwin', arch: 'arm64', staging: f.manifestPath });
  assert.equal(verified.sha256, f.manifest.device.sha256);
  assert.equal(await sha256(verified.file), verified.sha256);

  // Stage into the App with the Device taken from the platform package and the Engine from staging.
  const signed = [];
  const staged = await stageMacNativeArtifacts(native, f.app, async file => { signed.push(file); await fs.appendFile(file, 'sig'); }, { device: verified });
  assert.deepEqual(signed.sort(), [path.join(f.app, 'engine/bin/anywhere-device'), path.join(f.app, 'engine/bin/anywhere-engine')].sort());
  // Only the agreed single copy lives inside the App.
  assert.deepEqual(await fs.readdir(path.join(f.app, 'engine/bin')), ['anywhere-device', 'anywhere-engine']);
  assert.equal(staged.manifest.device.path, 'bin/anywhere-device');
  assert.equal(staged.manifest.engine.path, 'bin/anywhere-engine');
  for (const kind of ['engine', 'device']) assert.equal(staged.manifest[kind].sha256, await sha256(staged.files[kind]));
  // The installed Device is the platform-package bytes plus the signature, and the signature changed the hash.
  assert.deepEqual((await fs.readFile(staged.files.device)).subarray(0, f.deviceBytes.length), f.deviceBytes);
  assert.notEqual(staged.manifest.device.sha256, verified.sha256);
  // The staging manifest itself is untouched (it hashes the unsigned source).
  assert.equal(JSON.parse(await fs.readFile(f.manifestPath, 'utf8')).device.sha256, verified.sha256);
  // The installed App manifest validates on its own with the existing Mac entry.
  const installed = await validateMacNativeArtifacts(path.join(f.app, 'engine', nativeEngineManifestName), 'arm64');
  assert.deepEqual(installed.expectedProtocol, native.expectedProtocol);
  await assert.rejects(readPackagedEngineProtocol(f.app, { ...native.expectedProtocol, contractDigest: '0'.repeat(64) }), /SDK 与内置引擎的设备协议不一致/);
});

test('macOS refuses a Device platform package of another architecture even though npm installs it anyway', { timeout: 120000, skip: process.platform !== 'darwin' && 'requires a macOS host for npm platform eligibility' }, async t => {
  const f = await newMacStagingWithDistinctDevice(t);
  // Two different ways the wrong architecture can reach the consumer on an arm64 host, both measured:
  //  (1) An arm64-declared package matches the host, so npm installs it no matter that x64 was requested
  //      (--os/--cpu do not select a `file:` tarball). The consumer must refuse it from what it declares.
  //  (2) An x64-declared package is refused by npm (EBADPLATFORM) unless the installer uses --force for the
  //      cross-CPU case; once installed, the consumer must judge the real bytes.
  const arm64Tarball = await packDeviceTarball(t, f.source, { arch: 'arm64', deviceBytes: f.deviceBytes,
    deviceManifest: { ...f.manifest.device, path: 'bin/anywhere-device' }, deviceProtocol: f.manifest.device_protocol });
  const project = path.join(f.source, 'x64-install');
  const installedDir = await installDevicePlatformPackage(arm64Tarball, { platform: 'darwin', arch: 'x64', project });
  assert.equal(path.basename(installedDir), 'device-darwin-arm64', 'npm installed the arm64 package although x64 was requested');
  await assert.rejects(verifyInstalledDevicePackage(installedDir, { platform: 'darwin', arch: 'x64', staging: f.manifestPath }),
    /声明与目标 darwin\/x64 不符：实际 @anywhere-x\/device-darwin-arm64 os=\["darwin"\] cpu=\["arm64"\]/);
  // A genuine x64 package whose manifest claims x64 but whose bytes are arm64 is refused by the Mach-O header check.
  const lyingManifest = { ...f.manifest.device, path: 'bin/anywhere-device' };
  const lyingTarball = await packDeviceTarball(t, f.source, { arch: 'x64', deviceBytes: f.deviceBytes, deviceManifest: lyingManifest, deviceProtocol: f.manifest.device_protocol });
  const lyingDir = await installDevicePlatformPackage(lyingTarball, { platform: 'darwin', arch: 'x64', project: path.join(f.source, 'lying-install') });
  await assert.rejects(verifyInstalledDevicePackage(lyingDir, { platform: 'darwin', arch: 'x64', staging: f.manifestPath }), /x64 Mach-O/);
});

test('macOS packaging x64 on an arm64 host installs a genuine x64 package through the controlled cross-CPU path', { timeout: 120000 }, async t => {
  if (process.arch !== 'arm64') return t.diagnostic(`cross-CPU case needs an arm64 host; this host is ${process.arch}`);
  const f = await newMacStagingWithDistinctDevice(t, { arch: 'x64' });
  // The staging Engine and the platform-package Device are a genuine x64 build, different bytes from the Engine.
  const tarball = await packDeviceTarball(t, f.source, { arch: 'x64', deviceBytes: f.deviceBytes,
    deviceManifest: { ...f.manifest.device, path: 'bin/anywhere-device' }, deviceProtocol: f.manifest.device_protocol });
  const installedDir = await installDevicePlatformPackage(tarball, { platform: 'darwin', arch: 'x64', project: path.join(f.source, 'x64-real') });
  assert.equal(path.basename(installedDir), 'device-darwin-x64');
  // --force was required to install it on this host; --ignore-scripts still held, so nothing was executed.
  await assert.rejects(fs.access(path.join(installedDir, 'bin', 'anywhere-device.exe')), { code: 'ENOENT' });
  const verified = await verifyInstalledDevicePackage(installedDir, { platform: 'darwin', arch: 'x64', staging: f.manifestPath });
  assert.equal(verified.sha256, f.manifest.device.sha256);
  assert.equal(await sha256(verified.file), verified.sha256);
  // The real bytes are x64 (cputype 0x01000007), which is what let them pass the x64 header check.
  const header = Buffer.alloc(8);
  const fd = await fs.open(verified.file, 'r'); await fd.read(header, 0, 8, 0); await fd.close();
  assert.equal(header.readUInt32LE(4), 0x01000007);
  // It stages and signs like any other Device, ending as the single agreed copy inside the App.
  const native = await validateMacNativeArtifacts(f.manifestPath, 'x64');
  const staged = await stageMacNativeArtifacts(native, f.app, async () => {}, { device: verified });
  assert.deepEqual(await fs.readdir(path.join(f.app, 'engine/bin')), ['anywhere-device', 'anywhere-engine']);
  assert.equal(staged.manifest.arch, 'x64');
});

test('macOS refuses a Device platform package that is not the same build as the staging Engine', { timeout: 120000 }, async t => {
  const f = await newMacStagingWithDistinctDevice(t);
  const otherBytes = Buffer.from(f.deviceBytes);
  otherBytes[otherBytes.length - 2] ^= 0xff;
  // Digest the bytes directly: the imported sha256() takes a file path, not a Buffer.
  const otherManifest = { ...f.manifest.device, path: 'bin/anywhere-device',
    sha256: createHash('sha256').update(otherBytes).digest('hex') };
  const tarball = await packDeviceTarball(t, f.source, { arch: 'arm64', deviceBytes: otherBytes, deviceManifest: otherManifest, deviceProtocol: f.manifest.device_protocol });
  const installedDir = await installDevicePlatformPackage(tarball, { platform: 'darwin', arch: 'arm64', project: path.join(f.source, 'other-install') });
  await assert.rejects(verifyInstalledDevicePackage(installedDir, { platform: 'darwin', arch: 'arm64', staging: f.manifestPath }),
    /不是同一次构建：device\.sha256 \/ version \/ 协议摘要不一致/);
});

test('Device platform install refuses a project nested under a package.json before running npm', async t => {
  const f = await newMacFixture(t);
  let ran = 0;
  // The project is inside the fixture source directory; the fixture has no package.json above it, so first
  // plant one above the project to model a checkout root, exactly the situation that rewrote the engine
  // repository's manifest when an install was aimed inside it.
  await fs.writeFile(path.join(f.source, 'package.json'), '{ "name": "checkout-root" }\n');
  // A real (empty) tarball file: the guards under test run after the tarball's own lstat, and must stop npm.
  const tarball = path.join(f.source, 'empty.tgz');
  await fs.writeFile(tarball, '');
  await assert.rejects(installDevicePlatformPackage(tarball, { platform: 'darwin', arch: 'arm64',
    project: path.join(f.source, 'nested', 'project'), run() { ran++; return { status: 0, stdout: '' }; } }),
  /之上存在 package.json，npm 会把它当作项目根/);
  assert.equal(ran, 0, 'npm must not run at all');
  await assert.rejects(fs.access(path.join(f.source, 'nested')), { code: 'ENOENT' });
});

test('Device platform install refuses when npm reports a project root other than the temporary project', async t => {
  const f = await newMacFixture(t);
  const project = path.join(f.source, 'project');
  const tarball = path.join(f.source, 'empty.tgz');
  await fs.writeFile(tarball, '');
  // npm answers a different, existing directory: this is the guard that must stop the install before anything is written.
  await fs.mkdir(path.join(f.source, 'elsewhere'));
  await assert.rejects(installDevicePlatformPackage(tarball, { platform: 'darwin', arch: 'arm64', project,
    run(_file, args) { return args.at(-1) === 'prefix' ? { status: 0, stdout: `${path.join(f.source, 'elsewhere')}\n` } : { status: 0, stdout: '' }; } }),
  /npm 项目根不是临时目录/);
  await assert.rejects(fs.access(path.join(project, 'node_modules')), { code: 'ENOENT' });
});

/** A mock engine carrying the engine repo's REAL packer and stager, so --engine-artifacts is exercised for real. */
async function engineWithRealPacker(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'engine-artifacts-path-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const engine = path.join(directory, 'engine');
  await fs.mkdir(path.join(engine, 'scripts'), { recursive: true });
  await fs.mkdir(path.join(engine, 'packages/device-protocol/contracts'), { recursive: true });
  const source = path.resolve(desktop, '../../anywhere-harness/scripts');
  for (const name of ['pack-device-platform.mjs', 'stage-native-artifacts.mjs']) {
    await fs.copyFile(path.join(source, name), path.join(engine, 'scripts', name));
  }
  // The packer checks the staging manifest's protocol against the repository's contract authority.
  // The packaging contract that ships beside an App-device build carries the private frame identity.
  const protocol = { protocol_version: 11, contract_digest: 'a'.repeat(64),
    local_ipc_version: 3, local_frame_digest: 'b'.repeat(64) };
  await fs.writeFile(path.join(engine, 'packages/device-protocol/contracts/manifest.json'), JSON.stringify(protocol));
  return { directory, engine, protocol };
}

/** A caller-supplied --engine-artifacts directory: manifest.json + bin/, exactly what stage-native-artifacts writes. */
async function callerSuppliedArtifacts(t, root, protocol, { arch = 'arm64', tamperDevice = false, claimArch } = {}) {
  const supplied = path.join(root, 'caller-supplied');
  await fs.mkdir(path.join(supplied, 'bin'), { recursive: true });
  const manifest = { schema_version: 1, platform: 'darwin', arch, device_protocol: protocol };
  for (const kind of ['engine', 'device']) {
    const bytes = machExecutableFor(arch);
    bytes[bytes.length - 1] = kind === 'device' ? 0x5a : 0x11;
    const file = path.join(supplied, 'bin', `anywhere-${kind}`);
    await fs.writeFile(file, bytes, { mode: 0o755 });
    manifest[kind] = { path: `bin/anywhere-${kind}`, version: '0.1.0', sha256: await sha256(file) };
  }
  // The caller may lie about the target, or alter the bytes after the manifest was written.
  if (claimArch) manifest.arch = claimArch;
  if (tamperDevice) await fs.appendFile(path.join(supplied, 'bin', 'anywhere-device'), 'tampered');
  const manifestPath = path.join(supplied, 'manifest.json');
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  return manifestPath;
}

test('--engine-artifacts is consumed through the same platform-package wiring and is not loosened by removing the bypass', { timeout: 120000, skip: needsPosixFixture }, async t => {
  const { directory, engine, protocol } = await engineWithRealPacker(t);
  const out = path.join(directory, 'work');
  await fs.mkdir(out);
  // Positive: a caller-supplied manifest directory IS a valid staging directory for the real packer, with no
  // cargo and no engine build. The Device that reaches the App is the same build the caller handed over.
  const supplied = await callerSuppliedArtifacts(t, directory, protocol);
  const native = await validateMacNativeArtifacts(supplied, 'arm64');
  const device = await deviceFromPlatformPackage({ engine, arch: 'arm64', staging: supplied, temporary: out });
  assert.equal(device.sha256, native.manifest.device.sha256);
  assert.deepEqual(device.expectedProtocol, native.expectedProtocol);

  // Fail-closed: bytes altered after the manifest was written are refused. The authority here is the
  // PRODUCER: the real packer recomputes the Device digest in readStaging and stops before publishing or
  // running npm, so nothing is packed or installed. (The shared manifest guard refuses the same input too.)
  const tampered = await callerSuppliedArtifacts(t, directory, protocol, { tamperDevice: true });
  await assert.rejects(validateMacNativeArtifacts(tampered, 'arm64'), /SHA-256/);
  const tamperedOut = path.join(out, 't1');
  let npmRan = false;
  await assert.rejects(deviceFromPlatformPackage({ engine, arch: 'arm64', staging: tampered, temporary: tamperedOut, env: process.env,
    // Only the packer is allowed to run; an npm invocation here means the tampered input got past the producer.
    run(file, args, options) {
      if (path.basename(String(args[0])) === 'pack-device-platform.mjs') return spawnSync(file, args, options);
      npmRan = true;
      throw new Error('npm must not run for a tampered manifest');
    } }), /Device 平台包生成失败（1）/);
  assert.equal(npmRan, false);
  assert.deepEqual(await fs.readdir(path.join(tamperedOut, 'device-platform')), [], 'the packer leaves nothing behind for a refused input');
  await assert.rejects(fs.access(path.join(tamperedOut, 'device-install')), { code: 'ENOENT' });

  // Fail-closed: a manifest claiming x64 over arm64 bytes. Two independent checks refuse it: the real
  // packer reads the executable header and compares it with the declared target (the producer's authority),
  // and the shared manifest guard refuses the same input on the Mach-O cputype. The packer runs first here
  // and stops before npm; the guard is asserted separately so both layers are locked.
  const lying = await callerSuppliedArtifacts(t, directory, protocol, { claimArch: 'x64' });
  await assert.rejects(validateMacNativeArtifacts(lying, 'x64'), /x64 Mach-O/);
  const lyingOut = path.join(out, 't2');
  let lyingNpmRan = false;
  await assert.rejects(deviceFromPlatformPackage({ engine, arch: 'x64', staging: lying, temporary: lyingOut, env: process.env,
    run(file, args, options) {
      if (path.basename(String(args[0])) === 'pack-device-platform.mjs') return spawnSync(file, args, options);
      lyingNpmRan = true;
      throw new Error('npm must not run for a manifest whose target does not match its bytes');
    } }), /Device 平台包生成失败（1）/);
  assert.equal(lyingNpmRan, false);
  assert.deepEqual(await fs.readdir(path.join(lyingOut, 'device-platform')), [], 'the packer leaves nothing behind for a refused input');
  await assert.rejects(fs.access(path.join(lyingOut, 'device-install')), { code: 'ENOENT' });

  // Fail-closed: the real packer refuses a directory that is not a staging directory at all.
  const notStaged = path.join(directory, 'not-staged');
  await fs.mkdir(notStaged);
  await fs.writeFile(path.join(notStaged, 'manifest.json'), JSON.stringify({ schema_version: 1, platform: 'darwin', arch: 'arm64' }));
  await assert.rejects(deviceFromPlatformPackage({ engine, arch: 'arm64', staging: path.join(notStaged, 'manifest.json'),
    temporary: path.join(out, 't3'), env: process.env }), /Device 平台包生成失败/);
  // The packer creates its (empty) output directory before validating the input; nothing may be left in it.
  assert.deepEqual(await fs.readdir(path.join(out, 't3', 'device-platform')), [], 'nothing is packed for a refused input');
  await assert.rejects(fs.access(path.join(out, 't3', 'device-install')), { code: 'ENOENT' });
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
  await assert.rejects(readPackagedEngineProtocol(f.app, { ...f.protocol, contractDigest: '0'.repeat(64) }), /SDK 与内置引擎的设备协议不一致/);
  await fs.appendFile(staged.files.engine, 'changed after signing');
  const installedManifest = path.join(f.app, 'engine', nativeEngineManifestName);
  await assert.rejects(validateMacNativeArtifacts(installedManifest, 'arm64'), /SHA-256/);
});

test('macOS rejects missing, tampered, aliased and wrongly targeted Rust artifacts before staging', async t => {
  const f = await newMacFixture(t);
  await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'x64'), /目标 darwin\/x64/);
  await f.writeManifest({ ...f.manifest, device_protocol: { protocol_version: 11, contract_digest: 'not-a-sha' } });
  await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'arm64'), /设备|Device v11/);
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
  const localProtocol = { local_ipc_version: 5, local_frame_digest: 'b'.repeat(64) };
  const ready = {
    type: 'ready', ipc_version: localProtocol.local_ipc_version, protocol_version: 11,
    local_frame_digest: localProtocol.local_frame_digest, contract_digest: manifest.device_protocol.contract_digest,
    runtime_instance_id: 'fixture-instance', runtime_version: manifest.device.version,
    os: 'darwin', arch: 'aarch64', file_create_new: true, terminal_follow: true,
    shell: '/bin/sh', shell_syntax: 'POSIX shell syntax',
  };
  let closes = 0;
  const sdk = facts => ({ connectLocalDevice: async ({ deviceId }) => ({
    localCapabilities: async () => ({ ...ready, ...facts, device_id: deviceId }),
    files: { mkdir: async () => assert.fail('The gate must reject an incomplete handshake before running commands') },
    close: async () => { closes++; },
  }) });
  const check = (fixtureSdk, pairing = localProtocol) =>
    macBundleCheck.checkNativeDevice(fixtureSdk, '/bundle/anywhere-device', manifest, '/isolated', pairing);
  await assert.rejects(check({}), /SDK 缺少 Rust Local Device 连接入口/);
  await assert.rejects(check(sdk({}), {}), /缺少本机 IPC 配对信息/);
  await assert.rejects(check(sdk({ ipc_version: 1 })), /本机 IPC 版本不一致/);
  await assert.rejects(check(sdk({ local_frame_digest: manifest.device_protocol.contract_digest })), /本机 IPC 摘要不一致/);
  await assert.rejects(check(sdk({ local_frame_digest: undefined })), /本机 IPC 摘要不一致/);
  await assert.rejects(check(sdk({ contract_digest: 'f'.repeat(64) })), { code: 'ERR_ASSERTION' });
  await assert.rejects(check(sdk({ shell: undefined })), /缺少 Shell 路径/);
  await assert.rejects(check(sdk({ shell_syntax: undefined })), /缺少 Shell 语法/);
  await assert.rejects(check(sdk({ file_create_new: false })), /必须支持仅新建文件/);
  for (const terminal_follow of [false, undefined]) {
    await assert.rejects(check(sdk({ terminal_follow })), /必须声明支持 PTY 连续输出/);
  }
  assert.equal(closes, 10);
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

test('the frame contract alone yields the pairing version and digest; the manifest must agree', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'frame-pairing-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  // A minimal but real contract tree: the two digests the HTTP summary covers, plus the frame schema.
  await fs.mkdir(path.join(directory, 'sdk'), { recursive: true });
  const sdk = path.join(directory, 'sdk');
  await fs.writeFile(path.join(sdk, 'device-authorization.schema.json'), JSON.stringify({ type: 'object' }));
  await fs.writeFile(path.join(sdk, 'device-operations.schema.json'),
    JSON.stringify({ $defs: { identity_handshake: { properties: { protocol_version: { const: 11 } } } } }));
  await fs.writeFile(path.join(sdk, 'deployment-identity.schema.json'), JSON.stringify({ type: 'object' }));
  const frame = { 'x-local-binding': { ipc_version: 3 }, $defs: { local_ready: { properties: { ipc_version: { const: 3 } } } } };
  await fs.writeFile(path.join(sdk, 'device-local-frame.schema.json'), JSON.stringify(frame));

  const fromSchema = await readDeviceProtocolContracts(sdk);
  assert.equal(fromSchema.localIpcVersion, 3);
  assert.match(fromSchema.localFrameDigest, /^[a-f0-9]{64}$/);

  // The published reader cross-checks the manifest against that recomputed frame digest.
  await fs.writeFile(path.join(sdk, 'manifest.json'), JSON.stringify({
    protocol_version: 11, contract_digest: fromSchema.contractDigest,
    local_ipc_version: 3, local_frame_digest: fromSchema.localFrameDigest }));
  assert.deepEqual(await readPublishedDeviceProtocol(sdk), fromSchema);

  const published = { protocol_version: 11, contract_digest: fromSchema.contractDigest,
    local_ipc_version: 3, local_frame_digest: fromSchema.localFrameDigest };

  const contradictingVersion = path.join(directory, 'case-version');
  await fs.cp(sdk, contradictingVersion, { recursive: true });
  await fs.writeFile(path.join(contradictingVersion, 'manifest.json'), JSON.stringify({ ...published, local_ipc_version: 4 }));
  await assert.rejects(readPublishedDeviceProtocol(contradictingVersion), /本机 IPC 版本或摘要与帧契约不一致/);

  const contradictingDigest = path.join(directory, 'case-digest');
  await fs.cp(sdk, contradictingDigest, { recursive: true });
  await fs.writeFile(path.join(contradictingDigest, 'manifest.json'), JSON.stringify({ ...published, local_frame_digest: 'c'.repeat(64) }));
  await assert.rejects(readPublishedDeviceProtocol(contradictingDigest), /本机 IPC 版本或摘要与帧契约不一致/);

  const noPairingSwitch = path.join(directory, 'case-no-switch');
  await fs.cp(sdk, noPairingSwitch, { recursive: true });
  await fs.writeFile(path.join(noPairingSwitch, 'device-local-frame.schema.json'), JSON.stringify({ $defs: {} }));
  await assert.rejects(readPublishedDeviceProtocol(noPairingSwitch), /x-local-binding\.ipc_version/);
});

test('a contract directory without the frame schema keeps working: remote archives never start a local Device', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-contract-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'device-authorization.schema.json'), JSON.stringify({ type: 'object' }));
  await fs.writeFile(path.join(directory, 'device-operations.schema.json'),
    JSON.stringify({ $defs: { identity_handshake: { properties: { protocol_version: { const: 11 } } } } }));
  await fs.writeFile(path.join(directory, 'deployment-identity.schema.json'), JSON.stringify({ type: 'object' }));
  const protocol = await readDeviceProtocolContracts(directory);
  assert.equal(protocol.localIpcVersion, undefined);
  assert.equal(protocol.localFrameDigest, undefined);
  // The two-field comparison the HTTP-only path uses still accepts it.
  assertSameProtocol(protocol, { protocolVersion: 11, contractDigest: protocol.contractDigest }, 'http-only');
  // The local pairing comparison refuses it, explicitly naming the missing fields.
  assert.throws(() => assertSameLocalPairing(protocol, protocol, 'local'),
    /本机 IPC 配对字段不完整：实际缺 localIpcVersion，实际缺 localFrameDigest/);
});

test('the App Device manifest must state the frame pairing; a two-field manifest is refused at packaging', async t => {
  const f = await newMacFixture(t);
  // A manifest that carries only the public pair is what an older App-device build would ship.
  await f.writeManifest({ ...f.manifest,
    device_protocol: { protocol_version: 11, contract_digest: f.manifest.device_protocol.contract_digest } });
  await assert.rejects(validateMacNativeArtifacts(f.manifestPath, 'arm64'), /缺少本机 IPC 版本/);
  // Present but divergent from the source contract: refused with both sides named.
  await f.writeManifest({ ...f.manifest,
    device_protocol: { ...f.manifest.device_protocol, local_ipc_version: 4 } });
  const source = { protocolVersion: 11, contractDigest: f.manifest.device_protocol.contract_digest,
    localIpcVersion: 3, localFrameDigest: f.manifest.device_protocol.local_frame_digest };
  const native = await validateMacNativeArtifacts(f.manifestPath, 'arm64');
  assert.throws(() => assertSameLocalPairing(native.expectedProtocol, source, '本机'),
    /localIpcVersion 实际 4 预期 3/);
});

test('the HTTP-only validation entry still accepts a two-field Rust artifact manifest', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-artifacts-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  await fs.mkdir(bin);
  const bytes = Buffer.alloc(128);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
  bytes.writeUInt16LE(3, 16); bytes.writeUInt16LE(62, 18); bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(0x400078n, 24); bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52); bytes.writeUInt16LE(56, 54); bytes.writeUInt16LE(1, 56);
  bytes.writeUInt32LE(1, 64); bytes.writeUInt32LE(5, 68);
  bytes.writeBigUInt64LE(0x400000n, 80); bytes.writeBigUInt64LE(0x400000n, 88);
  bytes.writeBigUInt64LE(128n, 96); bytes.writeBigUInt64LE(128n, 104); bytes.writeBigUInt64LE(4096n, 112);
  bytes[127] = 1;
  const file = path.join(bin, 'anywhere-device');
  await fs.writeFile(file, bytes, { mode: 0o755 });
  const manifest = { schema_version: 1, platform: 'linux', arch: 'x64',
    device: { path: 'bin/anywhere-device', version: '0.1.0', sha256: await sha256(file) },
    device_protocol: { protocol_version: 11, contract_digest: 'a'.repeat(64) } };
  await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
  const result = await validateNativeEngineArtifacts(path.join(directory, 'manifest.json'),
    { platform: 'linux', arch: 'x64', kinds: ['device'] });
  assert.equal(result.expectedProtocol.localIpcVersion, undefined);
  // The App entry requires the pairing: the same manifest, read as a local device, is refused.
  await assert.rejects(readNativeEngineArtifacts(path.join(directory, 'manifest.json'),
    { platform: 'linux', arch: 'x64', kinds: ['device'], requireLocalPairing: true }), /缺少本机 IPC 版本/);
});
