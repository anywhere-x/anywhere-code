import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { protocolContractsPath, protocolManifestPath, sha256 } from '../scripts/device-artifact-common.mjs';
import { DEVICE_PROTOCOL_VERSION } from '@anywhere-x/device-protocol';
import { prepareProductionInstall } from '../scripts/production-lock.mjs';
import { readEngineSource, readNativeEngineArtifacts, readPackagedEngineProtocol, releaseEngineManifest } from '../scripts/remote-device-runtime-engine.mjs';
import { buildRustDeviceRuntime, resourceDirectory as rustDeviceResourceDirectory } from '../scripts/rust-device-runtime-artifact.mjs';

// The Rust Engine and Device come from the npm platform packages installed under backend/node_modules. These
// tests cover the reader that takes them from there, the pairing of the packaged SDK with what the App ships,
// the production lock that keeps SDK entries on the registry, and the per-entry packaging CLI. Nothing here
// reads a source tree or runs a compiler.
const scripts = path.resolve(import.meta.dirname, '../scripts');
// Where this checkout installed the published packages, relative to this test file: the source a sandbox copies
// the protocol package from, so it compares against the published version and never a fixture number.
const installedModules = path.resolve(import.meta.dirname, '../node_modules');

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');
}
// The protocol version a contracts tree's operations schema declares: the one place it is stated per tree.
const declaredProtocolVersion = documents => documents.operations.$defs.identity_handshake.properties.protocol_version.const;
// Write a contracts directory whose schema documents declare their protocol version, and optionally the
// private stdio frame contract declaring that same version with the fixture's frame version, so a tree is
// always self-consistent. `local` defaults to the frame pairing: every fixture here is a local (App-shipped)
// artifact unless it says otherwise.
async function writeContracts(directory, { documents = engineContracts, local = false } = {}) {
  for (const [name, file] of Object.entries(contractFiles)) await writeJson(path.join(directory, file), documents[name]);
  if (local) await writeJson(path.join(directory, 'device-local-frame.schema.json'), frameContractFor(documents));
}
/** The frame schema of a contracts tree: its protocol version, and the fixture's frame version. */
const frameContractFor = documents => ({ 'x-local-binding': { ipc_version: fixtureIpcVersion, protocol_version: declaredProtocolVersion(documents) },
  $defs: { local_ready: { properties: { ipc_version: { const: fixtureIpcVersion } } } } });

const contractFiles = {
  authorization: 'device-authorization.schema.json',
  operations: 'device-operations.schema.json',
  identity: 'deployment-identity.schema.json',
};
// The protocol is identified by two versions, and a contract that changes raises its version (DV-26): so the
// fixture states the version through the schema document that owns it, never through a digest of anything.
// The platform packages a release ships must speak the protocol this build declares, so the default fixture
// is THAT protocol (its version read from the published package, not restated); `previousProtocol` below is
// another one, for everything that must be refused.
const fixtureProtocolVersion = DEVICE_PROTOCOL_VERSION;
const fixtureIpcVersion = 3;
const engineContracts = {
  authorization: { type: 'object', properties: { '2': { enum: ['二', '一'] }, '10': { type: 'number', minimum: 0.25 } } },
  operations: { $defs: { identity_handshake: { type: 'object', properties: { protocol_version: { const: fixtureProtocolVersion } } } } },
  identity: { title: 'Fixture deployment identity', type: 'object', properties: { device_id: { type: 'string' } } },
};
// A contract tree of ANOTHER protocol: its operations schema declares the next protocol version.
const previousContracts = { ...engineContracts, operations: { $defs: { identity_handshake: { type: 'object',
  properties: { protocol_version: { const: fixtureProtocolVersion + 1 } } } } } };
/** The identity of this fixture's protocol, in the shared module's spelling. */
const fixtureProtocol = { protocol_version: fixtureProtocolVersion, local_ipc_version: fixtureIpcVersion };
/** Another protocol: the same frame version, another protocol version. */
const previousProtocol = { protocol_version: fixtureProtocolVersion + 1, local_ipc_version: fixtureIpcVersion };
const protocolManifest = ({ protocol_version, local_ipc_version }, { local = true } = {}) => ({
  protocol_version, ...(local ? { local_ipc_version } : {}),
});

/**
 * Copy one installed package and its whole dependency closure from `from` into `to`, each to where npm
 * installed it under `from` (hoisted or nested), reading the dependency names from each package's own
 * manifest rather than from a list kept here.
 */
