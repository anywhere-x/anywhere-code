#!/usr/bin/env node
import fs from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { verifyCachedElectronZip } from './electron-cache.mjs';
import { deviceFromPlatformPackage, prepareMacNativeArtifacts } from './build-mac-native-artifacts.mjs';
import { assertSameLocalPairing, assertSameProtocol } from './device-artifact-common.mjs';
import {
  stageRustDeviceArtifact, readRustDeviceArtifact, readStagedRustDeviceArtifact,
  resourceDirectory as rustDeviceResourceDirectory,
} from './rust-device-runtime-artifact.mjs';
import {
  declaredEngineRoot, nativeEngineManifestName, readPackagedEngineProtocol, readSourceEngineProtocol,
  stageMacNativeArtifacts, validateMacNativeArtifacts,
} from './remote-device-runtime-engine.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let output = path.join(root, 'release');
let checkRustRuntimeOnly = false;
let checkAppOnly = false;
let engineArtifactsManifest;
let suppliedElectronZip;
// A release builds a Rust Linux Device from the current engine unless a prebuilt package is specified.
let rustDeviceRuntimeInput;
// The verified identity of the caller's source package; the final App resources are compared against it.
let rustDeviceSource;
const args = process.argv.slice(2);
const options = new Set(['--arch', '--engine-artifacts', '--electron-zip', '--out', '--rust-device-runtime-dir', '--check-rust-device-runtime', '--check-app', '--help', '-h']);
let arch = 'arm64';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--help' || args[i] === '-h') {
    console.log('用法：./package-mac.sh [--engine-artifacts <manifest.json>] [--electron-zip <官方归档>] [--rust-device-runtime-dir <Rust Linux Device 安装包目录>] [--arch arm64|x64] [--out 输出目录]\n默认从产品声明的引擎源码构建 macOS Rust Engine 和 Device。--engine-artifacts 可指定已构建的清单。\n正式打包每次从当前源码构建 Linux x64 Device（需要 Zig 和 Rust x86_64-unknown-linux-gnu 目标），也可用 --rust-device-runtime-dir 提供已构建的配对安装包。\n--check-rust-device-runtime 只校验现有安装包与当前引擎源码的协议配对，未指定目录时读取 release/rust-device-runtime。\n--check-app 在临时目录装配、安装、启动和检查同架构 App，可以省略安装包。\n默认 arm64。生成对应架构的 DMG 安装包、自包含 .app 和 ZIP。\nx64 包在 Apple Silicon 上需要 Rosetta 2 和对应的 Rust 目标。');
    process.exit(0);
  }
  if (args[i] === '--check-rust-device-runtime') {
    checkRustRuntimeOnly = true;
    continue;
  }
  if (args[i] === '--check-app') {
    checkAppOnly = true;
    continue;
  }
  if (args[i] === '--arch') {
    if (args[i + 1] !== 'arm64' && args[i + 1] !== 'x64') throw new Error(`--arch 仅支持 arm64 或 x64，收到：${args[i + 1] ?? '(缺少值)'}`);
    arch = args[++i];
    continue;
  }
  if (!args[i + 1] || options.has(args[i + 1])) throw new Error(`未知或缺少参数：${args[i]}`);
  if (args[i] === '--rust-device-runtime-dir') {
    rustDeviceRuntimeInput = path.resolve(args[++i]);
  } else if (args[i] === '--engine-artifacts') {
    // Resolve symlinks: on macOS the temp dir is under /var, a symlink, and the platform-package packer
    // (which reads this manifest's directory as its staging directory) refuses any path that traverses one.
    engineArtifactsManifest = realpathSync(path.resolve(args[++i]));
  }
  else if (args[i] === '--electron-zip') suppliedElectronZip = path.resolve(args[++i]);
  else if (args[i] === '--out') output = path.resolve(args[++i]);
  else throw new Error(`未知参数：${args[i]}`);
}

