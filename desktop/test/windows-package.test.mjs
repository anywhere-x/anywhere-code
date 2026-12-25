import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { npmInvocation } from '../scripts/npm-command.mjs';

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
  for (const name of ['package-windows.mjs', 'npm-command.mjs', 'device-artifact-common.mjs',
    'rust-device-runtime-artifact.mjs', 'remote-device-runtime-engine.mjs']) {
    await fs.copyFile(path.resolve(import.meta.dirname, '../scripts', name), path.join(scripts, name));
  }
  const entry = path.join(scripts, 'package-windows.mjs');
  // Use an empty release directory even when the real checkout has previously built a Device.
  // The Rust preflight runs before the native Windows guard, so this is observable on any host.
  const refused = spawnSync(process.execPath, [entry, '--rust-device-runtime-dir', path.join(root, 'no-such-rust-package')],
    { cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true });
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /发布包必须携带配对的 Rust Linux x64 Device.*no-such-rust-package 不可用/);
  assert.match(refused.stderr, /build:rust-device-runtime/);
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

test('Windows native packaging uses the resolved Cargo environment for host detection, build and staging', async t => {
  const engine = await fs.mkdtemp(path.join(os.tmpdir(), 'windows-package-cargo-'));
  t.after(() => fs.rm(engine, { recursive: true, force: true }));
  const bin = path.join(engine, '.harness/cargo/bin');
  const cargo = path.join(bin, process.platform === 'win32' ? 'cargo.exe' : 'cargo');
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(path.join(engine, '.harness/rustup'));
  await fs.writeFile(cargo, 'fixture executor consumes this path', { mode: 0o755 });
  const helper = new URL('../scripts/build-mac-native-artifacts.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { mkdirSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const { prepareNativeArtifacts } = await import(${JSON.stringify(helper)});
    const engine = ${JSON.stringify(engine)};
    const cargo = ${JSON.stringify(cargo)};
    const calls = [];
    const target = 'x86_64-pc-windows-gnu';
    const buildDir = path.join(engine, 'cargo-build', target);
    const targetDir = path.join(engine, 'cargo-output', target);
    const release = path.join(targetDir, target, 'release');
    const binaries = ['anywhere-engine', 'anywhere-device'];
    const manifest = await prepareNativeArtifacts({ engine, temporary: engine, run(command, args, { cwd, env }) {
      calls.push([command, args[0]]);
      assert.equal(env.RUSTUP_AUTO_INSTALL, '0');
      if (command === 'cargo') return { status: 1 };
      assert.equal(env.PATH.split(path.delimiter)[0], path.dirname(cargo));
      assert.equal(env.CARGO_HOME, path.join(engine, '.harness/cargo'));
      assert.equal(env.RUSTUP_HOME, path.join(engine, '.harness/rustup'));
      if (command === process.execPath) {
        assert.equal(cwd, engine);
        assert.deepEqual(args, [path.join(engine, 'scripts/stage-native-artifacts.mjs'), '--engine-dir', release,
          '--device-dir', release, '--staging-dir', path.join(engine, 'native-input'), '--target', target]);
        return { status: 0 };
      }
      assert.equal(cwd, path.join(engine, 'packages/engine'));
      if (args[0] === '--version') return { status: 0, stdout: 'cargo 1.99.0' };
      if (command === 'rustc') {
        assert.deepEqual(args, ['--print', 'host-tuple']);
        return { status: 0, stdout: target + '\\n' };
      }
      assert.deepEqual(args, ['build', '--release', '--locked', '--offline', '--target', target, '--bin', binaries[0],
        '--bin', binaries[1], '--message-format=json-render-diagnostics']);
      assert.equal(env.CARGO_BUILD_BUILD_DIR, buildDir);
      assert.equal(env.CARGO_TARGET_DIR, targetDir);
      mkdirSync(release, { recursive: true });
      const artifacts = binaries.map(name => {
        const executable = path.join(release, name + '.exe');
        writeFileSync(executable, name);
        return JSON.stringify({ reason: 'compiler-artifact', target: { name, kind: ['bin'] }, executable });
      });
      return { status: 0, stdout: artifacts.join('\\n') };
    } });
    assert.equal(manifest, path.join(engine, 'native-input/manifest.json'));
    assert.deepEqual(calls, [['cargo', '--version'], [cargo, '--version'], ['rustc', '--print'], [cargo, 'build'],
      [process.execPath, path.join(engine, 'scripts/stage-native-artifacts.mjs')]]);
  `;
  const env = { ...process.env, CARGO_HOME: '', RUSTUP_HOME: '', RUSTUP_TOOLCHAIN: '', RUSTC: '' };
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
});

test('Windows Electron version is explicitly coupled to its locked official checksum', async () => {
  const locked = JSON.parse(await fs.readFile(path.resolve(import.meta.dirname, '../scripts/windows-artifacts.json'), 'utf8'));
  const manifest = JSON.parse(await fs.readFile(path.resolve(import.meta.dirname, '../package.json'), 'utf8'));
  assert.equal(locked.electron.version, manifest.devDependencies.electron);
  assert.match(locked.electron.sha256, /^[a-f0-9]{64}$/);
  assert.equal(locked.python.windowless_binary, 'python/pythonw.exe');
  assert.match(locked.python.windowless_sha256, /^[a-f0-9]{64}$/);
});