async function installPackageClosure(from, to, name) {
  const installed = [];
  const visit = async (packageName, parentDirectory) => {
    let directory = path.join(parentDirectory, 'node_modules', packageName);
    if (!await fs.lstat(path.join(directory, 'package.json')).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) {
      // npm may have hoisted it to an ancestor: resolve it the way Node would from the parent package.
      directory = path.dirname(createRequire(path.join(parentDirectory, 'package.json')).resolve(`${packageName}/package.json`));
    }
    if (installed.includes(directory)) return;
    installed.push(directory);
    const target = path.join(to, path.relative(from, directory));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.cp(directory, target, { recursive: true, dereference: true });
    const manifest = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) await visit(dependency, directory);
  };
  await visit(name, path.join(from, '..'));
}

// A Linux x64 executable the producers' own ELF checks accept: the header, a program header table, and a
// PT_LOAD segment with PF_X that holds the entry point. `marker` only changes bytes the checks never read,
// so two Devices can share one protocol and still be different builds by SHA-256.
function linuxElf(marker = '') {
  const bytes = Buffer.alloc(128 + Buffer.byteLength(marker));
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
  bytes.writeUInt16LE(3, 16); bytes.writeUInt16LE(62, 18); bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(0x400078n, 24); bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52); bytes.writeUInt16LE(56, 54); bytes.writeUInt16LE(1, 56);
  bytes.writeUInt32LE(1, 64); bytes.writeUInt32LE(5, 68);
  bytes.writeBigUInt64LE(0x400000n, 80); bytes.writeBigUInt64LE(0x400000n, 88);
  bytes.writeBigUInt64LE(128n, 96); bytes.writeBigUInt64LE(128n, 104); bytes.writeBigUInt64LE(4096n, 112);
  bytes.write(marker, 128, 'utf8');
  return bytes;
}

// The executable of the host platform, as an opaque file: readEngineSource hashes it and checks it is an
// ordinary executable, and never parses the binary's own header (the platform package's producer did that).
function machExecutable() {
  const bytes = Buffer.alloc(56);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
  [2, 1, 24].forEach((value, i) => bytes.writeUInt32LE(value, 12 + i * 4));
  [0x32, 24, 1].forEach((value, i) => bytes.writeUInt32LE(value, 32 + i * 4));
  return bytes;
}
function hostExecutableBytes() {
  return platform === 'darwin' ? machExecutable() : platform === 'linux' ? linuxElf() : Buffer.from('MZ fixture');
}
const platform = process.platform;
const arch = process.arch;

/**
 * A product checkout whose backend/node_modules holds the two platform packages for this host, laid out the way
 * the packages are published (bin/<executable>, manifest.json, package.json), plus the engine entry package.
 */
async function productWithPlatformPackages(t, { engine = {}, device = {} } = {}) {
  const product = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-engine-source-')));
  t.after(() => fs.rm(product, { recursive: true, force: true }));
  const scope = path.join(product, 'backend', 'node_modules', '@anywhere-x');
  const suffix = platform === 'win32' ? '.exe' : '';
  const protocol = { ...fixtureProtocol };
  const publish = async (role, entryPackage, edit = {}) => {
    const name = `@anywhere-x/${entryPackage}-${platform}-${arch}`;
    const directory = path.join(scope, `${entryPackage}-${platform}-${arch}`);
    const entry = `bin/anywhere-${role}${suffix}`;
    await fs.mkdir(path.join(directory, 'bin'), { recursive: true });
    // Distinct bytes per role so that swapping the two packages, or mixing builds, is observable.
    const bytes = Buffer.from(hostExecutableBytes());
    bytes[bytes.length - 2] = role === 'engine' ? 0x11 : 0x5a;
    await fs.writeFile(path.join(directory, entry), edit.bytes ?? bytes, { mode: 0o755 });
    const declared = { path: entry, version: '0.1.0', sha256: createHash('sha256').update(bytes).digest('hex'), ...(edit.declared ?? {}) };
    const manifest = { schema_version: 1, platform, arch, [role]: declared, ...(role === 'device' ? { device_protocol: protocol } : {}), ...(edit.manifest ?? {}) };
    await writeJson(path.join(directory, 'package.json'), { name, version: '0.1.0', os: [platform], cpu: [arch], ...(edit.pkg ?? {}) });
    if (!edit.omitManifest) await writeJson(path.join(directory, 'manifest.json'), manifest);
    return { name, directory, entry, manifest, file: path.join(directory, entry) };
  };
  const enginePackage = await publish('engine', 'engine', engine);
  const devicePackage = await publish('device', 'device', device);
  await fs.writeFile(path.join(product, 'backend', 'package.json'), '{ "name": "fixture", "private": true }\n');
  // The engine entry package's resolver, as the engine repository publishes it: resolves the platform package
  // from its own location, checks the manifest against the target and the executable against its digest.
  await fs.mkdir(path.join(scope, 'engine'), { recursive: true });
  await writeJson(path.join(scope, 'engine', 'package.json'), { name: '@anywhere-x/engine', type: 'module', exports: { '.': './index.js' } });
  await fs.writeFile(path.join(scope, 'engine', 'index.js'), ENGINE_ENTRY_RESOLVER);
  return { product, scope, protocol, enginePackage, devicePackage };
}