if (checkRustRuntimeOnly && checkAppOnly) throw new Error('--check-app 与 --check-rust-device-runtime 需要分别执行');
if (checkRustRuntimeOnly) {
  rustDeviceRuntimeInput ??= path.join(root, 'release', rustDeviceResourceDirectory);
  try {
    const engine = await declaredEngineRoot(root);
    const expectedProtocol = await readSourceEngineProtocol(engine);
    if (engineArtifactsManifest) {
      const native = await validateMacNativeArtifacts(engineArtifactsManifest, arch);
      assertSameLocalPairing(native.expectedProtocol, expectedProtocol, 'Rust 产物与当前引擎源码的设备协议不一致');
    }
    let rust;
    try { rust = await readRustDeviceArtifact(rustDeviceRuntimeInput, { verify: true, expectedProtocol }); }
    catch (error) { throw new Error(`${error.message}。先运行 npm --prefix desktop run build:rust-device-runtime，或以 --rust-device-runtime-dir 指定已验证的目录`); }
    console.log(`Rust Device 安装包校验通过：${rustDeviceRuntimeInput}（device ${rust.deviceSha256}，协议 v${rust.protocol.protocolVersion}）`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}
// Check an explicitly supplied package before taking a source snapshot or starting any compilers.
if (rustDeviceRuntimeInput !== undefined) {
  try {
    rustDeviceSource = await readRustDeviceArtifact(rustDeviceRuntimeInput, { verify: true });
    const expectedProtocol = await readSourceEngineProtocol(await declaredEngineRoot(root));
    assertSameProtocol(rustDeviceSource.protocol, expectedProtocol, '指定的 Rust Linux Device 安装包与当前引擎源码的设备协议不一致');
  } catch (error) {
    const requirement = checkAppOnly ? '--check-app 指定的 Rust Linux x64 Device 必须可用并配对' : '发布包必须携带配对的 Rust Linux x64 Device';
    const fallback = checkAppOnly ? '执行本机 App 自检时可以省略 --rust-device-runtime-dir。'
      : '可以省略 --rust-device-runtime-dir，让打包脚本从当前源码构建。';
    console.error(`${requirement}，${rustDeviceRuntimeInput} 不可用：${error.message}。请指定配对的预构建包。${fallback}`);
    process.exit(1);
  }
}
if (process.platform !== 'darwin') throw new Error('本打包脚本仅支持在 macOS 上运行。');
if (process.arch === 'arm64') {
  if (arch === 'x64' && !existsSync('/Library/Apple/usr/share/rosetta')) throw new Error('交叉打包 x64 需要 Rosetta 2：请先运行 softwareupdate --install-rosetta --agree-to-license。');
} else if (process.arch === 'x64' && arch === 'arm64') {
  throw new Error('Intel Mac 无法交叉打包 arm64 应用；请在 Apple Silicon Mac 上打包 arm64。');
}
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 12)) throw new Error('请使用 Node.js 22.12+。');
if (checkAppOnly && arch !== process.arch) throw new Error('--check-app 需要同架构的 macOS 与 Node.js');

function run(command, argv, cwd = root, extraEnv = {}) {
  console.log(`→ ${path.basename(command)} ${argv.join(' ')}`);
  execFileSync(command, argv, { cwd, stdio: 'inherit', env: { ...process.env, ...extraEnv } });
}
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const productPackages = ['desktop', 'backend', 'frontend'];
// Required release inputs registered in the engine's RT-09 asset table.
const requiredEngineAssets = [
  ...['system', 'sub_agent', 'sub_agent_work']
    .map(name => `packages/engine/crates/engine-runtime/src/prompts/${name}.md`),
  'semantic/specs/03-tools/contracts/subagent-progress.json',
  'semantic/specs/04-device/contracts/device-operations.schema.json',
  'semantic/specs/01-foundation/contracts/journal-types.json',
  'semantic/specs/01-foundation/contracts/background-messages.schema.json',
  'semantic/specs/04-device/contracts/device-authorization.schema.json',
  ...['deployment-identity', 'device-endpoints', 'admin', 'agent-stream', 'request-config']
    .map(name => `semantic/specs/05-sdk/contracts/${name}.schema.json`),
  ...['index.html', 'admin.js', 'admin.css'].map(name => `packages/admin-console/dist/${name}`),
];
const npmCi = ['ci', '--include=dev', '--include=optional', '--ignore-scripts', '--no-audit', '--no-fund'];
const importFrom = (require, name) => import(pathToFileURL(require.resolve(name)).href);

async function stageNodeSources(engine, temporary) {
  const snapshot = path.join(temporary, 'sources');
  const product = path.join(snapshot, path.basename(root));
  const contracts = path.join(snapshot, 'anywhere-harness');
  const { freezeSourceInputs } = await import('./source-workspace.mjs');
  await fs.mkdir(contracts, { recursive: true });
  await freezeSourceInputs(engine, contracts, ['semantic/specs/04-device/contracts', 'semantic/specs/05-sdk/contracts']);
  await freezeSourceInputs(root, product, [...productPackages, 'contracts', 'shared']);
  return { product, contracts };
}

