import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { npmInvocation } from '../scripts/npm-command.mjs';
import { protocolContractsPath, protocolManifestPath, sha256 } from '../scripts/device-artifact-common.mjs';
import { prepareProductionInstall } from '../scripts/production-lock.mjs';
import { declaredEngineRoot, readPackagedEngineProtocol, readWindowsEngineGate } from '../scripts/remote-device-runtime-engine.mjs';
import { buildRustDeviceRuntime, resourceDirectory as rustDeviceResourceDirectory } from '../scripts/rust-device-runtime-artifact.mjs';

// Compute fixture digests with the engine producer's existing implementation.
const requireEngineDependency = createRequire(path.resolve(import.meta.dirname, '../../../anywhere-harness/packages/device-protocol/package.json'));
const { canonicalize } = requireEngineDependency('json-canonicalize');

test('registry SDK dependencies use the sibling native engine, not node_modules', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-registry-engine-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const product = path.join(root, 'product');
  const engine = path.join(root, 'anywhere-harness');
  await fs.mkdir(engine);
  await fs.mkdir(path.join(product, 'backend'), { recursive: true });
  await fs.writeFile(path.join(product, 'backend/package.json'), JSON.stringify({
    dependencies: { '@anywhere-x/sdk-runtime': '0.1.1' },
  }));
  assert.equal(await declaredEngineRoot(product), await fs.realpath(engine));
  for (const value of ['file:../../anywhere-harness/packages/sdk-runtime', 'latest', '^0.1.0']) {
    await fs.writeFile(path.join(product, 'backend/package.json'), JSON.stringify({ dependencies: { '@anywhere-x/sdk-runtime': value } }));
    await assert.rejects(declaredEngineRoot(product), /确切版本/);
  }
});

test('Windows release requires full current Windows x64 Engine evidence', async t => {
  const engine = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-windows-engine-gate-'));
  t.after(() => fs.rm(engine, { recursive: true, force: true }));
  const libRelative = '.agents/skills/develop-harness/scripts/lib.mjs';
  const lib = path.resolve(import.meta.dirname, '../../../anywhere-harness', libRelative);
  const { digest, verificationInputDigest } = await import(pathToFileURL(lib).href);
  await fs.mkdir(path.dirname(path.join(engine, libRelative)), { recursive: true });
  await fs.copyFile(lib, path.join(engine, libRelative));
  await fs.mkdir(path.join(engine, '.harness'));
  await fs.mkdir(path.join(engine, 'semantic'));
  const config = { specs: [], sources: ['device.mjs'], evidence: { global_impact: ['package.json'] } };
  const source = path.join(engine, 'device.mjs');
  const receipt = path.join(engine, '.harness/results.json');
  await fs.writeFile(path.join(engine, 'semantic/config.json'), JSON.stringify(config));
  await fs.writeFile(source, 'export const device = 1;\n');
  const globalDigest = digest(engine, config);
  const inputDigest = verificationInputDigest(engine, config);
  assert.notEqual(globalDigest, inputDigest);
  const gate = {
    outcome: 'pass', platform: 'win32', arch: 'x64', scope: 'rust-and-node',
    digest: inputDigest, end_digest: inputDigest,
  };
  await fs.writeFile(receipt, JSON.stringify(gate));
  assert.deepEqual(await readWindowsEngineGate(engine), { inputDigest, gate, passed: true });
  for (const change of [{ scope: 'rust-workspace' }, { platform: 'linux' }, { arch: 'arm64' },
    { end_digest: globalDigest }, { digest: globalDigest }, { outcome: 'fail' }]) {
    await fs.writeFile(receipt, JSON.stringify({ ...gate, ...change }));
    assert.equal((await readWindowsEngineGate(engine)).passed, false, JSON.stringify(change));
  }
  await fs.writeFile(receipt, JSON.stringify(gate));
  await fs.writeFile(source, 'export const device = 2;\n');
  assert.equal(digest(engine, config), globalDigest);
  assert.equal((await readWindowsEngineGate(engine)).passed, false);
});
const contractFiles = {
  authorization: 'device-authorization.schema.json',
  operations: 'device-operations.schema.json',
  identity: 'deployment-identity.schema.json',
};
const engineContracts = {
  authorization: { type: 'object', properties: { '2': { enum: ['二', '一'] }, '10': { type: 'number', minimum: 0.25 } } },
  operations: { $defs: { identity_handshake: { type: 'object', properties: { protocol_version: { const: 11 } } } } },
  identity: { title: 'Fixture deployment identity', type: 'object', properties: { device_id: { type: 'string' } } },
};
const previousContracts = { ...engineContracts, identity: { ...engineContracts.identity, required: ['device_id'] } };
// The private stdio frame contract. The App starts this Device locally, so the fixture ships the
// frame schema beside the three HTTP contracts; its digest is computed here exactly as the product
// reader computes it (canonical JSON over the whole schema document), never copied from the real tree.
const frameContract = { 'x-local-binding': { ipc_version: 3 }, $defs: { local_ready: { properties: { ipc_version: { const: 3 } } } } };
const fixtureFrame = {
  localIpcVersion: frameContract['x-local-binding'].ipc_version,
  localFrameDigest: createHash('sha256').update(canonicalize(frameContract)).digest('hex'),
};
const protocolFor = contracts => ({ protocolVersion: 11, contractDigest: createHash('sha256').update(canonicalize(contracts)).digest('hex') });
const fixtureProtocol = protocolFor(engineContracts);
const previousProtocol = protocolFor(previousContracts);
// `local` defaults to the frame pairing: every fixture here is a local (App-shipped) artifact unless it
// says otherwise. The public remote archive fixture calls this with `local: false` and stays two-field.
const protocolManifest = ({ protocolVersion, contractDigest }, { local = true } = {}) => ({
  protocol_version: protocolVersion, contract_digest: contractDigest,
  ...(local ? { local_ipc_version: fixtureFrame.localIpcVersion, local_frame_digest: fixtureFrame.localFrameDigest } : {}),
});

async function copyCargoResolver(root) {
  const tools = path.join(root, 'tools');
  await fs.mkdir(tools, { recursive: true });
  await fs.copyFile(path.resolve(import.meta.dirname, '../../tools/find-cargo.mjs'), path.join(tools, 'find-cargo.mjs'));
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');
}

async function writeContracts(directory, { identityDirectory = directory, documents = engineContracts, omit, local = false } = {}) {
  for (const [name, file] of Object.entries(contractFiles)) {
    if (name !== omit) await writeJson(path.join(name === 'identity' ? identityDirectory : directory, file), documents[name]);
  }
  // A local (App-shipped) contract set carries the frame schema; a public-only set does not.
  if (local) await writeJson(path.join(directory, 'device-local-frame.schema.json'), frameContract);
}

test('packaged SDK copies must agree with the native engine and with their own manifests', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-packaged-pairing-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const app = path.join(directory, 'app');
  const expectedProtocol = { ...fixtureProtocol, ...fixtureFrame };
  const moduleRoots = [app, path.join(app, 'backend')];
  for (const root of moduleRoots) {
    await writeContracts(path.join(root, protocolContractsPath), { local: true });
    await writeJson(path.join(root, protocolManifestPath), protocolManifest(fixtureProtocol));
  }
  assert.deepEqual(await readPackagedEngineProtocol(app, expectedProtocol), expectedProtocol);
  for (const root of moduleRoots) {
    const published = path.join(root, protocolManifestPath);
    const contracts = path.join(root, protocolContractsPath);
    await writeContracts(contracts, { documents: previousContracts, local: true });
    await assert.rejects(readPackagedEngineProtocol(app, expectedProtocol), /重算摘要与包内 manifest 不一致/);
    await writeJson(published, protocolManifest(previousProtocol));
    await assert.rejects(readPackagedEngineProtocol(app, expectedProtocol), /已发布的 SDK 与内置引擎的设备协议不一致/);
    await writeContracts(contracts, { local: true });
    await writeJson(published, protocolManifest(fixtureProtocol));
  }
});