// Kept in step with packages/engine/src/index.js of the engine repository (the digest and manifest rules the
// product relies on); written out here so this suite needs no installed engine package.
const ENGINE_ENTRY_RESOLVER = [
  "import { createHash } from 'node:crypto';",
  "import { readFile } from 'node:fs/promises';",
  "import { createRequire } from 'node:module';",
  "import { dirname, join } from 'node:path';",
  'const require = createRequire(import.meta.url);',
  'export async function engineExecutable({ platform = process.platform, arch = process.arch } = {}) {',
  '  const name = `@anywhere-x/engine-${platform}-${arch}`;',
  '  let manifestPath;',
  "  try { manifestPath = require.resolve(`\${name}/manifest.json`); }",
  '  catch (error) { throw Object.assign(new Error(`Missing \${name}. Install the engine platform package for \${platform}/\${arch}.`), { cause: error, code: \'ERR_ENGINE_PLATFORM_PACKAGE_MISSING\' }); }',
  "  const entry = platform === 'win32' ? 'bin/anywhere-engine.exe' : 'bin/anywhere-engine';",
  '  let facts;',
  "  try { facts = JSON.parse(await readFile(manifestPath, 'utf8')); }",
  '  catch (error) { throw Object.assign(new Error(`Invalid \${name}: its manifest cannot be read.`), { cause: error, code: \'ERR_ENGINE_PLATFORM_PACKAGE_INVALID\' }); }',
  '  if (facts?.schema_version !== 1 || facts.platform !== platform || facts.arch !== arch || facts.engine?.path !== entry || !/^[0-9a-f]{64}$/u.test(facts.engine?.sha256 ?? \'\')) {',
  '    throw Object.assign(new Error(`Invalid \${name}: its manifest does not describe \${platform}/\${arch}.`), { code: \'ERR_ENGINE_PLATFORM_PACKAGE_INVALID\' });',
  '  }',
  '  const executable = join(dirname(manifestPath), entry);',
  "  let bytes;",
  '  try { bytes = await readFile(executable); }',
  '  catch (error) { throw Object.assign(new Error(`Invalid \${name}: the executable it names cannot be read.`), { cause: error, code: \'ERR_ENGINE_PLATFORM_PACKAGE_INVALID\' }); }',
  "  if (createHash('sha256').update(bytes).digest('hex') !== facts.engine.sha256) {",
  '    throw Object.assign(new Error(`Invalid \${name}: the executable does not match the digest in its manifest.`), { code: \'ERR_ENGINE_PLATFORM_PACKAGE_INVALID\' });',
  '  }',
  '  return executable;',
  '}',
  '',
].join('\n');

// A real rust-device-runtime package built from ELF fixture bytes, for the desktop CLI checks.
// `protocol` builds a package for ANOTHER protocol (another protocol version), which is what makes it foreign.
async function rustPackageFixture(directory, { tamper = false, protocol, marker } = {}) {
  const name = tamper ? 'rust-package-tampered' : protocol ? 'rust-package-foreign' : 'rust-package';
  const out = path.join(directory, name);
  await fs.rm(out, { recursive: true, force: true });
  const source = path.join(directory, `${name}-source`);
  await fs.rm(source, { recursive: true, force: true });
  await fs.mkdir(path.join(source, 'bin'), { recursive: true });
  const bytes = linuxElf(marker);
  const executable = path.join(source, 'bin', 'anywhere-device');
  await fs.writeFile(executable, bytes, { mode: 0o755 });
  // The producer's inner manifest declares the SAME protocol the package is built for, so a "foreign" package is
  // self-consistent (its own manifest, archive and protocol agree) and is refused only against this build's protocol.
  const declaredProtocol = protocol ?? fixtureProtocol;
  await writeJson(path.join(source, 'manifest.json'), {
    schema_version: 1, platform: 'linux', arch: 'x64',
    device: { path: 'bin/anywhere-device', version: '0.1.0', sha256: await sha256(executable) },
    device_protocol: { ...declaredProtocol },
  });
  await buildRustDeviceRuntime({ source, out, expectedProtocol: declaredProtocol });
  if (tamper) await fs.appendFile(path.join(out, 'linux-x64-glibc.tar.gz'), Buffer.from([0]));
  return out;
}