async function copy(source, target) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.cp(source, target, { recursive: true, verbatimSymlinks: true, filter: async file => {
    if (path.basename(file) === '.DS_Store') return false;
    const stat = await fs.lstat(file);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error(`包内资源需要普通文件或目录：${file}`);
    return true;
  } });
}
async function stageElectronZip(require, desktopRoot, productManifest, temporary) {
  const packageJson = require.resolve('electron/package.json');
  const { version } = await readJson(packageJson);
  const lock = await readJson(path.join(desktopRoot, 'package-lock.json'));
  if (version !== productManifest.devDependencies?.electron || version !== lock.packages?.['node_modules/electron']?.version) {
    throw new Error('Electron 的安装版本与产品锁定版本不一致');
  }
  const zipName = `electron-v${version}-darwin-${arch}.zip`;
  const checksums = await readJson(path.join(path.dirname(packageJson), 'checksums.json'));
  const expected = checksums[zipName];
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) throw new Error(`锁定的 Electron 缺少 ${zipName} 的 SHA-256`);
  const source = suppliedElectronZip ?? await (await importFrom(require, '@electron/get')).downloadArtifact({
    version, artifactName: 'electron', platform: 'darwin', arch, checksums,
  });
  const directory = path.join(temporary, 'electron');
  await fs.mkdir(directory);
  const zip = path.join(directory, zipName);
  await fs.copyFile(source, zip, fs.constants.COPYFILE_EXCL);
  const { actual } = await verifyCachedElectronZip(zip, expected);
  console.log(`→ 校验官方 Electron ${zipName}（SHA-256 ${actual}）`);
  return { electronVersion: version, electronZipDir: directory };
}

let temporary, mountedInstaller;
async function verifyBundledRuntime(app) {
  const resources = path.join(app, 'Contents/Resources');
  const appRoot = path.join(resources, 'app');
  const native = await validateMacNativeArtifacts(path.join(appRoot, 'engine', nativeEngineManifestName), arch);
  for (const kind of ['engine', 'device']) {
    if (native.manifest[kind].path !== `bin/anywhere-${kind}`) throw new Error(`随包 ${kind} 路径与桌面启动约定不一致`);
    run('codesign', ['--verify', '--strict', native.files[kind]]);
  }
  await readPackagedEngineProtocol(appRoot, native.expectedProtocol);
  // A release always carries the Rust Device package, so the FINAL resources must actually hold it (only
  // --check-app may omit it, and then there is no `rustDeviceSource`). `readStagedRustDeviceArtifact`
  // re-verifies the shipped bytes and protocol, so a packager that dropped or altered the resource fails here.
  if (rustDeviceSource) {
    const staged = await readStagedRustDeviceArtifact(resources, { verify: true, expectedProtocol: native.expectedProtocol });
    if (staged.deviceSha256 !== rustDeviceSource.deviceSha256 || staged.digest !== rustDeviceSource.digest) {
      throw new Error('随包 Rust Device 资源与源包不一致：最终内容的 SHA-256 或归档摘要与源清单不同');
    }
    console.log(`→ 随包 Rust Device 资源已核对（device ${staged.deviceSha256}，协议 v${staged.protocol.protocolVersion}）`);
  }
}

