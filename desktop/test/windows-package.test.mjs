import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { npmInvocation } from '../scripts/npm-command.mjs';
import { protocolManifestPath } from '../scripts/device-artifact-common.mjs';

test('Windows npm uses declared CLI identity and preserves arguments as data', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'windows-npm-command-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const cli=path.join(root,'npm cli.js');await fs.writeFile(cli,'// fixture');
  for(const env of [{npm_execpath:cli,npm_node_execpath:process.execPath},{NPM_EXECPATH:cli,NPM_NODE_EXECPATH:process.execPath}]){
    const argv=['pack','workspace with spaces & 中文','--json'];
    assert.deepEqual(npmInvocation(argv,{platform:'win32',env}),{file:process.execPath,args:[cli,...argv]});
  }
});
test('invalid declared npm metadata fails rather than selecting another program',()=>{
  assert.throws(()=>npmInvocation(['pack'],{platform:'win32',env:{npm_execpath:'missing',npm_node_execpath:process.execPath}}),/npm|CLI/i);
});
test('POSIX npm keeps its existing program and argument contract',()=>{
  assert.deepEqual(npmInvocation(['pack'],{platform:'darwin',env:{}}),{file:'npm',args:['pack']});
});

test('browser manual check accepts CRLF without accepting changed generated content', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-manual-line-endings-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const desktop = path.join(root, 'desktop');
  const browser = path.join(desktop, 'src/browser');
  const scripts = path.join(desktop, 'scripts');
  await fs.mkdir(browser, { recursive: true });
  await fs.mkdir(scripts);
  for (const name of ['script-documentation.ts', 'script-api-manifest.json']) {
    await fs.copyFile(path.resolve(import.meta.dirname, '../src/browser', name), path.join(browser, name));
  }
  await fs.symlink(path.resolve(import.meta.dirname, '../node_modules'), path.join(desktop, 'node_modules'), 'junction');
  const command = path.join(scripts, 'sync-browser-manual.cjs');
  await fs.copyFile(path.resolve(import.meta.dirname, '../scripts/sync-browser-manual.cjs'), command);
  const invoke = flag => spawnSync(process.execPath, [command, flag], { cwd: root, encoding: 'utf8', windowsHide: true });
  const generated = invoke('--write');
  assert.equal(generated.status, 0, generated.stderr);
  const references = path.join(root, 'backend/builtin-skills/browser-guide/references');
  for (const name of ['api.md', 'capabilities.json']) {
    const target = path.join(references, name);
    await fs.writeFile(target, (await fs.readFile(target, 'utf8')).replaceAll('\r\n', '\n').replaceAll('\n', '\r\n'));
  }
  const sameContent = invoke('--check');
  assert.equal(sameContent.status, 0, sameContent.stderr);
  await fs.appendFile(path.join(references, 'api.md'), '\r\nUnexpected stale content\r\n');
  const changedContent = invoke('--check');
  assert.equal(changedContent.status, 1);
  assert.match(changedContent.stderr, /Browser manual is stale: api\.md/);
});