test('registry SDK entries keep their production lock and cannot point back to the checkout', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-production-lock-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const manifest = { name: 'fixture', dependencies: { '@anywhere-x/sdk': '1.0.0' } };
  const key = 'node_modules/@anywhere-x/sdk';
  const pkg = { version: '1.0.0', resolved: 'https://registry.invalid/sdk.tgz', integrity: 'sha512-YQ==' };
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

async function macPackaging(t, { sensitive = false, link, checkEngineAssets = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-mac-package-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'product');
  const engine = path.join(directory, 'anywhere-harness');
  const scripts = path.join(root, 'desktop/scripts');
  const arch = process.arch;
  const ts = createRequire(path.resolve(import.meta.dirname, '../package.json')).resolve('typescript/bin/tsc');
  const dist = 'dist/index';
  const manifest = (name, extra = {}) => ({ name, version: '1.0.0', type: 'module', ...extra });
  const write = async (file, content, options) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, options);
  };
  const input = path.join(directory, 'native');
  const native = { schema_version: 1, platform: 'darwin', arch, device_protocol: protocolManifest(fixtureProtocol) };
  const macho = Buffer.alloc(56);
  macho.writeUInt32LE(0xfeedfacf, 0);
  macho.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
  [2, 1, 24].forEach((value, i) => macho.writeUInt32LE(value, 12 + i * 4));
  [0x32, 24, 1].forEach((value, i) => macho.writeUInt32LE(value, 32 + i * 4));
  for (const kind of ['engine', 'device']) {
    const relative = `bin/anywhere-${kind}`;
    await write(path.join(input, relative), macho, { mode: 0o755 });
    native[kind] = { path: relative, version: '1.0.0', sha256: await sha256(path.join(input, relative)) };
  }
  await writeJson(path.join(input, 'manifest.json'), native);
  // package-mac.mjs builds the Device for BOTH the default path and --engine-artifacts from a platform
  // package the engine's real packer produces, so the fixture engine carries the real packer and the
  // stager it imports — not stand-ins. `--engine-artifacts` never builds the macOS pair, so no Cargo runs
  // for it; the Linux Device a release builds goes through the real stager's `--device-only` mode, which
  // reads the workspace from `packages/engine`, so that directory has to exist.
  const engineSource = path.resolve(import.meta.dirname, '../../../anywhere-harness/scripts');
  await fs.mkdir(path.join(engine, 'scripts'), { recursive: true });
  await fs.mkdir(path.join(engine, 'packages/engine'), { recursive: true });
  for (const name of ['pack-device-platform.mjs', 'stage-native-artifacts.mjs']) {
    await fs.copyFile(path.join(engineSource, name), path.join(engine, 'scripts', name));
  }
  await writeContracts(path.join(engine, 'semantic/specs/04-device/contracts'), {
    identityDirectory: path.join(engine, 'semantic/specs/05-sdk/contracts'), local: true,
  });
  // The native platform packer independently checks the producer's protocol manifest.
  await writeJson(path.join(engine, 'packages/device-protocol/contracts/manifest.json'), protocolManifest(fixtureProtocol));
  const prompts = 'packages/engine/crates/engine-runtime/src/prompts';
  const subagentProgress = 'semantic/specs/03-tools/contracts/subagent-progress.json';
  const runtimeInputs = [
    ...['system', 'sub_agent', 'sub_agent_work'].map(name => `${prompts}/${name}.md`),
    'semantic/specs/01-foundation/contracts/journal-types.json',
    'semantic/specs/01-foundation/contracts/background-messages.schema.json',
    subagentProgress,
    ...['device-endpoints', 'admin', 'agent-stream', 'request-config'].map(name => `semantic/specs/05-sdk/contracts/${name}.schema.json`),
  ];
  for (const relative of runtimeInputs) {
    await write(path.join(engine, relative), await fs.readFile(path.join(engineSource, '..', relative)));
  }
  for (const [name, bytes] of Object.entries({ 'index.html': '<!DOCTYPE html><title>Fixture</title>', 'admin.js': 'export {};', 'admin.css': 'body {}' })) {
    await write(path.join(engine, 'packages/admin-console/dist', name), bytes);
  }
  await fs.mkdir(scripts, { recursive: true });
  await fs.cp(path.resolve(import.meta.dirname, '../scripts'), scripts, { recursive: true });
  await copyCargoResolver(root);
  const verifyInstall = !sensitive && !link && !checkEngineAssets;
  // The checkout has stale SDK output but no SDK build scripts. Only the locked registry may supply JS.
  const packages = ['device-protocol', 'sdk', 'sdk-runtime'];
  const frontendPackages = [...packages, 'conversation-data', 'conversation-skeleton'];
  const sdk = path.join(engine, 'packages/sdk-typescript');
  const stale = 'export declare const client: { legacy(): void };\n';
  await write(path.join(sdk, `${dist}.d.ts`), stale);
  await write(path.join(sdk, `${dist}.js`), 'export const client = { legacy() {} };\n');
  const env = { ...process.env, NODE_OPTIONS: '', NODE_PATH: '', NODE_DISABLE_COMPILE_CACHE: '1',
    npm_config_offline: 'true', npm_config_cache: path.join(directory, 'npm-cache') };
  const npm = (cwd, ...args) => {
    const { file, args: argv } = npmInvocation(args);
    const result = spawnSync(file, argv, { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  };
  const lock = cwd => npm(cwd, 'install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund');
  // Seed npm's isolated offline cache with real tarballs, alongside the v3 lock records.
  const registry = path.join(directory, 'registry');
  const locked = {};
  const shared = {};
  if (verifyInstall) {
    const dependency = 'fixture-shared';
    for (const version of ['1.0.0', '1.1.0']) {
      const source = path.join(directory, 'external', version);
      await writeJson(path.join(source, 'package.json'), { name: dependency, version, main: 'index.cjs' });
      await write(path.join(source, 'index.cjs'), `module.exports = '${version}';`);
      npm(source, 'pack', '--pack-destination', source);
      const archive = path.join(source, `${dependency}-${version}.tgz`);
      npm(source, 'cache', 'add', archive);
      shared[version] = { version, resolved: `https://registry.npmjs.org/${dependency}/-/${dependency}-${version}.tgz`,
        integrity: `sha512-${createHash('sha512').update(await fs.readFile(archive)).digest('base64')}` };
    }
  }
  for (const name of frontendPackages) {
    const base = path.join(registry, name);
    const parent = ({ sdk: 'device-protocol', 'sdk-runtime': 'sdk', 'conversation-data': 'sdk', 'conversation-skeleton': 'conversation-data' })[name];
    const dependencies = parent ? { ['@anywhere-x/' + parent]: '1.0.0' } : {};
    if (name === 'sdk' && verifyInstall) dependencies['fixture-shared'] = '^1.0.0';
    await writeJson(path.join(base, 'package.json'), manifest('@anywhere-x/' + name, {
      main: 'dist/index.js', types: 'dist/index.d.ts', dependencies,
    }));
    await write(path.join(base, 'dist/index.js'), name === 'sdk' ? 'export const client = { current() { return "this-round"; } };' : 'export const ready = true;');
    await write(path.join(base, 'dist/index.d.ts'), name === 'sdk' ? 'export declare const client: { current(): string };' : 'export declare const ready: true;');
    if (name === 'device-protocol') {
      await writeContracts(path.join(base, 'contracts'), { local: true });
      await writeJson(path.join(base, 'contracts/manifest.json'), protocolManifest(fixtureProtocol));
    }
    npm(base, 'pack', '--ignore-scripts', '--pack-destination', registry);
    const filename = 'anywhere-' + name + '-1.0.0.tgz';
    const archive = path.join(registry, filename);
    npm(base, 'cache', 'add', archive);
    locked[name] = { version: '1.0.0', dependencies,
      resolved: 'https://registry.invalid/@anywhere-x/' + name + '/-/' + filename,
      integrity: 'sha512-' + createHash('sha512').update(await fs.readFile(archive)).digest('base64') };
  }
  await writeJson(path.join(root, 'shared/local-engine-identity/package.json'), manifest('@anywhere-code/local-engine-identity', { main: 'index.js' }));
  await write(path.join(root, 'shared/local-engine-identity/index.js'), 'export const identity = true;');
  const semver = createRequire(path.resolve(import.meta.dirname, '../package.json')).resolve('semver/package.json');
  await fs.cp(path.dirname(semver), path.join(root, 'shared/semver'), { recursive: true });
  await writeJson(path.join(root, 'shared/electron-get/package.json'), manifest('@electron/get', { main: 'index.js' }));
  await write(path.join(root, 'shared/electron-get/index.js'), 'export function downloadArtifact() { throw Error("unexpected Electron download"); }');
  if (verifyInstall) {
    await writeJson(path.join(root, 'shared/electron-rebuild/package.json'), manifest('@electron/rebuild', { main: 'index.js' }));
    await write(path.join(root, 'shared/electron-rebuild/index.js'), `import assert from 'node:assert/strict';
      import fs from 'node:fs/promises';
      import path from 'node:path';
      import { execFileSync } from 'node:child_process';
      import { createHash } from 'node:crypto';
      import { createRequire } from 'node:module';
      export async function rebuild({ buildPath }) {
        const app = path.dirname(buildPath);
        const installedLocks = [];
        for (const directory of [app, buildPath]) {
          const installed = JSON.parse(await fs.readFile(path.join(directory, 'node_modules/.package-lock.json'), 'utf8'));
          installedLocks.push(Object.entries(installed.packages).sort(([a], [b]) => a.localeCompare(b)));
          const rootRequire = createRequire(path.join(directory, 'package.json'));
          const sdkRequire = createRequire(rootRequire.resolve('@anywhere-x/sdk'));
          assert.equal(rootRequire('fixture-shared'), '1.1.0');
          assert.equal(sdkRequire('fixture-shared'), '1.0.0', 'SDK production dependency drifted');
          const lock = JSON.parse(await fs.readFile(path.join(directory, 'package-lock.json'), 'utf8'));
          for (const name of ${JSON.stringify(packages)}) {
            const entry = 'node_modules/@anywhere-x/' + name;
            const tgz = path.join(${JSON.stringify(registry)}, 'anywhere-' + name + '-1.0.0.tgz');
            assert.equal(lock.packages[entry].resolved, ${JSON.stringify(locked)}[name].resolved);
            const hash = createHash('sha512').update(await fs.readFile(tgz)).digest('base64');
            assert.equal(lock.packages[entry].integrity, 'sha512-' + hash);
            assert.equal((await fs.lstat(path.join(directory, entry))).isDirectory(), true);
            for (const extension of ['js', 'd.ts']) {
              const member = 'dist/index.' + extension;
              assert.deepEqual(await fs.readFile(path.join(directory, entry, member)), execFileSync('tar', ['-xOf', tgz, 'package/' + member]));
            }
          }
        }
        const fingerprint = createHash('sha256').update(JSON.stringify(installedLocks)).digest('hex');
        const tarballs = await fs.readdir(path.join(path.dirname(app), 'local'));
        assert.deepEqual(tarballs, ['anywhere-code-local-engine-identity-1.0.0.tgz']);
        const checked = 'fixture verified both production installs from the same three registry packages ' + fingerprint;
        if (process.env.FIXTURE_LINUX_RELEASE) {
          // The release built its Linux Device in this packaging temporary directory and staged it for the
          // App; this is the last point where both are still on disk. Read both back as the installer
          // would and require them to be the bytes this round's Cargo reported.
          const { createHash } = await import('node:crypto');
          const temporary = path.dirname(app);
          const built = path.join(temporary, 'linux-device-package');
          const staged = path.join(temporary, 'rust-device-runtime');
          const archives = {};
          for (const [label, directory] of [['built', built], ['staged', staged]]) {
            assert.deepEqual((await fs.readdir(directory)).sort(), ['linux-x64-glibc.json', 'linux-x64-glibc.tar.gz'], label);
            const manifest = JSON.parse(await fs.readFile(path.join(directory, 'linux-x64-glibc.json'), 'utf8'));
            const archive = await fs.readFile(path.join(directory, 'linux-x64-glibc.tar.gz'));
            assert.equal(manifest.deviceSha256, process.env.FIXTURE_EXPECTED_DEVICE_SHA, label + ' must carry the Device Cargo built this round');
            assert.equal(manifest.contractDigest, process.env.FIXTURE_EXPECTED_CONTRACT, label + ' must carry the protocol this build declares');
            assert.equal(manifest.sha256, createHash('sha256').update(archive).digest('hex'), label + ' archive digest');
            archives[label] = manifest.sha256;
          }
          assert.equal(archives.staged, archives.built, 'the App resource is the package this run built');
          assert.equal(await fs.access(path.join(temporary, 'sources/product/release')).then(() => true, () => false), false,
            'the stale default package never entered the snapshot');
          throw Error('fixture verified the release Linux Device staged from this Cargo run ' + archives.staged);
        }
        if (!process.env.FIXTURE_ASSEMBLE_APP) throw Error(checked);
        console.log(checked);
      }`);
    await writeJson(path.join(root, 'shared/electron-packager/package.json'), manifest('@electron/packager', { main: 'index.js' }));
    await write(path.join(root, 'shared/electron-packager/index.js'), `import assert from 'node:assert/strict';
      import fs from 'node:fs/promises';
      import path from 'node:path';
      export async function packager({ dir, out, extraResource }) {
        const packed = path.join(out, 'fixture');
        const contents = path.join(packed, 'Anywhere.app/Contents');
        const resources = path.join(contents, 'Resources');
        await fs.mkdir(resources, { recursive: true });
        await fs.cp(dir, path.join(resources, 'app'), { recursive: true });
        assert.deepEqual(extraResource.map(p => path.basename(p)), ['rust-device-runtime']);
        await fs.cp(extraResource[0], path.join(resources, 'rust-device-runtime'), { recursive: true });
        await fs.mkdir(path.join(contents, 'MacOS'));
        await fs.writeFile(path.join(contents, 'MacOS/Anywhere'), '#!/bin/sh\\nexit 0\\n', { mode: 0o755 });
        return [packed];
      }`);
    await write(path.join(root, 'desktop/test/check-mac-launch.cjs'), `console.log('fixture reached launch after installed resource validation');`);
  }
  const zip = path.join(directory, 'electron-fixture.zip');
  await write(zip, 'Electron fixture used only for checksum verification');
  const electron = path.join(root, 'shared/electron');
  await writeJson(path.join(electron, 'package.json'), { name: 'electron', version: '44.4.4' });
  await writeJson(path.join(electron, 'checksums.json'), { [`electron-v44.4.4-darwin-${arch}.zip`]: await sha256(zip) });
  npm(electron, 'pack', '--ignore-scripts', '--pack-destination', path.join(root, 'shared'));
  await write(path.join(root, 'contracts/current.d.ts'), 'export type CurrentResult = string;');
  await fs.mkdir(path.join(root, 'backend/builtin-skills'), { recursive: true });
  await fs.mkdir(path.join(root, 'backend/builtin-subagents'), { recursive: true });
  for (const image of ['logo_dark.png', 'app-icon.png']) await write(path.join(root, 'frontend/public/branding', image), 'fixture');
  for (const name of ['desktop', 'backend', 'frontend']) {
    const base = path.join(root, name);
    const dependencies = {};
    if (name !== 'frontend') dependencies['@anywhere-code/local-engine-identity'] = 'file:../shared/local-engine-identity';
    const devDependencies = name === 'desktop' ? { electron: 'file:../shared/electron-44.4.4.tgz', '@electron/get': 'file:../shared/electron-get', semver: 'file:../shared/semver' } : {};
    if (verifyInstall && name === 'desktop') {
      devDependencies['@electron/rebuild'] = 'file:../shared/electron-rebuild';
      devDependencies['@electron/packager'] = 'file:../shared/electron-packager';
    }
    const product = manifest(name, { dependencies, devDependencies, scripts: {
      build: `${JSON.stringify(process.execPath)} ${JSON.stringify(ts)} --module nodenext --strict --outDir dist main.ts`,
    } });
    await writeJson(path.join(base, 'package.json'), product);
    await write(path.join(base, 'main.ts'), `import { client } from '@anywhere-x/sdk';
      ${name === 'frontend' ? "import { ready as data } from '@anywhere-x/conversation-data'; import { ready as style } from '@anywhere-x/conversation-skeleton'; export const conversation = [data, style];" : ''}
      import type { CurrentResult } from '../contracts/current.js';
      export const evidence: CurrentResult = client.current();`);
    lock(base);
    const lockFile = path.join(base, 'package-lock.json');
    const entries = JSON.parse(await fs.readFile(lockFile, 'utf8'));
    entries.packages[''].dependencies ??= {};
    for (const dep of name === 'frontend' ? frontendPackages : packages) {
      const key = '@anywhere-x/' + dep;
      dependencies[key] = entries.packages[''].dependencies[key] = locked[dep].version;
      entries.packages['node_modules/' + key] = locked[dep];
    }
    if (verifyInstall) {
      dependencies['fixture-shared'] = entries.packages[''].dependencies['fixture-shared'] = '1.1.0';
      entries.packages['node_modules/fixture-shared'] = shared['1.1.0'];
      entries.packages['node_modules/@anywhere-x/sdk/node_modules/fixture-shared'] = shared['1.0.0'];
    }
    if (name === 'desktop') product.devDependencies.electron = entries.packages[''].devDependencies.electron = '44.4.4';
    await writeJson(path.join(base, 'package.json'), product);
    await writeJson(lockFile, entries);
    npm(base, 'ci', '--ignore-scripts', '--no-audit', '--no-fund');
  }
  const forbiddenProduct = [
    'frontend/public/config/.env.local',
    'frontend/public/branding/signing.p12',
    'backend/builtin-skills/fixture/.npmrc',
    'backend/builtin-skills/fixture/signing.mobileprovision',
  ];
  const forbiddenSdk = 'packages/sdk-typescript/nested/.env.production.local';
  if (sensitive) {
    for (const relative of forbiddenProduct) await write(path.join(root, relative), 'synthetic fixture only');
    await write(path.join(engine, forbiddenSdk), 'synthetic fixture only');
    await write(path.join(root, 'backend/builtin-skills/fixture/SKILL.md'), 'pending local skill change');
    await write(path.join(root, 'frontend/public/branding/pending.svg'), '<svg/>');
  }
  if (link) {
    const assets = path.join(root, 'backend/builtin-skills');
    await write(path.join(directory, 'outside.md'), 'outside the product');
    await write(path.join(assets, 'inside.md'), 'inside the product');
    await fs.symlink(link === 'outside' ? '../../../outside.md' : 'inside.md', path.join(assets, 'asset.md'));
  }
  const command = path.join(directory, 'bin/codesign');
  await write(command, `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { dirname, join } = require('node:path');
const { existsSync, readFileSync, readlinkSync, appendFileSync } = require('node:fs');
if (process.argv[2] !== '--force' || process.argv[3] !== '--sign') process.exit(0);
const app = dirname(dirname(dirname(process.argv.at(-1))));
if (process.env.FIXTURE_TAMPER_TARBALL) {
  appendFileSync(join(dirname(app), 'local', 'anywhere-code-local-engine-identity-1.0.0.tgz'), 'fixture alteration');
  process.exit(0);
}
const snapshot = join(dirname(app), 'sources');
if (${sensitive}) {
  for (const relative of ${JSON.stringify(forbiddenProduct)}) {
    if (existsSync(join(snapshot, 'product', relative))) throw Error('copied private product file: ' + relative);
  }
  if (existsSync(join(snapshot, 'anywhere-harness', ${JSON.stringify(forbiddenSdk)}))) throw Error('copied private SDK file');
  const skill = join(app, 'backend/builtin-skills/fixture');
  if (existsSync(join(skill, '.npmrc')) || existsSync(join(skill, 'signing.mobileprovision'))) throw Error('shipped private skill file');
  readFileSync(join(skill, 'SKILL.md'));
  readFileSync(join(snapshot, 'product/frontend/public/branding/pending.svg'));
}
if (${Boolean(link)}) console.error('staged source link: ' + readlinkSync(join(snapshot, 'product/backend/builtin-skills/asset.md')));
for (const name of ['desktop', 'backend', 'frontend']) {
  const build = readFileSync(join(app, name, 'dist/main.js'), 'utf8');
  if (!build.includes('client.current()')) throw Error('missing compiled consumer ' + name);
}
for (const name of ${JSON.stringify(packages)}) {
  const file = join(${JSON.stringify(registry)}, 'anywhere-' + name + '-1.0.0.tgz');
  const entry = extension => execFileSync('tar', ['-xOf', file, 'package/dist/index.' + extension], { encoding: 'utf8' });
  if (!entry('js').includes(name === 'sdk' ? 'this-round' : 'ready') ||
      !entry('d.ts').includes(name === 'sdk' ? 'current()' : 'ready')) throw Error('stale tarball ' + name);
}
if (!${verifyInstall}) {
  console.error('fixture stopped after verifying all three registry packages');
  process.exit(32);
}
`, { mode: 0o755 });
  const packageTmp = path.join(await fs.realpath(directory), 'package-tmp');
  await fs.mkdir(packageTmp);
  const shimDir = path.dirname(command);
  if (verifyInstall) {
    // A release without --rust-device-runtime-dir builds the Linux Device itself. Only the compiler and the
    // Zig driver stand in: the locked Cargo arguments, the engine's real `stage-native-artifacts.mjs
    // --device-only`, the shared package builder and the stager all run for real. Cargo writes the bytes
    // this round is supposed to ship, and records what was already true when it was asked to build.
    const cargoLog = path.join(directory, 'cargo-calls.jsonl');
    const thisRound = linuxElf('built by this Cargo run');
    await write(path.join(shimDir, 'cargo'), `#!${process.execPath}
      const fs = require('node:fs');
      const path = require('node:path');
      const assert = require('node:assert/strict');
      const args = process.argv.slice(2);
      const record = { args, tag: process.env.FIXTURE_RUN_TAG ?? '', cwd: process.cwd() };
      // cc-rs reads CC_<target> / AR_<target> with the Cargo triple spelled as-is (hyphens) first.
      for (const name of ['CARGO_TARGET_DIR', 'CC_x86_64-unknown-linux-gnu', 'AR_x86_64-unknown-linux-gnu',
        'CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER', 'RUSTUP_AUTO_INSTALL']) record[name] = process.env[name];
      try {
        if (args[0] === '--version') {
          assert.deepEqual(args, ['--version']);
          assert.equal(process.env.RUSTUP_AUTO_INSTALL, '0');
          record.kind = 'probe';
          console.log('cargo 1.99.0');
        } else if (args[0] === 'metadata') {
          assert.deepEqual(args, ['metadata', '--no-deps', '--locked', '--offline', '--format-version=1']);
          record.kind = 'metadata';
          console.log(JSON.stringify({ workspace_members: ['device'], packages: [
            { id: 'device', version: '0.1.0', targets: [{ name: 'anywhere-device', kind: ['bin'] }] }] }));
        } else {
          assert.deepEqual(args, ['build', '--release', '--locked', '--offline', '--target', 'x86_64-unknown-linux-gnu',
            '--bin', 'anywhere-device', '--message-format=json-render-diagnostics']);
          record.kind = 'build';
          // What the packaging had done before it asked for the Linux Device: the macOS pair was built and
          // paired, no product compiler has run yet, and the intermediate build belongs to this run.
          const work = fs.readdirSync(process.env.FIXTURE_PACKAGE_TMP).filter(name => name.startsWith('anywhere-package-'));
          assert.equal(work.length, 1, 'one packaging temporary directory');
          const temporary = path.join(process.env.FIXTURE_PACKAGE_TMP, work[0]);
          record.platformPackagePaired = fs.existsSync(path.join(temporary, 'device-install/node_modules/@anywhere-x'));
          record.untouchedProduct = ['desktop', 'backend', 'frontend'].every(name =>
            !fs.existsSync(path.join(temporary, 'sources/product', name, 'dist')));
          const targetDir = process.env.CARGO_TARGET_DIR;
          const buildDir = process.env.CARGO_BUILD_BUILD_DIR;
          record.targetDir = targetDir;
          record.buildDir = buildDir;
          assert.equal(buildDir, path.join(fs.realpathSync.native(temporary), 'cargo-build', 'x86_64-unknown-linux-gnu'));
          assert.equal(targetDir, path.join(fs.realpathSync.native(temporary), 'cargo-output', 'x86_64-unknown-linux-gnu'));
          assert.equal(process.env.RUSTUP_AUTO_INSTALL, '0');
          record.wrappers = {};
          for (const [name, role] of [['CC_x86_64-unknown-linux-gnu', 'cc'], ['CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER', 'cc'],
            ['AR_x86_64-unknown-linux-gnu', 'ar']]) {
            const file = process.env[name];
            assert.ok(file, name + ' is set for Cargo');
            assert.ok(fs.statSync(file).isFile(), name + ' names a regular file');
            fs.accessSync(file, fs.constants.X_OK);
            record.wrappers[role] = fs.readFileSync(file, 'utf8');
          }
          assert.equal(record['CC_x86_64-unknown-linux-gnu'], record['CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER'], 'cc and linker are one driver');
          const dir = path.join(targetDir, 'x86_64-unknown-linux-gnu/release');
          fs.mkdirSync(dir, { recursive: true });
          const executable = path.join(dir, 'anywhere-device');
          fs.writeFileSync(executable, Buffer.from(${JSON.stringify([...thisRound])}), { mode: 0o755 });
          console.log(JSON.stringify({ reason: 'compiler-artifact', target: { name: 'anywhere-device', kind: ['bin'] }, executable }));
        }
      } catch (error) {
        record.error = error.message;
        fs.appendFileSync(${JSON.stringify(cargoLog)}, JSON.stringify(record) + '\\n');
        console.error('fixture cargo: ' + error.message);
        process.exit(97);
      }
      fs.appendFileSync(${JSON.stringify(cargoLog)}, JSON.stringify(record) + '\\n');
    `, { mode: 0o755 });
    for (const [name, note] of [['zig', 'found on PATH'], ['zig-explicit', 'named by ANYWHERE_ZIG']]) {
      await write(path.join(shimDir, name), `#!${process.execPath}
        require('node:fs').appendFileSync(${JSON.stringify(path.join(directory, 'zig-calls.log'))}, ${JSON.stringify(note)} + ' ' + process.argv.slice(2).join(' ') + '\\n');
        process.exit(98);
      `, { mode: 0o755 });
    }
  }
  if (verifyInstall) await write(path.join(shimDir, 'npm'), `#!/usr/bin/env node
    const { spawnSync } = require('node:child_process');
    const { readFileSync, writeFileSync } = require('node:fs');
    const { delimiter, join } = require('node:path');
    const args = process.argv.slice(2);
    const withoutFixture = { ...process.env, PATH: process.env.PATH.split(delimiter).slice(1).join(delimiter) };
    const omitSdkNode = process.env.FIXTURE_DROP_SDK_NODE && args[0] === 'ci' && args.includes('--omit=optional') &&
      process.cwd().endsWith('/app/backend');
    if (omitSdkNode) {
      const filename = join(process.cwd(), 'package-lock.json');
      const lock = JSON.parse(readFileSync(filename, 'utf8'));
      const key = 'node_modules/@anywhere-x/sdk/node_modules/fixture-shared';
      if (!Object.hasOwn(lock.packages, key)) throw Error('fixture could not find the SDK lock node');
      delete lock.packages[key];
      writeFileSync(filename, JSON.stringify(lock));
    }
    const result = spawnSync('npm', args, { env: withoutFixture, stdio: 'inherit' });
    if (omitSdkNode && result.status === 0) console.error('fixture npm ci succeeded with the SDK lock node removed');
    if (result.error) throw result.error;
    process.exit(result.status ?? 1);
  `, { mode: 0o755 });
  if (verifyInstall) {
    for (const name of ['sips', 'iconutil']) await write(path.join(shimDir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await write(path.join(shimDir, 'ditto'), `#!/usr/bin/env node
      const { execFileSync } = require('node:child_process');
      const { rmSync } = require('node:fs');
      const { join } = require('node:path');
      execFileSync('/usr/bin/ditto', process.argv.slice(2));
      if (process.env.FIXTURE_DROP_INSTALLED_RUST) {
        rmSync(join(process.argv.at(-1), 'Contents/Resources/rust-device-runtime'), { recursive: true });
      }`, { mode: 0o755 });
  }
  const outputDir = path.join(directory, 'release-output');
  const cargoLog = path.join(directory, 'cargo-calls.jsonl');
  const cargoCalls = async tag => (await fs.readFile(cargoLog, 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(call => call.tag === tag);
  // Both files of a rust-device-runtime package, as bytes.
  const readPackage = async directory => Object.fromEntries(await Promise.all(['linux-x64-glibc.json', 'linux-x64-glibc.tar.gz']
    .map(async name => [name, await fs.readFile(path.join(directory, name))])));
  async function runPackage({ dropSdkNode = false, tamperTarball = false, assemble = false, dropInstalledRust = false, linuxRelease = false, zig = linuxRelease ? undefined : 'none' } = {}) {
    // A release fails on purpose in this fixture, so it never writes its output directory; `linuxRelease`
    // is the ordinary release that names no package and therefore builds the Linux Device itself. `zig`
    // selects the driver through ANYWHERE_ZIG: a shim name under the fixture's PATH directory, or `none`
    // for a regular file that is not executable. Prebuilt and App-only runs must ignore that invalid override.
    const simulateReleaseFailure = dropSdkNode || tamperTarball || linuxRelease || checkEngineAssets;
    const args = [path.join(scripts, 'package-mac.mjs'), ...(simulateReleaseFailure ? ['--out', outputDir] : ['--check-app']), '--arch', arch,
      '--engine-artifacts', path.join(input, 'manifest.json'), '--electron-zip', zip];
    if (dropSdkNode || tamperTarball || assemble || checkEngineAssets) args.push('--rust-device-runtime-dir', await rustPackageFixture(directory));
    const tag = [dropSdkNode && 'dropSdkNode', tamperTarball && 'tamperTarball', assemble && 'assemble', dropInstalledRust && 'dropInstalledRust',
      linuxRelease && 'linuxRelease'].filter(Boolean).join('+') || 'checkApp';
    let anywhereZig = '';
    if (zig === 'none') {
      anywhereZig = path.join(directory, 'zig-not-executable');
      await fs.writeFile(anywhereZig, 'not a program\n');
    } else if (zig) anywhereZig = path.join(shimDir, zig);
    const result = spawnSync(process.execPath, args, {
      cwd: root, env: { ...env, TMPDIR: packageTmp, PATH: `${shimDir}${path.delimiter}${env.PATH}`,
        ANYWHERE_ZIG: anywhereZig, FIXTURE_PACKAGE_TMP: packageTmp, FIXTURE_RUN_TAG: tag,
        FIXTURE_EXPECTED_DEVICE_SHA: createHash('sha256').update(linuxElf('built by this Cargo run')).digest('hex'),
        FIXTURE_EXPECTED_CONTRACT: fixtureProtocol.contractDigest,
        FIXTURE_DROP_SDK_NODE: dropSdkNode ? '1' : '', FIXTURE_TAMPER_TARBALL: tamperTarball ? '1' : '',
        FIXTURE_ASSEMBLE_APP: assemble ? '1' : '', FIXTURE_DROP_INSTALLED_RUST: dropInstalledRust ? '1' : '',
        FIXTURE_LINUX_RELEASE: linuxRelease ? '1' : '' }, encoding: 'utf8',
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, assemble && !dropInstalledRust ? 0 : 1, result.error?.message ?? output);
    assert.deepEqual(await fs.readdir(packageTmp), []);
    return output;
  }
  const output = await runPackage();
  if (checkEngineAssets) {
    assert.match(output, /fixture stopped after verifying all three registry packages/, output);
    const previous = path.join(outputDir, 'Anywhere-1.0.0-mac-' + arch + '-20261201-120000');
    for (const [name, bytes] of Object.entries({
      'Anywhere.app/Contents/Resources/engine/anywhere-engine': 'existing Engine',
      'Anywhere.dmg': 'existing DMG',
      'Anywhere.zip': 'existing ZIP',
    })) await write(path.join(previous, name), bytes);
    const releaseFiles = async () => {
      const paths = (await fs.readdir(outputDir, { recursive: true })).sort();
      return Object.fromEntries(await Promise.all(paths.map(async relative => {
        const file = path.join(outputDir, relative);
        const stat = await fs.lstat(file);
        return [relative, stat.isDirectory() ? 'directory' : await sha256(file)];
      })));
    };
    const previousRelease = await releaseFiles();
    await t.test('registered asset is a directory', async () => {
      const file = path.join(engine, subagentProgress);
      const saved = await fs.readFile(file);
      await fs.unlink(file);
      await fs.mkdir(file);
      try {
        const rejected = await runPackage();
        assert.deepEqual(await releaseFiles(), previousRelease);
        assert.match(rejected, /(?:普通文件|regular file)/i, rejected);
        assert.match(rejected, /subagent-progress\.json/, rejected);
        assert.doesNotMatch(rejected, /→ npm|→ hdiutil|打包完成/);
      } finally {
        await fs.rmdir(file);
        await fs.writeFile(file, saved);
      }
    });
    await t.test('registered asset has a symbolic-link parent', async () => {
      const from = path.join(engine, prompts);
      const to = `${from}-relocated`;
      await fs.rename(from, to);
      await fs.symlink(path.basename(to), from, 'dir');
      const rejected = await runPackage();
      assert.deepEqual(await releaseFiles(), previousRelease);
      assert.match(rejected, /(?:符号链接|symbolic link|symlink)/i, rejected);
      assert.match(rejected, /[/\\]prompts(?:[/\\]|\s|$)/, rejected);
      assert.doesNotMatch(rejected, /→ npm|→ hdiutil|打包完成/);
    });
  } else if (link) {
    assert.match(output, /冻结输入禁止符号链接.*builtin-skills\/asset\.md/, output);
    assert.doesNotMatch(output, /→ npm|staged source link/);
  } else if (verifyInstall) {
    const success = /fixture verified both production installs from the same three registry packages ([a-f\d]{64})/;
    assert.match(output, success, output);
    const installed = await runPackage({ assemble: true });
    assert.match(installed, success, installed);
    assert.equal(installed.match(success)[1], output.match(success)[1]);
    assert.equal(installed.match(/随包 Rust Device 资源已核对/g)?.length, 2, installed);
    assert.match(installed, /fixture reached launch after installed resource validation/);
    const dropped = await runPackage({ assemble: true, dropInstalledRust: true });
    assert.equal(dropped.match(/随包 Rust Device 资源已核对/g)?.length, 1, dropped);
    assert.match(dropped, /打包失败：.*rust-device-runtime/);
    assert.doesNotMatch(dropped, /fixture reached launch|已通过启动/);
    const failure = await runPackage({ dropSdkNode: true });
    assert.match(failure, /fixture npm ci succeeded with the SDK lock node removed/, failure);
    assert.match(failure, /生产依赖解析不匹配.*@anywhere-x\/sdk → fixture-shared，预期 .*实际 node_modules\/fixture-shared/, failure);
    assert.doesNotMatch(failure, /为 Electron 重建/);
    const tampered = await runPackage({ tamperTarball: true });
    assert.match(tampered, /本地依赖 tarball 完整性校验失败：@anywhere-code\/local-engine-identity/, tampered);
    assert.doesNotMatch(tampered, /npm ci --omit=dev/);
    await assert.rejects(fs.access(outputDir), { code: 'ENOENT' });

    // The ordinary release names no package. A valid package for the SAME protocol already sits in the
    // default directory: it must be left alone and never shipped, because the release ships what Cargo
    // builds from the current engine sources this round.
    const stale = await rustPackageFixture(directory, { marker: 'stale cached build' });
    const staleDirectory = path.join(root, 'release', rustDeviceResourceDirectory);
    await fs.mkdir(path.dirname(staleDirectory), { recursive: true });
    await fs.cp(stale, staleDirectory, { recursive: true });
    const staleBytes = await readPackage(staleDirectory);
    const thisRound = createHash('sha256').update(linuxElf('built by this Cargo run')).digest('hex');
    assert.notEqual(JSON.parse(staleBytes['linux-x64-glibc.json'].toString()).deviceSha256, thisRound, 'the stale package is another build');
    assert.equal(JSON.parse(staleBytes['linux-x64-glibc.json'].toString()).contractDigest, fixtureProtocol.contractDigest);
    const builtLog = /→ 构建当前引擎源码的 Rust Linux x64 Device（glibc 2\.28）/;
    const readyLog = /→ Rust Linux Device 安装包已就绪（device ([a-f\d]{64})，协议 v11）/;
    const linuxBuilds = [];
    for (const [zig, driver] of [[undefined, path.join(shimDir, 'zig')], ['zig-explicit', path.join(shimDir, 'zig-explicit')]]) {
      const released = await runPackage({ linuxRelease: true, zig });
      assert.match(released, builtLog, released);
      assert.match(released, readyLog, released);
      assert.equal(released.match(readyLog)[1], thisRound, 'the ready package is this round\'s Device');
      assert.match(released, /打包失败：fixture verified the release Linux Device staged from this Cargo run [a-f\d]{64}/, released);
      // The build precedes every product compiler, and the release stops before any DMG is written.
      assert.match(released, /→ npm ci --include=dev/);
      assert.doesNotMatch(released, /发布包必须携带配对的 Rust Linux x64 Device|→ hdiutil|打包完成/, released);
      assert.deepEqual((await fs.readdir(directory)).filter(name => name.startsWith('release-output')), []);
      const calls = await cargoCalls('linuxRelease');
      const [probe, build, metadata] = calls.slice(-3);
      assert.deepEqual([probe.kind, build.kind, metadata.kind], ['probe', 'build', 'metadata'],
        'Cargo is checked before the locked offline build, then the stager reads the workspace');
      assert.equal(probe.cwd, build.cwd);
      assert.equal(probe.RUSTUP_AUTO_INSTALL, '0');
      assert.equal(build.error, undefined, build.error);
      assert.equal(build.platformPackagePaired, true, 'the macOS Device platform package was paired first');
      assert.equal(build.untouchedProduct, true, 'no product compiler had run yet');
      assert.equal(build.cwd, path.join(await fs.realpath(engine), 'packages/engine'), 'Cargo runs in the engine workspace');
      // The Zig driver is wired into Cargo as cc / ar / linker; nothing is linked here, so it never runs.
      assert.ok(build.wrappers.cc.includes('2.28') && build.wrappers.cc.includes(JSON.stringify(driver)), 'the cc wrapper drives the selected Zig for glibc 2.28');
      assert.ok(build.wrappers.ar.includes(JSON.stringify(driver)), 'the ar wrapper drives the selected Zig');
      assert.notEqual(build.wrappers.cc, build.wrappers.ar);
      linuxBuilds.push(build);
    }
    assert.deepEqual(await readPackage(staleDirectory), staleBytes, 'the stale default package is unchanged');
    assert.notEqual(linuxBuilds[0].buildDir, linuxBuilds[1].buildDir, 'each release uses its own intermediate build directory');
    for (const { buildDir, targetDir } of linuxBuilds) {
      for (const dir of [buildDir, targetDir]) await assert.rejects(fs.access(dir), { code: 'ENOENT' });
    }
    assert.notEqual(linuxBuilds[0].targetDir, linuxBuilds[1].targetDir, 'each release has its own Cargo output directory');
    // A package named explicitly is verified and used as is, and a preview omits it: neither builds.
    const otherCalls = (await fs.readFile(cargoLog, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(call => call.tag !== 'linuxRelease');
    assert.deepEqual(otherCalls, [], 'an explicit package or a preview never builds');
    for (const earlier of [output, installed, dropped, failure, tampered]) assert.doesNotMatch(earlier, builtLog, earlier);
    // An unusable ANYWHERE_ZIG is refused before preparing the macOS Device or compiling anything.
    const before = (await cargoCalls('linuxRelease')).length;
    const refused = await runPackage({ linuxRelease: true, zig: 'none' });
    assert.doesNotMatch(refused, readyLog, refused);
    assert.match(refused, /ANYWHERE_ZIG 指向的文件不可执行/, refused);
    assert.doesNotMatch(refused, /从同一份 staging 生成 Device 平台包|→ npm /, refused);
    assert.equal((await cargoCalls('linuxRelease')).length, before, 'no Cargo run for a refused driver');
    assert.deepEqual(await readPackage(staleDirectory), staleBytes);
    assert.doesNotMatch(refused, /发布包必须携带配对的 Rust Linux x64 Device/, refused);
    // Zig is only driven through Cargo; the fake drivers are never executed directly.
    await assert.rejects(fs.access(path.join(directory, 'zig-calls.log')), { code: 'ENOENT' });
  } else {
    assert.match(output, /fixture stopped after verifying all three registry packages/, output);
  }
  assert.equal(await fs.readFile(path.join(sdk, `${dist}.d.ts`), 'utf8'), stale);
  for (const name of ['desktop', 'backend', 'frontend']) await assert.rejects(fs.access(path.join(root, name, 'dist')), { code: 'ENOENT' });
}

if (process.platform === 'darwin') {
  test('macOS packaging compiles against the locked SDK while keeping the checkout unchanged', macPackaging);
  test('macOS packaging excludes local credentials and keeps pending build inputs', t => macPackaging(t, { sensitive: true }));
  test('macOS packaging rejects source symlinks even when relative', async t => {
    await t.test('outside the source root', sub => macPackaging(sub, { link: 'outside' }));
    await t.test('inside the source root', sub => macPackaging(sub, { link: 'inside' }));
  });
  test('macOS packaging rejects invalid runtime assets and preserves prior releases', t => macPackaging(t, { checkEngineAssets: true }));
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

// A real rust-device-runtime package built from ELF fixture bytes, for the desktop CLI checks.
async function rustPackageFixture(directory, { tamper = false, contract, marker } = {}) {
  const name = tamper ? 'rust-package-tampered' : contract ? 'rust-package-foreign' : 'rust-package';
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
  const declaredProtocol = contract ? { protocolVersion: 11, contractDigest: contract } : fixtureProtocol;
  await writeJson(path.join(source, 'manifest.json'), {
    schema_version: 1, platform: 'linux', arch: 'x64',
    device: { path: 'bin/anywhere-device', version: '0.1.0', sha256: await sha256(executable) },
    device_protocol: { protocol_version: 11, contract_digest: declaredProtocol.contractDigest },
  });
  await buildRustDeviceRuntime({ source, out, expectedProtocol: declaredProtocol });
  if (tamper) await fs.appendFile(path.join(out, 'linux-x64-glibc.tar.gz'), Buffer.from([0]));
  return out;
}

test('Rust archive CLI verifies the installed backend contract when present', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-rust-archive-cli-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'product');
  const scripts = path.join(root, 'desktop/scripts');
  await fs.mkdir(scripts, { recursive: true });
  for (const name of ['build-rust-device-runtime.mjs', 'device-artifact-common.mjs',
    'remote-device-runtime-engine.mjs', 'rust-device-runtime-artifact.mjs']) {
    await fs.copyFile(path.resolve(import.meta.dirname, '../scripts', name), path.join(scripts, name));
  }
  const engine = path.join(directory, 'engine');
  await writeContracts(path.join(engine, 'semantic/specs/04-device/contracts'), {
    identityDirectory: path.join(engine, 'semantic/specs/05-sdk/contracts'), local: true,
  });
  const installed = path.join(root, 'backend', protocolContractsPath);
  await writeContracts(installed, { local: true });
  await writeJson(path.join(installed, 'manifest.json'), protocolManifest(fixtureProtocol));
  const rustPackage = await rustPackageFixture(directory);
  const source = `${rustPackage}-source`;
  const run = out => spawnSync(process.execPath, [path.join(scripts, 'build-rust-device-runtime.mjs'),
    '--engine-dir', engine, '--staging-dir', source, '--out', out], { cwd: directory, encoding: 'utf8' });
  const out = path.join(directory, 'out');
  const matched = run(out);
  assert.equal(matched.status, 0, matched.stderr);
  assert.deepEqual((await fs.readdir(out)).sort(), ['linux-x64-glibc.json', 'linux-x64-glibc.tar.gz']);

  await writeContracts(installed, { documents: previousContracts, local: true });
  const rejectedOut = path.join(directory, 'rejected');
  const invalid = run(rejectedOut);
  assert.equal(invalid.status, 1, invalid.stdout);
  assert.match(invalid.stderr, /重算摘要与包内 manifest 不一致/);
  await writeJson(path.join(installed, 'manifest.json'), protocolManifest(previousProtocol));
  const stale = run(rejectedOut);
  assert.equal(stale.status, 1, stale.stdout);
  assert.match(stale.stderr, /后端已安装的 SDK 与引擎源码的设备协议不一致/);
  await assert.rejects(fs.access(rejectedOut), { code: 'ENOENT' });
});

for (const entry of ['package-mac.mjs', 'package-windows.mjs']) {
  test(`${entry} verifies only the Rust Linux Device package against the declared engine`, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-rust-package-cli-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const root = path.join(directory, 'checkout');
    const scripts = path.join(root, 'desktop', 'scripts');
    await fs.mkdir(scripts, { recursive: true });
    for (const name of [entry, 'remote-device-runtime-engine.mjs', 'electron-cache.mjs', 'npm-command.mjs',
      'build-mac-native-artifacts.mjs', 'device-artifact-common.mjs', 'rust-device-runtime-artifact.mjs']) {
      await fs.copyFile(path.resolve(import.meta.dirname, '../scripts', name), path.join(scripts, name));
    }
    await copyCargoResolver(root);
    const engine = path.join(directory, 'anywhere-harness');
    await writeJson(path.join(root, 'backend', 'package.json'), { dependencies: { '@anywhere-x/sdk-runtime': '1.0.0' } });
    await fs.mkdir(path.join(engine, 'packages/sdk-runtime'), { recursive: true });
    await writeContracts(path.join(engine, 'semantic/specs/04-device/contracts'), {
      identityDirectory: path.join(engine, 'semantic/specs/05-sdk/contracts'), local: true,
    });
    // Run from another directory to check that default paths are resolved from the checkout.
    const run = (...args) => spawnSync(process.execPath, [path.join(scripts, entry), ...args], { cwd: directory, encoding: 'utf8', windowsHide: true });
    const check = '--check-rust-device-runtime';
    const explicit = '--rust-device-runtime-dir';
    const help = run('--help');
    assert.equal(help.status, 0, help.stderr);
    assert.ok(help.stdout.includes(check));
    assert.ok(help.stdout.includes(explicit));
    for (const flag of ['--check-remote-device-runtime', '--remote-device-runtime-dir']) {
      assert.ok(!help.stdout.includes(flag));
      const retired = run(flag, directory);
      assert.equal(retired.status, 1, retired.stdout);
      assert.ok(retired.stderr.includes(flag), retired.stderr);
    }
    const missingValue = run(explicit, check);
    assert.equal(missingValue.status, 1);
    assert.ok(missingValue.stderr.includes(explicit));

    const defaultRustDirectory = path.join(root, 'release', rustDeviceResourceDirectory);
    const absent = run(check);
    assert.equal(absent.status, 1, absent.stdout);
    assert.ok(absent.stderr.includes(defaultRustDirectory), absent.stderr);
    assert.match(absent.stderr, /build:rust-device-runtime/);
    // A Cargo that must not be reached stands first on PATH for the runs below.
    const unusedCargo = path.join(directory, 'unused-bin');
    await fs.mkdir(unusedCargo);
    const cargoCalls = path.join(directory, 'cargo-calls.jsonl');
    await fs.writeFile(path.join(unusedCargo, 'cargo'), `#!${process.execPath}
      require('node:fs').appendFileSync(${JSON.stringify(cargoCalls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
      process.exit(97);`, { mode: 0o755 });
    const withCargo = (...args) => spawnSync(process.execPath, [path.join(scripts, entry), ...args], { cwd: directory, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, PATH: `${unusedCargo}${path.delimiter}${process.env.PATH}` } });
    // --check-rust-device-runtime only verifies the default directory (above) or the named one, never a build.
    const namedUnchecked = withCargo(check, explicit, await rustPackageFixture(directory));
    assert.equal(namedUnchecked.status, 0, namedUnchecked.stderr);
    assert.match(namedUnchecked.stdout, /Rust Device 安装包校验通过/);
    await assert.rejects(fs.access(cargoCalls), { code: 'ENOENT' });
    const output = path.join(directory, 'never-built');
    const releaseWithoutRust = withCargo('--out', output);
    assert.equal(releaseWithoutRust.status, 1, releaseWithoutRust.stdout);
    assert.doesNotMatch(releaseWithoutRust.stdout, /→ npm |→ codesign|→ tsc/);
    if (entry === 'package-mac.mjs') {
      // A macOS release builds the Linux Device from the current engine sources itself, so a missing
      // default package is no longer a refusal: off macOS the ordinary release stops at the platform
      // gate instead, before any compiler. (This bare checkout cannot start a build on macOS either.)
      if (process.platform !== 'darwin') assert.match(releaseWithoutRust.stderr, /本打包脚本仅支持在 macOS 上运行/);
      assert.doesNotMatch(releaseWithoutRust.stderr, /发布包必须携带配对的 Rust Linux x64 Device/);
      // --check-app may omit the package: it is never demanded as a release input.
      const previewWithoutRust = withCargo('--check-app');
      assert.doesNotMatch(previewWithoutRust.stderr, /--check-app 指定的 Rust Linux x64 Device 必须可用并配对|发布包必须携带配对的 Rust Linux x64 Device/);
    } else {
      // Windows keeps the release requirement: a missing package is refused before the native guard.
      assert.match(releaseWithoutRust.stderr, /发布包必须携带配对的 Rust Linux x64 Device/);
      assert.match(releaseWithoutRust.stderr, /build:rust-device-runtime/);
      assert.doesNotMatch(releaseWithoutRust.stderr, /Native Windows x64 packaging is required/);
    }
    await assert.rejects(fs.access(output), { code: 'ENOENT' });
    await assert.rejects(fs.access(cargoCalls), { code: 'ENOENT' });
    // An explicit package is still refused first when it is unavailable, on every host.
    const preflight = run(explicit, path.join(directory, 'no-such-rust-package'));
    assert.equal(preflight.status, 1, preflight.stdout);
    assert.match(preflight.stderr, /发布包必须携带配对的 Rust Linux x64 Device.*no-such-rust-package 不可用/);
    assert.doesNotMatch(preflight.stdout, /→ npm |→ codesign/);
    // macOS now names the way out that needs no package at all: drop the argument and build from source.
    if (entry === 'package-mac.mjs') {
      assert.match(preflight.stderr, /请指定配对的预构建包。可以省略 --rust-device-runtime-dir，让打包脚本从当前源码构建。/);
      await assert.rejects(fs.access(cargoCalls), { code: 'ENOENT' });
    }

    const rustPackage = await rustPackageFixture(directory);
    const override = run(check, explicit, path.relative(directory, rustPackage));
    assert.equal(override.status, 0, override.stderr);
    assert.ok(override.stdout.includes(rustPackage), override.stdout);
    assert.match(override.stdout, /Rust Device 安装包校验通过/);
    const tampered = run(check, explicit, await rustPackageFixture(directory, { tamper: true }));
    assert.equal(tampered.status, 1, tampered.stdout);
    assert.match(tampered.stderr, /SHA-256/);
    assert.doesNotMatch(tampered.stdout, /Rust Device 安装包校验通过/);
    const foreign = run(check, explicit, await rustPackageFixture(directory, { contract: 'f'.repeat(64) }));
    assert.equal(foreign.status, 1, foreign.stdout);
    assert.match(foreign.stderr, /does not match the engine|does not match this Anywhere build/);
    assert.doesNotMatch(foreign.stdout, /Rust Device 安装包校验通过/);

    if (entry === 'package-mac.mjs') {
      for (const [directory, reason] of [
        [path.join(root, 'missing'), /missing 不可用/],
        [path.join(path.dirname(rustPackage), 'rust-package-tampered'), /SHA-256/],
        [path.join(path.dirname(rustPackage), 'rust-package-foreign'), /与当前引擎源码的设备协议不一致/],
      ]) {
        const invalid = run('--check-app', explicit, directory);
        assert.equal(invalid.status, 1, invalid.stdout);
        assert.match(invalid.stderr, /--check-app 指定的 Rust Linux x64 Device 必须可用并配对/);
        assert.match(invalid.stderr, /执行本机 App 自检时可以省略 --rust-device-runtime-dir。/);
        assert.match(invalid.stderr, reason);
        assert.doesNotMatch(invalid.stdout, /→ npm |→ codesign|已通过启动/);
      }
    }

    await fs.mkdir(path.dirname(defaultRustDirectory), { recursive: true });
    await fs.cp(rustPackage, defaultRustDirectory, { recursive: true });
    const found = run(check);
    assert.equal(found.status, 0, found.stderr);
    assert.ok(found.stdout.includes(defaultRustDirectory), found.stdout);
    assert.match(found.stdout, /Rust Device 安装包校验通过/);
  });
}