async function checkInstalledApp(app, desktopRoot) {
  await verifyBundledRuntime(app);
  run('codesign', ['--verify', '--deep', '--strict', app]);
  // The target's own Electron runs this check, including x64 via Rosetta.
  run(path.join(app, 'Contents/MacOS/Anywhere'),
    [path.join(desktopRoot, 'scripts/check-mac-bundle.cjs'), app], desktopRoot,
    { ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '', NODE_PATH: '' });
}
try {
  const engine = await declaredEngineRoot(root);
  const { assertRegularSourceFiles } = await import('./source-workspace.mjs');
  await assertRegularSourceFiles(engine, requiredEngineAssets);
  const linuxRuntimeBuilder = !checkAppOnly && rustDeviceRuntimeInput === undefined
    ? await import('./build-linux-device-runtime.mjs')
    : undefined;
  const zig = await linuxRuntimeBuilder?.resolveLinuxDeviceZig();
  temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-package-')));
  const { product, contracts } = await stageNodeSources(engine, temporary);
  const desktopRoot = path.join(product, 'desktop');
  engineArtifactsManifest = await prepareMacNativeArtifacts({ engine, arch, temporary, manifestPath: engineArtifactsManifest });
  const native = await validateMacNativeArtifacts(engineArtifactsManifest, arch);
  // The Device in the App comes from the platform package built from the same staging directory as the
  // Engine, so both are provably one build. This holds for a caller-supplied --engine-artifacts manifest
  // too: that manifest's directory is already a valid staging directory (manifest.json + bin/), and the
  // packer needs nothing else from the engine checkout, so both paths share this one wiring.
  const device = await deviceFromPlatformPackage({ engine, arch, staging: engineArtifactsManifest, temporary });
  const expectedProtocol = await readSourceEngineProtocol(contracts);
  assertSameLocalPairing(native.expectedProtocol, expectedProtocol, 'Rust 产物与当前引擎源码的设备协议不一致');
  if (linuxRuntimeBuilder) {
    // Always let Cargo check current sources. The same protocol digest is not evidence of fresh code.
    rustDeviceRuntimeInput = path.join(temporary, 'linux-device-package');
    rustDeviceSource = await linuxRuntimeBuilder.buildLinuxDeviceRuntime({ engine, zig, temporary, out: rustDeviceRuntimeInput, expectedProtocol });
  }

  for (const name of productPackages) {
    const directory = path.join(product, name);
    run('npm', npmCi, directory);
    run('npm', ['run', 'build'], directory);
  }
  const backendRoot = path.join(product, 'backend');
  const require = createRequire(path.join(desktopRoot, 'package.json'));
  const manifest = await readJson(path.join(desktopRoot, 'package.json'));
  const { electronVersion, electronZipDir } = await stageElectronZip(require, desktopRoot, manifest, temporary);
  const { installProductionDependencies, packProductIdentity } = await import(pathToFileURL(path.join(desktopRoot, 'scripts/production-lock.mjs')).href);
  const identityPackages = await packProductIdentity(product, temporary);
  const appDir = path.join(temporary, 'app');
  await fs.mkdir(appDir);
  await copy(path.join(desktopRoot, 'dist'), path.join(appDir, 'desktop/dist'));
  await copy(path.join(backendRoot, 'dist'), path.join(appDir, 'backend/dist'));
  for (const name of ['builtin-skills', 'builtin-subagents']) await copy(path.join(backendRoot, name), path.join(appDir, 'backend', name));
  await copy(path.join(product, 'frontend/dist'), path.join(appDir, 'frontend/dist'));
  await copy(path.join(product, 'frontend/public/branding/logo_dark.png'), path.join(appDir, 'frontend/public/branding/logo_dark.png'));
  await copy(path.join(product, 'frontend/public/branding/app-icon.png'), path.join(appDir, 'frontend/public/branding/app-icon.png'));
  const stagedNative = await stageMacNativeArtifacts(native, appDir, file => run('codesign', ['--force', '--sign', '-', file]), { device });
  await installProductionDependencies({ product, appDir, packed: identityPackages, npm: (args, cwd) => run('npm', args, cwd) });
  const installedProtocol = await readPackagedEngineProtocol(appDir, stagedNative.expectedProtocol);
  // A release always carries the Rust Linux Device package. The local --check-app preview may omit it.
  const stagedRustDevice = rustDeviceSource
    ? await stageRustDeviceArtifact(rustDeviceRuntimeInput, temporary, { expectedProtocol: installedProtocol })
    : undefined;
  const { rebuild } = await importFrom(require, '@electron/rebuild');
  console.log(`→ 在临时目录为 Electron 重建 SQLite（目标架构 ${arch}，开发依赖保持原样）`);
  await rebuild({ buildPath: path.join(appDir, 'backend'), electronVersion, arch, onlyModules: ['better-sqlite3'], force: true });

  const iconset = path.join(temporary, 'app.iconset');
  await fs.mkdir(iconset);
  const logo = path.join(product, 'frontend/public/branding/app-icon.png');
  for (const size of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
    run('sips', ['-z', String(size * scale), String(size * scale), logo, '--out', path.join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`)]);
  }
  const icon = path.join(temporary, 'app.icns');
  run('iconutil', ['-c', 'icns', iconset, '-o', icon]);
  const { packager } = await importFrom(require, '@electron/packager');
  const [packed] = await packager({ dir: appDir, out: path.join(temporary, 'packed'), name: 'Anywhere', platform: 'darwin', arch, electronVersion, electronZipDir, appBundleId: 'com.anywhere.code', appVersion: manifest.version, icon, asar: false, prune: false, overwrite: false,
    extraResource: stagedRustDevice ? [path.join(temporary, rustDeviceResourceDirectory)] : [] });
  const app = path.join(packed, 'Anywhere.app');
  await verifyBundledRuntime(app);
  run('codesign', ['--force', '--deep', '--sign', '-', app]);
  run('codesign', ['--verify', '--deep', '--strict', app]);
  if (checkAppOnly) {
    const applications = path.join(temporary, 'Applications');
    await fs.mkdir(applications, { mode: 0o700 });
    const installedApp = path.join(applications, 'Anywhere.app');
    run('ditto', [app, installedApp]);
    await checkInstalledApp(installedApp, desktopRoot);
    run(process.execPath, [path.join(desktopRoot, 'test/check-mac-launch.cjs'), installedApp, electronVersion], desktopRoot);
    console.log('临时安装的 macOS App 已通过启动、退出及包内自检。');
  } else {
    await writeRelease(app, manifest, desktopRoot);
  }
} catch (error) {
  console.error(`打包失败：${error.message}`);
  process.exitCode = 1;
} finally {
  if (mountedInstaller) {
    console.error(`安装映像仍挂载于 ${mountedInstaller}，保留临时目录；请推出映像后再清理。`);
  } else if (temporary) await fs.rm(temporary, { recursive: true, force: true });
}

async function writeRelease(app, manifest, desktopRoot) {
  const baseName = `Anywhere-${manifest.version}-mac-${arch}`;
  const stage = path.join(temporary, 'verified-release');
  await fs.mkdir(stage);
  const stagedApp = path.join(stage, 'Anywhere.app');
  run('ditto', [app, stagedApp]);
  await checkInstalledApp(stagedApp, desktopRoot);

  const stagedZip = path.join(stage, `${baseName}.zip`);
  run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', stagedApp, stagedZip]);
  const installerSource = path.join(temporary, 'installer');
  await fs.mkdir(installerSource);
  // Signed resources are copied verbatim.
  run('ditto', [stagedApp, path.join(installerSource, 'Anywhere.app')]);
  await fs.symlink('/Applications', path.join(installerSource, 'Applications'));
  await fs.writeFile(path.join(installerSource, '安装说明.txt'),
    `Anywhere 安装\n\n1. 将 Anywhere.app 拖到 Applications（应用程序）。\n2. 从“应用程序”打开 Anywhere.app。\n3. 安装完成后推出磁盘映像。\n\n仅适用于${arch === 'arm64' ? ' Apple 芯片' : ' Intel 芯片'} Mac。\n应用已内置运行环境，无需另外安装。\n数据保存在 ~/.anywhere-code，更新应用不会删除该目录。\n当前版本尚未做 Apple 公证。\n`);
  const stagedDmg = path.join(stage, `${baseName}.dmg`);
  run('hdiutil', ['create', '-volname', 'Anywhere', '-srcfolder', installerSource,
    '-fs', 'HFS+', '-format', 'UDZO', stagedDmg]);
  run('hdiutil', ['verify', stagedDmg]);
  const mountpoint = path.join(temporary, 'mounted-installer');
  await fs.mkdir(mountpoint);
  run('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mountpoint, stagedDmg]);
  mountedInstaller = mountpoint;
  try {
    if (await fs.readlink(path.join(mountpoint, 'Applications')) !== '/Applications')
      throw new Error('DMG 缺少正确的“应用程序”安装快捷方式');
    await checkInstalledApp(path.join(mountpoint, 'Anywhere.app'), desktopRoot);
  } finally {
    run('hdiutil', ['detach', mountpoint]);
    mountedInstaller = undefined;
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const destination = path.join(output, `${baseName}-${stamp}`);
  await fs.mkdir(output, { recursive: true });
  await fs.mkdir(destination);
  const finalApp = path.join(destination, 'Anywhere.app');
  const zip = path.join(destination, path.basename(stagedZip));
  const dmg = path.join(destination, path.basename(stagedDmg));
  try {
    run('ditto', [stagedApp, finalApp]);
    run('codesign', ['--verify', '--deep', '--strict', finalApp]);
    await fs.copyFile(stagedZip, zip, fs.constants.COPYFILE_EXCL);
    await fs.copyFile(stagedDmg, dmg, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    await fs.rm(destination, { recursive: true, force: true });
    throw error;
  }
  console.log(`\n打包完成\nDMG 安装包: ${dmg}\nApp: ${finalApp}\nZIP: ${zip}\n安装: 打开 DMG，将 Anywhere 拖到 Applications\n签名: 本机临时签名（未做 Apple 公证）`);
}