test('packaged SDK copies must agree with the native engine and with their own manifests', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-packaged-pairing-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const app = path.join(directory, 'app');
  const expectedProtocol = { ...fixtureProtocol };
  const moduleRoots = [app, path.join(app, 'backend')];
  for (const root of moduleRoots) {
    await writeContracts(path.join(root, protocolContractsPath), { local: true });
    await writeJson(path.join(root, protocolManifestPath), protocolManifest(fixtureProtocol));
  }
  assert.deepEqual(await readPackagedEngineProtocol(app, expectedProtocol), expectedProtocol);
  for (const root of moduleRoots) {
    const published = path.join(root, protocolManifestPath);
    const contracts = path.join(root, protocolContractsPath);
    // A manifest must state what its own schema documents state. One that still claims this protocol while its
    // operations schema declares another version is refused as self-contradictory, before any comparison.
    await writeContracts(contracts, { documents: previousContracts, local: true });
    await assert.rejects(readPackagedEngineProtocol(app, expectedProtocol), /契约声明的协议版本（\d+）与 manifest（\d+）不一致/);
    // Self-consistent, but another protocol: the published SDK does not pair with the engine this App ships.
    await writeJson(published, protocolManifest(previousProtocol));
    await assert.rejects(readPackagedEngineProtocol(app, expectedProtocol), /已发布的 SDK 与内置引擎的设备协议不一致/);
    // The frame contract is cross-checked the same way: manifest and operations schema agree, but the frame
    // schema declares another protocol version.
    await writeContracts(contracts, { local: false });
    await writeJson(published, protocolManifest(fixtureProtocol));
    await writeJson(path.join(contracts, 'device-local-frame.schema.json'),
      { 'x-local-binding': { ipc_version: fixtureIpcVersion, protocol_version: fixtureProtocolVersion + 1 }, $defs: { local_ready: { properties: {} } } });
    await assert.rejects(readPackagedEngineProtocol(app, expectedProtocol), /设备帧契约声明的版本（协议 \d+，IPC \d+）与 manifest（协议 \d+，IPC \d+）不一致/);
    // ... and one that declares another frame version.
    await writeJson(path.join(contracts, 'device-local-frame.schema.json'),
      { 'x-local-binding': { ipc_version: fixtureIpcVersion + 1, protocol_version: fixtureProtocolVersion }, $defs: { local_ready: { properties: {} } } });
    await assert.rejects(readPackagedEngineProtocol(app, expectedProtocol), /设备帧契约声明的版本/);
    // The same protocol version, another frame version, and self-consistent about it (frame schema and
    // manifest agree): still not the protocol this App ships, on the frame version.
    await writeContracts(contracts, { local: true });
    await writeJson(path.join(contracts, 'device-local-frame.schema.json'), { 'x-local-binding': { ipc_version: fixtureIpcVersion + 1, protocol_version: fixtureProtocolVersion },
      $defs: { local_ready: { properties: {} } } });
    await writeJson(published, protocolManifest({ ...fixtureProtocol, local_ipc_version: fixtureIpcVersion + 1 }));
    await assert.rejects(readPackagedEngineProtocol(app, expectedProtocol), /已发布的 SDK 与内置引擎的设备协议不一致.*local_ipc_version 实际 \d+ 预期 \d+/);
    await writeContracts(contracts, { local: true });
    await writeJson(published, protocolManifest(fixtureProtocol));
  }
  assert.deepEqual(await readPackagedEngineProtocol(app, expectedProtocol), expectedProtocol, 'the restored copies pair again');
});

