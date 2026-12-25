import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveLocalPackageDirectory, packLocalProductionPackages } from '../scripts/local-package-deps.mjs';
const execute = promisify(execFile);
import { prepareProductionInstall } from '../scripts/production-lock.mjs';
import { runNpm } from '../scripts/npm-command.mjs';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-production-closure-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  async function pkg(name, dependencies = {}, extra = {}) {
    const directory = path.join(root, name.replace('@anywhere-x/', ''));
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, version: '0.1.0', type: 'module', main: './index.js', exports: { '.': './index.js' }, files: ['index.js'], dependencies, ...extra }));
    await fs.writeFile(path.join(directory, 'index.js'), `export const name = ${JSON.stringify(name)};\n`);
    return { name, directory };
  }
  async function link(from, dependency) {
    const target = path.join(from.directory, 'node_modules', dependency.name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.symlink(dependency.directory, target, 'junction');
  }
  return { root, pkg, link };
}

test('registry locks validate each incoming edge, including transitive and nested SDK versions', async t => {
  const { root } = await fixture(t);
  const sdk = '@anywhere-x/engine-sdk', runtime = '@anywhere-x/engine-runtime';
  const manifest = { name: 'app', dependencies: { [sdk]: '1.0.0', [runtime]: '1.0.0' } };
  const pkg = { version: '1.0.0', resolved: 'https://registry.invalid/pkg.tgz', integrity: 'sha512-YQ==' };
  const sdkKey = 'node_modules/' + sdk, runtimeKey = 'node_modules/' + runtime;
  const packages = { '': manifest, [sdkKey]: pkg, [runtimeKey]: { ...pkg, dependencies: { [sdk]: '^1.0.0' } } };
  const prepare = () => prepareProductionInstall({ directory: root, source: root, manifest,
    productLock: { lockfileVersion: 3, packages }, packed: [] });
  assert.equal((await prepare()).edges.at(-1).target, sdkKey);
  const nested = runtimeKey + '/' + sdkKey;
  packages[nested] = { ...pkg, version: '1.1.0' };
  assert.equal((await prepare()).edges.at(-1).target, nested);
  packages[nested].version = '2.0.0';
  await assert.rejects(prepare(), /缺少满足/);
  delete packages[nested];
  packages[runtimeKey].dependencies = { '@anywhere-x/missing': '*' };
  await assert.rejects(prepare(), /missing/);
  packages[sdkKey] = { ...pkg, version: '1.1.0' };
  await assert.rejects(prepare(), /确切版本/);
});

test('installed modules must have the requested identity even if exports hide the manifest', async t => {
  const f = await fixture(t);
  const parent = await f.pkg('app');
  const sdk = await f.pkg('@anywhere-x/engine-sdk');
  await f.link(parent, sdk);
  assert.equal(resolveLocalPackageDirectory(sdk.name, parent.directory), await fs.realpath(sdk.directory));
  await fs.writeFile(path.join(sdk.directory, 'package.json'), JSON.stringify({ name: 'different' }));
  assert.throws(() => resolveLocalPackageDirectory(sdk.name, parent.directory), /name mismatch/);
});

test('rejects gitignored build output missing from tarballs and accepts an explicit dist files list', async t => {
  const f = await fixture(t);
  const dependency = await f.pkg('@anywhere-x/ignored-build', {}, { main: './dist/index.js', exports: { '.': './dist/index.js' } });
  const manifestPath = path.join(dependency.directory, 'package.json');
  const sourceManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  delete sourceManifest.files;
  await fs.writeFile(manifestPath, JSON.stringify(sourceManifest));
  await fs.mkdir(path.join(dependency.directory, 'dist'));
  await fs.writeFile(path.join(dependency.directory, 'dist/index.js'), 'export const ready = true;');
  await fs.writeFile(path.join(dependency.directory, '.gitignore'), 'dist/\n');
  const consumerManifest = { name: 'ignored-build-consumer', version: '1.0.0', private: true, dependencies: {} };
  await assert.rejects(packLocalProductionPackages([{ ...dependency, manifest: sourceManifest }], path.join(f.root, 'bad-tarballs')), /missing its main entry.*dist\/index.js/);
  assert.deepEqual(consumerManifest.dependencies, {}, 'failed validation does not mutate the consumer manifest');
  sourceManifest.files = ['dist', 'package.json'];
  await fs.writeFile(manifestPath, JSON.stringify(sourceManifest));
  const [packed] = await packLocalProductionPackages([{ ...dependency, manifest: sourceManifest }], path.join(f.root, 'good-tarballs'));
  consumerManifest.dependencies[packed.name] = 'file:' + packed.tarball;
  const app = path.join(f.root, 'app'); await fs.mkdir(app);
  await fs.writeFile(path.join(app, 'package.json'), JSON.stringify(consumerManifest));
  await runNpm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=http://127.0.0.1:1', '--cache', path.join(f.root, 'empty-cache')], { cwd: app, timeout: 60000 });
  await execute(process.execPath, ['--input-type=module', '-e', 'const {ready}=await import("@anywhere-x/ignored-build"); if(!ready)throw new Error("missing export");'], { cwd: app });
});

test('cold product install includes the real shared CJS identity owner without checkout links', async t => {
  const f = await fixture(t);
  const shared = { name: '@anywhere-code/local-engine-identity', directory: path.resolve(import.meta.dirname, '../../shared/local-engine-identity') };
  const sharedManifest = JSON.parse(await fs.readFile(path.join(shared.directory, 'package.json'), 'utf8'));
  const manifest = { name: 'anywhere-cold-identity', version: '1.0.0', private: true, dependencies: {} };
  const [packed] = await packLocalProductionPackages([{ ...shared, manifest: sharedManifest }], path.join(f.root, 'tarballs'));
  manifest.dependencies[packed.name] = 'file:' + packed.tarball;
  const app = path.join(f.root, 'app'); await fs.mkdir(app);
  await fs.writeFile(path.join(app, 'package.json'), JSON.stringify(manifest));
  await runNpm(['install', '--offline', '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=http://127.0.0.1:1', '--cache', path.join(f.root, 'empty-cache')], { cwd: app, timeout: 60000 });
  assert.equal((await fs.lstat(path.join(app, 'node_modules', shared.name))).isSymbolicLink(), false);
  await fs.access(path.join(app, 'node_modules', shared.name, 'index.d.ts'));
  const probe = `
    const assert = require('node:assert/strict');
    const owner = require('@anywhere-code/local-engine-identity');
    const root = require('node:path').join(process.cwd(), 'profile');
    const first = owner.ensureLocalEngineIdentity(root, { initializeNewProfile: true, hasHistoricalData: false });
    const second = owner.ensureLocalEngineIdentity(root, { initializeNewProfile: false, hasHistoricalData: true });
    assert.deepEqual(second, first);
    assert.equal(first.master_key.kid, 'product');
    assert.ok(require.resolve('@anywhere-code/local-engine-identity').startsWith(process.cwd()));
  `;
  await execute(process.execPath, ['-e', probe], { cwd: app, timeout: 15000 });
});