test('Windows icon uses the product artwork with readable small and large PNG frames', async () => {
  const bytes = await fs.readFile(path.resolve(import.meta.dirname, '../../frontend/public/branding/app-icon.ico'));
  assert.equal(bytes.readUInt16LE(0), 0);
  assert.equal(bytes.readUInt16LE(2), 1);
  const count = bytes.readUInt16LE(4);
  const sizes = [];
  for (let i=0; i<count; i++) {
    const entry=6+i*16, size=bytes[entry] || 256;
    sizes.push(size);
    assert.equal(bytes.readUInt16LE(entry+6), 32);
    const length=bytes.readUInt32LE(entry+8), offset=bytes.readUInt32LE(entry+12);
    assert.ok(offset+length<=bytes.length);
    assert.equal(bytes.subarray(offset,offset+8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(offset+16), size);
    assert.equal(bytes.readUInt32BE(offset+20), size);
  }
  assert.ok(sizes.includes(16) && sizes.includes(32) && sizes.includes(48) && sizes.includes(256));
});

test('one Windows package entry exposes preview and offline inputs without requiring them for help', () => {
  const entry = path.resolve(import.meta.dirname, '../scripts/package-windows.mjs');
  const help = spawnSync(process.execPath, [entry, '--help'], { cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /\[--acceptance-preview\]/);
  assert.match(help.stdout, /offline official/);
  // The Rust Device package is the same explicit release input on Windows as on macOS.
  assert.match(help.stdout, /\[--rust-device-runtime-dir <verified Rust Linux Device package>\]/);
});

test('Windows package argument parsing accepts the Rust Device directory and still refuses unknown or valueless arguments', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'windows-package-args-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scripts = path.join(root, 'desktop', 'scripts');
  await fs.mkdir(scripts, { recursive: true });
  // `engine-source-option.mjs` is package-windows.mjs's own handling of --engine.
  for (const name of ['package-windows.mjs', 'npm-command.mjs', 'device-artifact-common.mjs',
    'rust-device-runtime-artifact.mjs', 'remote-device-runtime-engine.mjs', 'engine-source-option.mjs']) {
    await fs.copyFile(path.resolve(import.meta.dirname, '../scripts', name), path.join(scripts, name));
  }
  // The entry imports the published protocol package by name for the protocol version this build declares, and
  // a real release checkout has that package installed under desktop/node_modules. Install it here the same
  // way: the real installed package and exactly its own dependency closure, copied from where this checkout
  // installed them (never a fixture number), each to the place npm installed it.
  const installedModules = path.resolve(import.meta.dirname, '../node_modules');
  const sandboxModules = path.join(root, 'desktop', 'node_modules');
  const installed = [];
  const install = async (name, dependent) => {
    let directory = path.join(dependent, 'node_modules', name);
    if (!await fs.lstat(path.join(directory, 'package.json')).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) {
      directory = path.dirname(createRequire(path.join(dependent, 'package.json')).resolve(`${name}/package.json`));
    }
    if (installed.includes(directory)) return;
    installed.push(directory);
    const target = path.join(sandboxModules, path.relative(installedModules, directory));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.cp(directory, target, { recursive: true, dereference: true });
    for (const dependency of Object.keys(JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8')).dependencies ?? {})) {
      await install(dependency, directory);
    }
  };
  await install('@anywhere-x/device-protocol', path.join(installedModules, '..'));
  // What the sandbox must hold: the published contracts, and the published manifest in particular.
  // (`protocolManifestPath` is relative to an App root, so it already begins with node_modules/.)
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(sandboxModules, '..', protocolManifestPath), 'utf8')),
    JSON.parse(await fs.readFile(path.join(installedModules, '..', protocolManifestPath), 'utf8')));
  const entry = path.join(scripts, 'package-windows.mjs');
  // Use an empty release directory even when the real checkout has previously built a Device.
  // The Rust preflight runs before the native Windows guard, so this is observable on any host.
  const refused = spawnSync(process.execPath, [entry, '--rust-device-runtime-dir', path.join(root, 'no-such-rust-package')],
    { cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true });
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /发布包必须携带配对的 Rust Linux x64 Device.*no-such-rust-package 不可用/);
  assert.match(refused.stderr, /--rust-device-runtime-dir/);
  assert.doesNotMatch(refused.stderr, /Native Windows x64 packaging is required/);
  assert.doesNotMatch(refused.stdout, /→ npm/);
  // The package is a release requirement, not an option: with no directory named at all the release path is
  // refused the same way, still before the native guard.
  const unnamed = spawnSync(process.execPath, [entry], { cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true });
  assert.equal(unnamed.status, 1, unnamed.stdout);
  assert.match(unnamed.stderr, /发布包必须携带配对的 Rust Linux x64 Device/);
  assert.doesNotMatch(unnamed.stderr, /Native Windows x64 packaging is required/);
  // --acceptance-preview is the defined local-test install, not a release: it skips the requirement. On a host
  // that is not native Windows x64 the run then stops at the native guard, which is how the skip is observed
  // here; on any host the release-only refusal must be absent.
  const preview = spawnSync(process.execPath, [entry, '--acceptance-preview'], { cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true });
  assert.doesNotMatch(`${preview.stdout}\n${preview.stderr}`, /发布包必须携带配对的 Rust Linux x64 Device/);
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    assert.equal(preview.status, 1, preview.stdout);
    assert.match(preview.stderr, /Native Windows x64 packaging is required/);
  }
  for (const argv of [['--rust-device-runtime-dir'], ['--rust-device-runtime-dir', '--out'], ['--rust-device-runtime'], ['--require-rust-device-runtime']]) {
    const unknown = spawnSync(process.execPath, [entry, ...argv], { cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true });
    assert.notEqual(unknown.status, 0, argv.join(' '));
    assert.match(unknown.stderr, /Unknown or missing Windows package argument/);
  }
});

test('Windows Electron version is explicitly coupled to its locked official checksum', async () => {
  const locked = JSON.parse(await fs.readFile(path.resolve(import.meta.dirname, '../scripts/windows-artifacts.json'), 'utf8'));
  const manifest = JSON.parse(await fs.readFile(path.resolve(import.meta.dirname, '../package.json'), 'utf8'));
  assert.equal(locked.electron.version, manifest.devDependencies.electron);
  assert.match(locked.electron.sha256, /^[a-f0-9]{64}$/);
  assert.equal(locked.python.windowless_binary, 'python/pythonw.exe');
  assert.match(locked.python.windowless_sha256, /^[a-f0-9]{64}$/);
});