test('registry SDK entries keep their production lock and cannot point back to the checkout', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-production-lock-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const manifest = { name: 'fixture', dependencies: { '@anywhere-x/engine-sdk': '1.0.0' } };
  const key = 'node_modules/@anywhere-x/engine-sdk';
  const pkg = { version: '1.0.0', resolved: 'https://registry.invalid/engine-sdk.tgz', integrity: 'sha512-YQ==' };
  const productLock = { lockfileVersion: 3, packages: {
    '': manifest, [key]: pkg, 'node_modules/dev': { dev: true, version: '1.0.0' },
  } };
  const prepare = () => prepareProductionInstall({ directory, source: directory, manifest, productLock, packed: [] });
  const install = await prepare();
  assert.deepEqual(install.lock, productLock);
  assert.deepEqual([...install.expected.keys()], [key]);
  productLock.packages[key] = { ...pkg, link: true, resolved: '../checkout' };
  await assert.rejects(prepare(), /未打包本地依赖/);
  productLock.packages[key] = { ...pkg, integrity: undefined };
  await assert.rejects(prepare(), /integrity/);
});


// ---- readEngineSource: where a release takes the Rust Engine and Device from ----

test('readEngineSource takes the Engine and Device from the two platform packages and verifies both by digest', async t => {
  const world = await productWithPlatformPackages(t);
  const source = await readEngineSource(world.product);
  assert.equal(path.resolve(source.engine.file), path.resolve(world.enginePackage.file));
  assert.equal(path.resolve(source.device.file), path.resolve(world.devicePackage.file));
  assert.equal(source.engine.sha256, world.enginePackage.manifest.engine.sha256);
  assert.equal(source.device.sha256, world.devicePackage.manifest.device.sha256);
  assert.notEqual(source.engine.sha256, source.device.sha256, 'the two programs are told apart');
  assert.equal(source.engine.version, '0.1.0');
  assert.deepEqual({ ...source.protocol }, fixtureProtocol);
  assert.deepEqual([source.platform, source.arch], [process.platform, process.arch]);
  // The manifest a release writes for the staged pair is exactly what the App reader validates afterwards.
  const staged = path.join(world.product, 'staged');
  await fs.mkdir(path.join(staged, 'bin'), { recursive: true });
  for (const kind of ['engine', 'device']) await fs.copyFile(source[kind].file, path.join(staged, 'bin', `anywhere-${kind}`));
  await writeJson(path.join(staged, 'manifest.json'), releaseEngineManifest(source));
  if (process.platform !== 'win32') {
    // Read as a local (App-shipped) artifact, the reader yields the whole identity the manifest states.
    const native = await readNativeEngineArtifacts(path.join(staged, 'manifest.json'), { platform: process.platform, arch: process.arch });
    assert.deepEqual({ ...native.expectedProtocol }, fixtureProtocol);
  }
});

test('readEngineSource refuses another target: only the host platform packages are installed, so nothing is cross-packaged', async t => {
  const world = await productWithPlatformPackages(t);
  const otherArch = process.arch === 'arm64' ? 'x64' : 'arm64';
  await assert.rejects(readEngineSource(world.product, { arch: otherArch }), /不支持交叉打包/);
  await assert.rejects(readEngineSource(world.product, { platform: process.platform === 'darwin' ? 'linux' : 'darwin' }), /不支持交叉打包/);
});

test('readEngineSource reports a platform package that is not installed, by name', async t => {
  const world = await productWithPlatformPackages(t);
  await fs.rm(world.enginePackage.directory, { recursive: true, force: true });
  // The engine platform package is named, whichever of the two readers refuses first.
  await assert.rejects(readEngineSource(world.product), (error) => {
    assert.match(error.message, new RegExp(`@anywhere-x/engine-${process.platform}-${process.arch}`));
    return true;
  });
});

for (const [label, edit, expected] of [
  ['a package.json that names another platform', { pkg: { os: [process.platform === 'linux' ? 'darwin' : 'linux'], cpu: [process.arch] } }, /的包声明与目标 .* 不符/],
  ['a manifest that describes another architecture', { manifest: { arch: process.arch === 'arm64' ? 'x64' : 'arm64' } }, /的清单与目标 .* 不符/],
  ['a manifest of another schema', { manifest: { schema_version: 2 } }, /的清单与目标 .* 不符/],
  ['an executable that no longer matches its digest', { bytes: Buffer.from('tampered executable bytes') }, /与清单 sha256 不一致/],
  ['a manifest whose entry path is elsewhere', { declared: { path: 'elsewhere/anywhere-engine' } }, /缺少有效的 bin\/anywhere-engine/],
  ['a missing manifest', { omitManifest: true }, /未安装平台包/],
]) {
  test(`readEngineSource refuses ${label}`, async t => {
    const world = await productWithPlatformPackages(t, { engine: edit });
    await assert.rejects(readEngineSource(world.product), expected);
  });
}

test('readEngineSource refuses a Device platform package that does not state the whole protocol this App pairs locally', async t => {
  const refuses = async (edit, pattern) => {
    const world = await productWithPlatformPackages(t, { device: { manifest: edit } });
    await assert.rejects(readEngineSource(world.product), pattern);
  };
  // No identity at all.
  await refuses({ device_protocol: undefined }, /没有声明完整的设备协议身份/);
  // A digest and no versions: nothing is identified by a hash of the contract documents any more.
  await refuses({ device_protocol: { contract_digest: 'a'.repeat(64), local_frame_digest: 'b'.repeat(64) } }, /没有声明完整的设备协议身份/);
  // A protocol version but no frame version, and the reverse: each missing field is named.
  await refuses({ device_protocol: { protocol_version: 1 } }, /没有声明完整的设备协议身份.*local_ipc_version/);
  await refuses({ device_protocol: { local_ipc_version: 1 } }, /没有声明完整的设备协议身份.*protocol_version/);
  // Not whole numbers of 1 or more.
  for (const bad of [0, -1, 1.5, '1', null, Number.NaN]) {
    await refuses({ device_protocol: { protocol_version: bad, local_ipc_version: 1 } }, /没有声明完整的设备协议身份.*protocol_version/);
    await refuses({ device_protocol: { protocol_version: 1, local_ipc_version: bad } }, /没有声明完整的设备协议身份.*local_ipc_version/);
  }
  // Whole and well-formed, but the protocol version this build declares is the published package's
  // (DEVICE_PROTOCOL_VERSION); a Device of another protocol version is refused by name, with both versions stated.
  const other = DEVICE_PROTOCOL_VERSION === 1 ? 2 : 1;
  await refuses({ device_protocol: { protocol_version: other, local_ipc_version: 1 } },
    new RegExp(`声明的 Device 协议版本 v${other} 与本构建的 v${DEVICE_PROTOCOL_VERSION} 不一致`));
  // Negative control for the refusals above: the same shape with this build's versions is accepted, so
  // the refusals were about the versions and not about the fixture.
  const accepted = await productWithPlatformPackages(t, { device: { manifest: { device_protocol: { protocol_version: DEVICE_PROTOCOL_VERSION, local_ipc_version: 1 } } } });
  assert.deepEqual((await readEngineSource(accepted.product)).protocol, { protocol_version: DEVICE_PROTOCOL_VERSION, local_ipc_version: 1 });
});

test('readEngineSource refuses a Device whose package.json does not name the host os/cpu, even though its manifest does', async t => {
  const world = await productWithPlatformPackages(t, { device: { pkg: { cpu: [process.arch === 'arm64' ? 'x64' : 'arm64'] } } });
  await assert.rejects(readEngineSource(world.product), /@anywhere-x\/device-.* 的包声明与目标 .* 不符/);
});

// ---- the packaging entries: what they require, what they refuse, and that none of it runs a compiler ----

for (const entry of ['package-mac.mjs', 'package-windows.mjs']) {
  test(`${entry} takes the Rust Device package and the protocol from the platform packages, and never runs a compiler`, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-rust-package-cli-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const root = path.join(directory, 'checkout');
    const copied = path.join(root, 'desktop', 'scripts');
    await fs.mkdir(copied, { recursive: true });
    // `engine-source-option.mjs` is package-mac.mjs's own argument handling for --engine; it is listed
    // here for both entries, and a file that does not exist for one of them is not copied.
    for (const name of [entry, 'remote-device-runtime-engine.mjs', 'electron-cache.mjs', 'npm-command.mjs',
      'device-artifact-common.mjs', 'rust-device-runtime-artifact.mjs', 'source-workspace.mjs', 'engine-source-option.mjs']) {
      if (!(await fs.stat(path.join(scripts, name)).then(() => true, () => false))) continue;
      await fs.copyFile(path.join(scripts, name), path.join(copied, name));
    }
    // The published protocol package lives under the checkout's desktop/node_modules in a real release, and the
    // scripts import it by name for the protocol version this build declares. Installed here the same way: the
    // real installed package and exactly its own dependency closure, copied from where this checkout installed
    // them (never a fixture number), so the version the scripts compare against is the published one and the
    // sandbox holds nothing a release checkout would not have for these scripts.
    const sandboxModules = path.join(root, 'desktop', 'node_modules');
    await installPackageClosure(installedModules, sandboxModules, '@anywhere-x/device-protocol');
    // The published contracts are what the sandbox must hold: the manifest is there, and it is the published one.
    // (`protocolContractsPath` is relative to an App root, so it already begins with node_modules/.)
    const publishedManifest = JSON.parse(await fs.readFile(path.join(installedModules, '..', protocolManifestPath), 'utf8'));
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(sandboxModules, '..', protocolManifestPath), 'utf8')), publishedManifest);
    // The platform packages this entry reads live under the checkout's backend, exactly as in a real release.
    const world = await productWithPlatformPackages(t);
    await fs.mkdir(path.dirname(path.join(root, 'backend')), { recursive: true });
    await fs.cp(path.join(world.product, 'backend'), path.join(root, 'backend'), { recursive: true });
    // The dependency check a release runs first: a stand-in that records each call, and fails on request.
    const pinCalls = path.join(directory, 'pin-calls.jsonl');
    await fs.mkdir(path.join(root, 'scripts'), { recursive: true });
    await fs.writeFile(path.join(root, 'scripts', 'check-engine-pin.mjs'),
      `import { appendFileSync, existsSync } from 'node:fs';\nappendFileSync(${JSON.stringify(pinCalls)}, 'check\\n');\nif (process.env.FIXTURE_PIN_FAILS) { console.error('FIXTURE_PIN_FAILS: dependency is not a locked registry version'); process.exit(1); }\n`);
    const pinCount = async () => (await fs.readFile(pinCalls, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
    // A compiler that must never be reached stands first on PATH.
    const unused = path.join(directory, 'unused-bin');
    await fs.mkdir(unused);
    const calls = path.join(directory, 'compiler-calls.jsonl');
    for (const tool of ['cargo', 'rustc', 'zig']) {
      await fs.writeFile(path.join(unused, tool), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, ${JSON.stringify(tool)} + '\\n');\nprocess.exit(97);\n`, { mode: 0o755 });
    }
    // Run from another directory to check that default paths are resolved from the checkout.
    const run = (...args) => spawnSync(process.execPath, [path.join(copied, entry), ...args], {
      cwd: directory, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, PATH: `${unused}${path.delimiter}${process.env.PATH}` },
    });
    // Same entry point, with the dependency check made to fail: the release must stop before building anything.
    const runWithFailingPin = (...args) => spawnSync(process.execPath, [path.join(copied, entry), ...args], {
      cwd: directory, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, PATH: `${unused}${path.delimiter}${process.env.PATH}`, FIXTURE_PIN_FAILS: '1' },
    });
    const check = '--check-rust-device-runtime';
    const explicit = '--rust-device-runtime-dir';
    const help = run('--help');
    assert.equal(help.status, 0, help.stderr);
    assert.ok(help.stdout.includes(check), help.stdout);
    assert.ok(help.stdout.includes(explicit), help.stdout);
    assert.match(help.stdout, /平台包/);
    for (const flag of ['--check-remote-device-runtime', '--remote-device-runtime-dir', ...(entry === 'package-mac.mjs' ? ['--engine-artifacts'] : [])]) {
      assert.ok(!help.stdout.includes(flag));
      const retired = run(flag, directory);
      assert.notEqual(retired.status, 0);
      assert.match(retired.stderr, /未知参数|未知或缺少参数|Unknown (?:or missing )?Windows package argument/);
    }
    if (entry === 'package-mac.mjs') {
      // Cross-packaging is gone with the source build: --arch is refused by name, with the reason.
      const cross = run('--arch', process.arch === 'arm64' ? 'x64' : 'arm64');
      assert.notEqual(cross.status, 0);
      assert.match(cross.stderr, /--arch 已不再支持/);
    }
    const missingValue = run(explicit, check);
    assert.equal(missingValue.status, 1);
    assert.ok(missingValue.stderr.includes(explicit));

    // The default directory holds no package yet: refused, and the way out is named.
    const defaultRustDirectory = path.join(root, 'release', rustDeviceResourceDirectory);
    const absent = run(check);
    assert.equal(absent.status, 1, absent.stdout);
    assert.ok(absent.stderr.includes(defaultRustDirectory), absent.stderr);
    assert.match(absent.stderr, /--rust-device-runtime-dir/);

    // A named package that matches this build's protocol passes; a tampered or foreign one is refused.
    const rustPackage = await rustPackageFixture(directory);
    const override = run(check, explicit, path.relative(directory, rustPackage));
    assert.equal(override.status, 0, override.stderr);
    assert.match(override.stdout, /Rust Device 安装包校验通过/);
    const tampered = run(check, explicit, await rustPackageFixture(directory, { tamper: true }));
    assert.equal(tampered.status, 1, tampered.stdout);
    assert.match(tampered.stderr, /SHA-256/);
    const foreign = run(check, explicit, await rustPackageFixture(directory, { protocol: previousProtocol }));
    assert.equal(foreign.status, 1, foreign.stdout);
    assert.match(foreign.stderr, /does not match the engine/);

    const nonMacHost = entry === 'package-mac.mjs' && process.platform !== 'darwin';
    if (entry === 'package-mac.mjs' && !nonMacHost) {
      // A release first checks that the @anywhere-x dependencies are exact, locked and registry-resolved. When that
      // check fails the release stops at once: nothing is staged, installed or built.
      const pinBefore = await pinCount();
      const badDependencies = runWithFailingPin('--out', path.join(directory, 'never-built-bad-deps'));
      assert.equal(badDependencies.status, 1, badDependencies.stdout);
      assert.match(`${badDependencies.stdout}\n${badDependencies.stderr}`, /FIXTURE_PIN_FAILS/);
      assert.doesNotMatch(badDependencies.stdout, /→ npm |→ codesign|→ tsc/);
      assert.equal(await pinCount(), pinBefore + 1, 'the release runs the dependency check');
    }
    // The Windows entry runs the same check after its Linux Device requirement and its native-host guard, so on a
    // macOS host a release is refused before the check is reached. That a Windows release runs it is therefore not
    // exercised here; only that a preview does not.

    // The release preflight, before anything is staged or built.
    const output = path.join(directory, 'never-built');
    const releaseWithoutRust = run('--out', output);
    assert.equal(releaseWithoutRust.status, 1, releaseWithoutRust.stdout);
    assert.doesNotMatch(releaseWithoutRust.stdout, /→ npm |→ codesign|→ tsc/);
    if (nonMacHost) {
      assert.match(releaseWithoutRust.stderr, /仅支持在 macOS 上运行/);
      assert.match(run('--check-app').stderr, /仅支持在 macOS 上运行/);
      assert.equal(await pinCount(), 0, 'non-Mac packaging stops before preflight');
    } else if (entry === 'package-mac.mjs') {
      // A macOS release without a package builds the Linux Device from the installed linux platform package;
      // that package is not installed on this macOS host, so the release is refused and says why.
      assert.match(releaseWithoutRust.stderr, /未安装 @anywhere-x\/device-linux-x64 平台包|--rust-device-runtime-dir/);
      // --check-app may omit the package: it is a local test install, never demanded as a release input.
      const beforePreview = await pinCount();
      const previewWithoutRust = run('--check-app');
      assert.doesNotMatch(previewWithoutRust.stderr, /发布包必须携带配对的 Rust Linux x64 Device/);
      assert.equal(await pinCount(), beforePreview, 'a local --check-app install does not run the dependency check');
    } else {
      // Windows keeps the release requirement: a missing package is refused before the native guard.
      assert.match(releaseWithoutRust.stderr, /发布包必须携带配对的 Rust Linux x64 Device/);
      assert.doesNotMatch(releaseWithoutRust.stderr, /Native Windows x64 packaging is required/);
      const beforePreview = await pinCount();
      const preview = run('--acceptance-preview');
      assert.equal(await pinCount(), beforePreview, 'a local --acceptance-preview install does not run the dependency check');
    }
    await assert.rejects(fs.access(output), { code: 'ENOENT' });
    // The native macOS build guard precedes release preflight on other hosts.
    const preflight = run(explicit, path.join(directory, 'no-such-rust-package'));
    assert.equal(preflight.status, 1, preflight.stdout);
    assert.match(preflight.stderr, nonMacHost ? /仅支持在 macOS 上运行/ : /发布包必须携带配对的 Rust Linux x64 Device.*no-such-rust-package 不可用/);
    assert.doesNotMatch(preflight.stdout, /→ npm |→ codesign/);

    await fs.mkdir(path.dirname(defaultRustDirectory), { recursive: true });
    await fs.cp(rustPackage, defaultRustDirectory, { recursive: true });
    const found = run(check);
    assert.equal(found.status, 0, found.stderr);
    assert.ok(found.stdout.includes(defaultRustDirectory), found.stdout);
    assert.match(found.stdout, /Rust Device 安装包校验通过/);
    // Nothing above reached a compiler, and no source tree outside the checkout was consulted.
    await assert.rejects(fs.access(calls), { code: 'ENOENT' });
  });
}
